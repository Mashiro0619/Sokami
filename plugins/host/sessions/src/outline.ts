import { isId, type SessionId, type TurnId } from "@sokami/contracts";
import type { StorageService } from "@sokami/host-storage";
import { decodeEvent, type OutlineEvent, type SessionEvent, timing, usage } from "./events.ts";
import { outlineBody, outlineKinds } from "./migrations/0016-event-outline.ts";

/** Closed turns need no item bodies until they are paged in. An interrupted projection
 * with an open turn still needs all in-flight items, so use the normal live fold there. */
export function createOutlineReader(storage: StorageService) {
  const select = storage.prepare(`SELECT seq,type,turn_id,created_at,${outlineBody}
    FROM sessions_event INDEXED BY sessions_event_outline
    WHERE session_id=? AND ${outlineKinds} ORDER BY seq`);
  select.setReturnArrays(true);

  return function read(id: SessionId, at: (session: SessionId, seq: number) => SessionEvent) {
    const measurements: OutlineEvent[] = [];
    const tasks: SessionEvent[] = [];
    const structure: SessionEvent[] = [];
    const withSteps = new Set<TurnId>();
    // Most closed turns repeat the same two boundary bodies. Reuse validation only
    // for byte-identical JSON of the same type within this scan, never its envelope.
    type Boundary = Extract<SessionEvent, { type: "turn.started" | "turn.completed" }>;
    const boundaries = new Map<Boundary["type"], { json: string; event: Boundary }>();
    let turnId: TurnId | undefined;
    let running = false;
    for (const [seq, type, turn, createdAt, body] of select.iterate(id) as unknown as Iterable<unknown[]>) {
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
            measurements.push({ ...data, type, body: { itemId: body } });
            continue;
          }
          case "step.started": {
            const [itemId, modelId, name] = JSON.parse(body);
            if (!isId("itm", itemId) || !isId("mdl", modelId) || typeof name !== "string")
              throw new Error(`Invalid history step at ${seq}`);
            measurements.push({ ...data, type, body: { itemId, model: { id: modelId, name } } });
            continue;
          }
          case "assistant.message": {
            withSteps.add(turnId);
            const [itemId, tokens, time] = JSON.parse(body);
            if (!isId("itm", itemId)) throw new Error(`Invalid assistant item at ${seq}`);
            measurements.push({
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
            measurements.push({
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
      if (event.type === "turn.started") running = true;
      if (event.type === "turn.completed" || event.type === "session.rewound") running = false;
      measurements.push(event);
      tasks.push(event);
      // todo_write details feed the task list, never the turn fold without their paired tool call.
      if (event.type !== "tool.result") structure.push(event);
    }
    return running ? undefined : { structure, tasks, measurements, withSteps };
  };
}
