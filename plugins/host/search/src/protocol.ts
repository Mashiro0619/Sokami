// The Host `search` plugin contract: SQLite FTS5 full-text search hits, status, settings, and RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { ProjectId, SessionId, TurnId } from "@sokami/contracts";

export type SearchDocKind = "title" | "user" | "assistant" | "tool_output";
export type SearchModelToolScope = "project" | "all";

/** Sentinel markers wrapping matched spans in `SearchHit.snippet` (Unicode noncharacters). */
export const SEARCH_HIGHLIGHT_OPEN = "\uFDD0";
export const SEARCH_HIGHLIGHT_CLOSE = "\uFDD1";

export interface SearchHit {
  readonly sessionId: SessionId;
  readonly projectId: ProjectId | null;
  readonly sessionTitle: string;
  readonly seq: number;
  readonly turnId: TurnId | null;
  readonly kind: SearchDocKind;
  readonly toolName?: string;
  /** Compact single-line excerpt with matched spans wrapped in `SEARCH_HIGHLIGHT_OPEN` / `SEARCH_HIGHLIGHT_CLOSE`. */
  readonly snippet: string;
  /** Longer newline-preserving excerpt (up to ~800 chars) with matched spans wrapped in highlight sentinels. */
  readonly preview: string;
  /** `"session"` when matched via same-session cross-message co-occurrence fallback; omitted / `"exact"` for single-document hits. */
  readonly matchMode?: "exact" | "session";
  readonly score: number;
  readonly createdAt: number;
}

export interface SearchStatus {
  readonly ready: boolean;
  readonly indexing: boolean;
  readonly documentCount: number;
  readonly indexedSessions: number;
  readonly dbPath: string;
  readonly schemaVersion: number;
}

export const SearchSettingsKey = {
  modelToolEnabled: "search.modelToolEnabled",
  modelToolDefaultScope: "search.modelToolDefaultScope",
} as const;
export type SearchSettingsKey = (typeof SearchSettingsKey)[keyof typeof SearchSettingsKey];

declare module "@sokami/contracts" {
  interface SettingValues {
    "search.modelToolEnabled": boolean;
    "search.modelToolDefaultScope": SearchModelToolScope;
  }

  interface Methods {
    "search/query": {
      params: {
        query: string;
        projectId?: ProjectId | null;
        sessionId?: SessionId;
        includeToolOutputs?: boolean;
        includeArchived?: boolean;
        includeSubagents?: boolean;
        kinds?: SearchDocKind[];
        limit?: number;
      };
      result: { hits: SearchHit[]; totalMs: number; hasMore: boolean };
    };
    "search/rebuild": {
      params: Record<string, never>;
      result: { status: SearchStatus };
    };
    "search/status": {
      params: Record<string, never>;
      result: { status: SearchStatus };
    };
  }
}
