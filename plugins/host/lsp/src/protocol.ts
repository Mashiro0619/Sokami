// Contract of `@sokami/host-lsp`: optional Tier 2 stdio LSP client for already-installed servers.
// Types and constants only.

import type { ProjectId } from "@sokami/contracts";

export type LspDiagnosticSeverity = "error" | "warning" | "info" | "hint";

export interface LspDiagnosticItem {
  readonly filePath: string;
  readonly line: number;
  readonly col?: number;
  readonly endLine?: number;
  readonly endCol?: number;
  readonly severity: LspDiagnosticSeverity;
  readonly message: string;
  readonly source: string;
  readonly code?: string;
}

export interface LspServerConfig {
  readonly command: string;
  readonly args?: readonly string[];
  readonly extensions: readonly string[];
  readonly languageId?: string;
}

export interface LspServerStatus {
  readonly id: string;
  readonly command: string;
  readonly available: boolean;
  readonly running: boolean;
  readonly extensions: readonly string[];
}

export const LspErrorCode = {
  projectNotFound: "lsp.project_not_found",
} as const;
export type LspErrorCode = (typeof LspErrorCode)[keyof typeof LspErrorCode];

declare module "@sokami/contracts" {
  interface SettingValues {
    "lsp.enabled": boolean;
    "lsp.servers": Record<string, LspServerConfig>;
  }

  interface Methods {
    "lsp/status": {
      params: { projectId: ProjectId };
      result: { enabled: boolean; servers: readonly LspServerStatus[] };
    };
    "lsp/restart": {
      params: { projectId: ProjectId };
      result: { stopped: number };
    };
  }
}
