// Shell process runner and managed background job registry (with auto-backgrounding, UTF-8 StringDecoder,
// delta throttling, foreground+background tracking, bounded job retention, and Win32 Job Object cleanup).

import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { type BackgroundJobId, newId, type SessionId, SokamiError } from "@sokami/contracts";
import { attachProcessTreeGuard, type ProcessTreeGuard, scrubbedChildEnv } from "@sokami/process-tree";
import { ShellOutput } from "./output.ts";
import {
  type BackgroundJobInfo,
  type BackgroundJobStatus,
  type ResolvedShellKind,
  ShellErrorCode,
  ShellLimits,
  type ShellPreference,
} from "./protocol.ts";
import { parseWslCwd, resolveShellInvocation } from "./shell-detect.ts";

/** Milliseconds to let inherited stdio pipes flush after the direct child exits (prevents detached-child hangs). */
const STDIO_EXIT_GRACE_MS = 100;
/** After this deadline the caller gets an unconfirmed stop, never a fabricated exit. */
const ABORT_EXIT_WAIT_MS = 2000;
/** Delta batching interval for live stdout/stderr streaming so high-throughput commands never flood RPC. */
const DELTA_THROTTLE_MS = 50;
/** Throttle interval for pushing background job `shell/jobUpdated` live output tail notifications. */
const BG_UPDATE_THROTTLE_MS = 250;
/** Maximum completed background jobs kept in memory before evicting oldest finished entries. */
const MAX_FINISHED_JOBS = 50;

export interface ShellRunRequest {
  sessionId: SessionId;
  /** Optional tool `callId` used to support manual foreground promote/kill controls from the UI. */
  callId?: string;
  command: string;
  cwd: string;
  /** Session workspace root used for OS sandbox write-allowlist scoping (defaults to `cwd` when omitted). */
  workspaceRoot?: string;
  preference: ShellPreference;
  /** Whether PowerShell loads `$PROFILE` (`false` by default = `-NoProfile`). */
  loadProfile?: boolean;
  /** Foreground wait before auto-promoting to a background job (`0` = start directly in background). */
  autoBackgroundMs: number;
  signal: AbortSignal;
  onDelta(delta: { stream?: "stdout" | "stderr" | "info"; text: string }): void;
}

export type ShellRunOutcome =
  | {
      kind: "exited";
      exitCode: number | null;
      exitSignal?: string;
      output: string;
      shell: ResolvedShellKind;
      durationMs: number;
    }
  | {
      kind: "aborted";
      output: string;
      shell: ResolvedShellKind;
      durationMs: number;
    }
  | {
      kind: "backgrounded";
      job: BackgroundJobInfo;
      outputSoFar: string;
      durationMs: number;
    };

interface ManagedJob {
  id: BackgroundJobId;
  sessionId: SessionId;
  command: string;
  cwd: string;
  shell: ResolvedShellKind;
  status: BackgroundJobStatus;
  exitCode: number | null;
  exitSignal: string | null;
  startedAt: number;
  endedAt: number | null;
  child: ChildProcess;
  guard: ProcessTreeGuard;
  buffer: ShellOutput;
  done: Promise<void>;
  /** Prevents double `shell/jobUpdated` notification when `kill()` races with `close`. */
  notifiedTerminal: boolean;
  /** Marks that a user/tool kill was initiated while waiting briefly for stdio drain. */
  killRequested: boolean;
  bgUpdateTimer?: NodeJS.Timeout | undefined;
}

interface ForegroundControl {
  promote(): BackgroundJobInfo | undefined;
  kill(): Promise<boolean>;
}

export interface ShellJobManager {
  run(request: ShellRunRequest): Promise<ShellRunOutcome>;
  get(jobId: BackgroundJobId): BackgroundJobInfo | undefined;
  readOutput(jobId: BackgroundJobId): { info: BackgroundJobInfo; output: string } | undefined;
  wait(
    jobId: BackgroundJobId,
    timeoutMs: number,
    signal: AbortSignal,
    steerSignal?: AbortSignal,
  ): Promise<BackgroundJobInfo | undefined>;
  list(sessionId?: SessionId): BackgroundJobInfo[];
  kill(jobId: BackgroundJobId): Promise<boolean>;
  dismiss(jobId: BackgroundJobId): boolean;
  promoteCall(callId: string, sessionId?: SessionId): BackgroundJobInfo | undefined;
  killCall(callId: string, sessionId?: SessionId): Promise<boolean>;
  killSession(sessionId: SessionId): Promise<number>;
  killAll(): Promise<void>;
  active(): BackgroundJobInfo[];
}

export interface ShellSandboxPreparer {
  getMode?(): string;
  getOrCreateSessionTempDir?(sessionId: SessionId, workspaceRoot?: string): string;
  getOrCreateShellWrapperDir?(): string;
  prepareShellExecution(input: {
    readonly sessionId: SessionId;
    readonly workspaceRoot: string;
    readonly executable: string;
    readonly args: readonly string[];
    readonly readOnlyDirs?: readonly string[];
  }): Promise<{
    readonly executable: string;
    readonly args: string[];
    readonly extraEnv: Record<string, string>;
    readonly cleanup?: () => void;
  }>;
}

export interface ShellJobManagerOptions {
  now?: () => number;
  onJobUpdated?: (job: BackgroundJobInfo) => void;
  onJobRemoved?: (jobId: BackgroundJobId) => void;
  getSandbox?: () => ShellSandboxPreparer | undefined;
  getWrapperDir?: () => string | undefined;
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

function pathsOverlap(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let resolved: string;
    try {
      resolved = realpathSync.native(p);
    } catch {
      resolved = resolve(p);
    }
    const clean = resolved.replace(/[\\/]+$/u, "");
    return process.platform === "win32" ? clean.toLowerCase() : clean;
  };
  const na = norm(a);
  const nb = norm(b);
  const sep = process.platform === "win32" ? "\\" : "/";
  return na === nb || na.startsWith(`${nb}${sep}`) || nb.startsWith(`${na}${sep}`);
}

function foregroundText(buffer: ShellOutput): string {
  const text = buffer.read();
  return buffer.retainedBytes < buffer.totalBytes
    ? `[Showing ${buffer.retainedBytes} of ${buffer.totalBytes} UTF-8 bytes (head + tail preserved)]\n${text}`
    : text;
}

function toJobInfo(job: ManagedJob): BackgroundJobInfo {
  return {
    id: job.id,
    sessionId: job.sessionId,
    command: job.command,
    cwd: job.cwd,
    shell: job.shell,
    status: job.status,
    exitCode: job.exitCode,
    exitSignal: job.exitSignal,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    outputTail: job.buffer.readTail(4096),
    outputBytes: job.buffer.totalBytes,
    retainedBytes: job.buffer.retainedBytes,
  };
}

/** Creates the shell runner + background job manager. */
export function createShellJobManager(options: ShellJobManagerOptions = {}): ShellJobManager {
  const now = options.now ?? Date.now;
  const onJobUpdated = options.onJobUpdated ?? (() => {});
  const onJobRemoved = options.onJobRemoved ?? (() => {});
  const jobs = new Map<BackgroundJobId, ManagedJob>();
  const foregroundControls = new Map<string, ForegroundControl>();
  /** Tracks ALL active runs (foreground + background) so `killSession` & `killAll` never leak foreground children! */
  const activeRuns = new Set<ManagedJob>();

  const preparations = new Set<{ sessionId: SessionId; cancelled: boolean; done: Promise<void> }>();
  let disposed = false;

  function requestStop(job: ManagedJob): void {
    if (job.status !== "running" || job.killRequested || job.child.exitCode !== null || job.child.signalCode !== null)
      return;
    job.killRequested = true;
    try {
      job.guard.terminate();
    } catch (error) {
      job.killRequested = false;
      throw error;
    }
  }

  async function waitForStop(done: Promise<void>, sessionId: SessionId, jobId?: BackgroundJobId) {
    let timer: NodeJS.Timeout | undefined;
    try {
      await Promise.race([
        done,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new SokamiError(ShellErrorCode.stopUnconfirmed, "Shell process exit has not been confirmed", {
                  details: { sessionId, ...(jobId ? { jobId } : {}) },
                }),
              ),
            ABORT_EXIT_WAIT_MS,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
  }
  async function confirmStop(job: ManagedJob): Promise<boolean> {
    if (job.status !== "running") return false;
    requestStop(job);
    await waitForStop(job.done, job.sessionId, job.id);
    return job.killRequested;
  }

  async function stopOwned(sessionId?: SessionId) {
    const owned = (run: { sessionId: SessionId }) => sessionId === undefined || run.sessionId === sessionId;
    const starting = [...preparations].filter(owned);
    for (const pending of starting) pending.cancelled = true;
    const targets = [...activeRuns].filter(owned);
    const background = [...jobs.values()].filter(owned);
    const results = await Promise.allSettled([
      ...targets.map(confirmStop),
      ...starting.map((p) => waitForStop(p.done, p.sessionId)),
    ]);
    for (const job of background) {
      if (job.status === "running" || !jobs.has(job.id)) continue;
      jobs.delete(job.id);
      onJobRemoved(job.id);
    }
    const failed = results.filter((r) => r.status === "rejected");
    if (failed.length)
      throw new AggregateError(
        failed.map((r) => r.reason),
        "Not all shell exits were confirmed",
      );
    return results.filter((r) => r.status === "fulfilled" && r.value).length;
  }

  function emitUpdate(job: ManagedJob): void {
    onJobUpdated(toJobInfo(job));
  }

  function scheduleBgUpdate(job: ManagedJob): void {
    if (job.notifiedTerminal || job.bgUpdateTimer !== undefined) return;
    job.bgUpdateTimer = setTimeout(() => {
      job.bgUpdateTimer = undefined;
      if (!job.notifiedTerminal && jobs.has(job.id)) {
        emitUpdate(job);
      }
    }, BG_UPDATE_THROTTLE_MS);
    job.bgUpdateTimer.unref?.();
  }

  function pruneFinishedJobs(): void {
    const finished: ManagedJob[] = [];
    for (const job of jobs.values()) {
      if (job.status !== "running") finished.push(job);
    }
    if (finished.length <= MAX_FINISHED_JOBS) return;
    finished.sort((a, b) => (a.endedAt ?? a.startedAt) - (b.endedAt ?? b.startedAt));
    const excess = finished.length - MAX_FINISHED_JOBS;
    for (let i = 0; i < excess; i++) {
      const victim = finished[i];
      if (victim !== undefined) {
        jobs.delete(victim.id);
        onJobRemoved(victim.id);
      }
    }
  }

  const fgKey = (sessionId: SessionId, callId: string): string => `${sessionId}\0${callId}`;
  const lookupForeground = (callId: string, sessionId?: SessionId): ForegroundControl | undefined => {
    if (sessionId !== undefined) return foregroundControls.get(fgKey(sessionId, callId));
    const suffix = `\0${callId}`;
    let found: ForegroundControl | undefined;
    for (const [k, ctrl] of foregroundControls) {
      if (k.endsWith(suffix)) {
        if (found !== undefined) return undefined;
        found = ctrl;
      }
    }
    return found;
  };

  return {
    async run(request) {
      if (disposed) throw new Error("Shell manager has shut down");
      const startedAt = now();
      const sandbox = options.getSandbox?.();
      const effectiveWorkspaceRoot = request.workspaceRoot ?? request.cwd;
      const isWslCwd = process.platform === "win32" && parseWslCwd(request.cwd) !== null;
      let sandboxTempDir: string | undefined;
      if (sandbox?.getOrCreateSessionTempDir !== undefined && !isWslCwd) {
        try {
          sandboxTempDir = sandbox.getOrCreateSessionTempDir(request.sessionId, effectiveWorkspaceRoot);
        } catch {
          // Fall back to default tmpdir if session temp dir overlaps workspaceRoot.
        }
      }
      // Store PowerShell `-File` wrapper scripts in a dedicated host-only-writable directory (`<runtime>/shell-wrappers`),
      // NEVER inside the sandbox-writable `sandboxTempDir` (prevents sandboxed child tampering/hijacking of wrapper scripts).
      let wrapperDir: string | undefined;
      if (!isWslCwd) {
        const candidates = [
          sandbox?.getOrCreateShellWrapperDir?.(),
          options.getWrapperDir?.(),
          join(tmpdir(), "sokami-shell-wrappers"),
        ];
        for (const candidate of candidates) {
          if (candidate === undefined || candidate === "") continue;
          if (pathsOverlap(candidate, effectiveWorkspaceRoot)) continue;
          if (sandboxTempDir !== undefined && pathsOverlap(candidate, sandboxTempDir)) continue;
          try {
            mkdirSync(candidate, { recursive: true });
            wrapperDir = candidate;
            break;
          } catch {
            // Try next candidate.
          }
        }
      }
      const invocation = resolveShellInvocation(request.preference, request.command, process.platform, {
        loadProfile: request.loadProfile === true,
        cwd: request.cwd,
        ...(wrapperDir !== undefined ? { tempDir: wrapperDir } : {}),
      });
      if (request.signal.aborted) {
        invocation.cleanup?.();
        return { kind: "aborted", output: "", shell: invocation.kind, durationMs: 0 };
      }

      let spawnExecutable = invocation.executable;
      let spawnArgs = invocation.args;
      let sandboxCleanup: (() => void) | undefined;
      // Non-interactive hygiene env defaults (F-P1-36): suppress ANSI color noise, pagers, and PowerShell telemetry.
      const mergedExtraEnv: Record<string, string> = {
        NO_COLOR: "1",
        PAGER: "cat",
        GIT_PAGER: "cat",
        POWERSHELL_TELEMETRY_OPTOUT: "1",
      };
      if (invocation.env !== undefined) {
        for (const [k, v] of Object.entries(invocation.env)) {
          if (v !== undefined) mergedExtraEnv[k] = v;
        }
      }
      const sandboxMode = sandbox?.getMode?.();
      const sandboxActive = sandbox !== undefined && sandboxMode !== "off";
      if (sandboxActive && invocation.kind === "wsl") {
        invocation.cleanup?.();
        return {
          kind: "exited",
          exitCode: 126,
          output: `Sandbox mode "${sandboxMode ?? "active"}" refuses unsandboxed WSL2 shell execution. Set sandbox.mode to "off" explicitly if WSL2 execution is intended.`,
          shell: invocation.kind,
          durationMs: now() - startedAt,
        };
      }
      const preparedExit = Promise.withResolvers<void>();
      const pending = { sessionId: request.sessionId, cancelled: false, done: preparedExit.promise };
      if (sandbox !== undefined) {
        preparations.add(pending);
        try {
          const prepared = await sandbox.prepareShellExecution({
            sessionId: request.sessionId,
            workspaceRoot: effectiveWorkspaceRoot,
            executable: spawnExecutable,
            args: spawnArgs,
            ...(wrapperDir !== undefined && (invocation.kind === "powershell" || invocation.kind === "pwsh")
              ? { readOnlyDirs: [wrapperDir] }
              : {}),
          });
          spawnExecutable = prepared.executable;
          spawnArgs = prepared.args;
          sandboxCleanup = prepared.cleanup;
          Object.assign(mergedExtraEnv, prepared.extraEnv);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          options.warn?.("sandbox preparation failed; blocking shell execution (fail-closed)", {
            error: msg,
          });
          invocation.cleanup?.();
          return {
            kind: "exited",
            exitCode: 126,
            output: `Sandbox blocked shell execution: ${msg}`,
            shell: invocation.kind,
            durationMs: now() - startedAt,
          };
        } finally {
          preparations.delete(pending);
          preparedExit.resolve();
        }
      }
      if (request.signal.aborted || pending.cancelled || disposed) {
        invocation.cleanup?.();
        sandboxCleanup?.();
        return { kind: "aborted", output: "", shell: invocation.kind, durationMs: now() - startedAt };
      }

      const childEnv = scrubbedChildEnv(Object.keys(mergedExtraEnv).length > 0 ? mergedExtraEnv : undefined);
      let childExited = false;
      const isWslTarget = invocation.kind === "wsl" && isWslCwd;
      const spawnCwd = isWslTarget ? undefined : request.cwd;
      const child = spawn(spawnExecutable, spawnArgs, {
        ...(spawnCwd !== undefined ? { cwd: spawnCwd } : {}),
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      child.once("exit", () => {
        childExited = true;
      });

      const guard = attachProcessTreeGuard(child.pid, {
        isExited: () => childExited,
        ...(options.warn === undefined ? {} : { warn: options.warn }),
      });

      const jobId = newId("job", startedAt);
      let resolveDone!: () => void;
      const done = new Promise<void>((resolve) => {
        resolveDone = resolve;
      });

      const job: ManagedJob = {
        id: jobId,
        sessionId: request.sessionId,
        command: request.command,
        cwd: request.cwd,
        shell: invocation.kind,
        status: "running",
        exitCode: null,
        exitSignal: null,
        startedAt,
        endedAt: null,
        child,
        guard,
        buffer: new ShellOutput(ShellLimits.maxJobBufferBytes),
        done,
        notifiedTerminal: false,
        killRequested: false,
      };
      activeRuns.add(job);

      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let foreground = true;
      let settled = false;
      let exitGraceTimer: NodeJS.Timeout | undefined;
      let deltaTimer: NodeJS.Timeout | undefined;
      let pendingDeltaStream: "stdout" | "stderr" | undefined;
      let pendingDeltaText = "";

      const flushDelta = (): void => {
        clearTimeout(deltaTimer);
        deltaTimer = undefined;
        if (pendingDeltaText === "" || pendingDeltaStream === undefined) return;
        const stream = pendingDeltaStream;
        const text = pendingDeltaText;
        pendingDeltaText = "";
        pendingDeltaStream = undefined;
        if (foreground) {
          request.onDelta({ stream, text });
        }
      };

      const pushText = (stream: "stdout" | "stderr", text: string): void => {
        if (text === "") return;
        job.buffer.append(text);
        if (!foreground) {
          scheduleBgUpdate(job);
          return;
        }
        if (pendingDeltaStream !== undefined && pendingDeltaStream !== stream) {
          flushDelta();
        }
        pendingDeltaStream = stream;
        pendingDeltaText += text;
        if (deltaTimer === undefined) {
          deltaTimer = setTimeout(flushDelta, DELTA_THROTTLE_MS);
        }
      };

      const onData = (stream: "stdout" | "stderr", chunk: Buffer): void => {
        if (settled) return;
        const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
        pushText(stream, decoder.write(chunk));
      };

      child.stdout?.on("data", (chunk: Buffer) => onData("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => onData("stderr", chunk));

      const finalizeProcess = (code: number | null, signal: NodeJS.Signals | null): void => {
        if (settled) return;
        settled = true;
        clearTimeout(exitGraceTimer);
        clearTimeout(job.bgUpdateTimer);
        job.bgUpdateTimer = undefined;
        pushText("stdout", stdoutDecoder.end());
        pushText("stderr", stderrDecoder.end());
        flushDelta();
        activeRuns.delete(job);
        invocation.cleanup?.();
        sandboxCleanup?.();
        job.status = job.killRequested ? "killed" : "exited";
        job.exitCode = code;
        job.exitSignal = signal;
        job.endedAt = now();
        guard.close();
        if (!foreground && jobs.has(job.id)) {
          // Only a real exit (or a spawn failure) may publish a terminal snapshot.
          job.notifiedTerminal = true;
          emitUpdate(job);
          pruneFinishedJobs();
        }
        resolveDone();
      };

      child.once("exit", (code, signal) => {
        exitGraceTimer = setTimeout(() => finalizeProcess(code, signal), STDIO_EXIT_GRACE_MS);
      });
      child.once("close", finalizeProcess);
      child.on("error", (error) => {
        if (child.pid !== undefined) {
          options.warn?.("Shell process error while waiting for exit", { jobId, error: error.message });
          return;
        }
        childExited = true;
        const msg = `\n[spawn error: ${error.message}]\n`;
        job.buffer.append(msg);
        finalizeProcess(-1, null);
      });

      return new Promise<ShellRunOutcome>((resolve) => {
        let fgResolved = false;
        let bgTimer: NodeJS.Timeout | undefined;
        let abortGraceTimer: NodeJS.Timeout | undefined;

        const controlKey = request.callId !== undefined ? fgKey(request.sessionId, request.callId) : undefined;
        const finishForeground = (outcome: ShellRunOutcome): void => {
          if (fgResolved) return;
          fgResolved = true;
          clearTimeout(bgTimer);
          clearTimeout(abortGraceTimer);
          if (controlKey !== undefined) {
            foregroundControls.delete(controlKey);
          }
          flushDelta();
          request.signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };

        const onAbort = (): void => {
          if (!foreground || fgResolved) return;
          clearTimeout(bgTimer);
          try {
            requestStop(job);
          } catch (error) {
            options.warn?.("Could not request shell termination", { jobId, error: String(error) });
          }
          // Bounded exit fallback (F-P1-35): if an unkillable child or inherited stdio pipe delays `close`
          // past `ABORT_EXIT_WAIT_MS`, destroy stdio streams and settle the foreground promise so Stop never hangs.
          clearTimeout(abortGraceTimer);
          abortGraceTimer = setTimeout(() => {
            if (fgResolved) return;
            try {
              job.guard.terminate();
            } catch {
              // Best-effort re-terminate.
            }
            try {
              child.stdout?.destroy();
              child.stderr?.destroy();
            } catch {
              // Ignore stream teardown errors.
            }
            options.warn?.("Foreground shell did not exit within abort grace timeout; forcing abort settlement", {
              jobId,
              timeoutMs: ABORT_EXIT_WAIT_MS,
            });
            finalizeProcess(child.exitCode, child.signalCode);
            finishForeground({
              kind: "aborted",
              output: foregroundText(job.buffer),
              shell: job.shell,
              durationMs: now() - startedAt,
            });
          }, ABORT_EXIT_WAIT_MS);
          abortGraceTimer.unref?.();
        };

        const promoteToBackground = (): BackgroundJobInfo | undefined => {
          if (fgResolved || settled || job.killRequested) return undefined;
          flushDelta();
          foreground = false;
          jobs.set(job.id, job);
          const info = toJobInfo(job);
          emitUpdate(job);
          finishForeground({
            kind: "backgrounded",
            job: info,
            outputSoFar: job.buffer.read(),
            durationMs: now() - startedAt,
          });
          return info;
        };

        if (controlKey !== undefined) {
          foregroundControls.set(controlKey, {
            promote: () => promoteToBackground(),
            kill: async () => (!foreground || fgResolved || settled ? false : confirmStop(job)),
          });
        }

        request.signal.addEventListener("abort", onAbort, { once: true });

        if (request.autoBackgroundMs <= 0) {
          promoteToBackground();
          return;
        }

        bgTimer = setTimeout(promoteToBackground, request.autoBackgroundMs);

        void done.then(() => {
          if (fgResolved) return;
          if (job.killRequested) {
            finishForeground({
              kind: "aborted",
              output: foregroundText(job.buffer),
              shell: job.shell,
              durationMs: now() - startedAt,
            });
            return;
          }
          finishForeground({
            kind: "exited",
            exitCode: job.exitCode,
            ...(job.exitSignal !== null ? { exitSignal: job.exitSignal } : {}),
            output: foregroundText(job.buffer),
            shell: job.shell,
            durationMs: now() - startedAt,
          });
        });
      });
    },

    get(jobId) {
      const job = jobs.get(jobId);
      return job === undefined ? undefined : toJobInfo(job);
    },

    readOutput(jobId) {
      const job = jobs.get(jobId);
      if (job === undefined) return undefined;
      return { info: toJobInfo(job), output: job.buffer.read() };
    },

    async wait(jobId, timeoutMs, signal, steerSignal) {
      const job = jobs.get(jobId);
      if (job === undefined) return undefined;
      if (job.status !== "running" || signal.aborted || steerSignal?.aborted === true) return toJobInfo(job);
      await new Promise<void>((resolve) => {
        let settled = false;
        const finish = (): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal.removeEventListener("abort", finish);
          steerSignal?.removeEventListener("abort", finish);
          resolve();
        };
        const timer = setTimeout(finish, Math.max(0, timeoutMs));
        signal.addEventListener("abort", finish, { once: true });
        steerSignal?.addEventListener("abort", finish, { once: true });
        if (signal.aborted || steerSignal?.aborted === true) {
          finish();
          return;
        }
        void job.done.then(finish);
      });
      return toJobInfo(job);
    },

    list(sessionId) {
      const result: BackgroundJobInfo[] = [];
      for (const job of jobs.values()) {
        if (sessionId === undefined || job.sessionId === sessionId) {
          result.push(toJobInfo(job));
        }
      }
      return result;
    },

    async kill(jobId) {
      const job = jobs.get(jobId);
      return job ? confirmStop(job) : false;
    },

    active() {
      return [...activeRuns].map(toJobInfo);
    },

    dismiss(jobId) {
      const job = jobs.get(jobId);
      if (job === undefined || job.status === "running") return false;
      clearTimeout(job.bgUpdateTimer);
      jobs.delete(jobId);
      onJobRemoved(jobId);
      return true;
    },

    promoteCall(callId, sessionId) {
      return lookupForeground(callId, sessionId)?.promote();
    },

    async killCall(callId, sessionId) {
      return lookupForeground(callId, sessionId)?.kill() ?? false;
    },
    killSession(sessionId) {
      return stopOwned(sessionId);
    },
    async killAll() {
      disposed = true;
      await stopOwned();
    },
  };
}
