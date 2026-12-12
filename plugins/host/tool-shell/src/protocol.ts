// The Host `tool-shell` plugin contract: shell preferences, background job summaries, RPC methods & notifications.
// Types and constants only.

import type { BackgroundJobId, SessionId } from "@sokami/contracts";

/** User-configurable preferred shell on Windows (`auto` prefers `pwsh`, then Windows PowerShell 5.1). */
export type ShellPreference = "auto" | "pwsh" | "powershell" | "git-bash" | "wsl";

/** Resolved concrete shell flavor that actually executes a command. */
export type ResolvedShellKind = "pwsh" | "powershell" | "bash" | "wsl";

/** Lifecycle state of a shell command promoted to background execution. */
export type BackgroundJobStatus = "running" | "exited" | "killed";

/** Public status snapshot of one managed background shell job. */
export interface BackgroundJobInfo {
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
  outputTail: string;
  /** Total and retained size of decoded UTF-8 text, including stdout and stderr. */
  outputBytes: number;
  retainedBytes: number;
}

declare module "@sokami/contracts" {
  interface Methods {
    "shell/listJobs": { params: { sessionId?: SessionId }; result: { jobs: BackgroundJobInfo[] } };
    "shell/killJob": { params: { jobId: BackgroundJobId }; result: { killed: boolean } };
    "shell/readJobOutput": {
      params: { jobId: BackgroundJobId };
      result: { info: BackgroundJobInfo; output: string };
    };
    "shell/dismissJob": { params: { jobId: BackgroundJobId }; result: { dismissed: boolean } };
    "shell/promoteCall": {
      params: { callId: string; sessionId?: SessionId };
      result: { promoted: boolean; job?: BackgroundJobInfo };
    };
    "shell/killCall": { params: { callId: string; sessionId?: SessionId }; result: { killed: boolean } };
  }
  interface Notifications {
    "shell/jobUpdated": { job: BackgroundJobInfo };
    "shell/jobRemoved": { jobId: BackgroundJobId };
  }
  interface SettingValues {
    /** Preferred shell executable for the `shell` tool (`auto` probes `pwsh` -> `powershell.exe`). */
    "tool-shell.preference": ShellPreference;
    /** Foreground timeout in ms before a still-running command is auto-promoted to a background job. */
    "tool-shell.autoBackgroundMs": number;
    /** Whether PowerShell invocations load the user's `$PROFILE` (defaults to `false` = `-NoProfile`). */
    "tool-shell.loadProfile": boolean;
  }
}

export const ShellErrorCode = {
  stopUnconfirmed: "shell.stop_unconfirmed",
  jobNotFound: "shell.job_not_found",
  shellUnavailable: "shell.unavailable",
} as const;
export type ShellErrorCode = (typeof ShellErrorCode)[keyof typeof ShellErrorCode];

export const ShellLimits = {
  /** Default foreground wait before promoting to background (30 seconds). */
  defaultAutoBackgroundMs: 30_000,
  /** Maximum foreground wait a tool call may request (5 minutes). */
  maxForegroundWaitMs: 300_000,
  /** Maximum command length accepted by the `shell` tool. */
  maxCommandLength: 64 * 1024,
  /** In-memory rolling output ring cap per background job (512 KiB). */
  maxJobBufferBytes: 512 * 1024,
} as const;
export type ShellLimits = typeof ShellLimits;
