// The Host `hooks` plugin contract: 8 lifecycle events, config sources, Trust-by-Digest, audit records, and RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { HookRunId, ProjectId, SessionId } from "@sokami/contracts";

export const HOOK_EVENTS = [
  "SessionStart",
  "UserPromptSubmit",
  "PreToolUse",
  "PostToolUse",
  "PostToolUseFailure",
  "PermissionRequest",
  "Stop",
  "PreCompact",
] as const;

export type HookEventName = (typeof HOOK_EVENTS)[number];
export type HookSource = "global" | "project_sokami" | "project_claude";
export type HookRunOutcome = "ok" | "blocked" | "error" | "timeout" | "async_started";

export interface HookRule {
  id?: string;
  event: HookEventName;
  /** Optional regex matched against tool name (for tool/permission events). Empty or `*` matches all. */
  matcher?: string;
  /** Shell command to execute; receives JSON payload on stdin. */
  command: string;
  /** Optional Windows-specific shell command override (preferred over `command` on `win32`, F-P2-16). */
  command_windows?: string;
  /** Timeout in seconds for sync hooks (default 15, max 120). */
  timeoutSec?: number;
  /** Fire-and-forget background execution (cannot block or modify). */
  async?: boolean;
  /** When true, non-zero exit (other than 2) or timeout also blocks execution. */
  failClosed?: boolean;
  enabled?: boolean;
  note?: string;
}

export interface HookSourceGroup {
  source: HookSource;
  filePath: string;
  exists: boolean;
  trusted: boolean;
  digest: string;
  rules: HookRule[];
}

export interface HookRunRecord {
  id: HookRunId;
  event: HookEventName;
  source: HookSource;
  command: string;
  toolName?: string;
  sessionId?: SessionId;
  startedAt: number;
  durationMs: number;
  exitCode: number | null;
  outcome: HookRunOutcome;
  decision?: string;
  reason?: string;
  stdoutPreview?: string;
  stderrPreview?: string;
}

export const HookSettingsKey = {
  enabled: "hooks.enabled",
  compatClaudeSettings: "hooks.compatClaudeSettings",
} as const;
export type HookSettingsKey = (typeof HookSettingsKey)[keyof typeof HookSettingsKey];

export const HookErrorCode = {
  invalidConfig: "hooks.invalid_config",
  untrusted: "hooks.untrusted",
  projectNotFound: "hooks.project_not_found",
} as const;
export type HookErrorCode = (typeof HookErrorCode)[keyof typeof HookErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "hooks.enabled": boolean;
    "hooks.compatClaudeSettings": boolean;
  }

  interface Methods {
    "hooks/list": {
      params: { projectId?: ProjectId | null };
      result: {
        enabled: boolean;
        compatClaudeSettings: boolean;
        groups: HookSourceGroup[];
      };
    };
    "hooks/saveGlobal": {
      params: { rules: HookRule[] };
      result: { rules: HookRule[] };
    };
    "hooks/trustGlobal": {
      params: { digest: string };
      result: Record<string, never>;
    };
    "hooks/revokeGlobalTrust": {
      params: Record<string, never>;
      result: Record<string, never>;
    };
    "hooks/trustProject": {
      params: { projectId: ProjectId; source: "project_sokami" | "project_claude"; digest: string };
      result: Record<string, never>;
    };
    "hooks/revokeProjectTrust": {
      params: { projectId: ProjectId; source: "project_sokami" | "project_claude" };
      result: Record<string, never>;
    };
    "hooks/testRun": {
      params: {
        rule: HookRule;
        source?: HookSource;
        projectId?: ProjectId | null;
        sampleToolName?: string;
        sampleInput?: Record<string, unknown>;
      };
      result: { run: HookRunRecord };
    };
    "hooks/recentRuns": {
      params: { limit?: number };
      result: { runs: HookRunRecord[] };
    };
  }

  interface Notifications {
    "hooks/updated": { revision: number };
    "hooks/runCompleted": { run: HookRunRecord };
  }
}
