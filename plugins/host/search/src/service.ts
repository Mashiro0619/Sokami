// SearchService (`ctx.search`): incremental indexing, non-blocking backfill, RPC query/rebuild, and `session_search` tool.

import { type Context, Service } from "@deepseek-ai/cordis";
import type { ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { SessionEvent, SessionService } from "@sokami/host-sessions";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SettingsService } from "@sokami/host-settings";
import type { DynamicToolProvider, ToolDefinition } from "@sokami/host-tools";
import { z } from "zod";
import { type IndexDocumentInput, SEARCH_DB_SCHEMA_VERSION, SearchIndexDb } from "./index-db.ts";
import { type SearchHit, SearchSettingsKey, type SearchStatus } from "./protocol.ts";
import { capToolOutputForIndex, formatSnippetForModel } from "./text.ts";

const BACKFILL_BATCH_SIZE = 20;

export interface SearchServiceDeps {
  dbPath: string;
  getSessions: () =>
    | (Pick<SessionService, "list" | "getEvents"> & Partial<Pick<SessionService, "getSummary">>)
    | undefined;
  getSettings: () => Pick<SettingsService, "get"> | undefined;
  warn: (message: string, fields: Record<string, unknown>) => void;
}

const sessionSearchArgs = z.strictObject({
  query: z.string().min(1).max(300),
  scope: z.enum(["project", "all"]).optional(),
  includeToolOutputs: z.boolean().optional(),
  includeArchived: z.boolean().optional(),
  includeSubagents: z.boolean().optional(),
  limit: z.number().int().min(1).max(30).optional(),
});

const SEARCH_METADATA_EVENTS = new Set<SessionEvent["type"]>([
  "session.created",
  "session.renamed",
  "session.meta_updated",
  "session.model_changed",
  "permission.mode_changed",
  "system.snapshot",
  "title.requested",
  "session.forked",
]);

function filterActiveEventsForSearch(events: readonly SessionEvent[]): SessionEvent[] {
  let hasRewind = false;
  for (const evt of events) {
    if (evt.type === "session.rewound") {
      hasRewind = true;
      break;
    }
  }
  const active: SessionEvent[] = hasRewind ? [] : [...events];
  if (hasRewind) {
    for (const evt of events) {
      if (evt.type === "session.rewound") {
        const keep = evt.body.keepThroughSeq;
        let writeIdx = 0;
        for (let i = 0; i < active.length; i += 1) {
          const prev = active[i];
          if (prev !== undefined && (prev.seq <= keep || SEARCH_METADATA_EVENTS.has(prev.type))) {
            active[writeIdx] = prev;
            writeIdx += 1;
          }
        }
        active.length = writeIdx;
      } else {
        active.push(evt);
      }
    }
  }
  const supersededTurns = new Set<string>();
  for (const evt of active) {
    if (evt.type === "turn.started" && evt.body.retryOf !== undefined) {
      supersededTurns.add(evt.body.retryOf);
    }
  }
  if (supersededTurns.size === 0) return active;
  return active.filter((evt) => evt.turnId === null || !supersededTurns.has(evt.turnId));
}

/** Extracts zero or one searchable document from a single immutable `SessionEvent`. */
export function extractEventDocument(
  sessionId: SessionId,
  event: SessionEvent,
  summary: Pick<SessionSummary, "projectId" | "title" | "kind" | "parentSessionId" | "archivedAt">,
  rootParentSessionId?: SessionId | null,
  isArchivedOverride?: boolean,
): IndexDocumentInput | null {
  const isSubagent = summary.kind === "subagent";
  const parentSessionId = isSubagent ? (rootParentSessionId ?? summary.parentSessionId ?? null) : null;
  const isArchived = isArchivedOverride ?? summary.archivedAt !== undefined;
  switch (event.type) {
    case "session.renamed": {
      const title = event.body.title.trim();
      if (title === "") return null;
      return {
        sessionId,
        projectId: summary.projectId,
        isSubagent,
        parentSessionId,
        isArchived,
        seq: 0,
        turnId: null,
        kind: "title",
        title,
        content: title,
        createdAt: event.createdAt,
      };
    }
    case "user.message": {
      const text = event.body.text.trim();
      if (text === "") return null;
      return {
        sessionId,
        projectId: summary.projectId,
        isSubagent,
        parentSessionId,
        isArchived,
        seq: event.seq,
        turnId: event.turnId,
        kind: "user",
        title: summary.title,
        content: text,
        createdAt: event.createdAt,
      };
    }
    case "assistant.message": {
      const text = event.body.output.blocks
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
      if (text === "") return null;
      return {
        sessionId,
        projectId: summary.projectId,
        isSubagent,
        parentSessionId,
        isArchived,
        seq: event.seq,
        turnId: event.turnId,
        kind: "assistant",
        title: summary.title,
        content: text,
        createdAt: event.createdAt,
      };
    }
    case "tool.result": {
      const raw = event.body.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("\n")
        .trim();
      if (raw === "") return null;
      return {
        sessionId,
        projectId: summary.projectId,
        isSubagent,
        parentSessionId,
        isArchived,
        seq: event.seq,
        turnId: event.turnId,
        kind: "tool_output",
        toolName: event.body.toolName,
        title: summary.title,
        content: capToolOutputForIndex(raw),
        createdAt: event.createdAt,
      };
    }
    default:
      return null;
  }
}

export class SearchService extends Service {
  private readonly deps: SearchServiceDeps;
  private readonly db: SearchIndexDb;
  private indexing = false;
  private disposed = false;
  private backfillImmediate: ReturnType<typeof setImmediate> | undefined;
  private backfillResolve: (() => void) | undefined;
  private activeBackfill: Promise<SearchStatus> | null = null;
  private pendingClearRebuild = false;

  constructor(ctx: Context, deps: SearchServiceDeps) {
    super(ctx, "search");
    this.deps = deps;
    this.db = new SearchIndexDb(deps.dbPath);
  }

  /** Whether the underlying index was freshly created/recovered or had an incomplete backfill. */
  get needsBackfill(): boolean {
    return this.db.needsBackfill;
  }

  /** Resolves root session lineage and effective archive status for a root or subagent session. */
  private resolveSessionLineage(summary: SessionSummary): {
    parentSessionId: SessionId | null;
    isArchived: boolean;
  } {
    if (summary.kind !== "subagent" || summary.parentSessionId === undefined) {
      return { parentSessionId: null, isArchived: summary.archivedAt !== undefined };
    }
    const sessions = this.deps.getSessions();
    if (sessions === undefined) {
      return { parentSessionId: summary.parentSessionId, isArchived: summary.archivedAt !== undefined };
    }
    const visited = new Set<SessionId>([summary.id]);
    let currentId: SessionId = summary.parentSessionId;
    let archived = summary.archivedAt !== undefined;
    for (let depth = 0; depth < 16; depth += 1) {
      if (visited.has(currentId)) break;
      visited.add(currentId);
      const parent = sessions.getSummary?.(currentId) ?? sessions.list().find((s) => s.id === currentId);
      if (parent === undefined) break;
      if (parent.archivedAt !== undefined) archived = true;
      if (parent.kind !== "subagent" || parent.parentSessionId === undefined) {
        return { parentSessionId: currentId, isArchived: archived };
      }
      currentId = parent.parentSessionId;
    }
    return { parentSessionId: currentId, isArchived: archived };
  }

  /** Incrementally indexes one newly committed session event. */
  onEventAppended(sessionId: SessionId, event: SessionEvent, summary: SessionSummary): void {
    if (this.disposed) return;
    try {
      const { parentSessionId, isArchived } = this.resolveSessionLineage(summary);
      if (event.type === "session.rewound" || (event.type === "turn.started" && event.body.retryOf !== undefined)) {
        const sessions = this.deps.getSessions();
        if (sessions !== undefined) {
          this.indexSession(summary, sessions.getEvents(sessionId));
        }
        return;
      }
      if (event.type === "session.meta_updated") {
        this.db.updateSessionArchived(sessionId, isArchived);
        return;
      }
      if (event.type === "session.renamed") {
        this.db.updateSessionTitle(sessionId, summary.projectId, event.body.title, event.createdAt, {
          isSubagent: summary.kind === "subagent",
          parentSessionId,
          isArchived,
        });
        return;
      }
      if (event.type === "user.message" && summary.title.trim() !== "") {
        this.db.ensureSessionTitle(sessionId, summary.projectId, summary.title, event.createdAt, {
          isSubagent: summary.kind === "subagent",
          parentSessionId,
          isArchived,
        });
      }
      const doc = extractEventDocument(sessionId, event, summary, parentSessionId, isArchived);
      if (doc !== null) {
        this.db.upsertDocument(doc);
      }
    } catch (error) {
      this.deps.warn("failed to incrementally index session event", {
        sessionId,
        seq: event.seq,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Indexes forked sessions whose inherited events were copied directly in SQLite. */
  onSessionCreated(sessionId: SessionId): void {
    if (this.disposed) return;
    const sessions = this.deps.getSessions();
    if (sessions === undefined) return;
    try {
      const summary = sessions.getSummary?.(sessionId) ?? sessions.list().find((s) => s.id === sessionId);
      if (summary === undefined) return;
      const events = sessions.getEvents(sessionId);
      // Only forked sessions already have > 1 event right at creation time.
      if (events.length > 1) {
        this.indexSession(summary, events);
      }
    } catch (error) {
      this.deps.warn("failed to index newly created forked session", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Removes all indexed documents for a deleted session. */
  onSessionDeleted(sessionId: SessionId): void {
    if (this.disposed) return;
    try {
      this.db.deleteSession(sessionId);
    } catch (error) {
      this.deps.warn("failed to delete session from search index", {
        sessionId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Clears stale `project_id` filters when a project is removed from the registry. */
  onProjectRemoved(projectId: ProjectId): void {
    if (this.disposed) return;
    try {
      this.db.clearProjectId(projectId);
    } catch (error) {
      this.deps.warn("failed to clear removed project from search index", {
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  /** Indexes one complete session synchronously from its decoded event stream. */
  indexSession(summary: SessionSummary, events: readonly SessionEvent[]): void {
    if (this.disposed) return;
    const isSubagent = summary.kind === "subagent";
    const { parentSessionId, isArchived } = this.resolveSessionLineage(summary);
    const docs: IndexDocumentInput[] = [];
    if (summary.title.trim() !== "") {
      docs.push({
        sessionId: summary.id,
        projectId: summary.projectId,
        isSubagent,
        parentSessionId,
        isArchived,
        seq: 0,
        turnId: null,
        kind: "title",
        title: summary.title.trim(),
        content: summary.title.trim(),
        createdAt: summary.lastActivityAt,
      });
    }
    const activeEvents = filterActiveEventsForSearch(events);
    for (const event of activeEvents) {
      if (event.type === "session.renamed") continue;
      const doc = extractEventDocument(summary.id, event, summary, parentSessionId, isArchived);
      if (doc !== null) docs.push(doc);
    }
    this.db.replaceSessionDocuments(summary.id, docs);
  }

  /**
   * Starts non-blocking chunked backfill (20 sessions per `setImmediate` batch), coalescing concurrent
   * callers cleanly and fetching fresh summaries per session so concurrent renames are never overwritten.
   */
  scheduleBackfill(options?: { clearFirst?: boolean }): Promise<SearchStatus> {
    if (this.disposed) return Promise.resolve(this.status());
    const sessions = this.deps.getSessions();
    if (sessions === undefined) return Promise.resolve(this.status());

    if (this.activeBackfill !== null) {
      if (options?.clearFirst === true) {
        this.pendingClearRebuild = true;
      }
      return this.activeBackfill;
    }

    const runLoop = async (initialClear: boolean): Promise<SearchStatus> => {
      let clearNext = initialClear;
      for (;;) {
        if (this.disposed) return this.status();
        const currentSessions = this.deps.getSessions();
        if (currentSessions === undefined) return this.status();

        this.indexing = true;
        if (clearNext) {
          this.db.clearAll();
          clearNext = false;
        } else {
          this.db.setBackfillState("in_progress");
        }

        const sessionIds = currentSessions.list().map((s) => s.id);
        let cursor = 0;
        let hadDbError = false;

        await new Promise<void>((resolve) => {
          const finishStep = (): void => {
            this.backfillResolve = undefined;
            resolve();
          };
          this.backfillResolve = finishStep;
          const step = (): void => {
            this.backfillImmediate = undefined;
            if (this.disposed) {
              finishStep();
              return;
            }
            const batchIds = sessionIds.slice(cursor, cursor + BACKFILL_BATCH_SIZE);
            for (const sid of batchIds) {
              if (this.disposed) break;
              try {
                // Re-fetch fresh summary at indexing time so concurrent renames/metadata edits are never reverted!
                const fresh = currentSessions.getSummary?.(sid) ?? currentSessions.list().find((s) => s.id === sid);
                if (fresh === undefined) continue;
                const events = currentSessions.getEvents(sid);
                this.indexSession(fresh, events);
              } catch (error) {
                const code = (error as { code?: unknown })?.code;
                if (code === "session.not_found") continue;
                hadDbError = true;
                this.deps.warn("backfill failed to index session", {
                  sessionId: sid,
                  error: error instanceof Error ? error.message : String(error),
                });
              }
            }
            cursor += batchIds.length;
            if (!this.disposed && cursor < sessionIds.length) {
              this.backfillImmediate = setImmediate(step);
            } else {
              finishStep();
            }
          };
          this.backfillImmediate = setImmediate(step);
        });

        if (this.disposed) return this.status();
        if (this.pendingClearRebuild) {
          this.pendingClearRebuild = false;
          clearNext = true;
          continue;
        }
        if (!hadDbError) {
          this.db.setBackfillState("complete");
        }
        this.indexing = false;
        return this.status();
      }
    };

    const promise = runLoop(options?.clearFirst === true).finally(() => {
      if (this.activeBackfill === promise) {
        this.activeBackfill = null;
      }
      this.indexing = false;
    });
    this.activeBackfill = promise;
    return promise;
  }

  /** Full chunked rebuild triggered by user RPC (`search/rebuild`). */
  async rebuild(): Promise<SearchStatus> {
    return await this.scheduleBackfill({ clearFirst: true });
  }

  query(options: {
    query: string;
    projectId?: ProjectId | null;
    sessionId?: SessionId;
    includeToolOutputs?: boolean;
    includeArchived?: boolean;
    includeSubagents?: boolean;
    kinds?: readonly ("title" | "user" | "assistant" | "tool_output")[];
    excludeTurnId?: TurnId | null;
    excludeSessionIdForTitle?: SessionId | null;
    limit?: number;
  }): { hits: SearchHit[]; totalMs: number; hasMore: boolean } {
    if (this.disposed) return { hits: [], totalMs: 0, hasMore: false };
    return this.db.query({
      ...options,
      onError: (error, isCorrupt) => {
        this.deps.warn("search FTS5 query failed", {
          error: error instanceof Error ? error.message : String(error),
          isCorrupt,
        });
        if (isCorrupt && !this.disposed) {
          try {
            this.db.recreateFresh();
            void this.scheduleBackfill();
          } catch (recreateErr) {
            this.deps.warn("failed to recreate corrupt search index", {
              error: recreateErr instanceof Error ? recreateErr.message : String(recreateErr),
            });
          }
        }
      },
    });
  }

  status(): SearchStatus {
    if (this.disposed) {
      return {
        ready: false,
        indexing: false,
        documentCount: 0,
        indexedSessions: 0,
        dbPath: this.db.dbPath,
        schemaVersion: SEARCH_DB_SCHEMA_VERSION,
      };
    }
    const { documentCount, indexedSessions } = this.db.counts();
    return {
      ready: !this.indexing,
      indexing: this.indexing,
      documentCount,
      indexedSessions,
      dbPath: this.db.dbPath,
      schemaVersion: SEARCH_DB_SCHEMA_VERSION,
    };
  }

  /** Dynamic tool provider exposing `session_search` when `search.modelToolEnabled` is true. */
  createDynamicToolProvider(): DynamicToolProvider {
    const tool: ToolDefinition = {
      name: "session_search",
      description:
        "Full-text search across past Sokami sessions (titles, user/assistant messages, and optional tool outputs). Excludes the current in-flight turn.",
      parameters: {
        type: "object",
        additionalProperties: false,
        required: ["query"],
        properties: {
          query: { type: "string", description: "Keywords or Chinese/English phrase to search for." },
          scope: {
            type: "string",
            enum: ["project", "all"],
            description: "Restrict to the current project or search across all sessions.",
          },
          includeToolOutputs: {
            type: "boolean",
            description: "Whether to include indexed tool outputs (default: false).",
          },
          includeArchived: {
            type: "boolean",
            description: "Whether to include archived sessions (default: false).",
          },
          includeSubagents: {
            type: "boolean",
            description: "Whether to include delegated subagent sessions (default: false).",
          },
          limit: { type: "integer", minimum: 1, maximum: 30, description: "Max hits to return (default: 10)." },
        },
      },
      category: "read",
      concurrency: "shared",
      describeTarget: (args) => ({
        kind: "meta",
        summary: `Search past sessions for "${typeof args.query === "string" ? args.query.slice(0, 60) : ""}"`,
      }),
      execute: async (rawArgs, execCtx) => {
        const parsed = sessionSearchArgs.safeParse(rawArgs);
        if (!parsed.success) {
          return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
        }
        const defaultScope = this.deps.getSettings()?.get(SearchSettingsKey.modelToolDefaultScope) ?? "project";
        const effectiveScope = parsed.data.scope ?? defaultScope;
        // Distinguish `undefined` (all projects) vs `null` (ONLY unscoped sessions) vs `ProjectId`!
        const projectFilter = effectiveScope === "project" ? (execCtx.projectId ?? null) : undefined;
        const { hits, totalMs } = this.query({
          query: parsed.data.query,
          ...(projectFilter === undefined ? {} : { projectId: projectFilter }),
          includeToolOutputs: parsed.data.includeToolOutputs ?? false,
          includeArchived: parsed.data.includeArchived ?? false,
          includeSubagents: parsed.data.includeSubagents ?? false,
          excludeTurnId: execCtx.turnId,
          excludeSessionIdForTitle: execCtx.sessionId,
          limit: parsed.data.limit ?? 10,
        });
        if (hits.length === 0) {
          const hints: string[] = [];
          if (parsed.data.includeToolOutputs !== true) {
            hints.push("pass includeToolOutputs=true to also search tool outputs");
          }
          if (effectiveScope === "project") {
            hints.push('pass scope="all" to search across all projects');
          }
          const suffix = hints.length > 0 ? ` (Tip: ${hints.join(", or ")}.)` : "";
          return {
            content: [
              { type: "text", text: `No matching past session records found for "${parsed.data.query}".${suffix}` },
            ],
            isError: false,
          };
        }
        const lines = hits.map((hit, idx) => {
          const title = hit.sessionTitle || "(untitled)";
          const sourceLabel = hit.toolName !== undefined ? `${hit.kind}:${hit.toolName}` : hit.kind;
          return `${idx + 1}. [${hit.sessionId}] "${title}" (${sourceLabel}, seq=${hit.seq})\n   ${formatSnippetForModel(hit.snippet)}`;
        });
        return {
          content: [{ type: "text", text: `Found ${hits.length} hits in ${totalMs}ms:\n\n${lines.join("\n\n")}` }],
          isError: false,
        };
      },
    };

    return () => {
      const enabled = this.deps.getSettings()?.get(SearchSettingsKey.modelToolEnabled);
      if (enabled === false) return [];
      return [tool];
    };
  }

  dispose(): void {
    this.disposed = true;
    this.indexing = false;
    if (this.backfillImmediate !== undefined) {
      clearImmediate(this.backfillImmediate);
      this.backfillImmediate = undefined;
    }
    this.backfillResolve?.();
    this.backfillResolve = undefined;
    this.db.close();
  }
}
