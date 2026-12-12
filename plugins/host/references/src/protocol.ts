// The Host `references` plugin contract: `@file`, `@dir`, and `@session` fuzzy completion RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { WorkspaceSearchStatus } from "@sokami/host-workspace/protocol";

export interface FileReferenceEntry {
  kind: "file" | "dir";
  /** POSIX-style relative path inside the project root (`/` separated; dirs end without trailing slash). */
  path: string;
  /** Basename for quick display. */
  name: string;
}

export interface SessionReferenceEntry {
  id: SessionId;
  title: string;
  projectId: ProjectId | null;
  lastActivityAt: number;
}

/** An external mentionable reference provided by another Host plugin (e.g. `@mcp:<server>:<uri>`). */
export interface ExternalReferenceEntry {
  kind: string;
  /** Token inserted after `@` (e.g. `mcp:docs:file:///readme.md`). */
  token: string;
  /** Short primary label shown in the mention popover. */
  label: string;
  /** Optional secondary description. */
  description?: string;
  /** Optional category badge (e.g. server name). */
  badge?: string;
}

declare module "@sokami/contracts" {
  interface Methods {
    "reference/listFiles": {
      params: {
        /** Optional project ID (used for New Session drafts or project sessions without `sessionId`). */
        projectId?: ProjectId | null;
        /** Optional session ID; when supplied, prefers the session's Worktree path, project path, or standalone scratch workspace. */
        sessionId?: SessionId;
        query?: string;
        /** Optional directory prefix (POSIX-style, e.g. `"src/components"`) for `@dir` Tab drill-down. */
        dirPrefix?: string;
        preview?: boolean;
        refresh?: boolean;
        limit?: number;
      };
      result: WorkspaceSearchStatus & { entries: FileReferenceEntry[] };
    };
    "reference/listSessions": {
      params: {
        query?: string;
        excludeSessionId?: SessionId;
        limit?: number;
      };
      result: { sessions: SessionReferenceEntry[] };
    };
    "reference/listExternal": {
      params: {
        projectId?: ProjectId | null;
        query?: string;
        limit?: number;
      };
      result: { entries: ExternalReferenceEntry[]; failed: boolean };
    };
  }
}
