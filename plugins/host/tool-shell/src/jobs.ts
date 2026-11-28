// Shell process runner and managed background job registry (with auto-backgrounding, UTF-8 StringDecoder,
// delta throttling, foreground+background tracking, bounded job retention, and Win32 Job Object cleanup).

import { type ChildProcess, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { type BackgroundJobId, newId, type SessionId } from "@sokami/contracts";
import { attachProcessTreeGuard, type ProcessTreeGuard } from "@sokami/process-tree";
import {
  type BackgroundJobInfo,
  type BackgroundJobStatus,
  type ResolvedShellKind,
  ShellLimits,
  type ShellPreference,
} from "./protocol.ts";
import { resolveShellInvocation } from "./shell-detect.ts";

/** Milliseconds to let inherited stdio pipes flush after the direct child exits (prevents detached-child hangs). */
const STDIO_EXIT_GRACE_MS = 100;
/** Bounded grace period to wait for process termination after an abort before resolving. */
const ABORT_EXIT_WAIT_MS = 2000;
/** Delta batching interval for live stdout/stderr streaming so high-throughput commands never flood RPC. */
const DELTA_THROTTLE_MS = 50;
/** Maximum completed background jobs kept in memory before evicting oldest finished entries. */
const MAX_FINISHED_JOBS = 50;

export interface ShellRunRequest {
  sessionId: SessionId;
  command: string;
  cwd: string;
  preference: ShellPreference;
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
  killSession(sessionId: SessionId): number;
  killAll(): void;
}

export interface ShellJobManagerOptions {
  now?: () => number;
  onJobUpdated?: (job: BackgroundJobInfo) => void;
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
  const jobs = new Map<BackgroundJobId, ManagedJob>();
  /** Tracks ALL active runs (foreground + background) so `killSession` & `killAll` never leak foreground children! */
  const activeRuns = new Set<ManagedJob>();

  function emitUpdate(job: ManagedJob): void {
    onJobUpdated(toJobInfo(job));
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
      if (victim !== undefined) jobs.delete(victim.id);
    }
  }

  return {
    async run(request) {
      const startedAt = now();
      const invocation = resolveShellInvocation(request.preference, request.command);
      if (request.signal.aborted) {
        invocation.cleanup?.();
        return { kind: "aborted", output: "", shell: invocation.kind, durationMs: 0 };
      }

      const child = spawn(invocation.executable, invocation.args, {
        cwd: request.cwd,
        ...(invocation.env === undefined ? {} : { env: invocation.env }),
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
        detached: process.platform !== "win32",
      });
      const guard = attachProcessTreeGuard(child.pid, options.warn === undefined ? undefined : { warn: options.warn });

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
        if (!foreground) return;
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
        pushText("stdout", stdoutDecoder.end());
        pushText("stderr", stderrDecoder.end());
        flushDelta();
        activeRuns.delete(job);
        invocation.cleanup?.();
        job.status = killed ? "killed" : "exited";
        job.exitCode = code;
        job.endedAt = now();
        guard.close();
        if (!foreground && !job.notifiedTerminal) {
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

        const finishForeground = (outcome: ShellRunOutcome): void => {
          if (fgResolved) return;
          fgResolved = true;
          clearTimeout(bgTimer);
          flushDelta();
          request.signal.removeEventListener("abort", onAbort);
          resolve(outcome);
        };

        const onAbort = (): void => {
          if (!foreground || fgResolved) return;
          clearTimeout(bgTimer);
          job.status = "killed";
          guard.terminate();
          // Wait briefly for the process tree to finish exiting before reporting aborted (ensures release before report!).
          void Promise.race([done, new Promise<void>((r) => setTimeout(r, ABORT_EXIT_WAIT_MS))]).then(() => {
            finishForeground({
              kind: "aborted",
              output: job.buffer,
              shell: job.shell,
              durationMs: now() - startedAt,
            });
          });
        };

        const promoteToBackground = (): void => {
          if (fgResolved || settled) return;
          flushDelta();
          foreground = false;
          jobs.set(job.id, job);
          emitUpdate(job);
          finishForeground({
            kind: "backgrounded",
            job: toJobInfo(job),
            outputSoFar: job.buffer,
            durationMs: now() - startedAt,
          });
        };

        request.signal.addEventListener("abort", onAbort, { once: true });

        if (request.autoBackgroundMs <= 0) {
          promoteToBackground();
          return;
        }

        bgTimer = setTimeout(promoteToBackground, request.autoBackgroundMs);

        void done.then(() => {
          if (fgResolved) return;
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
      if (job.status !== "running") return false;
      job.status = "killed";
      job.endedAt = now();
      job.guard.terminate();
      if (!job.notifiedTerminal) {
        job.notifiedTerminal = true;
        emitUpdate(job);
        pruneFinishedJobs();
      }
      return true;
    },

    killSession(sessionId) {
      let killed = 0;
      for (const job of [...activeRuns]) {
        if (job.sessionId !== sessionId) continue;
        if (job.status === "running") {
          job.status = "killed";
          job.endedAt = now();
          job.guard.terminate();
          if (jobs.has(job.id) && !job.notifiedTerminal) {
            job.notifiedTerminal = true;
            emitUpdate(job);
          }
          killed += 1;
        }
      }
      for (const job of [...jobs.values()]) {
        if (job.sessionId !== sessionId) continue;
        if (job.status === "running") {
          job.status = "killed";
          job.endedAt = now();
          job.guard.terminate();
          if (!job.notifiedTerminal) {
            job.notifiedTerminal = true;
            emitUpdate(job);
          }
          killed += 1;
        }
        jobs.delete(job.id);
      }
      return killed;
    },

    killAll() {
      for (const job of [...activeRuns]) {
        if (job.status === "running") {
          job.status = "killed";
          job.endedAt = now();
          job.guard.terminate();
        }
      }
      for (const job of jobs.values()) {
        if (job.status === "running") {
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
