// Test helper: builds a session's event log in memory the way the service appends to it.

import {
  type ItemId,
  type ModelId,
  type ModelProviderId,
  newId,
  type SessionId,
  type StepId,
  type TurnId,
} from "@sokami/contracts";
import type { AssistantOutput } from "@sokami/host-models/protocol";
import type { EventOf, NewEvent, SessionEvent, StepSnapshot } from "./events.ts";

/** An event log under construction. */
export interface Log {
  sessionId: SessionId;
  events: SessionEvent[];
  /** Appends with the next `seq`. `at` is the event's time; left out, one more than the last one's. */
  add<E extends NewEvent>(event: E, at?: number): E & { seq: number; createdAt: number };
}

/** The IDs of a turn `addTurn` appended. */
export interface TurnRefs {
  turnId: TurnId;
  userItemId: ItemId;
  stepId: StepId;
  itemId: ItemId;
  /** The `step.started` event. */
  step: EventOf<"step.started">;
}

/** A provider and a model to make snapshots from. */
export const PROVIDER_ID: ModelProviderId = newId("mpr");
export const MODEL_ID: ModelId = newId("mdl");

/** A log holding `session.created` at time 1000. */
export function createLog(): Log {
  const sessionId = newId("ses");
  const events: SessionEvent[] = [];
  let last = 999;
  const log: Log = {
    sessionId,
    events,
    add(event, at) {
      last = at ?? last + 1;
      const stored = { ...event, seq: events.length + 1, createdAt: last };
      events.push(stored);
      return stored;
    },
  };
  log.add({ type: "session.created", turnId: null, body: { projectId: null, modelId: MODEL_ID, reasoning: "off" } });
  return log;
}

/** A `step.started` body with fresh IDs. */
export function stepSnapshot(overrides: Partial<StepSnapshot> = {}): StepSnapshot {
  return {
    stepId: newId("stp"),
    itemId: newId("itm"),
    promptVersion: 1,
    date: "2026-11-22",
    os: "Windows 11 Pro 10.0.26300",
    project: null,
    provider: {
      id: PROVIDER_ID,
      name: "Provider",
      protocol: "openai-completions",
      baseUrl: "https://example.test/v1",
    },
    model: { id: MODEL_ID, modelId: "upstream-model", name: "Model" },
    reasoning: "off",
    maxOutputTokens: 4096,
    ...overrides,
  };
}

/** Appends what accepting a message appends: `turn.started`, `user.message`, `step.started`. */
export function addTurn(
  log: Log,
  input: { text: string; retryOf?: TurnId; step?: Partial<StepSnapshot>; at?: number },
): TurnRefs {
  const turnId = newId("trn");
  const userItemId = newId("itm");
  const body = stepSnapshot(input.step);
  log.add(
    { type: "turn.started", turnId, body: input.retryOf === undefined ? {} : { retryOf: input.retryOf } },
    input.at,
  );
  log.add({ type: "user.message", turnId, body: { itemId: userItemId, text: input.text } }, input.at);
  const step = log.add({ type: "step.started", turnId, body }, input.at);
  return { turnId, userItemId, stepId: body.stepId, itemId: body.itemId, step };
}

/** Appends what the end of a turn appends: `assistant.message` and the matching `turn.completed`. */
export function endTurn(log: Log, turn: TurnRefs, output: AssistantOutput, at?: number): void {
  log.add(
    { type: "assistant.message", turnId: turn.turnId, body: { itemId: turn.itemId, stepId: turn.stepId, output } },
    at,
  );
  const body: EventOf<"turn.completed">["body"] =
    output.outcome === "interrupted"
      ? { status: "interrupted", interruptReason: "user" }
      : { status: output.outcome === "failed" ? "failed" : "completed" };
  log.add({ type: "turn.completed", turnId: turn.turnId, body }, at);
}

/** A completed output with one text block. */
export function textOutput(text: string): AssistantOutput {
  return { blocks: [{ type: "text", text }], outcome: "completed" };
}
