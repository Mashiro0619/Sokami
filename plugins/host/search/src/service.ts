// SearchService (`ctx.search`): incremental indexing, non-blocking backfill, RPC query/rebuild, and `session_search` tool.

import { createHash } from "node:crypto";
import { setImmediate as yieldToHost } from "node:timers/promises";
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
import type { HostScheduler } from "@sokami/host-platform";
import type { SessionEvent, SessionService } from "@sokami/host-sessions";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SettingsService } from "@sokami/host-settings";
import type { DynamicToolProvider, ToolDefinition } from "@sokami/host-tools";
import { resolveGlobalProxyFromSettings } from "@sokami/safe-net";
import { z } from "zod";

import { SearchCheckpoint } from "./checkpoint.ts";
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

type MemoryRefresh = (
  scope: "global" | "project" | "all",
  projectId: ProjectId | null,
  signal?: AbortSignal,
) => Promise<void>;
const PAGE_SIZE = 64;
const CONTROL_SCAN_SPAN = 4096;
const REPAIR_RETRY_DELAYS_MS = [5_000, 30_000, 120_000] as const;
type SearchSessions = Pick<SessionService, "listSearchHeads" | "getSearchHead" | "readSearchPage" | "getSummary">;
type ResultEvent = Extract<SessionEvent, { type: "tool.result" }>;
type Output = {
  createdAt: number;
  body: Pick<ResultEvent["body"], "outputRef" | "resourceIds" | "toolName" | "callId">;
};

export interface SearchServiceDeps {
  dbPath: string;
  getSessions: () => SearchSessions | undefined;
  readOutput?: (sessionId: SessionId, id: ResourceId) => Promise<Buffer>;
  getSettings: () => (Pick<SettingsService, "get"> & Partial<Pick<SettingsService, "set">>) | undefined;
  getCredentials?: () => Pick<CredentialsService, "get" | "set" | "delete"> | undefined;
  scheduler?: Pick<HostScheduler, "runBackground" | "yieldForForeground">;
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

/** Rewinds hide intervals of the original log. A later rewind can itself supersede a retry. */
function branchFilter(controls: readonly SessionEvent[]) {
  const hidden: { from: number; to: number }[] = [];
  for (const event of controls) {
    if (event.type !== "session.rewound") continue;
    let from = event.body.keepThroughSeq;
    for (let last = hidden.at(-1); last && last.to >= from; last = hidden.at(-1)) {
      from = Math.min(from, last.from);
      hidden.pop();
    }
    hidden.push({ from, to: event.seq });
  }
  // Both passes consume events in ascending seq. The ranges are disjoint.
  let cursor = 0;
  const visible = (seq: number) => {
    let range = hidden[cursor];
    while (range && range.to < seq) range = hidden[++cursor];
    return !range || seq <= range.from;
  };
  const superseded = new Set<string>();
  for (const event of controls)
    if (event.type === "turn.started" && event.body.retryOf && visible(event.seq)) superseded.add(event.body.retryOf);
  cursor = 0;
  return (event: SessionEvent) => visible(event.seq) && (event.turnId === null || !superseded.has(event.turnId));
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
  private readonly checkpoint: SearchCheckpoint;
  private indexing = false;
  private disposed = false;
  private activeBackfill: Promise<SearchStatus> | null = null;
  private readonly hidden = new Set<SessionId>();
  private readonly pending = new Map<SessionId, boolean>();
  private readonly repairRetries = new Map<SessionId, { attempts: number; timer: ReturnType<typeof setTimeout> }>();
  private unavailable = false;
  private readonly outputs = new Map<SessionId, { tail: Promise<void>; failed: boolean }>();
  private readonly postCompactionSeen = new Map<SessionId, Set<string>>();
  private readonly lastCompactionTs = new Map<SessionId, number>();
  private readonly lastPostCompactionRecall = new Map<
    SessionId,
    { readonly key: string; readonly output: string | null }
  >();
  private readonly postCompactionPromptBudget = new Map<SessionId, number>();
  private readonly recreateListeners = new Set<() => void>();
  private memoryRefresh: MemoryRefresh | undefined;
  private memoryGeneration = 0;

  constructor(ctx: Context, deps: SearchServiceDeps) {
    super(ctx, "search");
    this.deps = deps;
    this.db = new SearchIndexDb(deps.dbPath);
    this.checkpoint = new SearchCheckpoint(this.db, deps.warn);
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

  /** The memory plugin owns the Markdown source. Both tool and RPC queries need its current scope. */
  registerMemoryRefresh(refresh: MemoryRefresh): () => void {
    return this.ctx.effect(() => {
      this.memoryRefresh = refresh;
      this.memoryGeneration++;
      return () => {
        if (this.memoryRefresh === refresh) {
          this.memoryRefresh = undefined;
          this.memoryGeneration++;
        }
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
      const parent = sessions.getSummary(currentId);
      if (parent === undefined) break;
      if (parent.archivedAt !== undefined) archived = true;
      if (parent.kind !== "subagent" || parent.parentSessionId === undefined) {
        return { parentSessionId: currentId, isArchived: archived };
      }
      currentId = parent.parentSessionId;
    }
    return { parentSessionId: currentId, isArchived: archived };
  }

  /** Incremental events and the cursor commit together. Failed writes cannot advance over a gap. */
  onEventAppended(sessionId: SessionId, event: SessionEvent, summary: SessionSummary): void {
    if (this.disposed) return;
    try {
      if (event.type === "session.rewound") {
        this.lastCompactionTs.delete(sessionId);
        this.postCompactionSeen.delete(sessionId);
        this.lastPostCompactionRecall.delete(sessionId);
        this.postCompactionPromptBudget.delete(sessionId);
      }
      if (event.type === "compaction.completed" && event.body.status === "completed") {
        this.db.clearSessionLostBets(sessionId);
        this.lastCompactionTs.set(sessionId, event.createdAt);
        this.postCompactionSeen.delete(sessionId);
        this.lastPostCompactionRecall.delete(sessionId);
        this.postCompactionPromptBudget.set(sessionId, 3);
      }
      if (
        event.type === "session.rewound" ||
        event.type === "session.forked" ||
        (event.type === "turn.started" && event.body.retryOf !== undefined)
      ) {
        this.requestRepair(sessionId);
        return;
      }
      // The active pager catches ordinary tail appends. Only changed visibility requires a fresh pass.
      if (this.hidden.has(sessionId)) {
        if (event.type === "session.meta_updated" || event.type === "session.renamed") this.requestRepair(sessionId);
        return;
      }
      const { parentSessionId, isArchived } = this.resolveSessionLineage(summary);
      const meta = { isSubagent: summary.kind === "subagent", parentSessionId, isArchived };
      const archived = event.type === "tool.result" && event.body.outputRef;
      this.db.runInTx(() => {
        if (event.type === "session.meta_updated") this.db.updateSessionArchived(sessionId, isArchived);
        else if (event.type === "session.renamed")
          this.db.updateSessionTitle(sessionId, summary.projectId, event.body.title, event.createdAt, meta);
        else {
          if (event.type === "user.message" && summary.title.trim() !== "")
            this.db.ensureSessionTitle(sessionId, summary.projectId, summary.title, event.createdAt, meta);
          const doc = extractEventDocument(sessionId, event, summary, parentSessionId, isArchived);
          if (doc) this.db.upsertDocument(doc);
        }
        if (archived) this.db.markPendingOutput(sessionId, true);
        this.db.setMeta(`through:${sessionId}`, String(event.seq));
      });
      if (event.type === "tool.result" && archived) this.enqueueOutputs(sessionId, [event]);
    } catch (error) {
      this.deps.warn("failed to incrementally index session event", {
        sessionId,
        seq: event.seq,
        error: String(error),
      });
      this.requestRepair(sessionId);
    }
  }

  /** Inherited events are copied in SQLite without individual notifications. */
  onSessionCreated(sessionId: SessionId): void {
    if (this.disposed) return;
    const sessions = this.deps.getSessions();
    if (!sessions) return;
    if (
      this.hidden.has(sessionId) ||
      this.outputs.has(sessionId) ||
      this.db.getMeta(`through:${sessionId}`) !== String(sessions.getSearchHead(sessionId))
    )
      this.requestRepair(sessionId);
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
      this.pending.delete(sessionId);
      this.clearRepairRetry(sessionId);
      this.db.deleteSession(sessionId);
      this.hidden.delete(sessionId);
    } catch (error) {
      this.requestRepair(sessionId);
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

  private clearRepairRetry(id: SessionId): void {
    const retry = this.repairRetries.get(id);
    if (retry !== undefined) {
      clearTimeout(retry.timer);
      this.repairRetries.delete(id);
    }
  }

  private clearAllRepairRetries(): void {
    for (const retry of this.repairRetries.values()) clearTimeout(retry.timer);
    this.repairRetries.clear();
  }

  private scheduleRepairRetry(id: SessionId, rebuild: boolean): void {
    if (this.disposed) return;
    const prev = this.repairRetries.get(id);
    const attempts = (prev?.attempts ?? 0) + 1;
    if (prev !== undefined) clearTimeout(prev.timer);
    const delayMs = REPAIR_RETRY_DELAYS_MS[attempts - 1];
    if (delayMs === undefined) {
      this.repairRetries.delete(id);
      return;
    }
    const timer = setTimeout(() => {
      this.repairRetries.delete(id);
      if (this.disposed || !this.hidden.has(id)) return;
      this.pending.set(id, rebuild || this.pending.get(id) === true);
      void this.runQueue();
    }, delayMs);
    timer.unref?.();
    this.repairRetries.set(id, { attempts, timer });
  }

  private hide(id: SessionId, rebuild = false): void {
    this.clearRepairRetry(id);
    this.outputs.delete(id);
    this.hidden.add(id);
    this.lastPostCompactionRecall.delete(id);
    this.pending.set(id, rebuild || this.pending.get(id) === true);
    this.db.hideSession(id);
  }

  private requestRepair(id: SessionId): void {
    try {
      this.hide(id);
      void this.runQueue();
    } catch (error) {
      this.unavailable = true;
      this.deps.warn("failed to isolate incomplete search index", { sessionId: id, error: String(error) });
    }
  }

  /** Bootstrap from the authoritative session tails, including empty sessions and deleted orphans. */
  scheduleBackfill(options?: { clearFirst?: boolean }): Promise<SearchStatus> {
    const sessions = this.deps.getSessions();
    if (this.disposed || !sessions) return Promise.resolve(this.status());
    if (this.activeBackfill && !options?.clearFirst) return this.activeBackfill;
    try {
      const heads = sessions.listSearchHeads();
      const stale = this.db.pendingSessions(heads);
      for (const id of this.hidden) stale.add(id);
      if (options?.clearFirst) for (const id of heads.keys()) stale.add(id);
      this.db.runInTx(() => {
        if (options?.clearFirst) this.db.resetDocuments();
        for (const id of stale) this.hide(id, options?.clearFirst);
      });
      this.unavailable = false;
      if (!stale.size && !this.activeBackfill) {
        if (this.db.needsBackfill) this.db.setBackfillState("complete");
        return Promise.resolve(this.status());
      }
      return this.runQueue();
    } catch (error) {
      this.unavailable = true;
      this.deps.warn("failed to prepare session search backfill", { error: String(error) });
      return Promise.resolve(this.status());
    }
  }

  private async yieldBackground(signal?: AbortSignal): Promise<void> {
    if (this.deps.scheduler !== undefined) {
      await this.deps.scheduler.yieldForForeground(signal);
      return;
    }
    await yieldToHost();
    signal?.throwIfAborted();
  }

  private runQueue(): Promise<SearchStatus> {
    if (this.activeBackfill) return this.activeBackfill;
    this.db.setBackfillState("in_progress");
    this.checkpoint.start();
    this.indexing = true;
    const execute = async () => {
      try {
        while (!this.disposed && this.pending.size) {
          await this.checkpoint.pause();
          await this.yieldBackground();
          if (this.disposed) break;
          const next = this.pending.entries().next();
          if (next.done) break;
          const [id, rebuild] = next.value;
          this.pending.delete(id);
          const sessions = this.deps.getSessions();
          if (!sessions) break;
          try {
            const summary = sessions.getSummary(id);
            if (!summary) {
              this.db.deleteSession(id);
              this.hidden.delete(id);
              continue;
            }
            await this.repair(sessions, summary, rebuild);
            this.clearRepairRetry(id);
          } catch (error) {
            if (this.disposed) break;
            this.deps.warn("backfill failed to index session", { sessionId: id, error: String(error) });
            this.scheduleRepairRetry(id, rebuild);
          }
        }
        if (!this.disposed && !this.hidden.size && !this.hasFailedOutputs() && !this.unavailable)
          this.db.setBackfillState("complete");
      } catch (error) {
        if (!this.disposed) {
          this.unavailable = true;
          this.deps.warn("session search backfill failed", { error: String(error) });
        }
      } finally {
        this.indexing = false;
        this.activeBackfill = null;
        if (!this.disposed) this.checkpoint.stop();
      }
      return this.status();
    };
    const run =
      this.deps.scheduler !== undefined
        ? this.deps.scheduler.runBackground("search-backfill", () => execute()).catch(() => this.status())
        : execute();
    this.activeBackfill = run;
    return this.activeBackfill;
  }

  private hasFailedOutputs(): boolean {
    for (const batch of this.outputs.values()) if (batch.failed) return true;
    return false;
  }

  private async repair(sessions: SearchSessions, summary: SessionSummary, rebuild: boolean): Promise<void> {
    const id = summary.id;
    const live = () =>
      !this.disposed && this.hidden.has(id) && !this.pending.has(id) && this.deps.getSessions() !== undefined;
    let through = sessions.getSearchHead(id);
    const controls: SessionEvent[] = [];
    const sources = new Set([id]);
    let after = 0;
    // LIMIT bounds matches, not scanned events. A long session may have no
    // rewinds or retries. Bound each scan, allowing for gaps in the sequence.
    const span = Math.max(CONTROL_SCAN_SPAN, Math.ceil(through / 1024));
    while (live() && after < through) {
      const end = Math.min(after + span, through);
      const rows = sessions.readSearchPage(id, after, end, PAGE_SIZE, true);
      for (const event of rows) {
        if (event.type === "session.forked") sources.add(event.body.from.sessionId);
        else controls.push(event);
      }
      // A byte-limited page can be short without exhausting the interval.
      after = rows.at(-1)?.seq ?? end;
      if (after < through) await this.yieldBackground();
    }
    if (!live()) return;
    const active = branchFilter(controls);
    const { parentSessionId, isArchived } = this.resolveSessionLineage(summary);
    const handles = new Map<string, Output>();
    while (live() && this.db.removeDocumentPage(id, PAGE_SIZE)) {
      await this.checkpoint.pause();
      await this.yieldBackground();
    }
    after = 0;
    while (live()) {
      const page = sessions.readSearchPage(id, after, through, PAGE_SIZE);
      const last = page.at(-1);
      if (!last) {
        // An append that committed while we yielded must be indexed before publishing.
        const tail = sessions.getSearchHead(id);
        if (tail === through) break;
        after = through;
        through = tail;
        continue;
      }
      this.db.runInTx(() => {
        for (const event of page) {
          if (!active(event) || event.type === "session.renamed") continue;
          const doc = extractEventDocument(id, event, summary, parentSessionId, isArchived);
          if (doc) this.db.upsertDocument(doc);
          if (event.type === "tool.result") this.collectHandle(id, event, sources, handles);
        }
      });
      after = last.seq;
      await this.checkpoint.pause();
      await this.yieldBackground();
    }
    if (!live()) return;
    const latest = sessions.getSummary(id);
    if (!latest) return;
    const lineage = this.resolveSessionLineage(latest);
    const missing: Output[] = [];
    this.db.runInTx(() => {
      if (latest.title !== summary.title)
        this.db.updateSessionTitle(id, latest.projectId, latest.title, latest.lastActivityAt, {
          ...lineage,
          isSubagent: latest.kind === "subagent",
        });
      else
        this.db.ensureSessionTitle(id, latest.projectId, latest.title, latest.lastActivityAt, {
          ...lineage,
          isSubagent: latest.kind === "subagent",
        });
      if (lineage.isArchived !== isArchived) this.db.updateSessionArchived(id, lineage.isArchived);
      const retained = this.db.reconcileToolOutputs(id, new Set(handles.keys()), rebuild);
      for (const [handle, output] of handles) if (output.body.outputRef && !retained.has(handle)) missing.push(output);
      this.db.markPendingOutput(id, missing.length > 0);
      this.db.publishSession(id, through);
    });
    this.hidden.delete(id);
    if (missing.length) {
      this.enqueueOutputs(id, missing);
      await this.outputs.get(id)?.tail;
    }
  }

  private collectHandle(
    id: SessionId,
    event: ResultEvent,
    sources: Set<SessionId>,
    handles: Map<string, Output>,
  ): void {
    const { outputRef, callId, content, toolName, resourceIds } = event.body;
    // Only the immutable reference is needed between pages. Leave the preview on disk.
    const output: Output = {
      createdAt: event.createdAt,
      body: { callId, toolName, ...(outputRef ? { outputRef } : {}), ...(resourceIds ? { resourceIds } : {}) },
    };
    if (outputRef) {
      handles.set(outputRef.handleId, output);
      return;
    }
    const footer = content.find((part) => part.type === "text");
    if (!footer?.text.includes('handleId="out_')) return;
    for (const source of sources) {
      const handle = `out_${createHash("sha256").update(`${source}:${callId}`).digest("hex").slice(0, 16)}`;
      if (!footer.text.includes(`handleId="${handle}"`)) continue;
      handles.set(handle, output);
      if (source !== id && this.db.legacyOutput(id, handle) === undefined) {
        const text = this.db.legacyOutput(source, handle);
        if (text !== undefined)
          this.db.indexToolOutput({
            sessionId: id,
            handleId: handle,
            toolName,
            callId,
            text,
            createdAt: event.createdAt,
          });
      }
      break;
    }
  }

  /** Full chunked rebuild triggered by user RPC (`search/rebuild`). */
  async rebuild(): Promise<SearchStatus> {
    this.clearAllRepairRetries();
    return await this.scheduleBackfill({ clearFirst: true });
  }

  querySessionMessages(query: string, sessions: Pick<SessionService, "getSummary" | "getMessageItemId">) {
    // Only fail globally when the entire search index is unavailable; sessions isolated in `this.hidden`
    // are already excluded per-session by `search_hidden` so healthy sessions remain searchable.
    if (!this.indexing && this.unavailable)
      throw new SokamiError("search.unavailable", "Session search index is incomplete");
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
    if (this.unavailable) throw new SokamiError("search.unavailable", "Session search is unavailable");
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
            this.outputs.clear();
            this.pending.clear();
            this.hidden.clear();
            this.checkpoint.stop();
            this.db.recreateFresh();
            this.memoryGeneration++;
            if (this.indexing) this.checkpoint.start();
            for (const listener of [...this.recreateListeners]) {
              try {
                listener();
              } catch {
                // Ignore secondary resync errors during recovery.
              }
            }
            void this.scheduleBackfill({ clearFirst: true });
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
      ready:
        !this.indexing && !this.unavailable && !this.hidden.size && !this.db.needsBackfill && !this.hasFailedOutputs(),
      indexing: this.indexing,
      documentCount,
      indexedSessions,
      dbPath: this.db.dbPath,
      schemaVersion: SEARCH_DB_SCHEMA_VERSION,
      degradedSessions: this.hidden.size,
    };
  }

  // ── Tool-output lossless FTS5 indexing, Lost-Bet breaker & post-compaction MMR recall ──────────

  /** Serialize blob reads per session. Rewind, retry and deletion invalidate in-flight work before it can publish. */
  private enqueueOutputs(sessionId: SessionId, events: readonly Output[]): void {
    const batch = this.outputs.get(sessionId) ?? { tail: Promise.resolve(), failed: false };
    this.outputs.set(sessionId, batch);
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
    if (this.disposed || this.hidden.has(options.sessionId) || this.unavailable) return { mode: "search", matches: [] };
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
    incomingUser?: { readonly itemId: string; readonly text: string },
  ): string | null {
    if (this.disposed || this.hidden.has(sessionId) || this.unavailable || events === undefined || events.length === 0)
      return null;

    // Resolve the latest active completed compaction and the latest user message strictly after it.
    let compactionSeq: number | undefined;
    let compactionTs: number | undefined;
    let key = incomingUser?.itemId;
    let latestUserPrompt = incomingUser?.text.trim() ?? "";
    for (let i = events.length - 1; i >= 0; i -= 1) {
      const ev = events[i];
      if (ev === undefined) continue;
      if (key === undefined && ev.type === "user.message") {
        const { text, itemId } = ev.body as { readonly text?: unknown; readonly itemId?: unknown };
        key = typeof itemId === "string" ? itemId : String(ev.seq);
        latestUserPrompt = typeof text === "string" ? text.trim() : "";
      }
      if (compactionSeq === undefined && ev.type === "compaction.completed") {
        const st = (ev.body as { readonly status?: unknown })?.status;
        if (st === "completed") {
          compactionSeq = ev.seq;
          compactionTs = ev.createdAt;
        }
      }
      if (compactionSeq !== undefined) break;
    }

    if (compactionSeq === undefined || compactionTs === undefined || key === undefined || latestUserPrompt === "") {
      return null;
    }

    const cacheKey = `${compactionSeq}:${key}`;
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

  syncMemoryDocument(doc: IndexedMemoryInput): boolean {
    if (this.disposed) return false;
    try {
      this.db.upsertMemoryDocument(doc);
      return true;
    } catch (error) {
      this.deps.warn("failed to index memory document", {
        slug: doc.slug,
        error: error instanceof Error ? error.message : String(error),
      });
      return false;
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

  async pruneMemoryScope(
    scope: "global" | "project",
    projectId: ProjectId | null,
    activeSlugs: ReadonlySet<string>,
    signal?: AbortSignal,
  ): Promise<number> {
    const generation = this.memoryGeneration;
    const check = () => {
      signal?.throwIfAborted();
      if (this.disposed || this.memoryGeneration !== generation)
        throw new SokamiError("search.unavailable", "Memory index changed");
    };
    check();
    let removed = 0;
    for (const count of this.db.pruneMemoryPages(scope, projectId, activeSlugs)) {
      removed += count;
      await this.yieldBackground(signal);
      check();
    }
    return removed;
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

    const generation = this.memoryGeneration;
    const check = () => {
      options.signal?.throwIfAborted();
      if (this.disposed || this.memoryGeneration !== generation)
        throw new SokamiError("search.unavailable", "Memory index changed");
    };
    check();
    await this.memoryRefresh?.(options.scope ?? "all", options.projectId ?? null, options.signal);
    check();
    let queryVector: Float32Array | undefined;
    let vectorSpace: string | undefined;
    const embConfig = await this.getEmbeddingConfig();
    check();
    if (embConfig !== null) {
      vectorSpace = computeVectorSpaceFingerprint(embConfig);
      try {
        const proxy = resolveGlobalProxyFromSettings(this.deps.getSettings());
        // Only send memories visible to this query in batches of <= 32 before scoring.
        const missing = this.db.listMemoriesMissingEmbeddings(vectorSpace, options, 32);
        if (missing.length > 0) {
          const vecs = await fetchOpenAiEmbeddings(
            embConfig,
            missing.map((m) => m.text),
            options.signal,
            { proxy },
          );
          check();
          for (let i = 0; i < missing.length; i += 1) {
            const item = missing[i];
            const vec = vecs[i];
            if (item !== undefined && vec !== undefined) {
              this.db.upsertMemoryEmbedding(item.memId, vectorSpace, item.contentHash, vec);
            }
          }
        }
        const [qVec] = await fetchOpenAiEmbeddings(embConfig, [options.query.trim()], options.signal, { proxy });
        check();
        queryVector = qVec;
      } catch (error) {
        check();
        this.deps.warn("remote memory embedding query fell back to FTS5", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    check();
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
  /** Returns true only when `tool_output_search` is enabled and the FTS5 index is healthy for this session (F-P1-34). */
  isOutputIndexingAvailable(sessionId?: SessionId): boolean {
    if (this.disposed || this.unavailable) return false;
    if (this.deps.getSettings()?.get(SearchSettingsKey.modelToolEnabled) === false) return false;
    if (sessionId !== undefined && (this.hidden.has(sessionId) || this.outputs.get(sessionId)?.failed === true)) {
      return false;
    }
    return true;
  }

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
      describeTarget: (args) => {
        const defaultScope = this.deps.getSettings()?.get(SearchSettingsKey.modelToolDefaultScope) ?? "project";
        const effectiveScope = typeof args.scope === "string" ? args.scope : defaultScope;
        const isCrossProject = effectiveScope === "all";
        const isBroadened =
          isCrossProject ||
          args.includeToolOutputs === true ||
          args.includeArchived === true ||
          args.includeSubagents === true;
        return {
          kind: "meta",
          summary: `Search past sessions for "${typeof args.query === "string" ? args.query.slice(0, 60) : ""}"`,
          ...(isBroadened
            ? {
                readOnly: false,
                forceAsk: true,
                forceAskReason: isCrossProject
                  ? 'Searching past sessions across all projects (`scope="all"`) may expose data from other workspaces and requires user confirmation.'
                  : "Broadened session search (tool outputs, archived, or subagent sessions) requires user confirmation.",
              }
            : {}),
        };
      },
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
          return {
            content: [{ type: "text", text: `No matching past session records found for "${parsed.data.query}".` }],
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
        if (
          !res.matches.length &&
          (this.unavailable || this.hidden.has(execCtx.sessionId) || this.outputs.get(execCtx.sessionId)?.failed)
        ) {
          return {
            content: [{ type: "text", text: "Tool output is not fully indexed. Retry after the index has recovered." }],
            isError: true,
            outcome: "error",
          };
        }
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
    if (this.disposed) return;
    this.disposed = true;
    this.indexing = false;
    this.clearAllRepairRetries();
    this.outputs.clear();
    this.hidden.clear();
    this.pending.clear();
    this.checkpoint.stop();
    this.db.close();
  }
}
