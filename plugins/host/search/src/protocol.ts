// The Host `search` plugin contract: SQLite FTS5 full-text search hits, status, settings, and RPCs.
// Types and constants only — browser-safe for Desktop GUI `import type`.

import type { CredentialId, ItemId, ProjectId, SessionId, TurnId } from "@sokami/contracts";

export interface SessionMessageHit {
  readonly sessionId: SessionId;
  readonly turnId: TurnId | null;
  readonly itemId: ItemId | null;
  readonly snippet: string;
}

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
  /** Available on local search hits whose source item is still addressable. */
  readonly itemId?: ItemId;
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
  /** Number of sessions currently isolated in `hidden` due to failed indexing/repair. */
  readonly degradedSessions?: number;
}

export interface MemorySearchHit {
  readonly scope: "global" | "project";
  readonly projectId: ProjectId | null;
  readonly slug: string;
  readonly name: string;
  readonly description: string;
  readonly type: string;
  readonly snippet: string;
  readonly score: number;
  readonly updatedAt: number;
  readonly matchSource: "fts" | "hybrid";
}

export const SearchSettingsKey = {
  modelToolEnabled: "search.modelToolEnabled",
  modelToolDefaultScope: "search.modelToolDefaultScope",
  embeddingBaseUrl: "search.embeddingBaseUrl",
  embeddingModel: "search.embeddingModel",
  embeddingCredentialId: "search.embeddingCredentialId",
} as const;
export type SearchSettingsKey = (typeof SearchSettingsKey)[keyof typeof SearchSettingsKey];

declare module "@sokami/contracts" {
  interface SettingValues {
    "search.modelToolEnabled": boolean;
    "search.modelToolDefaultScope": SearchModelToolScope;
    "search.embeddingBaseUrl": string;
    "search.embeddingModel": string;
    "search.embeddingCredentialId": CredentialId | null;
  }

  interface Methods {
    "search/sessionMessages": {
      params: { query: string };
      result: { hits: SessionMessageHit[]; hasMore: boolean; indexing: boolean };
    };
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
    "search/queryMemories": {
      params: {
        query: string;
        scope?: "global" | "project" | "all";
        projectId?: ProjectId | null;
        limit?: number;
      };
      result: { hits: MemorySearchHit[]; totalMs: number };
    };
    "search/rebuild": {
      params: Record<string, never>;
      result: { status: SearchStatus };
    };
    "search/status": {
      params: Record<string, never>;
      result: { status: SearchStatus };
    };
    "search/setEmbeddingApiKey": {
      params: { apiKey: string | null };
      result: { configured: boolean };
    };
    "search/getEmbeddingConfig": {
      params: Record<string, never>;
      result: { baseUrl: string; model: string; hasApiKey: boolean };
    };
  }
}
