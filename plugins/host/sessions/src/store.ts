// The three tables of `sessions`: the event log, the summaries kept in step with it, and the drafts.

import { isId, type ProjectId, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { z } from "zod";
import {
  decodeEvent,
  type EventOf,
  type NewEvent,
  protocolSchema,
  reasoningSchema,
  type SessionEvent,
} from "./events.ts";
import { applyToSummary, foldSummary, type SummaryState } from "./fold-events.ts";
import { SessionErrorCode } from "./protocol.ts";

/** Appends one event to the session being written and returns it as saved. */
export type Append = <E extends NewEvent>(event: E) => E & { seq: number; createdAt: number };

/** Which of a session's two kinds of draft rows: `session` is keyed by the session, `new` by the project or "". */
export type DraftKind = "session" | "new";

/** Reads and writes of the plugin's tables. Every method is synchronous. */
export interface SessionStore {
  /**
   * How a session's own events are appended. Runs `fn` in a transaction: the events it appends get consecutive
   * `seq` and the time `now`, and the summary row follows them. Nothing is kept when anything inside throws.
   */
  write<T>(sessionId: SessionId, now: number, fn: (append: Append) => T): { result: T; summary: SummaryState };
  /**
   * The only other way events come to be: copies the source's events up to `throughSeq`, as they are, into the
   * session `targetId`, which must be new, and then appends what `fn` appends, at the time `now`. `fn` gets the
   * summary the copied events add up to. The summary row follows all of them; a `draft` that is not empty
   * becomes the new session's draft. One transaction.
   */
  fork<T>(
    input: { sourceId: SessionId; targetId: SessionId; throughSeq: number; now: number; draft: string },
    fn: (append: Append, inherited: SummaryState) => T,
  ): { result: T; summary: SummaryState };
  /** All events of the session by `seq`. Throws for an event that cannot be read. */
  events(sessionId: SessionId): SessionEvent[];
  /** The `seq` of the session's last event; 0 without events. */
  lastSeq(sessionId: SessionId): number;
  /** Whether the session has an event of this turn. */
  hasTurn(sessionId: SessionId, turnId: TurnId): boolean;
  /**
   * Whether the session's automatic title is spoken for, by a recorded request or by an automatic title that is
   * already there, and whether the user renamed it.
   */
  titleMarks(sessionId: SessionId): { requested: boolean; renamedByUser: boolean };
  /** The session's first `user.message`. */
  firstUserMessage(sessionId: SessionId): EventOf<"user.message"> | undefined;
  summary(sessionId: SessionId): SummaryState | undefined;
  /** The summary, or `session.not_found`. */
  requireSummary(sessionId: SessionId): SummaryState;
  summaries(): SummaryState[];
  /** Deletes the session's events, its summary and its own draft in one transaction. */
  remove(sessionId: SessionId): void;
  /** The draft of a place; empty without one. */
  draft(kind: DraftKind, targetId: string): string;
  /** Saves the draft as it is; an empty one deletes the row. */
  setDraft(kind: DraftKind, targetId: string, text: string): void;
  /** The projects that have a "new session" draft. */
  draftProjects(): ProjectId[];
}

const EVENT_COLUMNS = "seq, type, turn_id, created_at, body_json";
const SUMMARY_COLUMNS =
  "session_id, project_id, title, model_id, protocol, reasoning, created_at, last_activity_at, " +
  "last_turn_id, last_turn_status, last_turn_interrupt_reason";

// Rows come from the disk: checked once here, trusted afterwards.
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
});

function toSummary(raw: Record<string, unknown>): SummaryState {
  const parsed = summaryRow.safeParse(raw);
  const row = parsed.success ? parsed.data : undefined;
  if (row === undefined || (row.last_turn_id === null) !== (row.last_turn_status === null)) {
    throw new Error(`sessions_summary has a malformed row: ${String(raw.session_id)}`);
  }
  const reason = row.last_turn_interrupt_reason;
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
  };
}

/** Compiles the statements and returns the store. The migration has run. */
export function createSessionStore(storage: StorageService): SessionStore {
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
    `INSERT INTO sessions_summary (${SUMMARY_COLUMNS}) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ` +
      "ON CONFLICT (session_id) DO UPDATE SET title = excluded.title, model_id = excluded.model_id, " +
      "protocol = excluded.protocol, reasoning = excluded.reasoning, last_activity_at = excluded.last_activity_at, " +
      "last_turn_id = excluded.last_turn_id, last_turn_status = excluded.last_turn_status, " +
      "last_turn_interrupt_reason = excluded.last_turn_interrupt_reason",
  );
  const deleteSummary = storage.prepare("DELETE FROM sessions_summary WHERE session_id = ?");
  const selectDraft = storage.prepare("SELECT text FROM sessions_draft WHERE kind = ? AND target_id = ?");
  const upsertDraft = storage.prepare(
    "INSERT INTO sessions_draft (kind, target_id, text) VALUES (?, ?, ?) " +
      "ON CONFLICT (kind, target_id) DO UPDATE SET text = excluded.text",
  );
  const deleteDraft = storage.prepare("DELETE FROM sessions_draft WHERE kind = ? AND target_id = ?");
  const selectDraftProjects = storage.prepare(
    "SELECT target_id FROM sessions_draft WHERE kind = 'new' AND target_id <> ''",
  );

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

  // Appends what `fn` appends after the event `after`, and saves the summary `start` has become with them.
  // Runs inside a transaction.
  function appendAfter<T>(
    sessionId: SessionId,
    now: number,
    after: number,
    start: SummaryState | undefined,
    fn: (append: Append) => T,
  ): { result: T; summary: SummaryState } {
    let seq = after;
    let state = start;
    const result = fn((event) => {
      seq += 1;
      insertEvent.run(sessionId, seq, event.type, event.turnId, now, JSON.stringify(event.body));
      const saved = { ...event, seq, createdAt: now };
      state = applyToSummary(state, sessionId, saved);
      return saved;
    });
    if (state === undefined) throw new Error(`Session ${sessionId}: written without session.created`);
    const turn = state.lastTurn;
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
    );
    return { result, summary: state };
  }

  return {
    write(sessionId, now, fn) {
      return storage.transaction(() => appendAfter(sessionId, now, lastSeq(sessionId), summary(sessionId), fn));
    },
    fork(input, fn) {
      const { sourceId, targetId, throughSeq, now, draft } = input;
      return storage.transaction(() => {
        copyEvents.run(targetId, sourceId, throughSeq);
        const inherited = foldSummary(targetId, events(targetId));
        const written = appendAfter(targetId, now, throughSeq, inherited, (append) => fn(append, inherited));
        if (draft !== "") upsertDraft.run("session", targetId, draft);
        return written;
      });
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
        // An automatic title without a request of its own came along with a fork: it is this session's one.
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
      });
    },
    draft(kind, targetId) {
      const text = selectDraft.get(kind, targetId)?.text;
      return typeof text === "string" ? text : "";
    },
    setDraft(kind, targetId, text) {
      if (text === "") deleteDraft.run(kind, targetId);
      else upsertDraft.run(kind, targetId, text);
    },
    draftProjects() {
      return selectDraftProjects.all().map(({ target_id: id }) => {
        if (!isId("prj", id)) throw new Error(`sessions_draft has a malformed row: ${String(id)}`);
        return id;
      });
    },
  };
}
