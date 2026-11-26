// Tests for the event schema: what a row of `sessions_event` must look like to be read.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import { decodeEvent, type EventRow, type SessionEvent } from "./events.ts";
import { addTurn, createLog, endTurn, MODEL_ID, stepSnapshot } from "./testing.ts";

function rowOf(event: SessionEvent): EventRow {
  return {
    seq: event.seq,
    type: event.type,
    turn_id: event.turnId,
    created_at: event.createdAt,
    body_json: JSON.stringify(event.body),
  };
}

test("every event type survives the trip through a row", () => {
  const log = createLog();
  const first = addTurn(log, { text: "hello", step: { project: { name: "Sokami", path: "D:\\Project\\Sokami" } } });
  endTurn(log, first, {
    blocks: [
      { type: "thinking", text: "hm", redacted: true, durationMs: 12 },
      { type: "text", text: "hi" },
    ],
    outcome: "truncated",
    rawFinishReason: "length",
    usage: { inputTokens: 3, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 1 },
    replay: { adapter: "pi-ai", version: 1, data: { blocks: [{ type: "text" }], nothing: null } },
  });
  const snapshot = stepSnapshot();
  log.add({
    type: "title.requested",
    turnId: null,
    body: {
      promptVersion: 1,
      itemId: first.userItemId,
      provider: snapshot.provider,
      model: snapshot.model,
      maxOutputTokens: 1024,
    },
  });
  log.add({
    type: "session.renamed",
    turnId: null,
    body: {
      title: "Greeting",
      source: "auto",
      usage: { inputTokens: 9, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  });
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: MODEL_ID, protocol: "google-generative-ai", reasoning: "high" },
  });
  const second = addTurn(log, {
    text: "again",
    retryOf: first.turnId,
    step: {
      provider: {
        id: snapshot.provider.id,
        name: "Gemini",
        protocol: "google-generative-ai",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
      },
    },
  });
  endTurn(log, second, {
    blocks: [],
    outcome: "failed",
    error: { code: "model.network", message: "Network error while contacting the provider", rawMessage: "reset" },
  });
  const third = addTurn(log, { text: "once more", retryOf: second.turnId });
  endTurn(log, third, { blocks: [], outcome: "interrupted" });
  log.add({
    type: "session.forked",
    turnId: null,
    body: { from: { sessionId: newId("ses"), turnId: third.turnId, cut: "after" } },
  });

  assert.deepEqual(
    new Set(log.events.map((event) => event.type)),
    new Set([
      "session.created",
      "session.renamed",
      "session.model_changed",
      "session.forked",
      "title.requested",
      "turn.started",
      "user.message",
      "step.started",
      "assistant.message",
      "turn.completed",
    ]),
  );
  for (const event of log.events) assert.deepEqual(decodeEvent(log.sessionId, rowOf(event)), event);
});

test("fields of the output this plugin does not know stay in place", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello" });
  const row: EventRow = {
    seq: 5,
    type: "assistant.message",
    turn_id: turn.turnId,
    created_at: 2000,
    body_json: JSON.stringify({
      itemId: turn.itemId,
      stepId: turn.stepId,
      output: { blocks: [{ type: "text", text: "hi", later: 1 }], outcome: "completed", added: { by: "models" } },
    }),
  };
  const event = decodeEvent(log.sessionId, row);
  assert.equal(event.type, "assistant.message");
  assert.deepEqual(JSON.parse(JSON.stringify(event.body)), JSON.parse(String(row.body_json)));
});

test("a row that cannot be read fails with the session and the seq", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello" });
  const turnId = turn.turnId;
  const good = { itemId: turn.itemId, stepId: turn.stepId, output: { blocks: [], outcome: "completed" } };
  const bad: Record<string, Partial<EventRow>> = {
    "an unknown type": { type: "tool.called", turn_id: turnId, body_json: "{}" },
    "a type that is not a string": { type: 7, turn_id: null, body_json: "{}" },
    "a body that is not JSON": { type: "turn.started", turn_id: turnId, body_json: "{" },
    "a body that is not an object": { type: "turn.started", turn_id: turnId, body_json: "[]" },
    "a missing field": { type: "user.message", turn_id: turnId, body_json: JSON.stringify({ itemId: turn.itemId }) },
    "a field of the wrong type": {
      type: "user.message",
      turn_id: turnId,
      body_json: JSON.stringify({ itemId: turn.itemId, text: 1 }),
    },
    "an unknown field": { type: "turn.started", turn_id: turnId, body_json: JSON.stringify({ retryOff: turnId }) },
    "an ID of another kind": {
      type: "user.message",
      turn_id: turnId,
      body_json: JSON.stringify({ itemId: turn.stepId, text: "x" }),
    },
    "a turn event without a turn": { type: "turn.started", turn_id: null, body_json: "{}" },
    "a session event with a turn": {
      type: "session.model_changed",
      turn_id: turnId,
      body_json: JSON.stringify({ modelId: MODEL_ID, reasoning: "off" }),
    },
    "an unknown reasoning level": {
      type: "session.model_changed",
      turn_id: null,
      body_json: JSON.stringify({ modelId: MODEL_ID, reasoning: "extreme" }),
    },
    "an empty title": {
      type: "session.renamed",
      turn_id: null,
      body_json: JSON.stringify({ title: "", source: "user" }),
    },
    "a fork with an unknown cut": {
      type: "session.forked",
      turn_id: null,
      body_json: JSON.stringify({ from: { sessionId: log.sessionId, turnId, cut: "at" } }),
    },
    "a fork from something that is not a session": {
      type: "session.forked",
      turn_id: null,
      body_json: JSON.stringify({ from: { sessionId: turnId, turnId, cut: "after" } }),
    },
    "an interrupted turn without a reason": {
      type: "turn.completed",
      turn_id: turnId,
      body_json: JSON.stringify({ status: "interrupted" }),
    },
    "a completed turn with a reason": {
      type: "turn.completed",
      turn_id: turnId,
      body_json: JSON.stringify({ status: "completed", interruptReason: "user" }),
    },
    "a status a finished turn cannot have": {
      type: "turn.completed",
      turn_id: turnId,
      body_json: JSON.stringify({ status: "running" }),
    },
    "an unknown outcome": {
      type: "assistant.message",
      turn_id: turnId,
      body_json: JSON.stringify({ ...good, output: { blocks: [], outcome: "done" } }),
    },
    "an unknown block type": {
      type: "assistant.message",
      turn_id: turnId,
      body_json: JSON.stringify({ ...good, output: { blocks: [{ type: "image", text: "" }], outcome: "completed" } }),
    },
    "an unknown error code": {
      type: "assistant.message",
      turn_id: turnId,
      body_json: JSON.stringify({
        ...good,
        output: { blocks: [], outcome: "failed", error: { code: "model.exploded", message: "x" } },
      }),
    },
    "a seq that is not a number": { seq: "4", type: "turn.started", turn_id: turnId, body_json: "{}" },
    "a time that is not a number": { created_at: null, type: "turn.started", turn_id: turnId, body_json: "{}" },
    "a body that is not text": { type: "turn.started", turn_id: turnId, body_json: null },
  };
  for (const [what, part] of Object.entries(bad)) {
    const row: EventRow = { seq: 7, type: "turn.started", turn_id: turnId, created_at: 1, body_json: "{}", ...part };
    assert.throws(
      () => decodeEvent(log.sessionId, row),
      (error: unknown) =>
        error instanceof Error && error.message === `Session ${log.sessionId}: invalid event at seq ${String(row.seq)}`,
      what,
    );
  }
  // The row the cases are made from is itself readable.
  const fine = decodeEvent(log.sessionId, {
    seq: 7,
    type: "turn.started",
    turn_id: newId("trn"),
    created_at: 1,
    body_json: "{}",
  });
  assert.equal(fine.seq, 7);
});
