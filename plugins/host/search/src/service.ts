// SearchService (`ctx.search`): incremental indexing, non-blocking backfill, RPC query/rebuild, and `session_search` tool.

import { createHash } from "node:crypto";
import { type Context, Service } from "@deepseek-ai/cordis";
import {
  type CredentialId,
  isId,
  newId,
  type ProjectId,
  type ResourceId,
  type SessionId,
  SokamiError,
  type TurnId,
} from "@sokami/contracts";
import type { CredentialsService } from "@sokami/host-credentials";
import type { SessionEvent, SessionService } from "@sokami/host-sessions";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SettingsService } from "@sokami/host-settings";
import type { DynamicToolProvider, ToolDefinition } from "@sokami/host-tools";
import { z } from "zod";
import {
  computeVectorSpaceFingerprint,
  type EmbeddingClientConfig,
  fetchOpenAiEmbeddings,
  normalizeEmbeddingBaseUrl,
} from "./embeddings.ts";
import {
  type IndexDocumentInput,
  type IndexedMemoryInput,
  SEARCH_DB_SCHEMA_VERSION,
  SearchIndexDb,
  type ToolOutputSearchResult,
} from "./index-db.ts";
import {
  type MemorySearchHit,
  SEARCH_HIGHLIGHT_CLOSE,
  SEARCH_HIGHLIGHT_OPEN,
  type SearchHit,
  SearchSettingsKey,
  type SearchStatus,
  type SessionMessageHit,
} from "./protocol.ts";
import { capToolOutputForIndex, formatSnippetForModel } from "./text.ts";

const BACKFILL_BATCH_SIZE = 20;

export interface SearchServiceDeps {
  dbPath: string;
  getSessions: () =>
    | (Pick<SessionService, "list" | "getEvents"> & Partial<Pick<SessionService, "getSummary">>)
    | undefined;
  readOutput?: (sessionId: SessionId, id: ResourceId) => Promise<Buffer>;
  getSettings: () => (Pick<SettingsService, "get"> & Partial<Pick<SettingsService, "set">>) | undefined;
  getCredentials?: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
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

const toolOutputSearchArgs = z.strictObject({
  handleId: z.string().min(1).max(64).optional(),
  query: z.string().max(300).optional(),
  offset: z.number().int().min(0).max(50_000_000).optional(),
  limit: z.number().int().min(1).max(20).optional(),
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
  private readonly outputs = new Map<SessionId, { tail: Promise<void>; failed: boolean }>();
  private readonly postCompactionSeen = new Map<SessionId, Set<string>>();
  private readonly lastCompactionTs = new Map<SessionId, number>();
  private readonly lastPostCompactionRecall = new Map<
    SessionId,
    { readonly key: string; readonly output: string | null }
  >();
  private readonly postCompactionPromptBudget = new Map<SessionId, number>();
  private readonly recreateListeners = new Set<() => void>();

  constructor(ctx: Context, deps: SearchServiceDeps) {
    super(ctx, "search");
    this.deps = deps;
    this.db = new SearchIndexDb(deps.dbPath);
  }

  /** Subscribes to DB self-heal recreation events (e.g. so `memory` immediately re-indexes Markdown memories). */
  onIndexRecreated(listener: () => void): () => void {
    return this.ctx.effect(() => {
      this.recreateListeners.add(listener);
      return () => {
        this.recreateListeners.delete(listener);
      };
    });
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
      if (event.type === "compaction.completed" && event.body.status === "completed") {
        this.db.clearSessionLostBets(sessionId);
        this.lastCompactionTs.set(sessionId, event.createdAt);
        this.postCompactionSeen.delete(sessionId);
        this.lastPostCompactionRecall.delete(sessionId);
        this.postCompactionPromptBudget.set(sessionId, 3);
        return;
      }
      const { parentSessionId, isArchived } = this.resolveSessionLineage(summary);
      if (event.type === "session.rewound" || (event.type === "turn.started" && event.body.retryOf !== undefined)) {
        if (event.type === "session.rewound") {
          this.lastCompactionTs.delete(sessionId);
          this.postCompactionSeen.delete(sessionId);
          this.lastPostCompactionRecall.delete(sessionId);
          this.postCompactionPromptBudget.delete(sessionId);
        }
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
      if (event.type === "tool.result" && event.body.outputRef) this.enqueueOutputs(sessionId, [event]);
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
    this.lastCompactionTs.delete(sessionId);
    this.postCompactionSeen.delete(sessionId);
    this.lastPostCompactionRecall.delete(sessionId);
    this.postCompactionPromptBudget.delete(sessionId);
    try {
      this.outputs.delete(sessionId);
      this.db.markPendingOutput(sessionId, false);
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
  indexSession(summary: SessionSummary, events: readonly SessionEvent[], rebuild = false): void {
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
    this.outputs.delete(summary.id);
    const handles = new Map<string, Extract<SessionEvent, { type: "tool.result" }>>();
    const sources = new Set([summary.id]);
    for (const event of activeEvents) if (event.type === "session.forked") sources.add(event.body.from.sessionId);
    for (const event of activeEvents) {
      if (event.type !== "tool.result") continue;
      const { outputRef, callId, content } = event.body;
      if (outputRef) handles.set(outputRef.handleId, event);
      else {
        // v7 handles were derived from the issuing session and call. Only inherit a handle recorded in that event.
        const footer = content.find((p) => p.type === "text");
        if (!footer?.text.includes('handleId="out_')) continue;
        for (const source of sources) {
          const handle = `out_${createHash("sha256").update(`${source}:${callId}`).digest("hex").slice(0, 16)}`;
          if (!footer.text.includes(`handleId="${handle}"`)) continue;
          handles.set(handle, event);
          if (source !== summary.id && this.db.legacyOutput(summary.id, handle) === undefined) {
            const text = this.db.legacyOutput(source, handle);
            if (text !== undefined)
              this.db.indexToolOutput({
                sessionId: summary.id,
                handleId: handle,
                toolName: event.body.toolName,
                callId,
                text,
                createdAt: event.createdAt,
              });
          }
          break;
        }
      }
    }
    const retained = this.db.reconcileToolOutputs(summary.id, new Set(handles.keys()), rebuild);
    const missing = [...handles]
      .filter(([handle, event]) => event.body.outputRef && !retained.has(handle))
      .map(([, event]) => event);
    if (missing.length) this.enqueueOutputs(summary.id, missing);
    else this.db.markPendingOutput(summary.id, false);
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
        const rebuild = clearNext;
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
          const step = async (): Promise<void> => {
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
                this.indexSession(fresh, events, rebuild);
                const pending = this.outputs.get(sid);
                if (pending) {
                  await pending.tail;
                  if (pending.failed) hadDbError = true;
                }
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

  querySessionMessages(query: string, sessions: Pick<SessionService, "getSummary" | "getMessageItemId">) {
    const result = this.query(
      {
        query,
        kinds: ["title", "user", "assistant"],
        includeToolOutputs: false,
        includeArchived: false,
        includeSubagents: false,
        limit: 40,
      },
      true,
    );
    const hits: SessionMessageHit[] = [];
    const summaries = new Map<SessionId, SessionSummary | undefined>();
    for (const hit of result.hits) {
      if (hit.kind === "tool_output") continue;
      const { sessionId, turnId } = hit;
      if (!summaries.has(sessionId)) summaries.set(sessionId, sessions.getSummary(sessionId));
      const current = summaries.get(sessionId);
      if (
        !current ||
        current.archivedAt !== undefined ||
        current.kind === "subagent" ||
        current.parentSessionId !== undefined
      )
        continue;
      if (hit.kind === "title") {
        if (current.title.trim() !== hit.sessionTitle.trim()) continue;
        hits.push({ sessionId, turnId: null, itemId: null, snippet: current.title.slice(0, 240) });
      } else if (turnId !== null) {
        const itemId = sessions.getMessageItemId(sessionId, turnId, hit.seq);
        if (itemId === undefined) continue;
        const snippet = hit.snippet.replaceAll(SEARCH_HIGHLIGHT_OPEN, "").replaceAll(SEARCH_HIGHLIGHT_CLOSE, "");
        hits.push({ sessionId, turnId, itemId, snippet });
      }
    }
    return { hits, hasMore: result.hasMore, indexing: this.indexing };
  }

  query(
    options: {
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
    },
    failOnError = false,
  ): { hits: SearchHit[]; totalMs: number; hasMore: boolean } {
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
            for (const listener of [...this.recreateListeners]) {
              try {
                listener();
              } catch {
                // Ignore secondary resync errors during recovery.
              }
            }
            void this.scheduleBackfill();
          } catch (recreateErr) {
            this.deps.warn("failed to recreate corrupt search index", {
              error: recreateErr instanceof Error ? recreateErr.message : String(recreateErr),
            });
          }
        }
        if (failOnError) throw new SokamiError("search.unavailable", "Session search is unavailable", { cause: error });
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

  // ── Tool-output lossless FTS5 indexing, Lost-Bet breaker & post-compaction MMR recall ──────────

  /** Serialize blob reads per session. Rewind, retry and deletion invalidate in-flight work before it can publish. */
  private enqueueOutputs(
    sessionId: SessionId,
    events: readonly Extract<SessionEvent, { type: "tool.result" }>[],
  ): void {
    const batch = this.outputs.get(sessionId) ?? { tail: Promise.resolve(), failed: false };
    this.outputs.set(sessionId, batch);
    this.db.markPendingOutput(sessionId, true);
    const live = () => !this.disposed && this.outputs.get(sessionId) === batch;
    const tail = batch.tail
      .then(async () => {
        for (const event of events) {
          if (!live()) return;
          const { outputRef: ref, resourceIds, toolName, callId } = event.body;
          if (!ref) continue;
          try {
            if (!resourceIds?.includes(ref.resourceId) || !this.deps.readOutput)
              throw new Error("Missing tool output resource");
            const bytes = await this.deps.readOutput(sessionId, ref.resourceId);
            if (!live()) return;
            if (createHash("sha256").update(bytes).digest("hex") !== ref.sha256)
              throw new Error("Tool output checksum mismatch");
            this.db.indexToolOutput({
              sessionId,
              handleId: ref.handleId,
              toolName,
              callId,
              createdAt: event.createdAt,
              text: bytes.toString("utf8"),
            });
          } catch (error) {
            if (!live()) return;
            batch.failed = true;
            this.deps.warn("failed to index archived tool output", {
              sessionId,
              resourceId: ref.resourceId,
              error: String(error),
            });
          }
        }
        if (live() && batch.tail === tail && !batch.failed) {
          this.db.markPendingOutput(sessionId, false);
          this.outputs.delete(sessionId);
        }
      })
      .catch((error) => {
        batch.failed = true;
        this.deps.warn("failed to finalize tool output index", { sessionId, error: String(error) });
      });
    batch.tail = tail;
  }

  hasLostBet(sessionId: SessionId, toolKey: string): boolean {
    if (this.disposed) return false;
    return this.db.hasLostBet(sessionId, toolKey);
  }

  markLostBet(sessionId: SessionId, toolKey: string): void {
    if (this.disposed) return;
    this.db.markLostBet(sessionId, toolKey);
  }

  clearSessionLostBets(sessionId: SessionId): void {
    if (this.disposed) return;
    this.db.clearSessionLostBets(sessionId);
  }

  searchToolOutput(options: {
    readonly sessionId: SessionId;
    readonly handleId?: string;
    readonly query?: string;
    readonly offset?: number;
    readonly limit?: number;
  }): ToolOutputSearchResult {
    if (this.disposed) return { mode: "search", matches: [] };
    return this.db.searchToolOutput(options);
  }

  /**
   * Context-source callback: returns MMR-diversified (`λ = 0.7`) pre-compaction recall strictly once per
   * post-compaction user prompt (cached across all tool steps in that turn so the prompt prefix stays KV-cache stable).
   */
  collectPostCompactionRecall(
    sessionId: SessionId,
    events?: readonly {
      readonly seq: number;
      readonly type: string;
      readonly createdAt: number;
      readonly body: unknown;
    }[],
  ): string | null {
    if (this.disposed || events === undefined || events.length === 0) return null;

    // Resolve the latest active completed compaction and the latest user message strictly after it.
    let compactionSeq: number | undefined;
    let compactionTs: number | undefined;
    let latestUserSeq: number | undefined;
    let latestUserPrompt = "";
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev === undefined) continue;
      if (latestUserSeq === undefined && ev.type === "user.message") {
        const text = (ev.body as { readonly text?: unknown })?.text;
        if (typeof text === "string" && text.trim() !== "") {
          latestUserSeq = ev.seq;
          latestUserPrompt = text.trim();
        }
      }
      if (compactionSeq === undefined && ev.type === "compaction.completed") {
        const st = (ev.body as { readonly status?: unknown })?.status;
        if (st === "completed") {
          compactionSeq = ev.seq;
          compactionTs = ev.createdAt;
        }
      }
      if (latestUserSeq !== undefined && compactionSeq !== undefined) break;
    }

    if (
      compactionSeq === undefined ||
      compactionTs === undefined ||
      latestUserSeq === undefined ||
      latestUserPrompt === ""
    ) {
      return null;
    }
    if (latestUserSeq <= compactionSeq) {
      return null;
    }

    const cacheKey = `${compactionSeq}:${latestUserSeq}`;
    const cached = this.lastPostCompactionRecall.get(sessionId);
    if (cached !== undefined && cached.key === cacheKey) {
      return cached.output;
    }

    const budget = this.postCompactionPromptBudget.get(sessionId) ?? 3;
    if (budget <= 0) {
      this.lastPostCompactionRecall.set(sessionId, { key: cacheKey, output: null });
      return null;
    }
    this.postCompactionPromptBudget.set(sessionId, budget - 1);

    let seen = this.postCompactionSeen.get(sessionId);
    if (seen === undefined) {
      seen = new Set<string>();
      this.postCompactionSeen.set(sessionId, seen);
    }
    const output = this.db.recallPreCompactionUnits({
      sessionId,
      query: latestUserPrompt,
      beforeTimestamp: compactionTs,
      budgetBytes: 2048,
      seenKeys: seen,
    });
    this.lastPostCompactionRecall.set(sessionId, { key: cacheKey, output });
    return output;
  }

  // ── Hybrid Memory FTS5 + Optional OpenAI-compatible Remote Embeddings ──────────────────────────

  getEmbeddingConfigSummary(): { baseUrl: string; model: string; hasApiKey: boolean } {
    const settings = this.deps.getSettings();
    const baseUrl = settings?.get(SearchSettingsKey.embeddingBaseUrl);
    const model = settings?.get(SearchSettingsKey.embeddingModel);
    const credId = settings?.get(SearchSettingsKey.embeddingCredentialId);
    return {
      baseUrl: typeof baseUrl === "string" ? baseUrl.trim() : "",
      model: typeof model === "string" ? model.trim() : "",
      hasApiKey: isId("crd", credId),
    };
  }

  async setEmbeddingApiKey(apiKey: string | null): Promise<{ configured: boolean }> {
    const settings = this.deps.getSettings();
    const credentials = this.deps.getCredentials?.();
    if (settings?.set === undefined || credentials === undefined) {
      throw new Error("Encrypted credential storage is unavailable");
    }
    const existing = settings.get(SearchSettingsKey.embeddingCredentialId);
    const existingId: CredentialId | null = isId("crd", existing) ? existing : null;
    const trimmed = apiKey === null ? "" : apiKey.trim();
    if (trimmed === "") {
      if (existingId !== null) {
        await credentials.delete(existingId).catch(() => {});
      }
      settings.set(SearchSettingsKey.embeddingCredentialId, null);
      return { configured: false };
    }
    const targetId = existingId ?? newId("crd");
    await credentials.set(targetId, trimmed);
    settings.set(SearchSettingsKey.embeddingCredentialId, targetId);
    return { configured: true };
  }

  private async getEmbeddingConfig(): Promise<EmbeddingClientConfig | null> {
    const settings = this.deps.getSettings();
    const baseUrl = settings?.get(SearchSettingsKey.embeddingBaseUrl);
    const model = settings?.get(SearchSettingsKey.embeddingModel);
    const credId = settings?.get(SearchSettingsKey.embeddingCredentialId);
    if (typeof baseUrl !== "string" || typeof model !== "string") return null;
    if (normalizeEmbeddingBaseUrl(baseUrl) === null || model.trim() === "") return null;
    let apiKey: string | undefined;
    if (isId("crd", credId)) {
      const credentials = this.deps.getCredentials?.();
      if (credentials !== undefined) {
        try {
          const plaintext = (await credentials.get(credId)).trim();
          if (plaintext !== "") apiKey = plaintext;
        } catch (error) {
          this.deps.warn("failed to decrypt search embedding API key", {
            credentialId: credId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
    }
    return {
      baseUrl: baseUrl.trim(),
      model: model.trim(),
      ...(apiKey !== undefined ? { apiKey } : {}),
    };
  }

  syncMemoryDocument(doc: IndexedMemoryInput): void {
    if (this.disposed) return;
    try {
      this.db.upsertMemoryDocument(doc);
    } catch (error) {
      this.deps.warn("failed to index memory document", {
        slug: doc.slug,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  removeMemoryDocument(scope: "global" | "project", projectId: ProjectId | null, slug: string): void {
    if (this.disposed) return;
    try {
      this.db.deleteMemoryDocument(scope, projectId, slug);
    } catch (error) {
      this.deps.warn("failed to delete memory document from search index", {
        slug,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  pruneMemoryScope(scope: "global" | "project", projectId: ProjectId | null, activeSlugs: ReadonlySet<string>): number {
    if (this.disposed) return 0;
    try {
      return this.db.pruneMemoryScope(scope, projectId, activeSlugs);
    } catch (error) {
      this.deps.warn("failed to prune stale memory documents from search index", {
        scope,
        projectId,
        error: error instanceof Error ? error.message : String(error),
      });
      return 0;
    }
  }

  /** Hybrid memory search (SQLite FTS5 BM25 + optional remote `/v1/embeddings` cosine weighted RRF). */
  async queryMemories(options: {
    readonly query: string;
    readonly scope?: "global" | "project" | "all";
    readonly projectId?: ProjectId | null;
    readonly limit?: number;
    readonly signal?: AbortSignal;
  }): Promise<{ hits: MemorySearchHit[]; totalMs: number }> {
    const started = performance.now();
    if (this.disposed || options.query.trim() === "") {
      return { hits: [], totalMs: 0 };
    }

    let queryVector: Float32Array | undefined;
    let vectorSpace: string | undefined;
    const embConfig = await this.getEmbeddingConfig();
    if (this.disposed) return { hits: [], totalMs: 0 };
    if (embConfig !== null) {
      vectorSpace = computeVectorSpaceFingerprint(embConfig);
      try {
        // Only send memories visible to this query in batches of <= 32 before scoring.
        const missing = this.db.listMemoriesMissingEmbeddings(vectorSpace, options, 32);
        if (missing.length > 0) {
          const vecs = await fetchOpenAiEmbeddings(
            embConfig,
            missing.map((m) => m.text),
            options.signal,
          );
          if (this.disposed) return { hits: [], totalMs: 0 };
          for (let i = 0; i < missing.length; i += 1) {
            const item = missing[i];
            const vec = vecs[i];
            if (item !== undefined && vec !== undefined) {
              this.db.upsertMemoryEmbedding(item.memId, vectorSpace, item.contentHash, vec);
            }
          }
        }
        const [qVec] = await fetchOpenAiEmbeddings(embConfig, [options.query.trim()], options.signal);
        if (this.disposed) return { hits: [], totalMs: 0 };
        queryVector = qVec;
      } catch (error) {
        if (this.disposed) return { hits: [], totalMs: 0 };
        this.deps.warn("remote memory embedding query fell back to FTS5", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    if (this.disposed) return { hits: [], totalMs: 0 };
    const hits = this.db.queryMemories({
      query: options.query,
      ...(options.scope !== undefined ? { scope: options.scope } : {}),
      ...(options.projectId !== undefined ? { projectId: options.projectId } : {}),
      ...(queryVector !== undefined && vectorSpace !== undefined ? { queryVector, vectorSpace } : {}),
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
    });
    return { hits, totalMs: Math.round((performance.now() - started) * 100) / 100 };
  }

  /** Dynamic tool provider exposing `session_search` and `tool_output_search` when `search.modelToolEnabled` is true. */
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

    const toolOutputSearchTool: ToolDefinition = {
      name: "tool_output_search",
      description:
        "Search or page sequentially through large indexed tool outputs in the current session by handleId (from truncated tool notices) or across all indexed outputs in this session.",
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          handleId: {
            type: "string",
            description:
              'Indexed output handle ID (e.g. "out_call_123"). Omit to search all large outputs in this session.',
          },
          query: {
            type: "string",
            description: "FTS5 search keywords. Omit or leave empty with handleId to read sequentially from offset.",
          },
          offset: {
            type: "integer",
            minimum: 0,
            description: "UTF-8 byte offset for sequential ordered read of a specific handleId.",
          },
          limit: { type: "integer", minimum: 1, maximum: 20, description: "Max matching chunks (default: 8)." },
        },
      },
      category: "read",
      concurrency: "shared",
      selfManagedOutputBudget: true,
      describeTarget: (args) => ({
        kind: "meta",
        summary: `Search indexed tool output${typeof args.handleId === "string" ? ` (${args.handleId})` : ""}`,
      }),
      execute: async (rawArgs, execCtx) => {
        const parsed = toolOutputSearchArgs.safeParse(rawArgs);
        if (!parsed.success) {
          return { content: [{ type: "text", text: parsed.error.message }], isError: true, outcome: "error" };
        }
        await this.outputs.get(execCtx.sessionId)?.tail;
        const res = this.searchToolOutput({
          sessionId: execCtx.sessionId,
          ...(parsed.data.handleId !== undefined ? { handleId: parsed.data.handleId } : {}),
          ...(parsed.data.query !== undefined ? { query: parsed.data.query } : {}),
          ...(parsed.data.offset !== undefined ? { offset: parsed.data.offset } : {}),
          ...(parsed.data.limit !== undefined ? { limit: parsed.data.limit } : {}),
        });
        if (res.matches.length === 0) {
          return {
            content: [{ type: "text", text: "No matching indexed tool output chunks found." }],
            isError: false,
          };
        }
        if (res.mode === "ordered_read") {
          const item = res.matches[0];
          const cursorHint =
            res.nextOffset !== undefined
              ? `\n\n[More available: pass offset=${res.nextOffset} to continue reading (${res.nextOffset}/${res.totalBytes ?? "?"} bytes).]`
              : `\n\n[End of output (${res.totalBytes ?? 0} bytes).${res.lostBetTriggered ? " Lost-Bet passthrough enabled for this tool in this session." : ""}]`;
          return {
            content: [{ type: "text", text: `${item?.title ?? ""}\n${item?.text ?? ""}${cursorHint}` }],
            isError: false,
          };
        }
        const formatted = res.matches
          .map(
            (m, i) =>
              `${i + 1}. [${m.handleId}] ${m.toolName}${m.title !== "" && m.title !== m.toolName ? ` · ${m.title}` : ""} (chunk #${m.ord})\n${m.text}`,
          )
          .join("\n\n---\n\n");
        return {
          content: [{ type: "text", text: `Found ${res.matches.length} indexed chunk(s):\n\n${formatted}` }],
          isError: false,
        };
      },
    };

    return () => {
      const enabled = this.deps.getSettings()?.get(SearchSettingsKey.modelToolEnabled);
      if (enabled === false) return [];
      return [tool, toolOutputSearchTool];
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
