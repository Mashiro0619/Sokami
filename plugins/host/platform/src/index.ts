// Host plugin `platform`: the Host end of the platform connection. Provides ctx.platform.

import type { Context } from "@deepseek-ai/cordis";
import { redact } from "@sokami/contracts";
import { RPC_CODE, RpcError, type Transport } from "@sokami/rpc";
import { createConnection } from "@sokami/rpc/node";
import type { HostActivityItem, HostActivitySummary, SafeModeReason, StartFailure } from "./protocol.ts";
import { createHostScheduler, type HostScheduler } from "./scheduler.ts";
import { type HostActivityProvider, type PlatformPaths, PlatformService } from "./service.ts";

export type { HostActivityItem, HostActivitySummary, SafeModeReason } from "./protocol.ts";
export {
  createHostScheduler,
  type HostScheduler,
  type HostSchedulerOptions,
  type HostSchedulerStats,
} from "./scheduler.ts";
export type { HostActivityProvider, PlatformPaths, PlatformService } from "./service.ts";
export {
  PLATFORM_BROWSER_MAX_TIMEOUT_MS,
  PLATFORM_BROWSER_TIMEOUT_MS,
  PLATFORM_REQUEST_TIMEOUT_MS,
} from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    platform: PlatformService;
  }
  interface Events {
    /** Emitted once by `apps/host` after every Host plugin has mounted and `started` has resolved. */
    "host/ready"(): void;
    /**
     * Awaited by `apps/host` before external plugins and built-in plugins are disposed so active turns,
     * change snapshots, MCP tools, and external executors drain cleanly while their dependencies are still live.
     */
    "host/beforeShutdown"(): Promise<void> | void;
  }
}

/** The runtime object the Host entry hands over when it mounts this plugin. */
export interface PlatformLink {
  /** The application version, matching `start.appVersion`. */
  readonly appVersion: string;
  /** Arrives with the start parameters. */
  readonly paths: PlatformPaths;
  /** When true, external plugins are skipped for this run. */
  readonly disablePlugins?: boolean;
  /** Reason safe mode was enabled. */
  readonly safeModeReason?: SafeModeReason;
  /** Whether the hosting platform provides the isolated built-in browser (defaults to `true`). */
  readonly supportsBrowser?: boolean;
  /** The transport of the platform connection. */
  readonly transport: Transport;
  /** Fulfils when assembly fails; never settles when it succeeds. */
  readonly startFailure: Promise<StartFailure>;
  /** Unloads every other plugin; fulfils once all of them have finished. */
  shutdown(): Promise<void>;
}

export const name = "platform";

/** Opens the platform connection, serves `host/shutdown`, reports a start failure, and provides the service. */
export function apply(ctx: Context, link: PlatformLink): void {
  const logger = ctx.logger;
  let disposed = false;
  let shuttingDown = false;
  let shutdown: Promise<void> | undefined;
  const browserEventListeners = new Set<{
    readonly listener: (event: string, payload: unknown) => void;
    readonly owner: string;
  }>();
  const activityProviders = new Map<string, HostActivityProvider>();
  const scheduler: HostScheduler = createHostScheduler();
  let lastActivityDigest = "";

  const sanitizeCount = (raw: unknown): number => {
    if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) return 0;
    return Math.min(1_000_000, Math.trunc(raw));
  };

  const collectActivity = (): HostActivitySummary => {
    let runningTurns = 0;
    let backgroundJobs = 0;
    let runningTerminals = 0;
    let pluginInstalls = 0;
    const items: HostActivityItem[] = [];
    for (const [key, provider] of activityProviders) {
      try {
        const part = provider();
        runningTurns += sanitizeCount(part.runningTurns);
        backgroundJobs += sanitizeCount(part.backgroundJobs);
        runningTerminals += sanitizeCount(part.runningTerminals);
        pluginInstalls += sanitizeCount(part.pluginInstalls);
        if (Array.isArray(part.items)) {
          for (const item of part.items) {
            if (items.length >= 20) break;
            if (
              typeof item === "object" &&
              item !== null &&
              typeof item.label === "string" &&
              (item.kind === "turn" ||
                item.kind === "background_job" ||
                item.kind === "terminal" ||
                item.kind === "plugin_install")
            ) {
              items.push({ kind: item.kind, label: item.label.slice(0, 200) });
            }
          }
        }
      } catch (error) {
        logger.warn("activity provider failed", { provider: key, error });
      }
    }
    return { runningTurns, backgroundJobs, runningTerminals, pluginInstalls, items };
  };

  const connection = createConnection(link.transport, {
    onNotification: (method, params) => {
      if (method !== "platform/browser/event") return;
      if (typeof params !== "object" || params === null || Array.isArray(params)) return;
      const record = params as { event?: unknown; payload?: unknown };
      if (typeof record.event !== "string") return;
      for (const entry of [...browserEventListeners]) {
        try {
          entry.listener(record.event, record.payload);
        } catch (error) {
          logger.error("platform browser event listener failed", {
            event: record.event,
            plugin: entry.owner,
            error,
          });
        }
      }
    },
    onRequest: async (method, params) => {
      if (method === "host/activity") {
        if (!isEmptyObject(params)) {
          throw new RpcError(RPC_CODE.invalidParams, "Invalid params", {
            issues: [{ path: "", message: "expected an empty object" }],
          });
        }
        return collectActivity();
      }
      if (method !== "host/shutdown") {
        throw new RpcError(RPC_CODE.methodNotFound, `Method not found: ${method}`);
      }
      if (!isEmptyObject(params)) {
        throw new RpcError(RPC_CODE.invalidParams, "Invalid params", {
          issues: [{ path: "", message: "expected an empty object" }],
        });
      }
      // A repeated request joins the shutdown that is already running.
      shuttingDown = true;
      scheduler.dispose();
      shutdown ??= link.shutdown();
      try {
        await shutdown;
      } catch (error) {
        logger.error("host shutdown failed", { error });
        throw new RpcError(RPC_CODE.application, "Host cleanup reported an error", { code: "host.shutdown_failed" });
      }
      return {};
    },
  });

  void connection.closed.then(() => {
    if (!disposed && !shuttingDown) logger.error("platform connection closed");
  });

  void link.startFailure.then((failure) => {
    if (!disposed) connection.notify("host/startFailed", redactFailure(failure));
  });

  ctx.effect(() => async () => {
    disposed = true;
    scheduler.dispose();
    connection.close();
    await connection.closed;
  });

  const emitActivityChanged = (): void => {
    if (disposed) return;
    const summary = collectActivity();
    const digest = JSON.stringify(summary);
    if (digest === lastActivityDigest) return;
    try {
      connection.notify("host/activityChanged", summary);
      lastActivityDigest = digest;
    } catch {
      // Ignore while platform connection is shutting down.
    }
  };

  new PlatformService(ctx, {
    appVersion: link.appVersion,
    paths: link.paths,
    disablePlugins: link.disablePlugins === true,
    ...(link.safeModeReason !== undefined ? { safeModeReason: link.safeModeReason } : {}),
    supportsBrowser: link.supportsBrowser !== false,
    connection,
    logger,
    browserEventListeners,
    activityProviders,
    collectActivity,
    emitActivityChanged,
    scheduler,
    onPrepareShutdown: () => {
      shuttingDown = true;
      scheduler.dispose();
    },
  });
}

function isEmptyObject(value: unknown): boolean {
  return typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === 0;
}

function redactFailure(failure: StartFailure): StartFailure {
  const out: StartFailure = { ...failure, message: redact(failure.message) };
  if (failure.failed !== undefined) {
    out.failed = failure.failed.map((item) => ({ ...item, message: redact(item.message) }));
  }
  return out;
}
