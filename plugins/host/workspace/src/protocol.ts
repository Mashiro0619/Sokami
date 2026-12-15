// Contract of `@sokami/host-workspace`: directory listing, optimistic-lock file I/O, ripgrep search, shallow watch.
// Types and constants only.

import type { ProjectId, SessionId } from "@sokami/contracts";

export type WorkspaceEntryKind = "file" | "dir" | "symlink";

export interface WorkspaceEntry {
  readonly name: string;
  /** Project-relative path using forward slashes (`""` only for root). */
  readonly relPath: string;
  /** Canonical absolute path (forward slashes). */
  readonly path: string;
  readonly kind: WorkspaceEntryKind;
  /** True for noisy build/dependency directories such as `node_modules`, `.git`, `dist`, `out`, `target`. */
  readonly dimmed?: boolean;
}

export interface DirectoryCursor {
  readonly version: string;
  readonly offset: number;
}

export interface WorkspaceWatchResult {
  readonly watched: readonly string[];
  /** Directory identities after Chokidar becomes ready. A null value requires a fresh read. */
  readonly versions: Readonly<Record<string, string | null>>;
}

export interface WorkspaceListResult {
  readonly directoryVersion: string;
  readonly entries: readonly WorkspaceEntry[];
  readonly offset: number;
  readonly total: number;
  readonly next: DirectoryCursor | null;
}

export type WorkspaceReadFileResult =
  | { readonly kind: "missing"; readonly relPath: string; readonly path: string }
  | {
      readonly kind: "text";
      readonly relPath: string;
      readonly path: string;
      readonly text: string;
      readonly hash: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
      readonly lineEnding: "crlf" | "lf";
      readonly bom: boolean;
    }
  | {
      readonly kind: "binary";
      readonly relPath: string;
      readonly path: string;
      readonly sizeBytes: number;
    }
  | {
      readonly kind: "too_large";
      readonly relPath: string;
      readonly path: string;
      readonly sizeBytes: number;
      readonly maxBytes: number;
    };

export type DocumentVersion = { kind: "file"; hash: string } | { kind: "missing" };
export interface DocumentFormat {
  readonly lineEnding: "crlf" | "lf";
  readonly bom: boolean;
}

/** Optional reason inside workspace.io_failed details when saving an editor buffer. */
export type WorkspaceWriteIssue = "diskTooLarge" | "contentTooLarge" | "diskFull" | "blocked";

export type WorkspaceWriteFileResult =
  | {
      readonly ok: true;
      readonly relPath: string;
      readonly path: string;
      readonly hash: string;
      readonly sizeBytes: number;
      readonly mtimeMs: number;
    }
  | {
      readonly ok: false;
      readonly conflict: true;
      readonly relPath: string;
      readonly path: string;
      readonly diskVersion: DocumentVersion;
      readonly diskContent: string;
      readonly format: DocumentFormat;
      readonly diskMtimeMs: number;
    };

export interface WorkspaceFindFileMatch {
  readonly name: string;
  readonly relPath: string;
  readonly path: string;
}

export interface WorkspaceSearchStatus {
  readonly truncated: boolean;
  /** Omitted for complete enumeration even if only the top K matches were returned. */
  readonly partial?: "indexing" | "budget" | "timeout";
}

export interface WorkspaceFindFilesResult extends WorkspaceSearchStatus {
  readonly files: readonly WorkspaceFindFileMatch[];
}

export interface WorkspaceChangedNotification {
  readonly projectId: ProjectId | null;
  /** Present when the watched root belongs to a session worktree or standalone scratch workspace. */
  readonly sessionId?: SessionId;
  /** Workspace-relative directory paths (`""` for root) whose immediate listing may have changed. */
  readonly dirs: readonly string[];
  /** Workspace-relative file/entry paths touched by fs events. */
  readonly paths: readonly string[];
}

export const WorkspaceLimits = {
  maxReadBytes: 2 * 1024 * 1024,
  maxListEntries: 200,
  maxFindResults: 200,
  maxWatchedDirsPerProject: 256,
} as const;

export const WorkspaceErrorCode = {
  projectNotFound: "workspace.project_not_found",
  invalidPath: "workspace.invalid_path",
  outsideProject: "workspace.outside_project",
  notFound: "workspace.not_found",
  notFile: "workspace.not_file",
  notDirectory: "workspace.not_directory",
  targetNotEmpty: "workspace.target_not_empty",
  ioFailed: "workspace.io_failed",
  targetChanged: "workspace.target_changed",
} as const;
export type WorkspaceErrorCode = (typeof WorkspaceErrorCode)[keyof typeof WorkspaceErrorCode];

declare module "@sokami/contracts" {
  interface Methods {
    /** Local renderer snapshots only. Claims keep worktree cleanup from deleting unsaved or recoverable files. */
    "workspace/setDocumentClaims": {
      params: { owner: string; paths: string[]; recovery: boolean };
      result: Record<string, never>;
    };
    "workspace/list": {
      params: {
        projectId?: ProjectId | null;
        sessionId?: SessionId;
        relPath?: string;
        showHidden?: boolean;
        cursor?: DirectoryCursor;
      };
      result: WorkspaceListResult;
    };
    "workspace/readFile": {
      params: { projectId?: ProjectId | null; sessionId?: SessionId; relPath: string };
      result: WorkspaceReadFileResult;
    };
    "workspace/writeFile": {
      params: {
        projectId?: ProjectId | null;
        sessionId?: SessionId;
        relPath: string;
        content: string;
        expectedPath: string;
        version: DocumentVersion;
        format: DocumentFormat;
      };
      result: WorkspaceWriteFileResult;
    };
    "workspace/findFiles": {
      params: {
        projectId?: ProjectId | null;
        sessionId?: SessionId;
        query: string;
        limit?: number;
        preview?: boolean;
        refresh?: boolean;
      };
      result: WorkspaceFindFilesResult;
    };
    /** Replaces all watches for this connection and workspace. Paths are ordered by priority. */
    "workspace/watch": {
      params: { projectId?: ProjectId | null; sessionId?: SessionId; relPaths: string[] };
      result: WorkspaceWatchResult;
    };
    "workspace/unwatch": {
      params: { projectId?: ProjectId | null; sessionId?: SessionId; relPaths: string[] };
      result: { watched: readonly string[] };
    };
    "workspace/exportSession": {
      params: { sessionId: SessionId; targetPath: string };
      result: { path: string; copiedEntries: number };
    };
  }

  interface Notifications {
    "workspace/changed": WorkspaceChangedNotification;
    "workspace/watchFailed": { projectId: ProjectId | null; sessionId?: SessionId; relPath: string };
  }
}
