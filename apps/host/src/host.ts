// runHost(): receives the process messages, builds the two link objects, assembles the plugins, reports, and exits.

import { Context } from "@deepseek-ai/cordis";
import { isSokamiError, type SokamiError } from "@sokami/contracts";
import type { PlatformLink } from "@sokami/host-platform";
import * as platform from "@sokami/host-platform";
import type { StartFailure } from "@sokami/host-platform/protocol";
import type { RpcLink } from "@sokami/host-rpc";
import * as rpc from "@sokami/host-rpc";
import {
  type Assembly,
  type AssemblyResult,
  assemble,
  PROFILE_INVALID,
  type ProfileEntry,
  type ResolvedEntry,
  resolveProfile,
} from "@sokami/profile-desktop";
import type { Transport } from "@sokami/rpc";
import { consoleExporter } from "./console-log.ts";
import { type StartMessage, startMessageSchema } from "./messages.ts";

/** Everything process-level the Host needs, handed in by `main.ts` so that this file never touches `process`. */
export interface HostIo {
  /** Registers the receiver of process messages; ports arrive already wrapped as transports. */
  onMessage(listener: (data: unknown, transports: readonly Transport[]) => void): void;
  writeStdout(text: string): void;
  /** For in-process hosts waiting on bootStable. Individual extension failures are isolated by the manager. */
  onExternalBootFailure?(error: unknown): void;
}

function messageType(data: unknown): unknown {
  return typeof data === "object" && data !== null && "type" in data ? data.type : undefined;
}

interface ExternalPluginLifecycle {
  bootExternalPlugins(): Promise<void>;
  disposeExternalPlugins(): Promise<void>;
}

function getPluginManager(ctx: Context): ExternalPluginLifecycle | undefined {
  const candidate = (ctx as unknown as { get(name: string): unknown }).get("pluginManager");
  if (typeof candidate !== "object" || candidate === null) return undefined;
  const record = candidate as Partial<ExternalPluginLifecycle>;
  if (typeof record.bootExternalPlugins === "function" && typeof record.disposeExternalPlugins === "function") {
    return record as ExternalPluginLifecycle;
  }
  return undefined;
}

function parseStart(data: unknown, transports: readonly Transport[]): { start: StartMessage; transport: Transport } {
  const parsed = startMessageSchema.safeParse(data);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new Error(`invalid start message: ${issue?.path.join(".") ?? ""}: ${issue?.message ?? "invalid"}`);
  }
  const [transport] = transports;
  if (transport === undefined || transports.length !== 1) {
    throw new Error(`start message must carry exactly one port, got ${transports.length}`);
  }
  return { start: parsed.data, transport };
}

function assemblyFailure(result: Exclude<AssemblyResult, { ok: true }>): StartFailure {
  const failed = result.failed.map(({ id, error }) => {
    if (isSokamiError(error)) return { id, code: error.code, message: error.message };
    return { id, message: error instanceof Error ? error.message : String(error) };
  });
  const parts = ["host assembly failed"];
  if (failed.length > 0) parts.push(`failed: ${failed.map((item) => item.id).join(", ")}`);
  if (result.waiting.length > 0) parts.push(`waiting: ${result.waiting.map((item) => item.id).join(", ")}`);
  return { kind: "assembly", message: parts.join("; "), failed, waiting: result.waiting };
}

/** Runs the Host: `entries` is the manifest, everything else arrives through `io`. Sets no time limit anywhere. */
export function runHost(io: HostIo, entries: readonly ProfileEntry[]): void {
  const ctx = new Context();
  const logger = ctx.logger("entry");

  let startReceived = false;
  let exiting = false;
  // GUI transports that arrived before `rpc` asked for them.
  const queue: Transport[] = [];
  let clientListener: ((transport: Transport) => void) | undefined;

  io.onMessage((data, transports) => {
    const type = messageType(data);
    if (type === "start" && !startReceived) {
      startReceived = true;
      const { start, transport } = parseStart(data, transports);
      begin(start, transport);
      return;
    }
    const [transport] = transports;
    if (type === "client" && transport !== undefined && transports.length === 1) {
      if (exiting) transport.close();
      else if (clientListener !== undefined) clientListener(transport);
      else queue.push(transport);
      return;
    }
    logger.warn("unexpected process message", { type: typeof type === "string" ? type : null });
    for (const extra of transports) extra.close();
  });

  function begin(start: StartMessage, platformTransport: Transport): void {
    if (start.consoleLog) ctx.logger.exporter(consoleExporter(io.writeStdout));
    logger.info("host starting", { appVersion: start.appVersion });

    const startFailure = Promise.withResolvers<StartFailure>();
    const started = Promise.withResolvers<readonly string[]>();
    const closing = new AbortController();
    let shuttingDown: Promise<void> | undefined;

    const platformLink: PlatformLink = {
      appVersion: start.appVersion,
      paths: start.paths,
      ...(start.disablePlugins !== undefined ? { disablePlugins: start.disablePlugins } : {}),
      ...(start.safeModeReason !== undefined ? { safeModeReason: start.safeModeReason } : {}),
      ...(start.supportsBrowser !== undefined ? { supportsBrowser: start.supportsBrowser } : {}),
      transport: platformTransport,
      startFailure: startFailure.promise,
      shutdown: () => {
        shuttingDown ??= shutdown();
        return shuttingDown;
      },
    };
    const rpcLink: RpcLink = {
      appVersion: start.appVersion,
      onClient(listener) {
        clientListener = listener;
        for (const transport of queue.splice(0)) listener(transport);
        return () => {
          if (clientListener === listener) clientListener = undefined;
        };
      },
      started: started.promise,
      closing: closing.signal,
      onForegroundCall: (method) => {
        const candidate = (ctx as unknown as { get(name: string): unknown }).get("platform") as
          | { readonly scheduler?: { beginForeground(label?: string): () => void } }
          | undefined;
        return candidate?.scheduler?.beginForeground(method);
      },
    };

    let resolved: ResolvedEntry[] = [];
    let patchError: SokamiError | undefined;
    try {
      resolved = resolveProfile(entries, start.patch, "host");
    } catch (error) {
      // Anything but an invalid patch is a defect and stays uncaught.
      if (!isSokamiError(error) || error.code !== PROFILE_INVALID) throw error;
      patchError = error;
    }

    const fixed: ResolvedEntry[] = [
      { id: "platform", plugin: platform, config: platformLink },
      { id: "rpc", plugin: rpc, config: rpcLink },
    ];
    // With an invalid patch only the two fixed plugins are mounted: no database is opened, no log file created.
    const assembling: Promise<Assembly> = assemble(ctx, [...fixed, ...resolved]);

    // Not caught on purpose: a throw in here is a defect and ends the process through main.ts.
    void assembling.then(({ result, mounted }) => {
      // The platform is already ending this Host; nobody is waiting for the outcome any more.
      if (exiting) return;
      if (!result.ok) {
        // Without the platform connection there is no channel to report through.
        const platformFailed = result.failed.find((item) => item.id === "platform");
        if (platformFailed !== undefined) throw platformFailed.error;
      }
      if (patchError !== undefined) {
        const path = typeof patchError.details?.path === "string" ? patchError.details.path : "";
        logger.error("profile patch invalid", { path });
        startFailure.resolve({ kind: "profile", message: patchError.message, path });
      } else if (result.ok) {
        const plugins = mounted.map((item) => item.id);
        logger.info("host started", { plugins });
        started.resolve(plugins);
        // Emit `"host/ready"` after all Host plugins have mounted so startup outbox replays run with all providers/models ready.
        void ctx.parallel("host/ready");
        const manager = getPluginManager(ctx);
        if (manager !== undefined) {
          void manager.bootExternalPlugins().catch((error: unknown) => {
            logger.error("external plugin boot failed", { error });
            io.onExternalBootFailure?.(error);
          });
        } else {
          ctx.get("platform")?.notifyBootStable();
        }
      } else {
        logger.error("host assembly failed", { failed: result.failed, waiting: result.waiting });
        startFailure.resolve(assemblyFailure(result));
      }
    });

    async function shutdown(): Promise<void> {
      exiting = true;
      // First of all: from now on `rpc` answers every new request with protocol.shutting_down.
      closing.abort();
      logger.info("host shutting down");
      for (const transport of queue.splice(0)) transport.close();
      const { mounted } = await assembling;
      // Cordis reports disposer exceptions to the logger instead of rejecting fiber.dispose().
      // Observe only the unload phase and always let the remaining plugins finish.
      const errors = new Set<string>();
      const stopObserving = ctx.logger.exporter({
        export(message) {
          if (message.type === "error") errors.add(message.name);
        },
      });
      try {
        // Phase 0: Dispose platform background scheduler & mark shutdown expected (F-P1-02) so background
        // lanes abort immediately while platform stays mounted to reply to `host/shutdown`.
        ctx.get("platform")?.prepareShutdown();

        // Phase 1: Drain active turns/executors while MCP, changes, and external plugins are still mounted (F-P1-94).
        let beforeShutdownTimer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            Promise.resolve(ctx.parallel("host/beforeShutdown")).catch((error: unknown) => {
              logger.error("host pre-shutdown hook failed", { error });
            }),
            new Promise<void>((resolve) => {
              beforeShutdownTimer = setTimeout(() => {
                logger.warn("host pre-shutdown drain timed out; proceeding with plugin disposal");
                resolve();
              }, 15_000);
              beforeShutdownTimer.unref?.();
            }),
          ]);
        } finally {
          if (beforeShutdownTimer !== undefined) clearTimeout(beforeShutdownTimer);
        }

        // Phase 2: Unload external plugins and built-in plugins in reverse mount order.
        const manager = getPluginManager(ctx);
        if (manager) {
          try {
            await manager.disposeExternalPlugins();
          } catch (error) {
            logger.error("external plugin shutdown failed", { error });
          }
        }
        for (const item of [...mounted].reverse()) {
          if (item.id === "platform") continue;
          try {
            await item.dispose();
          } catch (error) {
            logger.error("host plugin shutdown failed", { plugin: item.id, error });
          }
        }
      } finally {
        await stopObserving();
      }
      if (errors.size) throw new Error(`Errors during Host cleanup (${[...errors].join(", ")})`);
    }
  }
}
