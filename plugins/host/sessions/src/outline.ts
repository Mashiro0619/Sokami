import { isId, type SessionId, type TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { decodeEvent, type OutlineEvent, type SessionEvent, timing, usage } from "./events.ts";
import { outlineBody, outlineKinds } from "./migrations/0016-event-outline.ts";
import { createStatsFold } from "./stats.ts";

/** Closed turns need no item bodies until they are paged in. An open turn at the tail
 * still exposes its structural boundary here while `history.ts` materializes only that open turn (F-P1-14). */
export function createOutlineReader(storage: StorageService) {
  const select = storage.prepare(`SELECT seq,type,turn_id,created_at,${outlineBody}
    FROM sessions_event INDEXED BY sessions_event_outline
    WHERE session_id=? AND seq>? AND ${outlineKinds} ORDER BY seq LIMIT 1024`);
  select.setReturnArrays(true);

  // Batched reads reduce SQLite-to-JS calls. Seek by the actual sequence, including across gaps.
  function* rows(id: SessionId) {
    let after = 0;
    for (;;) {
      const page = select.all(id, after) as unknown as unknown[][];
      yield* page;
      if (page.length < 1024) return;
      const tail = page.at(-1)?.[0];
      if (typeof tail !== "number" || tail <= after) throw new Error("Invalid outline sequence");
      after = tail;
    }
  }

  // Only sessions with model or mode switches need the full item order for marker anchors.
  // Even a switch made during an active turn is a session-level event. Seek the
  // null turn key instead of scanning every item in the covering index twice.
  const controls = storage.prepare(`SELECT type, max(seq) AS last_seq
    FROM sessions_event INDEXED BY sessions_event_by_turn
    WHERE session_id=? AND turn_id IS NULL
      AND type IN ('session.forked','session.model_changed','permission.mode_changed')
    GROUP BY type`);

  return function read(id: SessionId, at: (session: SessionId, seq: number) => SessionEvent) {
    let forkSeq = 0;
    let markers = false;
    for (const row of controls.all(id)) {
      if (row.type === "session.forked") forkSeq = Number(row.last_seq);
      else markers = true;
    }
    const measurements: OutlineEvent[] = [];
    let stats = createStatsFold(forkSeq);
    function measure(event: OutlineEvent) {
      if (event.type === "session.created" && !forkSeq && event.body.inheritedThroughSeq) {
        stats = createStatsFold(event.body.inheritedThroughSeq);
      }
      stats.append(event);
      if (markers && event.type !== "assistant.message" && event.type !== "tool.result") measurements.push(event);
    }
    const tasks: SessionEvent[] = [];
    const structure: SessionEvent[] = [];
    const withSteps = new Set<TurnId>();
    // Most closed turns repeat the same two boundary bodies. Reuse validation only
    // for byte-identical JSON of the same type within this scan, never its envelope.
    type Boundary = Extract<SessionEvent, { type: "turn.started" | "turn.completed" }>;
    const boundaries = new Map<Boundary["type"], { json: string; event: Boundary }>();
    let turnId: TurnId | undefined;
    let openTurnId: TurnId | undefined;
    for (const [seq, type, turn, createdAt, body] of rows(id)) {
      if (typeof seq !== "number" || typeof createdAt !== "number") throw new Error("Malformed outline row");
      if (turn !== turnId) turnId = isId("trn", turn) ? turn : undefined;
      if (typeof body === "string" && turnId !== undefined) {
        const data = { seq, turnId, createdAt };
        switch (type) {
          case "user.message":
          case "plan.proposed":
          case "tool.call":
          case "executor.message_started":
          case "executor.activity_started": {
            if (!isId("itm", body)) throw new Error(`Invalid history item at ${seq}`);
            measure({ ...data, type, body: { itemId: body } });
            continue;
          }
          case "step.started": {
            const [itemId, modelId, name] = JSON.parse(body);
            if (!isId("itm", itemId) || !isId("mdl", modelId) || typeof name !== "string")
              throw new Error(`Invalid history step at ${seq}`);
            measure({ ...data, type, body: { itemId, model: { id: modelId, name } } });
            continue;
          }
          case "assistant.message": {
            withSteps.add(turnId);
            const [itemId, tokens, time] = JSON.parse(body);
            if (!isId("itm", itemId)) throw new Error(`Invalid assistant item at ${seq}`);
            measure({
              ...data,
              type,
              body: {
                itemId,
                output: {
                  ...(tokens === null ? {} : { usage: usage.parse(tokens) }),
                  ...(time === null ? {} : { timing: timing.parse(time) }),
                },
              },
            });
            continue;
          }
          case "tool.result": {
            const [itemId, durationMs, guardian] = JSON.parse(body);
            if (!isId("itm", itemId) || typeof durationMs !== "number" || !Number.isFinite(durationMs))
              throw new Error(`Invalid tool result at ${seq}`);
            measure({
              ...data,
              type,
              body: {
                itemId,
                durationMs,
                ...(guardian === null ? {} : { details: { guardian: { usage: guardian } } }),
              },
            });
            continue;
          }
        }
      }
      const cached = type === "turn.started" || type === "turn.completed" ? boundaries.get(type) : undefined;
      let event: SessionEvent;
      if (cached && cached.json === body && turnId !== undefined) {
        event = { ...cached.event, seq, turnId, createdAt };
      } else {
        event =
          body === null
            ? at(id, seq)
            : decodeEvent(id, { seq, type, turn_id: turn, created_at: createdAt, body_json: body });
        if (typeof body === "string" && (event.type === "turn.started" || event.type === "turn.completed")) {
          boundaries.set(event.type, { json: body, event });
        }
      }
      if (event.type === "turn.started") openTurnId = event.turnId;
      if (event.type === "turn.completed" || event.type === "session.rewound") openTurnId = undefined;
      measure(event);
      tasks.push(event);
      // todo_write details feed the task list, never the turn fold without their paired tool call.
      if (event.type !== "tool.result") structure.push(event);
    }
    return {
      structure,
      tasks,
      measurements,
      withSteps,
      stats: stats.finish(),
      ...(openTurnId === undefined ? {} : { openTurnId }),
    };
  };
}
