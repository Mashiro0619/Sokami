// Starts, supervises and ends the Host process, and hands out the ports of the GUI connections.

import type { ClientMessage, StartMessage } from "@sokami/app-host/messages";
import type { HostActivitySummary, StartFailure } from "@sokami/host-platform/protocol";
import { type PortLike, portTransport } from "@sokami/rpc/node";
import type { HostStatus } from "../shared/ipc.ts";
import type { MainLog } from "./log.ts";
import { type CredentialCrypto, createPlatformEnd, type PlatformEnd, type PlatformEndOptions } from "./platform.ts";

/** How long the main process waits for the answer to `host/shutdown` before it ends the process. */
export const HOST_SHUTDOWN_TIMEOUT_MS = 10_000;

/** How long `stop()` waits for the `exit` event after `child.kill()` before force-killing. */
export const HOST_KILL_WAIT_TIMEOUT_MS = 3_000;

/** How long `stop()` waits for the PID to vanish after `forceKillPid` completes before failing stop (F-P1-78). */
export const HOST_FORCE_KILL_WAIT_TIMEOUT_MS = 3_000;

function defaultIsPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

const STDERR_LIMIT = 8192;

/** The part of Electron's `UtilityProcess` the supervisor uses. */
export interface HostChild<P> {
  readonly pid: number | undefined;
  readonly stderr: { on(event: "data", listener: (chunk: Uint8Array) => void): unknown } | null;
  postMessage(message: StartMessage | ClientMessage, transfer: P[]): void;
  kill(): boolean;
  on(event: "spawn", listener: () => void): unknown;
  on(event: "exit", listener: (code: number) => void): unknown;
}

export interface HostSupervisorOptions<P extends PortLike> {
  /** Forks the Host entry. May throw, for example when the built file is missing. */
  fork(): HostChild<P>;
  /** Creates a `MessageChannelMain`. */
  createChannel(): { port1: P; port2: P };
  /** The `start` message without its type; the patch is the one read at application start. */
  start: Omit<StartMessage, "type">;
  /** Set when the user patch could not be read: the Host is never started in this run. */
  patchFailure?: StartFailure;
  log: MainLog;
  /** Electron's `safeStorage`, for the credential requests of the platform connection. */
  crypto: CredentialCrypto;
  compilePlugin?: NonNullable<PlatformEndOptions["compilePlugin"]>;
  /** Optional isolated built-in browser handler forwarded to the Host's platform connection. */
  onBrowserCall?(action: string, params: Record<string, unknown>, signal?: AbortSignal): Promise<unknown>;
  /** Optional self-identity provider returning Sokami's PIDs & native window handles. */
  onSelfIdentity?(): { readonly pids: readonly number[]; readonly hwnds: readonly string[] };
  /** Called for every change of the status, in order. */
  onStatus(status: HostStatus): void;
  /** Called when a Host instance emits `host/bootStable`. */
  onBootStable?(): void;
  /** Called when a Host instance emits `host/activityChanged` (reset to empty on Host exit). */
  onActivityChanged?(summary: HostActivitySummary): void;
  /** Optional OS-level process-tree force kill invoked if `child.kill()` fails to exit within `killTimeoutMs`. */
  forceKillPid?(pid: number): Promise<void> | void;
  /** Optional probe checking whether `pid` is still alive after `forceKillPid` (defaults to `process.kill(pid, 0)`). */
  isPidAlive?(pid: number): boolean;
  /** Optional override for post-kill exit wait timeout (defaults to `HOST_KILL_WAIT_TIMEOUT_MS`). */
  killTimeoutMs?: number;
  /** Optional override for post-force-kill PID disappearance wait timeout (defaults to `HOST_FORCE_KILL_WAIT_TIMEOUT_MS`). */
  forceKillWaitMs?: number;
}

export interface ForceRestartOptions {
  /** Override `disablePlugins` for the newly launched Host (`safeModeReason: "manual"` when true). */
  readonly disablePlugins?: boolean;
}

/** The supervisor of the one Host process. */
export interface HostSupervisor<P> {
  status(): HostStatus;
  /** Starts the Host for the first time. Never throws: a failed fork shows up as `exited`. */
  start(): void;
  /** Starts a new Host when the previous one has exited; otherwise does nothing. Rejects when the fork throws. */
  restart(): Promise<void>;
  /**
   * Ends the Host if it is still there, on the usual shutdown path, then starts a new one. For a Host that runs
   * but does not answer: `restart()` cannot help there. Rejects when the fork throws.
   */
  forceRestart(options?: ForceRestartOptions): Promise<void>;
  /** Hands a new GUI connection to the Host and its other port to `deliver`. Does nothing unless the Host is running. */
  connect(deliver: (port: P) => void): void;
  /** Forwards a `platform/browser/event` notification to the currently active Host instance, if any. */
  notifyBrowserEvent(event: string, payload: unknown): void;
  /** Stops the running Host cleanly without preventing a subsequent `restart()`. */
  stop(): Promise<void>;
  /** Ends the Host for good; settles once the process has exited. After this, restart and connect do nothing. */
  quit(): Promise<void>;
}

interface Running<P> {
  readonly child: HostChild<P>;
  readonly platform: PlatformEnd;
  readonly exited: Promise<void>;
  /** Whether the main process is the one ending it. */
  expected: boolean;
  failure: StartFailure | undefined;
  stopping: Promise<void> | undefined;
}

/** Creates the supervisor. Nothing is started until `start()`. */
export function createHostSupervisor<P extends PortLike>(options: HostSupervisorOptions<P>): HostSupervisor<P> {
  const { log } = options;
  let status: HostStatus = { state: "exited", code: null };
  let current: Running<P> | undefined;
  let quitting = false;
  let forcing: Promise<void> | undefined;

  let startConfig: Omit<StartMessage, "type"> = options.start;

  function setStatus(next: HostStatus): void {
    status = next;
    options.onStatus(next);
  }

  function launch(): void {
    const child = options.fork();
    const { port1, port2 } = options.createChannel();
    const exit = Promise.withResolvers<void>();
    const running: Running<P> = {
      child,
      platform: createPlatformEnd(portTransport(port2), {
        log,
        crypto: options.crypto,
        ...(options.compilePlugin ? { compilePlugin: options.compilePlugin } : {}),
        ...(options.onBrowserCall !== undefined ? { onBrowserCall: options.onBrowserCall } : {}),
        ...(options.onSelfIdentity !== undefined ? { onSelfIdentity: options.onSelfIdentity } : {}),
        onStartFailed(failure) {
          if (failure !== undefined) log.error("host", "host start failed", { ...failure });
          running.failure = failure;
          void stop(running);
        },
        onBootStable() {
          if (current === running) options.onBootStable?.();
        },
        onActivityChanged(summary) {
          if (current === running) options.onActivityChanged?.(summary);
        },
      }),
      exited: exit.promise,
      expected: false,
      failure: undefined,
      stopping: undefined,
    };
    current = running;

    child.on("spawn", () => {
      if (current !== running || status.state !== "starting") return;
      log.info("host", "host running", { pid: child.pid ?? null });
      setStatus({ state: "running" });
    });
    child.stderr?.on("data", (chunk) => {
      const text = Buffer.from(chunk).toString("utf8");
      log.warn("host", "host stderr", { text: text.length > STDERR_LIMIT ? text.slice(0, STDERR_LIMIT) : text });
    });
    child.on("exit", (code) => {
      running.platform.close();
      const fields = { code, expected: running.expected };
      if (running.expected) log.info("host", "host exited", fields);
      else log.error("host", "host exited", fields);
      if (current === running) {
        current = undefined;
        setStatus(
          running.failure === undefined
            ? { state: "exited", code }
            : { state: "exited", code, failure: running.failure },
        );
      }
      exit.resolve();
    });

    // Sent right after fork, without waiting for spawn: the message is queued until the child is up.
    child.postMessage({ type: "start", ...startConfig }, [port1]);
    log.info("host", "host starting");
    setStatus({ state: "starting" });
  }

  /** The one way a Host is ended: ask it to shut down, wait with a limit, then end the process. */
  function stop(running: Running<P>): Promise<void> {
    running.stopping ??= (async () => {
      running.expected = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<"timeout">((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout("timeout"), HOST_SHUTDOWN_TIMEOUT_MS);
      });
      const outcome = await Promise.race([running.platform.requestShutdown(), running.exited, timedOut]);
      clearTimeout(timer);
      if (outcome === "timeout") log.warn("host", "host shutdown timed out", { timeoutMs: HOST_SHUTDOWN_TIMEOUT_MS });
      // The Host never exits by itself after answering; a process that is already gone ignores the kill.
      running.child.kill();
      const killWaitMs = options.killTimeoutMs ?? HOST_KILL_WAIT_TIMEOUT_MS;
      let killTimer: ReturnType<typeof setTimeout> | undefined;
      const killOutcome = await Promise.race([
        running.exited.then(() => "exited" as const),
        new Promise<"timeout">((resolveKillTimeout) => {
          killTimer = setTimeout(() => resolveKillTimeout("timeout"), killWaitMs);
        }),
      ]);
      clearTimeout(killTimer);
      if (killOutcome === "timeout") {
        const pid = running.child.pid;
        log.warn("host", "host did not exit after kill; forcing teardown", {
          pid: pid ?? null,
          timeoutMs: killWaitMs,
        });
        if (pid !== undefined && options.forceKillPid !== undefined) {
          try {
            await options.forceKillPid(pid);
          } catch (error) {
            log.warn("host", "forceKillPid failed", { pid, error });
          }
        }
        const isAlive = options.isPidAlive ?? defaultIsPidAlive;
        const forceWaitMs = options.forceKillWaitMs ?? HOST_FORCE_KILL_WAIT_TIMEOUT_MS;
        let exitedConfirmed = false;
        const onExited = running.exited.then(() => {
          exitedConfirmed = true;
        });
        const deadline = Date.now() + forceWaitMs;
        while (!exitedConfirmed) {
          if (pid === undefined || !isAlive(pid)) {
            exitedConfirmed = true;
            break;
          }
          const remaining = deadline - Date.now();
          if (remaining <= 0) break;
          let pollTimer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            onExited,
            new Promise<void>((resolvePoll) => {
              pollTimer = setTimeout(resolvePoll, Math.min(50, remaining));
            }),
          ]);
          clearTimeout(pollTimer);
        }
        if (!exitedConfirmed) {
          log.error("host", "host process still alive after forced termination", {
            pid: pid ?? null,
            forceWaitMs,
          });
          running.stopping = undefined;
          throw new Error(`Host process (PID ${pid ?? "unknown"}) did not exit after forced termination`);
        }
        running.platform.close();
        if (current === running) {
          current = undefined;
          setStatus(
            running.failure === undefined
              ? { state: "exited", code: null }
              : { state: "exited", code: null, failure: running.failure },
          );
        }
      }
    })();
    return running.stopping;
  }

  return {
    status: () => status,
    start() {
      if (options.patchFailure !== undefined) {
        status = { state: "exited", code: null, failure: options.patchFailure };
        return;
      }
      try {
        launch();
      } catch (error) {
        log.error("host", "host fork failed", { error });
        status = { state: "exited", code: null };
      }
    },
    async restart() {
      if (quitting || options.patchFailure !== undefined || status.state !== "exited") return;
      try {
        launch();
      } catch (error) {
        log.error("host", "host fork failed", { error });
        throw error;
      }
    },
    forceRestart(restartOptions) {
      if (quitting || options.patchFailure !== undefined) return Promise.resolve();
      if (restartOptions?.disablePlugins !== undefined) {
        const { disablePlugins: _prevFlag, safeModeReason: _prevReason, ...rest } = startConfig;
        startConfig = restartOptions.disablePlugins
          ? { ...rest, disablePlugins: true, safeModeReason: "manual" }
          : rest;
      }
      // Calls that arrive while one is under way wait for the same restart.
      forcing ??= (async () => {
        try {
          if (current !== undefined) {
            log.warn("host", "host restart forced", { state: status.state });
            await stop(current);
          }
          if (quitting || status.state !== "exited") return;
          try {
            launch();
          } catch (error) {
            log.error("host", "host fork failed", { error });
            throw error;
          }
        } finally {
          forcing = undefined;
        }
      })();
      return forcing;
    },
    connect(deliver) {
      if (quitting || status.state !== "running" || current === undefined) return;
      const { port1, port2 } = options.createChannel();
      current.child.postMessage({ type: "client" }, [port1]);
      deliver(port2);
    },
    notifyBrowserEvent(event, payload) {
      if (quitting || current === undefined) return;
      current.platform.notifyBrowserEvent(event, payload);
    },
    async stop() {
      if (current !== undefined) await stop(current);
    },
    async quit() {
      quitting = true;
      if (current !== undefined) await stop(current);
    },
  };
}
