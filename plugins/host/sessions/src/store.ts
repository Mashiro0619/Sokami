// The four tables of `sessions`: event log, summaries, drafts, and pending Steer/Queue messages.

import {
  isId,
  newId,
  type ProjectId,
  type QueuedMessageId,
  type SessionId,
  SokamiError,
  type TurnId,
  type WorktreeId,
} from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import {
  decodeEvent,
  type EventOf,
  type NewEvent,
  protocolSchema,
  reasoningSchema,
  type SessionEvent,
  userAttachmentSchema,
} from "./events.ts";
import { applyToSummary, foldSummary, type SummaryState } from "./fold-events.ts";
import {
  type QueuedMessage,
  QueueErrorCode,
  type QueueMode,
  SessionErrorCode,
  type UserAttachment,
} from "./protocol.ts";

/** Appends one event to the session being written and returns it as saved. */
export type Append = <E extends NewEvent>(event: E) => E & { seq: number; createdAt: number };

/** Which of a session's two kinds of draft rows: `session` is keyed by the session, `new` by the project or "". */
export type DraftKind = "session" | "new";

/** Reads and writes of the plugin's tables. Every method is synchronous. */
export interface SessionStore {
  write<T>(sessionId: SessionId, now: number, fn: (append: Append) => T): { result: T; summary: SummaryState };
  /** Atomically drains all pending `steer` messages and writes their events in one SQLite transaction. */
  writeAndDrainSteer<T>(
    sessionId: SessionId,
    now: number,
    fn: (steers: QueuedMessage[], append: Append) => T,
  ): { steers: QueuedMessage[]; result: T; summary: SummaryState } | undefined;
  fork<T>(
    input: {
      sourceId: SessionId;
      targetId: SessionId;
      throughSeq: number;
      now: number;
      draft: string;
      draftAttachments?: UserAttachment[];
    },
    fn: (append: Append, inherited: SummaryState) => T,
  ): { result: T; summary: SummaryState };
  events(sessionId: SessionId): SessionEvent[];
  lastSeq(sessionId: SessionId): number;
  hasTurn(sessionId: SessionId, turnId: TurnId): boolean;
  titleMarks(sessionId: SessionId): { requested: boolean; renamedByUser: boolean };
  firstUserMessage(sessionId: SessionId): EventOf<"user.message"> | undefined;
  summary(sessionId: SessionId): SummaryState | undefined;
  requireSummary(sessionId: SessionId): SummaryState;
  summaries(): SummaryState[];
  remove(sessionId: SessionId): void;
  draft(kind: DraftKind, targetId: string): string;
  draftAttachments(kind: DraftKind, targetId: string): UserAttachment[];
  setDraft(kind: DraftKind, targetId: string, text: string, attachments?: UserAttachment[]): void;
  draftProjects(): ProjectId[];
  listQueue(sessionId: SessionId, mode?: QueueMode): QueuedMessage[];
  enqueueMessage(
    sessionId: SessionId,
    input: { mode: QueueMode; text: string; attachments?: UserAttachment[]; now: number },
  ): QueuedMessage;
  updateQueuedMessage(
    sessionId: SessionId,
    messageId: QueuedMessageId,
    patch: { text?: string; mode?: QueueMode; now: number },
  ): QueuedMessage;
  removeQueuedMessage(sessionId: SessionId, messageId: QueuedMessageId): void;
  removeQueuedMessageIfExists(sessionId: SessionId, messageId: QueuedMessageId): boolean;
  promoteQueuedMessage(
    sessionId: SessionId,
    messageId: QueuedMessageId,
    mode: QueueMode | undefined,
    now: number,
  ): QueuedMessage[];
  drainSteer(sessionId: SessionId): QueuedMessage[];
  peekNextQueued(sessionId: SessionId): QueuedMessage | undefined;
  popNextQueued(sessionId: SessionId): QueuedMessage | undefined;
}

const EVENT_COLUMNS = "seq, type, turn_id, created_at, body_json";
const SUMMARY_COLUMNS =
  "session_id, project_id, title, model_id, protocol, reasoning, created_at, last_activity_at, " +
  "last_turn_id, last_turn_status, last_turn_interrupt_reason, " +
  "parent_session_id, kind, agent_role, delegation_depth, " +
  "worktree_id, worktree_path, worktree_branch, worktree_base_branch, " +
  "archived_at, pinned, tags_json";
const QUEUE_COLUMNS = "id, session_id, mode, position, text, attachments_json, created_at, updated_at";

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
  last_turn_interrupt_reason: z.enum(["user", "host_shutdown", "host_restarted"]).nullable(),
  parent_session_id: z.custom<SessionId>((value) => isId("ses", value)).nullable(),
  kind: z.enum(["root", "subagent"]),
  agent_role: z.string().nullable(),
  delegation_depth: z.number().int().min(0),
  worktree_id: z.custom<WorktreeId>((value) => isId("wkt", value)).nullable(),
  worktree_path: z.string().nullable(),
  worktree_branch: z.string().nullable(),
  worktree_base_branch: z.string().nullable(),
  archived_at: z.number().nullable(),
  pinned: z.number().int(),
  tags_json: z.string(),
});

const queueRow = z.object({
  id: z.custom<QueuedMessageId>((value) => isId("que", value)),
  session_id: z.custom<SessionId>((value) => isId("ses", value)),
  mode: z.enum(["steer", "queue"]),
  position: z.number().int(),
  text: z.string(),
  attachments_json: z.string().nullable().optional(),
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
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export interface SessionStoreOptions {
  onEventsCommitted?: (sessionId: SessionId, events: readonly SessionEvent[], summary: SummaryState) => void;
}

/** Compiles the statements and returns the store. The migration has run. */
export function createSessionStore(storage: StorageService, options?: SessionStoreOptions): SessionStore {
  const selectLastSeq = storage.prepare(
    "SELECT seq FROM sessions_event WHERE session_id = ? ORDER BY seq DESC LIMIT 1",
  );
  const insertEvent = storage.prepare(
    "INSERT INTO sessions_event (session_id, seq, type, turn_id, created_at, body_json) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const selectEvents = storage.prepare(`SELECT ${EVENT_COLUMNS} FROM sessions_event WHERE session_id = ? ORDER BY seq`);
  const copyEvents = storage.prepare(
    "INSERT INTO sessions_event (session_id, seq, type, turn_id, created_at, body_json) " +
      "SELECT ?, seq, type, turn_id, created_at, body_json FROM sessions_event WHERE session_id = ? AND seq <= ?",
  );
  const selectTitleMarks = storage.prepare(
    `SELECT ${EVENT_COLUMNS} FROM sessions_event ` +
      "WHERE session_id = ? AND type IN ('title.requested', 'session.renamed') ORDER BY seq",
  );
  const selectFirstUserMessage = storage.prepare(
    `SELECT ${EVENT_COLUMNS} FROM sessions_event WHERE session_id = ? AND type = 'user.message' ORDER BY seq LIMIT 1`,
  );
  const selectTurnEvent = storage.prepare(
    "SELECT seq FROM sessions_event WHERE session_id = ? AND turn_id = ? LIMIT 1",
  );
  const deleteEvents = storage.prepare("DELETE FROM sessions_event WHERE session_id = ?");
  const selectSummary = storage.prepare(`SELECT ${SUMMARY_COLUMNS} FROM sessions_summary WHERE session_id = ?`);
  const selectSummaries = storage.prepare(`SELECT ${SUMMARY_COLUMNS} FROM sessions_summary`);
  const upsertSummary = storage.prepare(
    `INSERT INTO sessions_summary (${SUMMARY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
      "ON CONFLICT (session_id) DO UPDATE SET title = excluded.title, model_id = excluded.model_id, " +
      "protocol = excluded.protocol, reasoning = excluded.reasoning, last_activity_at = excluded.last_activity_at, " +
      "last_turn_id = excluded.last_turn_id, last_turn_status = excluded.last_turn_status, " +
      "last_turn_interrupt_reason = excluded.last_turn_interrupt_reason, " +
      "worktree_id = excluded.worktree_id, worktree_path = excluded.worktree_path, " +
      "worktree_branch = excluded.worktree_branch, worktree_base_branch = excluded.worktree_base_branch, " +
      "archived_at = excluded.archived_at, pinned = excluded.pinned, tags_json = excluded.tags_json",
  );
  const deleteSummary = storage.prepare("DELETE FROM sessions_summary WHERE session_id = ?");
  const selectDraft = storage.prepare(
    "SELECT text, attachments_json FROM sessions_draft WHERE kind = ? AND target_id = ?",
  );
  const upsertDraft = storage.prepare(
    "INSERT INTO sessions_draft (kind, target_id, text, attachments_json) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (kind, target_id) DO UPDATE SET text = excluded.text, attachments_json = excluded.attachments_json",
  );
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
    "INSERT INTO sessions_queued_message (id, session_id, mode, position, text, attachments_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
  );
  const updateQueue = storage.prepare(
    "UPDATE sessions_queued_message SET text = ?, mode = ?, position = ?, updated_at = ? WHERE session_id = ? AND id = ?",
  );
  const deleteQueueItem = storage.prepare("DELETE FROM sessions_queued_message WHERE session_id = ? AND id = ?");
  const deleteQueueByMode = storage.prepare("DELETE FROM sessions_queued_message WHERE session_id = ? AND mode = ?");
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

  const events = (sessionId: SessionId): SessionEvent[] =>
    selectEvents.all(sessionId).map((raw) => decode(sessionId, raw));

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
      state = applyToSummary(state, sessionId, saved);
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
      state.archivedAt,
      state.pinned ? 1 : 0,
      JSON.stringify(state.tags),
    );
    return { result, summary: state, committed };
  }

  function listQueue(sessionId: SessionId, mode?: QueueMode): QueuedMessage[] {
    const rows = mode === undefined ? selectAllQueue.all(sessionId) : selectModeQueue.all(sessionId, mode);
    return rows.map((raw) => toQueuedMessage(raw));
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
    writeAndDrainSteer(sessionId, now, fn) {
      const written = storage.transaction(() => {
        const steers = listQueue(sessionId, "steer");
        if (steers.length === 0) return undefined;
        deleteQueueByMode.run(sessionId, "steer");
        const appended = appendAfter(sessionId, now, lastSeq(sessionId), summary(sessionId), (append) =>
          fn(steers, append),
        );
        return { steers, ...appended };
      });
      if (written === undefined) return undefined;
      if (written.committed.length > 0) {
        options?.onEventsCommitted?.(sessionId, written.committed, written.summary);
      }
      return { steers: written.steers, result: written.result, summary: written.summary };
    },
    fork(input, fn) {
      const { sourceId, targetId, throughSeq, now, draft, draftAttachments = [] } = input;
      const written = storage.transaction(() => {
        copyEvents.run(targetId, sourceId, throughSeq);
        const inherited = foldSummary(targetId, events(targetId));
        const appended = appendAfter(targetId, now, throughSeq, inherited, (append) => fn(append, inherited));
        if (draft !== "" || draftAttachments.length > 0) {
          upsertDraft.run("session", targetId, draft, JSON.stringify(draftAttachments));
        }
        return appended;
      });
      if (written.committed.length > 0) {
        options?.onEventsCommitted?.(targetId, written.committed, written.summary);
      }
      return { result: written.result, summary: written.summary };
    },
    events,
    lastSeq,
    hasTurn: (sessionId, turnId) => selectTurnEvent.get(sessionId, turnId) !== undefined,
    titleMarks(sessionId) {
      const marks = { requested: false, renamedByUser: false };
      for (const raw of selectTitleMarks.all(sessionId)) {
        const event = decode(sessionId, raw);
        if (event.type === "title.requested") marks.requested = true;
        if (event.type !== "session.renamed") continue;
        if (event.body.source === "user") marks.renamedByUser = true;
        else marks.requested = true;
      }
      return marks;
    },
    firstUserMessage(sessionId) {
      const raw = selectFirstUserMessage.get(sessionId);
      const event = raw === undefined ? undefined : decode(sessionId, raw);
      return event?.type === "user.message" ? event : undefined;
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
    remove(sessionId) {
      storage.transaction(() => {
        deleteEvents.run(sessionId);
        deleteSummary.run(sessionId);
        deleteDraft.run("session", sessionId);
        deleteQueueBySession.run(sessionId);
      });
    },
    draft(kind, targetId) {
      const text = selectDraft.get(kind, targetId)?.text;
      return typeof text === "string" ? text : "";
    },
    draftAttachments(kind, targetId) {
      const raw = selectDraft.get(kind, targetId)?.attachments_json;
      return parseAttachmentsJson(typeof raw === "string" ? raw : null) ?? [];
    },
    setDraft(kind, targetId, text, attachments = []) {
      if (text === "" && attachments.length === 0) deleteDraft.run(kind, targetId);
      else upsertDraft.run(kind, targetId, text, JSON.stringify(attachments));
    },
    draftProjects() {
      const ids: ProjectId[] = [];
      for (const row of selectDraftProjects.all()) {
        if (isId("prj", row.target_id)) ids.push(row.target_id);
      }
      return ids;
    },
    listQueue,
    enqueueMessage(sessionId, input) {
      return storage.transaction(() => {
        const maxRow = selectMaxPos.get(sessionId, input.mode) as { max_pos?: unknown } | undefined;
        const position = (typeof maxRow?.max_pos === "number" ? maxRow.max_pos : -1) + 1;
        const id = newId("que", input.now);
        const attachments =
          input.attachments !== undefined && input.attachments.length > 0 ? input.attachments : undefined;
        const attJson = attachments === undefined ? null : JSON.stringify(attachments);
        insertQueue.run(id, sessionId, input.mode, position, input.text, attJson, input.now, input.now);
        return {
          id,
          sessionId,
          mode: input.mode,
          position,
          text: input.text,
          ...(attachments === undefined ? {} : { attachments }),
          createdAt: input.now,
          updatedAt: input.now,
        };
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
        updateQueue.run(nextText, nextMode, nextPosition, patch.now, sessionId, messageId);
        return { ...current, mode: nextMode, text: nextText, position: nextPosition, updatedAt: patch.now };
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
    removeQueuedMessageIfExists(sessionId, messageId) {
      const result = deleteQueueItem.run(sessionId, messageId);
      return Number(result.changes) > 0;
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
        updateQueue.run(current.text, targetMode, nextPosition, now, sessionId, messageId);
        return listQueue(sessionId);
      });
    },
    drainSteer(sessionId) {
      return storage.transaction(() => {
        const items = listQueue(sessionId, "steer");
        if (items.length > 0) deleteQueueByMode.run(sessionId, "steer");
        return items;
      });
    },
    peekNextQueued(sessionId) {
      return listQueue(sessionId, "queue")[0];
    },
    popNextQueued(sessionId) {
      return storage.transaction(() => {
        const items = listQueue(sessionId, "queue");
        const first = items[0];
        if (first === undefined) return undefined;
        deleteQueueItem.run(sessionId, first.id);
        return first;
      });
    },
  };
}
