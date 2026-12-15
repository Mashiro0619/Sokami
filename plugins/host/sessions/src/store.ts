// The tables of `sessions`: event log, summaries, drafts, and pending Steer/Queue messages.

import {
  type ItemId,
  isId,
  newId,
  type ProjectId,
  type QueuedMessageId,
  type ResourceId,
  type SessionId,
  SokamiError,
  type TurnId,
  type WorktreeId,
} from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import { draftQuotesSchema } from "./draft-quotes.ts";
import {
  decodeEvent,
  type EventOf,
  interruptReasonSchema,
  type NewEvent,
  protocolSchema,
  reasoningSchema,
  type SessionEvent,
  sessionExecutorRefSchema,
  userAttachmentSchema,
} from "./events.ts";
import {
  applyToSummary,
  type FoldContentOptions,
  foldSummary,
  projectActiveEvents,
  type SummaryState,
} from "./fold-events.ts";
import { createHistoryProjection } from "./history.ts";
import { outlineBody, outlineKinds } from "./migrations/0016-event-outline.ts";
import {
  type DraftQuote,
  type DraftRecord,
  type QueuedMessage,
  QueueErrorCode,
  type QueueMode,
  SessionErrorCode,
  type UserAttachment,
  type UserMessageActor,
} from "./protocol.ts";

/** Appends one event to the session being written and returns it as saved. */
export type Append = <E extends NewEvent>(event: E) => E & { seq: number; createdAt: number };

/** Which of a session's two kinds of draft rows: `session` is keyed by the session, `new` by the project or "". */
export type DraftKind = "session" | "new";

/** Stable content+version fingerprint for a queued message row, binding hook decisions to an exact version. */
export function queuedMessageVersionKey(msg: QueuedMessage): string {
  return JSON.stringify([msg.id, msg.mode, msg.text, msg.updatedAt, msg.paused === true, msg.attachments ?? null]);
}

/** True when two snapshots of a queued message represent the exact same ID, mode, content, attachments and version. */
export function queuedMessageMatchesVersion(a: QueuedMessage, b: QueuedMessage): boolean {
  return queuedMessageVersionKey(a) === queuedMessageVersionKey(b);
}

/** Reads and writes of the plugin's tables. Every method is synchronous. */
export interface SessionStore {
  readonly history: ReturnType<typeof createHistoryProjection>;
  write<T>(sessionId: SessionId, now: number, fn: (append: Append) => T): { result: T; summary: SummaryState };
  /**
   * Atomically verifies `expected` still matches its queued row, deletes it, and commits the turn-start events in a
   * single SQLite transaction. Returns `undefined` when the row was modified or removed concurrently.
   */
  writeAndConsumeQueued<T>(
    sessionId: SessionId,
    now: number,
    expected: QueuedMessage,
    fn: (append: Append) => T,
  ): { result: T; summary: SummaryState } | undefined;
  /**
   * Atomically drains the leading prefix of live `steer` messages whose IDs and versions match `expectedSteers`,
   * deleting only those matched rows and writing their events in one SQLite transaction.
   */
  writeAndDrainSteer<T>(
    sessionId: SessionId,
    now: number,
    expectedSteers: readonly QueuedMessage[],
    fn: (steers: QueuedMessage[], append: Append) => T,
    blockedReason?: (msg: QueuedMessage) => string | undefined,
  ): { steers: QueuedMessage[]; result: T; summary: SummaryState } | undefined;
  fork<T>(
    input: {
      sourceId: SessionId;
      targetId: SessionId;
      throughSeq: number;
      now: number;
      draft: string;
      draftAttachments?: UserAttachment[];
      /** Register inherited resources and annotate only copied events while the fork transaction is open. */
      preparePrefix?: (prefix: SessionEvent[]) => void;
      /** Optional metadata overrides merged into the copied `session.created` event (e.g. forked subagent lineage). */
      createdOverride?: Partial<EventOf<"session.created">["body"]>;
    },
    fn: (append: Append, inherited: SummaryState) => T,
  ): { result: T; summary: SummaryState };
  events(sessionId: SessionId): SessionEvent[];
  /**
   * Checkpoint-aware active-window event reader (F-P1-14): when a completed compaction checkpoint exists after
   * the latest rewind (and no warm full log is already cached), loads only `session.created`, `session.forked`,
   * the latest pre-checkpoint `system.snapshot` & `tools.declared`, and all events `>= firstKeptSeq`.
   */
  eventsFromActiveCheckpoint(sessionId: SessionId): SessionEvent[];
  listSearchHeads(): Map<SessionId, number>;
  readSearchPage(
    sessionId: SessionId,
    afterSeq: number,
    throughSeq: number,
    limit: number,
    controlsOnly?: boolean,
  ): SessionEvent[];
  retainTurnEvents(sessionId: SessionId): () => void;
  messageItemId(sessionId: SessionId, turnId: TurnId, seq: number, toolResult?: boolean): ItemId | undefined;
  lastSeq(sessionId: SessionId): number;
  hasTurn(sessionId: SessionId, turnId: TurnId): boolean;
  titleMarks(sessionId: SessionId): { requested: boolean; renamedByUser: boolean };
  summary(sessionId: SessionId): SummaryState | undefined;
  requireSummary(sessionId: SessionId): SummaryState;
  summaries(): SummaryState[];
  worktreeSummaries(): SummaryState[];
  recoveryCandidates(): SummaryState[];
  recoveryEvents(sessionId: SessionId, turnId: TurnId | null): SessionEvent[];
  remove(sessionId: SessionId): void;
  draft(kind: DraftKind, targetId: string): DraftRecord;
  pendingResourceIds(): ReadonlySet<ResourceId>;
  setDraft(
    kind: DraftKind,
    targetId: string,
    text: string,
    attachments: UserAttachment[],
    expectedRevision: number,
    attach: () => void,
    quotes?: DraftQuote[],
  ): number;
  deleteProjectDraft(id: ProjectId): void;
  draftProjects(): ProjectId[];
  listQueue(sessionId: SessionId, mode?: QueueMode, options?: { excludePaused?: boolean }): QueuedMessage[];
  pauseQueue(sessionId: SessionId): boolean;
  getQueuedMessage(sessionId: SessionId, messageId: QueuedMessageId): QueuedMessage | undefined;
  enqueueMessage(
    sessionId: SessionId,
    input: {
      mode: QueueMode;
      text: string;
      attachments?: UserAttachment[];
      actor?: UserMessageActor;
      now: number;
      onPersist?: (message: QueuedMessage) => void;
    },
  ): QueuedMessage;
  updateQueuedMessage(
    sessionId: SessionId,
    messageId: QueuedMessageId,
    patch: { text?: string; mode?: QueueMode; now: number },
  ): QueuedMessage;
  removeQueuedMessage(sessionId: SessionId, messageId: QueuedMessageId): void;
  blockQueuedMessageIfMatches(sessionId: SessionId, expected: QueuedMessage, reason: string, now: number): boolean;
  restoreQueuedDraft(
    sessionId: SessionId,
    messageId: QueuedMessageId,
    updatedAt: number,
    expectedRevision: number,
  ): number;
  promoteQueuedMessage(
    sessionId: SessionId,
    messageId: QueuedMessageId,
    mode: QueueMode | undefined,
    now: number,
  ): QueuedMessage[];
  peekNextQueued(sessionId: SessionId): QueuedMessage | undefined;
}

const EVENT_COLUMNS = "seq, type, turn_id, created_at, body_json";
const SEARCH_PAGE_BYTES = 512 * 1024;
const SUMMARY_COLUMNS =
  "session_id, project_id, title, model_id, protocol, reasoning, created_at, last_activity_at, " +
  "last_turn_id, last_turn_status, last_turn_interrupt_reason, " +
  "parent_session_id, kind, agent_role, delegation_depth, " +
  "worktree_id, worktree_path, worktree_branch, worktree_base_branch, worktree_inherited, " +
  "archived_at, pinned, tags_json, executor_json";
const QUEUE_COLUMNS =
  "id, session_id, mode, position, text, attachments_json, paused, blocked_reason, actor, created_at, updated_at";

const summaryRow = z.object({
  session_id: z.custom<SessionId>((value) => isId("ses", value)),
  project_id: z.custom<ProjectId>((value) => isId("prj", value)).nullable(),
  title: z.string(),
  model_id: z.custom<SummaryState["modelId"]>((value) => isId("mdl", value)),
  protocol: protocolSchema.nullable(),
  reasoning: reasoningSchema,
  created_at: z.number(),
  last_activity_at: z.number(),
  last_turn_id: z.custom<TurnId>((value) => isId("trn", value)).nullable(),
  last_turn_status: z.enum(["running", "completed", "interrupted", "failed"]).nullable(),
  last_turn_interrupt_reason: interruptReasonSchema.nullable(),
  parent_session_id: z.custom<SessionId>((value) => isId("ses", value)).nullable(),
  kind: z.enum(["root", "subagent"]),
  agent_role: z.string().nullable(),
  delegation_depth: z.number().int().min(0),
  worktree_id: z.custom<WorktreeId>((value) => isId("wkt", value)).nullable(),
  worktree_path: z.string().nullable(),
  worktree_branch: z.string().nullable(),
  worktree_base_branch: z.string().nullable(),
  worktree_inherited: z.union([z.literal(0), z.literal(1)]),
  archived_at: z.number().nullable(),
  pinned: z.number().int(),
  tags_json: z.string(),
  executor_json: z.string().nullable().optional(),
});

const queueRow = z.object({
  id: z.custom<QueuedMessageId>((value) => isId("que", value)),
  session_id: z.custom<SessionId>((value) => isId("ses", value)),
  mode: z.enum(["steer", "queue"]),
  position: z.number().int(),
  text: z.string(),
  attachments_json: z.string().nullable().optional(),
  paused: z.number().int().optional(),
  blocked_reason: z.string().nullable(),
  actor: z.enum(["human", "subagent", "schedule", "channel", "system"]).nullable().optional(),
  created_at: z.number(),
  updated_at: z.number(),
});

function parseAttachmentsJson(raw: string | null | undefined): UserAttachment[] | undefined {
  if (typeof raw !== "string" || raw === "" || raw === "[]") return undefined;
  try {
    const parsed = z.array(userAttachmentSchema).safeParse(JSON.parse(raw));
    return parsed.success && parsed.data.length > 0 ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function parseTagsJson(raw: string): string[] {
  if (raw === "" || raw === "[]") return [];
  try {
    const parsed = z.array(z.string()).safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : [];
  } catch {
    return [];
  }
}

function parseExecutorJson(raw: string | null | undefined): SummaryState["executor"] {
  if (typeof raw !== "string" || raw === "") return null;
  try {
    const parsed = sessionExecutorRefSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

function toSummary(raw: Record<string, unknown>): SummaryState {
  const parsed = summaryRow.safeParse(raw);
  const row = parsed.success ? parsed.data : undefined;
  if (row === undefined || (row.last_turn_id === null) !== (row.last_turn_status === null)) {
    throw new Error(`sessions_summary has a malformed row: ${String(raw.session_id)}`);
  }
  const reason = row.last_turn_interrupt_reason;
  const worktree =
    row.worktree_id !== null &&
    row.worktree_path !== null &&
    row.worktree_branch !== null &&
    row.worktree_base_branch !== null
      ? {
          id: row.worktree_id,
          path: row.worktree_path,
          branch: row.worktree_branch,
          baseBranch: row.worktree_base_branch,
          ...(row.worktree_inherited === 1 ? { inherited: true } : {}),
        }
      : null;
  return {
    sessionId: row.session_id,
    projectId: row.project_id,
    title: row.title,
    modelId: row.model_id,
    protocol: row.protocol,
    reasoning: row.reasoning,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at,
    lastTurn:
      row.last_turn_id === null || row.last_turn_status === null
        ? null
        : {
            id: row.last_turn_id,
            status: row.last_turn_status,
            ...(reason === null ? {} : { interruptReason: reason }),
          },
    parentSessionId: row.parent_session_id,
    kind: row.kind,
    agentRole: row.agent_role,
    delegationDepth: row.delegation_depth,
    worktree,
    archivedAt: row.archived_at,
    pinned: row.pinned !== 0,
    tags: parseTagsJson(row.tags_json),
    executor: parseExecutorJson(row.executor_json),
  };
}

function toQueuedMessage(raw: Record<string, unknown>): QueuedMessage {
  const parsed = queueRow.safeParse(raw);
  if (!parsed.success) throw new Error(`sessions_queued_message has a malformed row: ${String(raw.id)}`);
  const row = parsed.data;
  const attachments = parseAttachmentsJson(row.attachments_json);
  return {
    id: row.id,
    sessionId: row.session_id,
    mode: row.mode,
    position: row.position,
    text: row.text,
    ...(attachments === undefined ? {} : { attachments }),
    ...(row.paused === 1 ? { paused: true } : {}),
    ...(row.blocked_reason !== null ? { blockedReason: row.blocked_reason } : {}),
    ...(row.actor !== null && row.actor !== undefined ? { actor: row.actor } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface SessionStoreOptions extends FoldContentOptions {
  onEventsCommitted?: (sessionId: SessionId, events: readonly SessionEvent[], summary: SummaryState) => void;
}

function freezeEvent(event: SessionEvent): SessionEvent {
  const stack: object[] = [event];
  while (stack.length) {
    const current = stack.pop();
    if (!current || Object.isFrozen(current)) continue;
    Object.freeze(current);
    for (const v of Object.values(current)) if (v !== null && typeof v === "object") stack.push(v);
  }
  return event;
}

/** Search reads immutable event ranges, never materializing history pages or replaying a session. */
export function createSearchReader(
  storage: Pick<StorageService, "prepare">,
): Pick<SessionStore, "listSearchHeads" | "readSearchPage"> {
  // A reverse primary-key seek per summary avoids grouping every event in the database.
  const heads = storage.prepare(`SELECT s.session_id, COALESCE((
    SELECT e.seq FROM sessions_event AS e WHERE e.session_id=s.session_id ORDER BY e.seq DESC LIMIT 1
  ),0) AS through_seq FROM sessions_summary AS s`);
  // The outline holds the complete control bodies. Only message and tool pages need the table's large JSON.
  const page = (controlsOnly: boolean) =>
    storage.prepare(`SELECT seq,type,turn_id,created_at,${controlsOnly ? outlineBody : "body_json"} AS body_json
    FROM sessions_event INDEXED BY sessions_event_outline
    WHERE session_id=? AND seq>? AND seq<=? AND ${outlineKinds}
      AND type IN ('session.rewound','session.forked','turn.started'${controlsOnly ? "" : ",'user.message','assistant.message','tool.result'"})
      AND (type <> 'turn.started' OR (${outlineBody}) IS NULL OR json_type(${outlineBody},'$.retryOf') IS NOT NULL)
    ORDER BY seq LIMIT ?`);
  const full = page(false);
  const controls = page(true);
  return {
    listSearchHeads() {
      const result = new Map<SessionId, number>();
      for (const { session_id, through_seq } of heads.iterate()) {
        if (!isId("ses", session_id) || typeof through_seq !== "number") throw new Error("Malformed search head");
        result.set(session_id, through_seq);
      }
      return result;
    },
    readSearchPage(sessionId, afterSeq, throughSeq, limit, controlsOnly = false) {
      if (!Number.isSafeInteger(limit) || limit < 1)
        throw new RangeError("Search page limit must be a positive integer");
      const rows = controlsOnly ? controls : full;
      const result: SessionEvent[] = [];
      let bytes = 0;
      for (const { seq, type, turn_id, created_at, body_json } of rows.iterate(
        sessionId,
        afterSeq,
        throughSeq,
        limit,
      )) {
        if (typeof body_json !== "string") throw new Error("Malformed search event body");
        bytes += Buffer.byteLength(body_json);
        // Always admit the first event. Otherwise a single large result could strand the cursor.
        if (bytes > SEARCH_PAGE_BYTES && result.length) break;
        result.push(decodeEvent(sessionId, { seq, type, turn_id, created_at, body_json }));
        if (bytes >= SEARCH_PAGE_BYTES) break;
      }
      return result;
    },
  };
}

/** Compiles the statements and returns the store. The migration has run. */
export function createSessionStore(storage: StorageService, options?: SessionStoreOptions): SessionStore {
  const selectLastSeq = storage.prepare(
    "SELECT seq FROM sessions_event WHERE session_id = ? ORDER BY seq DESC LIMIT 1",
  );
  const insertEvent = storage.prepare(
    "INSERT INTO sessions_event (session_id, seq, type, turn_id, created_at, body_json) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectEvents = storage.prepare(
    `SELECT ${EVENT_COLUMNS} FROM sessions_event WHERE session_id = ? AND seq > ? ORDER BY seq`,
  );
  const selectLastRewindSeq = storage.prepare(
    "SELECT max(seq) AS seq FROM sessions_event WHERE session_id = ? AND type = 'session.rewound'",
  );
  const selectLatestCompaction = storage.prepare(
    "SELECT seq, body_json FROM sessions_event WHERE session_id = ? AND type = 'compaction.completed' AND seq > ? ORDER BY seq DESC LIMIT 1",
  );
  const selectActiveCheckpointEvents = storage.prepare(
    `SELECT ${EVENT_COLUMNS} FROM sessions_event WHERE session_id = ? AND (
      seq >= ?
      OR type IN ('session.created', 'session.forked')
      OR seq = (SELECT max(seq) FROM sessions_event WHERE session_id = ? AND seq < ? AND type = 'system.snapshot')
      OR seq = (SELECT max(seq) FROM sessions_event WHERE session_id = ? AND seq < ? AND type = 'tools.declared')
    ) ORDER BY seq`,
  );
  selectActiveCheckpointEvents.setReturnArrays(true);
  const selectTurnEvent = storage.prepare(
    "SELECT seq FROM sessions_event WHERE session_id = ? AND turn_id = ? LIMIT 1",
  );
  const selectMessage = storage.prepare(
    `SELECT type,${outlineBody} AS outline FROM sessions_event INDEXED BY sessions_event_outline
    WHERE session_id=? AND seq=? AND turn_id=? AND ${outlineKinds}
    AND type IN ('user.message','assistant.message','tool.result')`,
  );
  const todoItem = storage.prepare(
    "SELECT body_json ->> '$.itemId' AS item_id FROM sessions_event WHERE session_id=? AND seq=?",
  );
  const deleteEvents = storage.prepare("DELETE FROM sessions_event WHERE session_id = ?");
  const selectSummary = storage.prepare(`SELECT ${SUMMARY_COLUMNS} FROM sessions_summary WHERE session_id = ?`);
  const selectSummaries = storage.prepare(`SELECT ${SUMMARY_COLUMNS} FROM sessions_summary`);
  const selectWorktreeSummaries = storage.prepare(
    `SELECT ${SUMMARY_COLUMNS} FROM sessions_summary WHERE worktree_id IS NOT NULL AND worktree_path IS NOT NULL ORDER BY worktree_id`,
  );
  const recoveryCandidates = storage.prepare(`SELECT ${SUMMARY_COLUMNS} FROM sessions_summary WHERE session_id IN (
    SELECT session_id FROM sessions_summary WHERE last_turn_status = 'running'
    UNION SELECT session_id FROM sessions_queued_message WHERE paused = 0
    UNION SELECT session_id FROM sessions_pending_compaction
  )`);
  const recoveryEvents = storage.prepare(`SELECT ${EVENT_COLUMNS} FROM sessions_event
    WHERE session_id = ? AND seq IN (
      SELECT seq FROM sessions_event WHERE session_id = ? AND turn_id = ?
      UNION SELECT seq FROM sessions_pending_compaction WHERE session_id = ?
    ) ORDER BY seq`);
  const upsertSummary = storage.prepare(
    `INSERT INTO sessions_summary (${SUMMARY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
      "ON CONFLICT (session_id) DO UPDATE SET title = excluded.title, model_id = excluded.model_id, " +
      "protocol = excluded.protocol, reasoning = excluded.reasoning, last_activity_at = excluded.last_activity_at, " +
      "last_turn_id = excluded.last_turn_id, last_turn_status = excluded.last_turn_status, " +
      "last_turn_interrupt_reason = excluded.last_turn_interrupt_reason, " +
      "worktree_id = excluded.worktree_id, worktree_path = excluded.worktree_path, " +
      "worktree_branch = excluded.worktree_branch, worktree_base_branch = excluded.worktree_base_branch, " +
      "worktree_inherited = excluded.worktree_inherited, " +
      "archived_at = excluded.archived_at, pinned = excluded.pinned, tags_json = excluded.tags_json, " +
      "executor_json = excluded.executor_json",
  );
  const deleteSummary = storage.prepare("DELETE FROM sessions_summary WHERE session_id = ?");
  const selectDraft = storage.prepare(
    "SELECT text, attachments_json, quotes_json, revision FROM sessions_draft WHERE kind = ? AND target_id = ?",
  );
  const upsertDraft = storage.prepare(
    "INSERT INTO sessions_draft (kind, target_id, text, attachments_json, quotes_json) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (kind, target_id) DO UPDATE SET text = excluded.text, attachments_json = excluded.attachments_json, quotes_json=excluded.quotes_json, revision = revision + 1",
  );
  const readDraft = (kind: DraftKind, targetId: string): DraftRecord => {
    const row = selectDraft.get(kind, targetId);
    if (!row) return { text: "", revision: 0 };
    const attachments = parseAttachmentsJson(String(row.attachments_json));
    const quotes = draftQuotesSchema.parse(JSON.parse(String(row.quotes_json)));
    return {
      text: String(row.text),
      revision: Number(row.revision),
      ...(attachments?.length ? { attachments } : {}),
      ...(quotes.length ? { quotes } : {}),
    };
  };
  const deleteDraft = storage.prepare("DELETE FROM sessions_draft WHERE kind = ? AND target_id = ?");
  const selectDraftProjects = storage.prepare(
    "SELECT target_id FROM sessions_draft WHERE kind = 'new' AND target_id <> ''",
  );

  const selectAllQueue = storage.prepare(
    `SELECT ${QUEUE_COLUMNS} FROM sessions_queued_message WHERE session_id = ? ORDER BY CASE mode WHEN 'steer' THEN 0 ELSE 1 END, position ASC`,
  );
  const selectModeQueue = storage.prepare(
    `SELECT ${QUEUE_COLUMNS} FROM sessions_queued_message WHERE session_id = ? AND mode = ? ORDER BY position ASC`,
  );
  const selectQueueById = storage.prepare(
    `SELECT ${QUEUE_COLUMNS} FROM sessions_queued_message WHERE session_id = ? AND id = ?`,
  );
  const selectMaxPos = storage.prepare(
    "SELECT COALESCE(MAX(position), -1) AS max_pos FROM sessions_queued_message WHERE session_id = ? AND mode = ?",
  );
  const selectMinPos = storage.prepare(
    "SELECT COALESCE(MIN(position), 0) AS min_pos FROM sessions_queued_message WHERE session_id = ? AND mode = ?",
  );
  const insertQueue = storage.prepare(
    "INSERT INTO sessions_queued_message (id, session_id, mode, position, text, attachments_json, paused, actor, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)",
  );
  const updateQueue = storage.prepare(
    "UPDATE sessions_queued_message SET text = ?, mode = ?, position = ?, updated_at = ? WHERE session_id = ? AND id = ?",
  );
  const promoteQueueStmt = storage.prepare(
    "UPDATE sessions_queued_message SET text = ?, mode = ?, position = ?, paused = 0, blocked_reason = NULL, updated_at = ? WHERE session_id = ? AND id = ?",
  );
  const blockQueueItem = storage.prepare(
    "UPDATE sessions_queued_message SET paused=1,blocked_reason=?,updated_at=MAX(updated_at+1,?) WHERE session_id=? AND id=?",
  );
  const pauseQueueStmt = storage.prepare(
    "UPDATE sessions_queued_message SET paused = 1 WHERE session_id = ? AND paused = 0",
  );
  const deleteQueueItem = storage.prepare("DELETE FROM sessions_queued_message WHERE session_id = ? AND id = ?");
  const deleteQueueBySession = storage.prepare("DELETE FROM sessions_queued_message WHERE session_id = ?");

  function decode(sessionId: SessionId, raw: Record<string, unknown>): SessionEvent {
    const { seq, type, turn_id, created_at, body_json } = raw;
    return decodeEvent(sessionId, { seq, type, turn_id, created_at, body_json });
  }

  function lastSeq(sessionId: SessionId): number {
    const seq = selectLastSeq.get(sessionId)?.seq;
    return typeof seq === "number" ? seq : 0;
  }

  function summary(sessionId: SessionId): SummaryState | undefined {
    const raw = selectSummary.get(sessionId);
    return raw === undefined ? undefined : toSummary(raw);
  }

  // Stream positional rows: a large rebuild must not retain a second copy of every JSON body.
  selectEvents.setReturnArrays(true);
  // A lease permits sharing immutable decoded rows. Keep only a bounded set of hot prefixes
  // between turns. Oversized or evicted active logs can still be reused until the next GC.
  type TurnLog = { rows: SessionEvent[]; bytes: number };
  const activeLogs = new Map<SessionId, { ref?: WeakRef<TurnLog> }>();
  const recentLogs = new Map<SessionId, TurnLog>();
  const maxLogBytes = 32 * 1024 * 1024;
  let recentBytes = 0;
  function forgetLog(id: SessionId) {
    const log = recentLogs.get(id);
    if (log && recentLogs.delete(id)) recentBytes -= log.bytes;
  }

  function invalidateLog(id: SessionId) {
    forgetLog(id);
    const slot = activeLogs.get(id);
    if (slot) delete slot.ref;
  }

  function rememberLog(id: SessionId, log: TurnLog) {
    forgetLog(id);
    if (log.bytes > maxLogBytes) return;
    while (recentLogs.size >= 8 || recentBytes + log.bytes > maxLogBytes) {
      const oldest = recentLogs.keys().next().value;
      if (oldest === undefined) break;
      forgetLog(oldest);
    }
    recentLogs.set(id, log);
    recentBytes += log.bytes;
  }

  function retainTurnEvents(sessionId: SessionId) {
    const cached = recentLogs.get(sessionId);
    if (cached) rememberLog(sessionId, cached);
    const slot = cached ? { ref: new WeakRef(cached) } : {};
    activeLogs.set(sessionId, slot);
    return () => {
      if (activeLogs.get(sessionId) === slot) activeLogs.delete(sessionId);
    };
  }

  // The history edit/erase triggers invalidate this watermark even when the tail seq is unchanged.
  const prefixWatermark = storage.prepare("SELECT through_seq FROM sessions_history WHERE session_id=?");
  function events(sessionId: SessionId): SessionEvent[] {
    const slot = activeLogs.get(sessionId);
    let cached = slot?.ref?.deref();
    if (cached) {
      const through = prefixWatermark.get(sessionId)?.through_seq;
      if (typeof through !== "number" || through < (cached.rows.at(-1)?.seq ?? 0)) {
        invalidateLog(sessionId);
        cached = undefined;
      }
    }
    const afterSeq = cached?.rows.at(-1)?.seq ?? 0;
    if (cached && lastSeq(sessionId) === afterSeq) return cached.rows.slice();
    // Never extend the shared prefix with a transaction's uncommitted tail.
    const publish = slot && !storage.inTransaction;
    const result = cached?.rows.slice() ?? [];
    let bytes = cached?.bytes ?? 0;
    // node:sqlite's StatementSync declaration does not narrow the row shape after setReturnArrays.
    for (const [seq, type, turn_id, created_at, body_json] of selectEvents.iterate(
      sessionId,
      afterSeq,
    ) as unknown as Iterable<unknown[]>) {
      const event = decodeEvent(sessionId, { seq, type, turn_id, created_at, body_json });
      result.push(slot ? freezeEvent(event) : event);
      // Logical weight: UTF-16 body plus fixed row overhead. Do not serialize decoded objects again.
      if (publish) bytes += 256 + 2 * (body_json as string).length;
    }
    if (publish) {
      const log = { rows: result, bytes };
      slot.ref = new WeakRef(log);
      rememberLog(sessionId, log);
      return result.slice();
    }
    return result;
  }

  function eventsFromActiveCheckpoint(sessionId: SessionId): SessionEvent[] {
    const slot = activeLogs.get(sessionId);
    const cached = slot?.ref?.deref();
    if (cached) {
      const through = prefixWatermark.get(sessionId)?.through_seq;
      if (typeof through === "number" && through >= (cached.rows.at(-1)?.seq ?? 0)) {
        return events(sessionId);
      }
    }
    const rewindRow = selectLastRewindSeq.get(sessionId);
    const afterRewind = typeof rewindRow?.seq === "number" ? rewindRow.seq : 0;
    const compRow = selectLatestCompaction.get(sessionId, afterRewind);
    if (compRow !== undefined && typeof compRow.body_json === "string") {
      try {
        const parsed = JSON.parse(compRow.body_json) as { status?: unknown; firstKeptSeq?: unknown };
        if (
          parsed.status === "completed" &&
          typeof parsed.firstKeptSeq === "number" &&
          Number.isInteger(parsed.firstKeptSeq) &&
          typeof compRow.seq === "number"
        ) {
          const minSeq = Math.min(compRow.seq, parsed.firstKeptSeq);
          if (minSeq <= 32) return events(sessionId);
          const out: SessionEvent[] = [];
          for (const [seq, type, turn_id, created_at, body_json] of selectActiveCheckpointEvents.iterate(
            sessionId,
            minSeq,
            sessionId,
            minSeq,
            sessionId,
            minSeq,
          ) as unknown as Iterable<unknown[]>) {
            out.push(decodeEvent(sessionId, { seq, type, turn_id, created_at, body_json }));
          }
          return out;
        }
      } catch {
        // Fall through to full event load on malformed body JSON.
      }
    }
    return events(sessionId);
  }

  const history = createHistoryProjection(storage, events, lastSeq, invalidateLog, options);

  function appendAfter<T>(
    sessionId: SessionId,
    now: number,
    after: number,
    start: SummaryState | undefined,
    fn: (append: Append) => T,
  ): { result: T; summary: SummaryState; committed: SessionEvent[] } {
    let seq = after;
    let state = start;
    const committed: SessionEvent[] = [];
    const result = fn((event) => {
      seq += 1;
      insertEvent.run(sessionId, seq, event.type, event.turnId, now, JSON.stringify(event.body));
      const saved = { ...event, seq, createdAt: now };
      committed.push(saved);
      state =
        saved.type === "session.rewound"
          ? foldSummary(sessionId, events(sessionId))
          : applyToSummary(state, sessionId, saved);
      return saved;
    });
    if (state === undefined) throw new Error(`Session ${sessionId}: written without session.created`);
    const turn = state.lastTurn;
    const wt = state.worktree;
    upsertSummary.run(
      state.sessionId,
      state.projectId,
      state.title,
      state.modelId,
      state.protocol,
      state.reasoning,
      state.createdAt,
      state.lastActivityAt,
      turn?.id ?? null,
      turn?.status ?? null,
      turn?.interruptReason ?? null,
      state.parentSessionId,
      state.kind,
      state.agentRole,
      state.delegationDepth,
      wt?.id ?? null,
      wt?.path ?? null,
      wt?.branch ?? null,
      wt?.baseBranch ?? null,
      wt === null || wt.inherited === true ? 1 : 0,
      state.archivedAt,
      state.pinned ? 1 : 0,
      JSON.stringify(state.tags),
      state.executor === null ? null : JSON.stringify(state.executor),
    );
    history.commit(sessionId, after, committed);
    return { result, summary: state, committed };
  }

  function listQueue(
    sessionId: SessionId,
    mode?: QueueMode,
    listOptions?: { excludePaused?: boolean },
  ): QueuedMessage[] {
    const rows = mode === undefined ? selectAllQueue.all(sessionId) : selectModeQueue.all(sessionId, mode);
    const items = rows.map((raw) => toQueuedMessage(raw));
    return listOptions?.excludePaused === true ? items.filter((m) => m.paused !== true) : items;
  }

  return {
    write(sessionId, now, fn) {
      const written = storage.transaction(() =>
        appendAfter(sessionId, now, lastSeq(sessionId), summary(sessionId), fn),
      );
      if (written.committed.length > 0) {
        options?.onEventsCommitted?.(sessionId, written.committed, written.summary);
      }
      return { result: written.result, summary: written.summary };
    },
    writeAndConsumeQueued(sessionId, now, expected, fn) {
      const written = storage.transaction(() => {
        const raw = selectQueueById.get(sessionId, expected.id);
        if (raw === undefined) return undefined;
        const live = toQueuedMessage(raw);
        if (!queuedMessageMatchesVersion(live, expected)) return undefined;
        deleteQueueItem.run(sessionId, expected.id);
        return appendAfter(sessionId, now, lastSeq(sessionId), summary(sessionId), fn);
      });
      if (written === undefined) return undefined;
      if (written.committed.length > 0) {
        options?.onEventsCommitted?.(sessionId, written.committed, written.summary);
      }
      return { result: written.result, summary: written.summary };
    },
    writeAndDrainSteer(sessionId, now, expectedSteers, fn, blockedReason) {
      if (expectedSteers.length === 0) return undefined;
      const expectedById = new Map<QueuedMessageId, QueuedMessage>();
      for (const item of expectedSteers) {
        expectedById.set(item.id, item);
      }
      const written = storage.transaction(() => {
        const liveSteers = listQueue(sessionId, "steer", { excludePaused: true });
        const matched: QueuedMessage[] = [];
        // Preserve queue order: consume only the leading contiguous prefix whose live versions match checked snapshots.
        for (const live of liveSteers) {
          const expected = expectedById.get(live.id);
          if (expected === undefined || !queuedMessageMatchesVersion(live, expected)) break;
          matched.push(live);
        }
        if (matched.length === 0) return undefined;
        for (const item of matched) {
          const reason = blockedReason?.(item);
          if (reason !== undefined) blockQueueItem.run(reason, now, sessionId, item.id);
          else deleteQueueItem.run(sessionId, item.id);
        }
        const appended = appendAfter(sessionId, now, lastSeq(sessionId), summary(sessionId), (append) =>
          fn(matched, append),
        );
        return { steers: matched, ...appended };
      });
      if (written === undefined) return undefined;
      if (written.committed.length > 0) {
        options?.onEventsCommitted?.(sessionId, written.committed, written.summary);
      }
      return { steers: written.steers, result: written.result, summary: written.summary };
    },
    fork(input, fn) {
      const { sourceId, targetId, throughSeq, now, draft, draftAttachments = [], createdOverride } = input;
      const written = storage.transaction(() => {
        // Project active branch FIRST (so `session.rewound` after `throughSeq` still excises rewound dead turns),
        // then slice `seq <= throughSeq` preserving original `seq` numbers for `compaction.completed.firstKeptSeq`.
        const activeAll = projectActiveEvents(events(sourceId)).filter((e) => e.seq <= throughSeq);
        const activePrefix: SessionEvent[] = [];
        for (const evt of activeAll) {
          if (createdOverride !== undefined) {
            if (evt.type === "session.forked") {
              // Never inherit an ancestor root-fork event into a forked subagent; otherwise foldSummary resets
              // kind/parentSessionId/delegationDepth/worktree back to an independent root session.
              continue;
            }
            if (evt.type === "session.created") {
              // Strip parent's worktree & external ACP executor unless explicitly supplied by `createdOverride` (P1-13).
              const { worktree: _inheritedWorktree, executor: _inheritedExecutor, ...baseBody } = evt.body;
              const mergedBody = { ...baseBody, ...createdOverride };
              if (createdOverride.worktree === undefined) {
                delete mergedBody.worktree;
              }
              if (createdOverride.executor === undefined) {
                delete mergedBody.executor;
              }
              activePrefix.push({ ...evt, createdAt: now, body: mergedBody });
              continue;
            }
            if (evt.type === "session.executor_changed") {
              // Never inherit parent's historical external executor swaps into a forked subagent/Swarm worker.
              continue;
            }
            if (evt.type === "session.meta_updated") {
              // Parent's historical worktree/pin/archive/tags mutations must never overwrite a forked subagent's own state.
              const { worktree: _wt, pinned: _pin, archivedAt: _arc, tags: _tags, ...rest } = evt.body;
              if (Object.keys(rest).length === 0) continue;
              activePrefix.push({ ...evt, body: rest });
              continue;
            }
          }
          activePrefix.push(evt);
        }
        input.preparePrefix?.(activePrefix);
        for (const evt of activePrefix) {
          insertEvent.run(targetId, evt.seq, evt.type, evt.turnId, evt.createdAt, JSON.stringify(evt.body));
        }
        const inherited = foldSummary(targetId, activePrefix);
        const appended = appendAfter(targetId, now, throughSeq, inherited, (append) => fn(append, inherited));
        if (draft !== "" || draftAttachments.length > 0) {
          upsertDraft.run("session", targetId, draft, JSON.stringify(draftAttachments), "[]");
        }
        return appended;
      });
      if (written.committed.length > 0) {
        options?.onEventsCommitted?.(targetId, written.committed, written.summary);
      }
      return { result: written.result, summary: written.summary };
    },
    ...createSearchReader(storage),
    events,
    eventsFromActiveCheckpoint,
    retainTurnEvents,
    history,
    lastSeq,
    messageItemId(sessionId, turnId, seq, toolResult = false) {
      const row = selectMessage.get(sessionId, seq, turnId);
      if (!row || (row.type === "tool.result") !== toolResult) return;
      const id =
        row.type === "user.message"
          ? row.outline
          : typeof row.outline === "string"
            ? JSON.parse(row.outline)[0]
            : todoItem.get(sessionId, seq)?.item_id;
      return isId("itm", id) ? id : undefined;
    },
    hasTurn: (sessionId, turnId) => selectTurnEvent.get(sessionId, turnId) !== undefined,
    titleMarks(sessionId) {
      const marks = { requested: false, renamedByUser: false };
      for (const event of projectActiveEvents(events(sessionId))) {
        if (event.type === "title.requested") marks.requested = true;
        if (event.type !== "session.renamed") continue;
        if (event.body.source === "user") marks.renamedByUser = true;
        else marks.requested = true;
      }
      return marks;
    },
    summary,
    requireSummary(sessionId) {
      const state = summary(sessionId);
      if (state === undefined) {
        throw new SokamiError(SessionErrorCode.notFound, "the session does not exist", { details: { sessionId } });
      }
      return state;
    },
    summaries: () => selectSummaries.all().map(toSummary),
    worktreeSummaries: () => selectWorktreeSummaries.all().map(toSummary),
    recoveryCandidates: () => recoveryCandidates.all().map(toSummary),
    recoveryEvents: (sessionId, turnId) =>
      recoveryEvents.all(sessionId, sessionId, turnId, sessionId).map((row) => decode(sessionId, row)),
    remove(sessionId) {
      activeLogs.delete(sessionId);
      forgetLog(sessionId);
      storage.transaction(() => {
        deleteEvents.run(sessionId);
        deleteSummary.run(sessionId);
        deleteDraft.run("session", sessionId);
        deleteQueueBySession.run(sessionId);
      });
      history.release(sessionId);
    },
    draft: readDraft,
    pendingResourceIds() {
      // Read the current committed inputs only during collection. No second reference list to reconcile on crash.
      const pending = new Set<ResourceId>();
      const rows = storage.prepare(`SELECT attachments_json FROM sessions_draft WHERE attachments_json <> '[]'
        UNION ALL SELECT attachments_json FROM sessions_queued_message WHERE attachments_json IS NOT NULL`);
      for (const { attachments_json } of rows.iterate()) {
        const attachments = z.array(userAttachmentSchema).parse(JSON.parse(String(attachments_json)));
        for (const attachment of attachments) pending.add(attachment.resourceId);
      }
      return pending;
    },
    setDraft(kind, targetId, text, attachments, expectedRevision, attach, quotes = []) {
      return storage.transaction(() => {
        const current = readDraft(kind, targetId);
        if (current.revision !== expectedRevision) {
          throw new SokamiError("draft.conflict", "Draft changed on another client", {
            details: { currentRevision: current.revision },
          });
        }
        attach();
        upsertDraft.run(kind, targetId, text, JSON.stringify(attachments), JSON.stringify(quotes));
        return current.revision + 1;
      });
    },
    deleteProjectDraft(id) {
      deleteDraft.run("new", id);
    },
    draftProjects() {
      const ids: ProjectId[] = [];
      for (const row of selectDraftProjects.all()) {
        if (isId("prj", row.target_id)) ids.push(row.target_id);
      }
      return ids;
    },
    listQueue,
    pauseQueue(sessionId) {
      const result = pauseQueueStmt.run(sessionId);
      return Number(result.changes) > 0;
    },
    getQueuedMessage(sessionId, messageId) {
      const raw = selectQueueById.get(sessionId, messageId);
      return raw === undefined ? undefined : toQueuedMessage(raw);
    },
    enqueueMessage(sessionId, input) {
      return storage.transaction(() => {
        const currentCount = selectAllQueue.all(sessionId).length;
        if (currentCount >= 64) {
          throw new SokamiError(QueueErrorCode.limitExceeded, "session message queue limit (64) exceeded", {
            details: { sessionId, limit: 64 },
          });
        }
        const maxRow = selectMaxPos.get(sessionId, input.mode) as { max_pos?: unknown } | undefined;
        const position = (typeof maxRow?.max_pos === "number" ? maxRow.max_pos : -1) + 1;
        const id = newId("que", input.now);
        const attachments =
          input.attachments !== undefined && input.attachments.length > 0 ? input.attachments : undefined;
        const attJson = attachments === undefined ? null : JSON.stringify(attachments);
        insertQueue.run(
          id,
          sessionId,
          input.mode,
          position,
          input.text,
          attJson,
          input.actor ?? null,
          input.now,
          input.now,
        );
        const message = {
          id,
          sessionId,
          mode: input.mode,
          position,
          text: input.text,
          ...(attachments === undefined ? {} : { attachments }),
          ...(input.actor === undefined ? {} : { actor: input.actor }),
          createdAt: input.now,
          updatedAt: input.now,
        };
        input.onPersist?.(message);
        return message;
      });
    },
    updateQueuedMessage(sessionId, messageId, patch) {
      return storage.transaction(() => {
        const raw = selectQueueById.get(sessionId, messageId);
        if (raw === undefined) {
          throw new SokamiError(QueueErrorCode.notFound, "queued message does not exist", {
            details: { sessionId, messageId },
          });
        }
        const current = toQueuedMessage(raw);
        const nextMode = patch.mode ?? current.mode;
        const nextText = patch.text ?? current.text;
        let nextPosition = current.position;
        if (nextMode !== current.mode) {
          const maxRow = selectMaxPos.get(sessionId, nextMode) as { max_pos?: unknown } | undefined;
          nextPosition = (typeof maxRow?.max_pos === "number" ? maxRow.max_pos : -1) + 1;
        }
        const nextUpdatedAt = Math.max(patch.now, current.updatedAt + 1);
        updateQueue.run(nextText, nextMode, nextPosition, nextUpdatedAt, sessionId, messageId);
        return { ...current, mode: nextMode, text: nextText, position: nextPosition, updatedAt: nextUpdatedAt };
      });
    },
    removeQueuedMessage(sessionId, messageId) {
      const result = deleteQueueItem.run(sessionId, messageId);
      if (result.changes === 0) {
        throw new SokamiError(QueueErrorCode.notFound, "queued message does not exist", {
          details: { sessionId, messageId },
        });
      }
    },
    restoreQueuedDraft(sessionId, messageId, updatedAt, expectedRevision) {
      return storage.transaction(() => {
        const row = selectQueueById.get(sessionId, messageId);
        if (!row || row.updated_at !== updatedAt || row.paused !== 1)
          throw new SokamiError(QueueErrorCode.notFound, "The paused message has changed");
        const current = readDraft("session", sessionId);
        if (
          current.revision !== expectedRevision ||
          current.text ||
          current.attachments?.length ||
          current.quotes?.length
        )
          throw new SokamiError("draft.conflict", "Save or clear the current draft first");
        const msg = toQueuedMessage(row);
        upsertDraft.run("session", sessionId, msg.text, JSON.stringify(msg.attachments ?? []), "[]");
        deleteQueueItem.run(sessionId, messageId);
        return current.revision + 1;
      });
    },
    blockQueuedMessageIfMatches(sessionId, expected, reason, now) {
      return storage.transaction(() => {
        const raw = selectQueueById.get(sessionId, expected.id);
        if (raw === undefined) return false;
        const live = toQueuedMessage(raw);
        if (!queuedMessageMatchesVersion(live, expected)) return false;
        const result = blockQueueItem.run(reason, now, sessionId, expected.id);
        return Number(result.changes) > 0;
      });
    },
    promoteQueuedMessage(sessionId, messageId, mode, now) {
      return storage.transaction(() => {
        const raw = selectQueueById.get(sessionId, messageId);
        if (raw === undefined) {
          throw new SokamiError(QueueErrorCode.notFound, "queued message does not exist", {
            details: { sessionId, messageId },
          });
        }
        const current = toQueuedMessage(raw);
        const targetMode = mode ?? current.mode;
        const minRow = selectMinPos.get(sessionId, targetMode) as { min_pos?: unknown } | undefined;
        const nextPosition = (typeof minRow?.min_pos === "number" ? minRow.min_pos : 0) - 1;
        const nextUpdatedAt = Math.max(now, current.updatedAt + 1);
        promoteQueueStmt.run(current.text, targetMode, nextPosition, nextUpdatedAt, sessionId, messageId);
        return listQueue(sessionId);
      });
    },
    peekNextQueued(sessionId) {
      // Drain any active (non-paused) `steer` messages stranded during `finishTurn`'s async `onTurnFinishing` window before `queue` messages.
      return (
        listQueue(sessionId, "steer", { excludePaused: true })[0] ??
        listQueue(sessionId, "queue", { excludePaused: true })[0]
      );
    },
  };
}
