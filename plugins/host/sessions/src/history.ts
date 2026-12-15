// A rebuildable keyset projection. Events, the summary, and the history watermark commit together.
import { isId, type ParamsOf, type PayloadOf, type SessionId, SokamiError, type TurnId } from "@sokami/contracts";
import type { ConnectionOrigin, RpcService } from "@sokami/host-rpc";
import type { StorageService } from "@sokami/host-storage";
import { decodeEvent, type SessionEvent } from "./events.ts";
import {
  completedToolCallItem,
  completedTurn,
  type FoldContentOptions,
  foldContent,
  foldSessionTodos,
  projectActiveEvents,
  startedToolCallItem,
  startedTurn,
} from "./fold-events.ts";
import { outlineBody, outlineKinds } from "./migrations/0016-event-outline.ts";
import { createOutlineReader } from "./outline.ts";
import {
  type Item,
  type SessionContent,
  SessionErrorCode,
  type SessionHistoryCursor,
  type SessionWindow,
  type Turn,
} from "./protocol.ts";
import { createEmptySessionStats, foldSessionStats, hasSessionStatsActivity } from "./stats.ts";

import { createTimeline, type TimelineHead } from "./timeline.ts";

interface Head {
  seq: number;
  generation: number;
  count: number;
  metadata: TimelineHead;
}
const maxTurns = 30;
const itemLimit = 32 * 1024;
const visibleTypes = new Set<SessionEvent["type"]>([
  "user.message",
  "step.started",
  "assistant.message",
  "tool.call",
  "tool.result",
  "plan.proposed",
  "plan.resolved",
  "executor.message_started",
  "executor.message",
  "executor.activity_started",
  "executor.activity_ended",
]);
function stale(): never {
  throw new SokamiError(SessionErrorCode.historyStale, "Session history changed. Subscribe again.");
}

function excerpt(text: string, max = 1024) {
  return text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
}

function preview(item: Item, version: number, bytes: number): Item {
  const deferred = { version, bytes };
  switch (item.type) {
    case "userMessage": {
      const { attachments: _, ...rest } = item;
      return { ...rest, text: excerpt(item.text), deferred };
    }
    case "assistantMessage": {
      const { error: _, ...rest } = item;
      const block = item.blocks.find((b) => b.type === "text");
      return { ...rest, blocks: block ? [{ type: "text", text: excerpt(block.text) }] : [], deferred };
    }
    case "toolCall": {
      const { details: _, content, resourceIds: _ids, outputPreview: _output, ...rest } = item;
      const part = content?.find((p) => p.type === "text");
      return {
        ...rest,
        arguments: {},
        truncated: true,
        ...(part ? { content: [{ type: "text", text: excerpt(part.text) }] } : {}),
        deferred,
      };
    }
    case "planProposal": {
      const { feedback: _, ...rest } = item;
      return { ...rest, title: excerpt(item.title, 256), markdown: excerpt(item.markdown), deferred };
    }
    case "executorMessage": {
      const { thinking: _, error: _error, handoffSummary: _summary, ...rest } = item;
      return { ...rest, text: excerpt(item.text), deferred };
    }
    case "executorActivity": {
      const { diffs: _, detail: _detail, output: _output, ...rest } = item;
      return { ...rest, title: excerpt(item.title), deferred };
    }
  }
}

/** Use the committed event version for live and replayed notifications alike. */
export function notifyHistoryItem(
  rpc: Pick<RpcService, "notifyTopic">,
  topic: string,
  name: "item/started" | "item/completed",
  data: PayloadOf<"item/started">,
) {
  const bytes = Buffer.byteLength(JSON.stringify(data.item));
  rpc.notifyTopic(topic, name, bytes > itemLimit ? { ...data, item: preview(data.item, data.seq, bytes) } : data);
}

export function createHistoryProjection(
  storage: StorageService,
  events: (id: SessionId) => SessionEvent[],
  lastSeq: (id: SessionId) => number,
  invalidateLog: (id: SessionId) => void,
  options?: FoldContentOptions,
) {
  // Streaming bodies have no durable completion event yet. Keep bounded immutable
  // snapshots, never combine chunks from two live revisions or write deltas to the log.
  const liveSnapshots = new Map<
    number,
    { id: SessionId; turnId: TurnId; itemId: Item["id"]; json: string; bytes: number }
  >();
  let nextLive = Number.MAX_SAFE_INTEGER;
  let snapshotBytes = 0;
  function expire(version: number) {
    const snapshot = liveSnapshots.get(version);
    if (snapshot) {
      snapshotBytes -= snapshot.bytes;
      liveSnapshots.delete(version);
    }
  }
  function release(id: SessionId) {
    for (const [version, entry] of liveSnapshots) if (entry.id === id) expire(version);
  }
  function snapshot(id: SessionId, turnId: TurnId, item: Item) {
    const json = JSON.stringify(item);
    const bytes = Buffer.byteLength(json);
    if (bytes <= itemLimit) return json;
    for (const [version, entry] of liveSnapshots) {
      if (entry.id === id && entry.turnId === turnId && entry.itemId === item.id && entry.json === json)
        return JSON.stringify(preview(item, version, bytes));
    }
    for (const version of liveSnapshots.keys()) {
      if (snapshotBytes + bytes <= 16 * 1024 * 1024) break;
      expire(version);
    }
    const version = nextLive--;
    liveSnapshots.set(version, { id, turnId, itemId: item.id, json, bytes });
    snapshotBytes += bytes;
    return JSON.stringify(preview(item, version, bytes));
  }
  const timeline = createTimeline(storage);
  const readOutline = createOutlineReader(storage);
  const getHead = storage.prepare("SELECT * FROM sessions_history WHERE session_id=?");
  const saveHead = storage.prepare("INSERT OR REPLACE INTO sessions_history VALUES(?,?,?,?,?)");
  const clearTurns = storage.prepare("DELETE FROM sessions_history_turn WHERE session_id=?");
  const clearItems = storage.prepare("DELETE FROM sessions_history_item WHERE session_id=?");
  const putTurn = storage.prepare("INSERT INTO sessions_history_turn VALUES(?,?,?,?,?,?,?)");
  // 448 bound values per statement, below even SQLite's legacy variable limit.
  const batchSize = 64;
  const putTurnBatch = storage.prepare(
    `INSERT INTO sessions_history_turn VALUES ${Array(batchSize).fill("(?,?,?,?,?,?,?)").join(",")}`,
  );
  const getTurn = storage.prepare(
    "SELECT first_seq,turn_json,has_step FROM sessions_history_turn WHERE session_id=? AND turn_id=?",
  );
  const putItem = storage.prepare("INSERT OR REPLACE INTO sessions_history_item VALUES(?,?,?,?,?,?,?)");
  const getItem = storage.prepare(
    "SELECT first_seq FROM sessions_history_item WHERE session_id=? AND turn_id=? AND item_id=?",
  );
  const updateTurn = storage.prepare(
    "UPDATE sessions_history_turn SET last_seq=?,turn_json=coalesce(?,turn_json),has_step=max(has_step,?) WHERE session_id=? AND turn_id=?",
  );
  const selectEvent = storage.prepare(
    "SELECT seq,type,turn_id,created_at,body_json FROM sessions_event WHERE session_id=? AND seq=?",
  );
  const olderTurns = storage.prepare(
    "SELECT * FROM sessions_history_turn WHERE session_id=? AND first_seq<? ORDER BY first_seq DESC LIMIT ?",
  );
  const newerTurns = storage.prepare(
    "SELECT * FROM sessions_history_turn WHERE session_id=? AND first_seq>? ORDER BY first_seq LIMIT ?",
  );
  const newerItems = storage.prepare(
    "SELECT first_seq,last_seq,item_id,item_json FROM sessions_history_item WHERE session_id=? AND turn_id=? AND first_seq>? ORDER BY first_seq",
  );
  const ownTurn = storage.prepare(
    "SELECT ordinal,first_seq,last_seq,turn_json FROM sessions_history_turn WHERE session_id=? AND turn_id=?",
  );
  const replies = storage.prepare(
    "SELECT seq,type,turn_id,created_at,body_json FROM sessions_event WHERE session_id=? AND turn_id=? AND type='assistant.message' AND seq BETWEEN ? AND ? ORDER BY seq DESC",
  );
  const turnEvents = storage.prepare(
    "SELECT seq,type,turn_id,created_at,body_json FROM sessions_event WHERE session_id=? AND turn_id=? AND seq BETWEEN ? AND ? ORDER BY seq",
  );
  const lastTurnEventSeq = storage.prepare(
    "SELECT max(seq) AS seq FROM sessions_event INDEXED BY sessions_event_by_turn WHERE session_id=? AND turn_id=?",
  );
  const toolPositions = storage.prepare(`SELECT seq,type,${outlineBody} AS outline
    FROM sessions_event INDEXED BY sessions_event_outline
    WHERE session_id=? AND turn_id=? AND seq BETWEEN ? AND ? AND ${outlineKinds}
    AND type IN ('tool.call','tool.result') ORDER BY seq`);
  const nonToolEvents = storage.prepare(
    "SELECT seq,type,turn_id,created_at,body_json FROM sessions_event WHERE session_id=? AND turn_id=? AND seq BETWEEN ? AND ? AND type NOT IN ('tool.call','tool.result') ORDER BY seq",
  );
  const cacheTool = storage.prepare(
    "UPDATE sessions_history_item SET item_json=?,full_json=? WHERE session_id=? AND turn_id=? AND item_id=?",
  );
  const firstItem = storage.prepare(
    "SELECT item_id FROM sessions_history_item WHERE session_id=? AND turn_id=? ORDER BY first_seq LIMIT 1",
  );
  const lastItem = storage.prepare(
    "SELECT item_id FROM sessions_history_item WHERE session_id=? AND turn_id=? ORDER BY first_seq DESC LIMIT 1",
  );
  const changedTurns = storage.prepare(
    "SELECT * FROM sessions_history_turn WHERE session_id=? AND last_seq>? ORDER BY last_seq DESC LIMIT ?",
  );
  const items = storage.prepare(
    "SELECT first_seq,last_seq,item_id,item_json FROM sessions_history_item WHERE session_id=? AND turn_id=? AND first_seq<? ORDER BY first_seq DESC",
  );
  const chunk = storage.prepare(
    "SELECT substr(full_json,?,?) AS chunk FROM sessions_history_item WHERE session_id=? AND turn_id=? AND item_id=? AND last_seq=?",
  );

  function readHead(id: SessionId, seq: number): Head | undefined {
    const row = getHead.get(id);
    if (!row || row.through_seq !== seq) return;
    const metadata: Head["metadata"] = JSON.parse(String(row.metadata));
    if (metadata.forkedFrom && metadata.stats && !metadata.stats.inherited) return;
    return {
      seq,
      generation: Number(row.generation),
      count: Number(row.turn_count),
      metadata,
    };
  }

  function saveItem(id: SessionId, turnId: TurnId, item: Item, first: number, last: number) {
    const json = JSON.stringify(item);
    const bytes = Buffer.byteLength(json);
    const large = bytes > itemLimit;
    putItem.run(
      id,
      turnId,
      item.id,
      first,
      last,
      large ? JSON.stringify(preview(item, last, bytes)) : json,
      large ? json : null,
    );
  }

  function project(id: SessionId, seq: number, supplied?: readonly SessionEvent[]) {
    const outline = !supplied && seq > 512 ? readOutline(id, at) : undefined;
    const raw = supplied ?? outline?.structure ?? events(id);
    const { turns, seq: _projectedSeq, ...all } = foldContent(id, raw, undefined, options, outline);
    return { turns, raw, withSteps: outline?.withSteps, metadata: timeline.replace(id, seq, all) };
  }
  function rebuild(id: SessionId, supplied?: readonly SessionEvent[]): Head {
    // An outline rebuild can restore a missing watermark without ever reading the full log.
    invalidateLog(id);
    const seq = lastSeq(id);
    const { turns, raw, withSteps, metadata } = project(id, seq, supplied);
    const generation = raw.findLast((e) => e.type === "session.rewound")?.seq ?? 0;
    const positions = new Map<TurnId, { first: number; last: number }>();
    for (const e of projectActiveEvents(raw)) {
      if (e.turnId === null) continue;
      if (e.type === "turn.started") positions.set(e.turnId, { first: e.seq, last: e.seq });
      if (e.type !== "turn.completed" && !visibleTypes.has(e.type)) continue;
      const turn = positions.get(e.turnId);
      if (turn) turn.last = e.seq;
    }
    clearItems.run(id);
    clearTurns.run(id);
    const batch: (string | number)[] = [];
    const batched = turns.length - (turns.length % batchSize);
    for (const [ordinal, { turn, items }] of turns.entries()) {
      const pos = positions.get(turn.id);
      if (!pos) throw new Error(`Missing turn start ${turn.id}`);
      // Outline scans omit in-flight body events of an open turn; fetch its exact max seq in O(1) via index (F-P1-14).
      if (turn.status === "running") {
        const tailSeq = lastTurnEventSeq.get(id, turn.id)?.seq;
        if (typeof tailSeq === "number" && tailSeq > pos.last) {
          pos.last = tailSeq;
        }
      }
      const step =
        withSteps?.has(turn.id) ?? items.some((i) => i.type === "assistantMessage" && i.completedAt !== undefined);
      const json = JSON.stringify(turn);
      if (ordinal < batched) {
        batch.push(id, turn.id, pos.first, pos.last, ordinal, json, step ? 1 : 0);
        if ((ordinal + 1) % batchSize === 0) {
          putTurnBatch.run(...batch);
          batch.length = 0;
        }
      } else {
        putTurn.run(id, turn.id, pos.first, pos.last, ordinal, json, step ? 1 : 0);
      }
      // Closed historical turns are immutable. Materialize their items only if a page actually visits them.
      if (turn.status === "running") materialize(id, turn.id, pos.first, pos.last);
    }
    saveHead.run(id, seq, generation, turns.length, JSON.stringify(metadata));
    return { seq, generation, count: turns.length, metadata };
  }

  function materialize(id: SessionId, turnId: TurnId, first: number, last: number) {
    if (first === last || lastItem.get(id, turnId)) return;
    // Rebuilding a dense historical turn should never parse thousands of tool payloads
    // merely to return a single page. Keep their start/end event keys in the projection.
    const lazy = new Map<string, { start: number; end: number }>();
    if (last - first >= 128) {
      for (const row of toolPositions.iterate(id, turnId, first, last)) {
        const seq = Number(row.seq);
        let key: unknown = row.outline;
        if (typeof key !== "string") {
          const event = at(id, seq);
          if (event.type !== "tool.result" && event.type !== "tool.call") throw new Error("Unexpected tool in history");
          key = event.body.itemId;
        } else if (row.type === "tool.result") key = JSON.parse(key)[0];
        if (!isId("itm", key)) throw new Error(`Invalid tool identifier at ${seq}`);
        if (row.type === "tool.call") lazy.set(key, { start: seq, end: seq });
        else {
          const position = lazy.get(key);
          if (!position) throw new Error(`Missing tool call before ${seq}`);
          position.end = seq;
        }
      }
    }
    const source = (lazy.size ? nonToolEvents : turnEvents)
      .all(id, turnId, first, last)
      .map(({ seq, type, turn_id, created_at, body_json }) =>
        decodeEvent(id, { seq, type, turn_id, created_at, body_json }),
      );
    const positions = new Map<string, { start: number; end: number }>();
    for (const e of source) {
      if (!visibleTypes.has(e.type) || !("itemId" in e.body)) continue;
      const key = e.body.itemId;
      positions.set(key, { start: positions.get(key)?.start ?? e.seq, end: e.seq });
    }
    const turn = foldContent(id, source).turns[0];
    if (!turn) throw new Error(`Missing history turn ${turnId}`);
    storage.transaction(() => {
      // JSON null is a private unmaterialized row, never a wire item.
      for (const [key, p] of lazy) putItem.run(id, turnId, key, p.start, p.end, "null", null);
      for (const item of turn.items) {
        const p = positions.get(item.id);
        if (!p) throw new Error(`Missing item start ${item.id}`);
        saveItem(id, turnId, item, p.start, p.end);
      }
    });
  }

  function projectedItem(id: SessionId, turn: Turn, source: Record<string, unknown>): string {
    if (source.item_json !== "null") return String(source.item_json);
    const start = Number(source.first_seq),
      end = Number(source.last_seq);
    const call = at(id, start);
    if (call.type !== "tool.call" || call.turnId !== turn.id || call.body.itemId !== source.item_id) stale();
    let item = startedToolCallItem(call);
    if (start !== end) {
      const result = at(id, end);
      if (result.type !== "tool.result" || result.turnId !== turn.id || result.body.itemId !== source.item_id) stale();
      item = completedToolCallItem(item, result);
    }
    const json = JSON.stringify(item);
    const bytes = Buffer.byteLength(json);
    const payload = bytes > itemLimit ? JSON.stringify(preview(item, end, bytes)) : json;
    cacheTool.run(payload, bytes > itemLimit ? json : null, id, turn.id, item.id);
    return payload;
  }

  function at(id: SessionId, position: number): SessionEvent {
    const row = selectEvent.get(id, position);
    if (!row) throw new Error(`Missing session event ${id}/${position}`);
    const { seq, type, turn_id, created_at, body_json } = row;
    return decodeEvent(id, { seq, type, turn_id, created_at, body_json });
  }

  // Reuse the canonical fold on the two or three source events of one visible item.
  function append(id: SessionId, h: Head, e: SessionEvent) {
    const meta = h.metadata;
    let pair = [e];
    let counted = false;
    if (e.type === "turn.started") {
      putTurn.run(id, e.turnId, e.seq, e.seq, h.count++, JSON.stringify(startedTurn(e)), 0);
    } else if (e.turnId !== null && (e.type === "turn.completed" || visibleTypes.has(e.type))) {
      const turn = getTurn.get(id, e.turnId);
      if (!turn) throw new Error(`Missing history turn ${e.turnId}`);
      let completed: string | null = null;
      if (e.type === "turn.completed") {
        if (timeline.settle(id, e.turnId, lastItem.get(id, e.turnId)?.item_id)) meta.timelineSeq = e.seq;
        completed = JSON.stringify(completedTurn(JSON.parse(String(turn.turn_json)), e));
      } else if ("itemId" in e.body) {
        const existing = getItem.get(id, e.turnId, e.body.itemId);
        const first = Number(existing?.first_seq ?? e.seq);
        if (existing) pair = [at(id, first), e];
        const item = foldContent(id, [at(id, Number(turn.first_seq)), ...pair]).turns[0]?.items[0];
        if (!item) throw new Error(`Unprojectable item at ${e.seq}`);
        saveItem(id, e.turnId, item, first, e.seq);
      }
      counted = turn.has_step === 1;
      updateTurn.run(e.seq, completed, e.type === "assistant.message" ? 1 : 0, id, e.turnId);
    }
    if (
      e.type === "assistant.message" ||
      e.type === "tool.result" ||
      e.type === "session.renamed" ||
      e.type === "session.auxiliary_usage"
    ) {
      const stats = foldSessionStats(pair, meta.stats);
      if (counted && e.type === "assistant.message") stats.turns--;
      if (hasSessionStatsActivity(stats)) meta.stats = stats;
    }
    if (e.type === "turn.started" || e.type === "tool.result" || e.type === "plan.adopted") {
      const todos = foldSessionTodos([e], meta.todos);
      if (todos) meta.todos = todos;
      else delete meta.todos;
    }
    h.seq = e.seq;
  }

  function commit(id: SessionId, after: number, committed: readonly SessionEvent[]) {
    if (!committed.length) return;
    if (liveSnapshots.size && committed.some((e) => e.type === "turn.completed" || e.type === "session.rewound"))
      release(id);
    const h = readHead(id, after);
    if (!h || committed.some((e) => e.type === "session.rewound" || e.type === "session.forked")) {
      rebuild(id);
      return;
    }
    for (const e of committed) append(id, h, e);
    // A retry can supersede old todos and counted turns. Markers coalesce across turn and fork boundaries.
    if (
      committed.some(
        (e) =>
          e.type === "session.model_changed" ||
          e.type === "permission.mode_changed" ||
          e.type === "compaction.requested" ||
          e.type === "compaction.completed" ||
          (e.type === "turn.started" && e.body.retryOf !== undefined),
      )
    ) {
      h.metadata = project(id, h.seq).metadata;
    }
    saveHead.run(id, h.seq, h.generation, h.count, JSON.stringify(h.metadata));
  }
  // Search and export may be the first reader after an upgrade. Reuse that validated
  // log to avoid a second pass when the foreground opens the same history.
  function projectIfMissing(id: SessionId, raw: readonly SessionEvent[]) {
    if (!raw.length || getHead.get(id)?.through_seq === raw.at(-1)?.seq) return;
    storage.transaction(() => rebuild(id, raw));
  }

  function current(id: SessionId): Head {
    return readHead(id, lastSeq(id)) ?? storage.transaction(() => rebuild(id));
  }

  /** At most the outer two turns can straddle the page edges. Never scan all their items. */
  function markEdges<T extends SessionContent>(id: SessionId, result: T): T {
    const first = result.turns[0],
      last = result.turns.at(-1);
    if (first?.items.length && firstItem.get(id, first.turn.id)?.item_id !== first.items[0]?.id)
      first.partialStart = true;
    if (last && lastItem.get(id, last.turn.id)?.item_id !== last.items.at(-1)?.id) last.partialEnd = true;
    return result;
  }

  function page(
    id: SessionId,
    origin: ConnectionOrigin,
    afterSeq?: number,
    cursor?: SessionHistoryCursor,
    running?: TurnId,
    live?: ReadonlyMap<string, Item>,
  ): SessionContent {
    const h = current(id);
    if (cursor && (cursor.generation !== h.generation || cursor.beforeSeq > h.seq)) stale();
    if (afterSeq !== undefined && afterSeq < h.generation) stale();
    const before = cursor?.beforeSeq ?? h.seq + 1;
    const delta = afterSeq !== undefined;
    const { timelineSeq = 0, ...header } = h.metadata;
    const result: SessionContent = { seq: h.seq, turns: [], ...header };
    if (delta && afterSeq >= timelineSeq && timelineSeq > 0) result.timelineUnchanged = true;
    const budget = (origin === "remote" ? 256 : 512) * 1024;
    let remaining = budget - 512 - Buffer.byteLength(JSON.stringify(result));
    const rows = delta ? changedTurns.all(id, afterSeq, maxTurns + 1) : olderTurns.all(id, before, maxTurns + 1);
    if (delta && running && !rows.some((row) => row.turn_id === running)) {
      const last = olderTurns.get(id, before, 1);
      if (last?.turn_id === running) rows.push(last);
    }
    if (delta) rows.sort((a, b) => Number(b.first_seq) - Number(a.first_seq));
    if (delta && rows.length > maxTurns) stale();
    const fill = () => {
      let boundary = before;
      let offset = 0;
      const annotations = timeline.entries(id, before, "older");
      let next = result.timelineUnchanged ? undefined : annotations.next().value;
      const stop = () => {
        if (delta || boundary === before) stale();
        result.olderCursor = { generation: h.generation, beforeSeq: boundary };
        return false;
      };
      const drain = (through: number) => {
        while (next && next.seq > through) {
          if (remaining < next.bytes) return stop();
          remaining -= next.bytes;
          if (next.checkpoint) {
            result.compactions ??= [];
            result.compactions.push(JSON.parse(next.json));
          } else {
            result.markers ??= [];
            result.markers.push(JSON.parse(next.json));
          }
          boundary = next.seq;
          next = annotations.next().value;
        }
        return true;
      };
      try {
        // Deltas which changed the timeline replace it as a unit, or request a fresh
        // bounded subscription. A normal page interleaves annotations by event seq.
        if (delta) drain(0);
        for (const row of rows) {
          const turnJson = String(row.turn_json);
          const cost = Buffer.byteLength(turnJson) + 32;
          if (result.turns.length >= maxTurns || remaining < cost) {
            stop();
            break;
          }
          remaining -= cost;
          const turn: Turn = JSON.parse(turnJson);
          materialize(id, turn.id, Number(row.first_seq), Number(row.last_seq));
          const selected: Item[] = [];
          for (const source of items.iterate(id, turn.id, before)) {
            if (!drain(Number(source.first_seq))) break;
            const active = turn.id === running ? live?.get(String(source.item_id)) : undefined;
            const json = active ? snapshot(id, turn.id, active) : projectedItem(id, turn, source);
            const bytes = Buffer.byteLength(json) + 1;
            if (remaining < bytes) {
              stop();
              break;
            }
            remaining -= bytes;
            selected.push(JSON.parse(json));
            boundary = Number(source.first_seq);
          }
          if (!result.olderCursor) drain(Number(row.first_seq));
          if (selected.length || !result.olderCursor) {
            result.turns.push({ turn, items: selected.reverse() });
            offset = Number(row.ordinal);
          }
          if (result.olderCursor) break;
          boundary = Number(row.first_seq);
        }
        if (!result.olderCursor) drain(0);
      } finally {
        annotations.return(undefined);
      }
      result.markers?.reverse();
      result.compactions?.reverse();
      result.turns.reverse();
      if (!delta && offset > 0) result.turnOffset = offset;
      return delta ? result : markEdges(id, result);
    };
    // A page of legacy turns needs at most one write transaction, warm pages are read-only.
    const needsItems = rows.some((row) => row.first_seq !== row.last_seq && !lastItem.get(id, String(row.turn_id)));
    return needsItems ? storage.transaction(fill) : fill();
  }

  /** Seek by a validated projection identity. Do not move or resubscribe the live stream. */
  function readWindow(params: ParamsOf<"session/readWindow">, origin: ConnectionOrigin): SessionWindow {
    const id = params.sessionId;
    const head = current(id);
    const generation = "newerCursor" in params ? params.newerCursor.generation : params.generation;
    if (generation !== head.generation) stale();
    const { timelineSeq: _, ...header } = head.metadata;
    const result: SessionWindow = { seq: head.seq, turns: [], ...header };
    let after: number;
    if ("newerCursor" in params) {
      after = params.newerCursor.afterSeq;
      if (after > head.seq) stale();
    } else {
      const anchor = ownTurn.get(id, params.turnId);
      if (!anchor) stale();
      after = Number(anchor.first_seq) - 1;
      if (params.itemId) {
        materialize(id, params.turnId, Number(anchor.first_seq), Number(anchor.last_seq));
        const item = getItem.get(id, params.turnId, params.itemId);
        if (!item) stale();
        const start = Number(item.first_seq);
        if (items.get(id, params.turnId, start)) after = start - 1;
      }
      const preceding = timeline.entries(id, after + 1, "older");
      try {
        if (Number(anchor.first_seq) <= after || Number(anchor.ordinal) > 0 || preceding.next().value)
          result.olderCursor = { generation, beforeSeq: after + 1 };
      } finally {
        preceding.return(undefined);
      }
    }
    let boundary = after;
    let remaining = (origin === "remote" ? 256 : 512) * 1024 - 512 - Buffer.byteLength(JSON.stringify(result));
    const stop = () => {
      if (boundary === after) stale();
      result.newerCursor = { generation, afterSeq: boundary };
      return markEdges(id, result);
    };
    const rows = newerTurns.all(id, after, maxTurns + 1);
    // A page may have ended partway through a tool-dense turn.
    const partial = olderTurns.get(id, after + 1, 1);
    if (partial && Number(partial.last_seq) > after) rows.unshift(partial);
    const annotations = timeline.entries(id, after, "newer");
    let next = annotations.next().value;
    const drain = (before: number) => {
      while (next && next.seq < before) {
        if (remaining < next.bytes) return false;
        remaining -= next.bytes;
        if (next.checkpoint) {
          result.compactions ??= [];
          result.compactions.push(JSON.parse(next.json));
        } else {
          result.markers ??= [];
          result.markers.push(JSON.parse(next.json));
        }
        boundary = next.seq;
        next = annotations.next().value;
      }
      return true;
    };
    try {
      for (const row of rows) {
        const first = Number(row.first_seq);
        if (!drain(first) || result.turns.length >= maxTurns) return stop();
        const json = String(row.turn_json);
        const turn: Turn = JSON.parse(json);
        materialize(id, turn.id, first, Number(row.last_seq));
        if (first <= after && !newerItems.get(id, turn.id, after)) continue;
        const bytes = Buffer.byteLength(json) + 32;
        if (remaining < bytes) return stop();
        remaining -= bytes;
        const selected: Item[] = [];
        if (!result.turns.length && Number(row.ordinal) > 0) result.turnOffset = Number(row.ordinal);
        result.turns.push({ turn, items: selected });
        boundary = Math.max(boundary, first);
        for (const item of newerItems.iterate(id, turn.id, after)) {
          const seq = Number(item.first_seq);
          const payload = projectedItem(id, turn, item);
          const cost = Buffer.byteLength(payload) + 1;
          if (!drain(seq) || remaining < cost) return stop();
          remaining -= cost;
          selected.push(JSON.parse(payload));
          boundary = seq;
        }
      }
      if (!drain(Infinity)) return stop();
      return markEdges(id, result);
    } finally {
      annotations.return(undefined);
    }
  }

  // SQLite substr counts Unicode code points, so a boundary cannot bisect an emoji.
  function readItem({ sessionId, turnId, itemId, version, offset }: ParamsOf<"session/readItem">) {
    const size = 16384;
    const active = liveSnapshots.get(version);
    if (active) {
      if (
        active.id !== sessionId ||
        active.turnId !== turnId ||
        active.itemId !== itemId ||
        offset >= active.json.length
      )
        stale();
      let end = Math.min(offset + size, active.json.length);
      if (end < active.json.length && /[\uD800-\uDBFF]/.test(active.json.charAt(end - 1))) end--;
      return { chunk: active.json.slice(offset, end), nextOffset: end === active.json.length ? null : end };
    }
    const value = chunk.get(offset + 1, size + 1, sessionId, turnId, itemId, version)?.chunk;
    if (typeof value !== "string" || !value) stale();
    const points = Array.from(value);
    return points.length > size
      ? { chunk: points.slice(0, size).join(""), nextOffset: offset + size }
      : { chunk: value, nextOffset: null };
  }
  /** Only a settled, active turn from this branch can supply a delegated result. */
  function turnReply(id: SessionId, turnId: TurnId) {
    const h = current(id);
    const turn = ownTurn.get(id, turnId);
    if (
      !turn ||
      Number(turn.ordinal) < (h.metadata.forkedFrom?.inheritedTurns ?? 0) ||
      JSON.parse(String(turn.turn_json)).status === "running"
    )
      return;
    let errorMessage: string | undefined;
    for (const { seq, type, turn_id, created_at, body_json } of replies.iterate(
      id,
      turnId,
      Number(turn.first_seq),
      Number(turn.last_seq),
    )) {
      const event = decodeEvent(id, { seq, type, turn_id, created_at, body_json });
      if (event.type !== "assistant.message") continue;
      const { output } = event.body;
      if (output.outcome === "failed" && output.error) errorMessage ??= output.error.message || output.error.code;
      const text = output.blocks
        .filter((b) => b.type === "text")
        .map((b) => b.text)
        .join("\n");
      if (text.trim()) return { text, errorMessage };
    }
    return { text: undefined, errorMessage };
  }
  return {
    turnReply,
    commit,
    projectIfMissing,
    release,
    page,
    readWindow,
    readItem,
    markerNotification: timeline.markerNotification,
    readCompaction(params: ParamsOf<"session/readCompaction">) {
      current(params.sessionId);
      return timeline.readCompaction(params);
    },
    stats: (id: SessionId) => current(id).metadata.stats ?? createEmptySessionStats(),
  };
}
