// Contract of `@sokami/host-diagnostics`: Tier 1 static runners + optional Tier 2 LSP diagnostics.
// Types and constants only.

import type { ProjectId } from "@sokami/contracts";

export type DiagnosticSeverity = "error" | "warning" | "info" | "hint";
export type DiagnosticRunnerOrigin = "project" | "path" | "custom";

export interface DiagnosticItem {
  readonly id: string;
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
}

export interface ProjectDiagnosticsSnapshot {
  readonly projectId: ProjectId;
  readonly updatedAt: number;
  readonly running: boolean;
  readonly projectTrusted: boolean;
  readonly blockedProjectRunners: readonly string[];
  readonly runnersUsed: readonly string[];
  readonly runnerErrors?: readonly DiagnosticRunnerError[];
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
      params: { projectId: ProjectId };
      result: ProjectDiagnosticsSnapshot;
    };
    "diagnostics/run": {
      params: { projectId: ProjectId; filePath?: string; runnerIds?: string[] };
      result: ProjectDiagnosticsSnapshot;
    };
    "diagnostics/runners": {
      params: { projectId: ProjectId };
      result: { runners: readonly DiagnosticRunnerInfo[] };
    };
    "diagnostics/setProjectTrust": {
      params: { projectId: ProjectId; trusted: boolean };
      result: ProjectDiagnosticsSnapshot;
    };
  }

  interface Notifications {
    "diagnostics/updated": ProjectDiagnosticsSnapshot;
  }
}
