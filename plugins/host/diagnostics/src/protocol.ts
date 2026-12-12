// Contract of `@sokami/host-diagnostics`: Tier 1 static diagnostic runners.
// Types and constants only.

import type { ProjectId, SessionId } from "@sokami/contracts";

export type DiagnosticSeverity = "error" | "warning" | "info" | "hint";
export type DiagnosticRunnerOrigin = "project" | "path" | "custom";

export interface DiagnosticItem {
  readonly id: string;
  /** A prior result that could not be verified on this revision. */
  readonly stale?: boolean;
  readonly filePath: string;
  readonly relPath: string;
  readonly line: number;
  readonly col?: number;
  readonly endLine?: number;
  readonly endCol?: number;
  readonly severity: DiagnosticSeverity;
  readonly message: string;
  readonly source: string;
  readonly code?: string;
}

export interface DiagnosticRunnerInfo {
  readonly id: string;
  readonly name: string;
  readonly scope: "file" | "project";
  readonly available: boolean;
  readonly command?: string;
  readonly origin?: DiagnosticRunnerOrigin;
  readonly requiresTrust?: boolean;
}

export interface DiagnosticRunnerError {
  readonly runnerId: string;
  readonly message: string;
  readonly timedOut?: boolean;
  readonly filePath?: string;
  readonly kind?: "truncated" | "parse" | "exit" | "interrupted" | "changed" | "io";
}

export interface DiagnosticTarget {
  projectId: ProjectId;
  /** Present only for a session bound to a managed worktree. */
  sessionId?: SessionId;
}

export interface DiagnosticCoverage {
  total: number;
  checked: number;
  pending: number;
  skipped: number;
}

export interface ProjectDiagnosticsSnapshot {
  readonly workspacePath: string;
  readonly revision: number;
  readonly coverage?: DiagnosticCoverage | undefined;
  readonly projectId: ProjectId;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly projectTrusted: boolean;
  readonly blockedProjectRunners: readonly string[];
  readonly runnersUsed: readonly string[];
  readonly runnerErrors?: readonly DiagnosticRunnerError[];
  /** Retained diagnostics from a previous check whose replacement failed. */
  readonly stale?: boolean;
  readonly items: readonly DiagnosticItem[];
  readonly errorCount: number;
  readonly warningCount: number;
}

export const DiagnosticsErrorCode = {
  projectNotFound: "diagnostics.project_not_found",
  invalidPath: "diagnostics.invalid_path",
  projectUntrusted: "diagnostics.project_untrusted",
} as const;
export type DiagnosticsErrorCode = (typeof DiagnosticsErrorCode)[keyof typeof DiagnosticsErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "diagnostics.enabled": boolean;
    "diagnostics.autoAfterEdit": boolean;
    "diagnostics.customCommand": string;
    "diagnostics.trustedProjects": Record<string, string>;
  }

  interface Methods {
    "diagnostics/list": {
      params: DiagnosticTarget;
      result: ProjectDiagnosticsSnapshot;
    };
    "diagnostics/run": {
      params: DiagnosticTarget & { filePath?: string; runnerIds?: string[] };
      result: ProjectDiagnosticsSnapshot;
    };
    "diagnostics/runners": {
      params: DiagnosticTarget;
      result: { runners: readonly DiagnosticRunnerInfo[] };
    };
    "diagnostics/setProjectTrust": {
      params: DiagnosticTarget & { trusted: boolean };
      result: ProjectDiagnosticsSnapshot;
    };
  }

  interface Notifications {
    "diagnostics/updated": ProjectDiagnosticsSnapshot;
  }
}
