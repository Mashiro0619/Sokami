// Contract of `@sokami/host-terminals`: multi-tab PTY lifecycle, headless snapshot reattach, and live streams.
// Types and constants only.

import type { ProjectId, SessionId, TerminalId } from "@sokami/contracts";

export type TerminalShellPreference = "auto" | "pwsh" | "powershell" | "cmd" | "git-bash" | "wsl";
export type TerminalShellKind = "pwsh" | "powershell" | "cmd" | "git-bash" | "wsl" | "sh";
/** Only running accepts input. A stop timeout leaves an unconfirmed process occupying its workspace. */
export type TerminalStatus = "running" | "stopping" | "unconfirmed" | "exited";

export interface AvailableTerminalShell {
  readonly kind: TerminalShellKind;
  readonly label: string;
  readonly executable: string;
}

export interface TerminalInfo {
  readonly id: TerminalId;
  readonly projectId: ProjectId | null;
  readonly sessionId?: SessionId;
  readonly title: string;
  readonly shell: TerminalShellKind;
  readonly shellLabel: string;
  readonly cwd: string;
  readonly cols: number;
  readonly rows: number;
  readonly pid: number;
  readonly status: TerminalStatus;
  readonly exitCode: number | null;
  readonly createdAt: number;
  readonly exitedAt: number | null;
}

export const TerminalLimits = {
  maxPerScope: 8,
  maxTotal: 24,
  defaultCols: 100,
  defaultRows: 24,
  minCols: 20,
  maxCols: 400,
  minRows: 5,
  maxRows: 120,
  maxWriteChars: 65_536,
} as const;

export const TerminalErrorCode = {
  notFound: "terminal.not_found",
  projectNotFound: "terminal.project_not_found",
  limitReached: "terminal.limit_reached",
  shellUnavailable: "terminal.shell_unavailable",
  spawnFailed: "terminal.spawn_failed",
  stopped: "terminal.stopped",
  stopUnconfirmed: "terminal.stop_unconfirmed",
} as const;
export type TerminalErrorCode = (typeof TerminalErrorCode)[keyof typeof TerminalErrorCode];

declare module "@sokami/contracts" {
  interface Methods {
    "terminal/create": {
      params: {
        projectId?: ProjectId | null;
        sessionId?: SessionId;
        shell?: TerminalShellPreference;
        cols?: number;
        rows?: number;
        title?: string;
      };
      result: { terminal: TerminalInfo };
    };
    "terminal/list": {
      params: { projectId?: ProjectId | null; sessionId?: SessionId };
      result: { terminals: readonly TerminalInfo[] };
    };
    "terminal/attach": {
      params: { terminalId: TerminalId; cols?: number; rows?: number };
      result: { terminal: TerminalInfo; snapshot: string; seq: number };
    };
    "terminal/detach": {
      params: { terminalId: TerminalId };
      result: { detached: boolean };
    };
    "terminal/write": {
      params: { terminalId: TerminalId; data: string };
      result: { ok: true };
    };
    "terminal/resize": {
      params: { terminalId: TerminalId; cols: number; rows: number };
      result: { ok: true };
    };
    "terminal/kill": {
      params: { terminalId: TerminalId };
      result: { killed: boolean };
    };
    "terminal/close": {
      params: { terminalId: TerminalId };
      result: { closed: boolean };
    };
    "terminal/shells": {
      // biome-ignore lint/complexity/noBannedTypes: empty params object.
      params: {};
      result: { shells: readonly AvailableTerminalShell[] };
    };
  }

  interface Notifications {
    "terminal/data": { terminalId: TerminalId; data: string; seq: number };
    "terminal/removed": { terminalId: TerminalId };
    "terminal/exit": { terminalId: TerminalId; exitCode: number | null };
    "terminal/updated": { terminal: TerminalInfo };
  }

  interface SettingValues {
    "terminals.defaultShell": TerminalShellPreference;
  }
}
