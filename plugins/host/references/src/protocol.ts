// The Host `references` plugin contract: `@file`, `@dir`, and `@session` fuzzy completion RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { ProjectId, SessionId } from "@sokami/contracts";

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

declare module "@sokami/contracts" {
  interface Methods {
    "reference/listFiles": {
      params: {
        projectId: ProjectId;
        query?: string;
        /** Optional directory prefix (POSIX-style, e.g. `"src/components"`) for `@dir` Tab drill-down. */
        dirPrefix?: string;
        limit?: number;
      };
      result: { entries: FileReferenceEntry[]; truncated: boolean };
    };
    "reference/listSessions": {
      params: {
        query?: string;
        excludeSessionId?: SessionId;
        limit?: number;
      };
      result: { sessions: SessionReferenceEntry[] };
    };
  }
}
