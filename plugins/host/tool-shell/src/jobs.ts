// Shell process runner and managed background job registry (with auto-backgrounding, UTF-8 StringDecoder,
// delta throttling, foreground+background tracking, bounded job retention, and Win32 Job Object cleanup).

import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { type BackgroundJobId, newId, type SessionId } from "@sokami/contracts";
import { attachProcessTreeGuard, type ProcessTreeGuard, scrubbedChildEnv } from "@sokami/process-tree";
import {
  type BackgroundJobInfo,
  type BackgroundJobStatus,
  type ResolvedShellKind,
  ShellLimits,
  type ShellPreference,
} from "./protocol.ts";
import { parseWslCwd, resolveShellInvocation } from "./shell-detect.ts";

/** Milliseconds to let inherited stdio pipes flush after the direct child exits (prevents detached-child hangs). */
const STDIO_EXIT_GRACE_MS = 100;
/** Bounded grace period to wait for process termination after an abort before resolving. */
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
  startedAt: number;
  endedAt: number | null;
  child: ChildProcess;
  guard: ProcessTreeGuard;
  buffer: string;
  outputBytes: number;
  done: Promise<void>;
  /** Prevents double `shell/jobUpdated` notification when `kill()` races with `close`. */
  notifiedTerminal: boolean;
  /** Marks that a user/tool kill was initiated while waiting briefly for stdio drain. */
  killRequested: boolean;
  bgUpdateTimer?: NodeJS.Timeout | undefined;
  killGraceTimer?: NodeJS.Timeout | undefined;
}

interface ForegroundControl {
  promote(): BackgroundJobInfo | undefined;
  kill(): boolean;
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
  kill(jobId: BackgroundJobId): boolean;
  dismiss(jobId: BackgroundJobId): boolean;
  promoteCall(callId: string, sessionId?: SessionId): BackgroundJobInfo | undefined;
  killCall(callId: string, sessionId?: SessionId): boolean;
  killSession(sessionId: SessionId): number;
  killAll(): void;
}

export interface ShellSandboxPreparer {
  getMode?(): string;
  getOrCreateSessionTempDir?(sessionId: SessionId, workspaceRoot?: string): string;
  prepareShellExecution(input: {
    readonly sessionId: SessionId;
    readonly workspaceRoot: string;
    readonly executable: string;
    readonly args: readonly string[];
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
  warn?: (message: string, fields: Record<string, unknown>) => void;
}

function appendRollingBuffer(current: string, chunk: string, capChars: number): string {
  const combined = current + chunk;
  if (combined.length <= capChars) return combined;
  return combined.slice(combined.length - capChars);
}

function toJobInfo(job: ManagedJob): BackgroundJobInfo {
  const tailLimit = 4096;
  const outputTail = job.buffer.length > tailLimit ? job.buffer.slice(job.buffer.length - tailLimit) : job.buffer;
  return {
    id: job.id,
    sessionId: job.sessionId,
    command: job.command,
    cwd: job.cwd,
    shell: job.shell,
    status: job.status,
    exitCode: job.exitCode,
    startedAt: job.startedAt,
    endedAt: job.endedAt,
    outputTail,
    outputBytes: job.outputBytes,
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
      const invocation = resolveShellInvocation(request.preference, request.command, process.platform, {
        loadProfile: request.loadProfile === true,
        cwd: request.cwd,
        ...(sandboxTempDir !== undefined ? { tempDir: sandboxTempDir } : {}),
      });
      if (request.signal.aborted) {
        invocation.cleanup?.();
        return { kind: "aborted", output: "", shell: invocation.kind, durationMs: 0 };
      }

      let spawnExecutable = invocation.executable;
      let spawnArgs = invocation.args;
      let sandboxCleanup: (() => void) | undefined;
      const mergedExtraEnv: Record<string, string> = {};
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
      if (sandbox !== undefined) {
        try {
          const prepared = await sandbox.prepareShellExecution({
            sessionId: request.sessionId,
            workspaceRoot: effectiveWorkspaceRoot,
            executable: spawnExecutable,
            args: spawnArgs,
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
        }
      }
      if (request.signal.aborted) {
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
      child.once("error", () => {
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
        startedAt,
        endedAt: null,
        child,
        guard,
        buffer: "",
        outputBytes: 0,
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
        job.buffer = appendRollingBuffer(job.buffer, text, ShellLimits.maxJobBufferBytes);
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
        job.outputBytes += chunk.byteLength;
        const decoder = stream === "stdout" ? stdoutDecoder : stderrDecoder;
        pushText(stream, decoder.write(chunk));
      };

      child.stdout?.on("data", (chunk: Buffer) => onData("stdout", chunk));
      child.stderr?.on("data", (chunk: Buffer) => onData("stderr", chunk));

      const finalizeProcess = (code: number | null, killed: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(exitGraceTimer);
        clearTimeout(job.bgUpdateTimer);
        job.bgUpdateTimer = undefined;
        clearTimeout(job.killGraceTimer);
        job.killGraceTimer = undefined;
        pushText("stdout", stdoutDecoder.end());
        pushText("stderr", stderrDecoder.end());
        flushDelta();
        activeRuns.delete(job);
        invocation.cleanup?.();
        sandboxCleanup?.();
        job.status = killed || job.killRequested ? "killed" : "exited";
        job.exitCode = code;
        job.endedAt = now();
        guard.close();
        if (!foreground && jobs.has(job.id)) {
          // Always emit the final drained snapshot (even if a timeout fallback already notified earlier),
          // but never revive a job already dismissed or cleared via `killSession`.
          job.notifiedTerminal = true;
          emitUpdate(job);
          pruneFinishedJobs();
        }
        resolveDone();
      };

      child.once("exit", (code) => {
        exitGraceTimer = setTimeout(() => finalizeProcess(code, job.status === "killed"), STDIO_EXIT_GRACE_MS);
      });
      child.once("close", (code) => {
        finalizeProcess(code, job.status === "killed");
      });
      child.once("error", (error) => {
        const msg = `\n[spawn error: ${error.message}]\n`;
        job.buffer = appendRollingBuffer(job.buffer, msg, ShellLimits.maxJobBufferBytes);
        finalizeProcess(-1, false);
      });

      return new Promise<ShellRunOutcome>((resolve) => {
        let fgResolved = false;
        let bgTimer: NodeJS.Timeout | undefined;

        const controlKey = request.callId !== undefined ? fgKey(request.sessionId, request.callId) : undefined;
        let abortWaitTimer: NodeJS.Timeout | undefined;
        const finishForeground = (outcome: ShellRunOutcome): void => {
          if (fgResolved) return;
          fgResolved = true;
          clearTimeout(bgTimer);
          clearTimeout(abortWaitTimer);
          abortWaitTimer = undefined;
          if (controlKey !== undefined) {
            foregroundControls.delete(controlKey);
          }
          flushDelta();
          request.signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };

        const onAbort = (): void => {
          if (!foreground || fgResolved || job.killRequested) return;
          clearTimeout(bgTimer);
          if (controlKey !== undefined) {
            foregroundControls.delete(controlKey);
          }
          job.killRequested = true;
          job.status = "killed";
          guard.terminate();
          // Wait briefly for the process tree to finish exiting before reporting aborted (ensures release before report!).
          const timeoutPromise = new Promise<void>((r) => {
            abortWaitTimer = setTimeout(r, ABORT_EXIT_WAIT_MS);
            abortWaitTimer.unref?.();
          });
          void Promise.race([done, timeoutPromise]).then(() => {
            clearTimeout(abortWaitTimer);
            abortWaitTimer = undefined;
            finishForeground({
              kind: "aborted",
              output: job.buffer,
              shell: job.shell,
              durationMs: now() - startedAt,
            });
          });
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
            outputSoFar: job.buffer,
            durationMs: now() - startedAt,
          });
          return info;
        };

        if (controlKey !== undefined) {
          foregroundControls.set(controlKey, {
            promote: () => promoteToBackground(),
            kill: () => {
              if (!foreground || fgResolved || settled || job.killRequested) return false;
              onAbort();
              return true;
            },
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
              output: job.buffer,
              shell: job.shell,
              durationMs: now() - startedAt,
            });
            return;
          }
          finishForeground({
            kind: "exited",
            exitCode: job.exitCode,
            output: job.buffer,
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
      return { info: toJobInfo(job), output: job.buffer };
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

    kill(jobId) {
      const job = jobs.get(jobId);
      if (job === undefined) return false;
      if (job.status !== "running" || job.killRequested) return false;
      job.killRequested = true;
      job.status = "killed";
      job.endedAt = now();
      clearTimeout(job.bgUpdateTimer);
      job.bgUpdateTimer = undefined;
      job.guard.terminate();
      // Wait briefly for `finalizeProcess` to drain trailing stdout/stderr before emitting terminal status;
      // fall back after `ABORT_EXIT_WAIT_MS` if an orphan pipe stalls close.
      job.killGraceTimer = setTimeout(() => {
        job.killGraceTimer = undefined;
        if (!job.notifiedTerminal && jobs.has(job.id)) {
          job.notifiedTerminal = true;
          emitUpdate(job);
          pruneFinishedJobs();
        }
      }, ABORT_EXIT_WAIT_MS);
      job.killGraceTimer.unref?.();
      return true;
    },

    dismiss(jobId) {
      const job = jobs.get(jobId);
      if (job === undefined || job.status === "running") return false;
      clearTimeout(job.bgUpdateTimer);
      clearTimeout(job.killGraceTimer);
      jobs.delete(jobId);
      onJobRemoved(jobId);
      return true;
    },

    promoteCall(callId, sessionId) {
      return lookupForeground(callId, sessionId)?.promote();
    },

    killCall(callId, sessionId) {
      return lookupForeground(callId, sessionId)?.kill() === true;
    },

    killSession(sessionId) {
      let killed = 0;
      const prefix = `${sessionId}\0`;
      for (const key of [...foregroundControls.keys()]) {
        if (key.startsWith(prefix)) foregroundControls.delete(key);
      }
      const terminateJob = (job: ManagedJob): boolean => {
        clearTimeout(job.bgUpdateTimer);
        job.bgUpdateTimer = undefined;
        clearTimeout(job.killGraceTimer);
        job.killGraceTimer = undefined;
        if (job.status !== "running") return false;
        job.killRequested = true;
        job.status = "killed";
        job.endedAt = now();
        job.guard.terminate();
        return true;
      };
      for (const job of [...activeRuns]) {
        if (job.sessionId !== sessionId) continue;
        if (terminateJob(job)) {
          if (jobs.has(job.id) && !job.notifiedTerminal) {
            job.notifiedTerminal = true;
            emitUpdate(job);
          }
          killed += 1;
        }
      }
      for (const job of [...jobs.values()]) {
        if (job.sessionId !== sessionId) continue;
        if (terminateJob(job)) {
          if (!job.notifiedTerminal) {
            job.notifiedTerminal = true;
            emitUpdate(job);
          }
          killed += 1;
        }
        jobs.delete(job.id);
        onJobRemoved(job.id);
      }
      return killed;
    },

    killAll() {
      foregroundControls.clear();
      for (const job of [...activeRuns, ...jobs.values()]) {
        clearTimeout(job.bgUpdateTimer);
        job.bgUpdateTimer = undefined;
        clearTimeout(job.killGraceTimer);
        job.killGraceTimer = undefined;
        if (job.status === "running") {
          job.killRequested = true;
          job.status = "killed";
          job.endedAt = now();
          job.guard.terminate();
        }
      }
      activeRuns.clear();
      jobs.clear();
    },
  };
}
