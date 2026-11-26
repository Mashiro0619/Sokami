// Tests for building the request: which messages go in, and that a step's event is enough to build it again.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type TurnId } from "@sokami/contracts";
import type { AssistantOutput, ModelRequest } from "@sokami/host-models/protocol";
import { historyMessages, stepRequest } from "./build-request.ts";
import type { SessionEvent, StepSnapshot } from "./events.ts";
import { renderSystemPrompt } from "./system-prompt.ts";
import { addTurn, createLog, endTurn, type Log, PROVIDER_ID, stepSnapshot, textOutput } from "./testing.ts";

// What the service does when a message is accepted: build from the events so far, then append.
function send(log: Log, input: { text: string; retryOf?: TurnId; step?: Partial<StepSnapshot> }) {
  const body = stepSnapshot(input.step);
  const request = stepRequest(body, [
    ...historyMessages(log.events, input.retryOf),
    { role: "user", text: input.text },
  ]);
  const turn = addTurn(log, { ...input, step: body });
  return { request, turn };
}

// The documented way back: only the `step.started` at `seq` and the events before it.
function rebuild(events: readonly SessionEvent[], seq: number): ModelRequest {
  const step = events.find((event) => event.seq === seq);
  assert.ok(step?.type === "step.started");
  return stepRequest(step.body, historyMessages(events.filter((event) => event.seq < seq)));
}

test("the history is every turn's user message followed by its reply, in order", () => {
  const log = createLog();
  const first = addTurn(log, { text: "one" });
  const reply: AssistantOutput = {
    blocks: [
      { type: "thinking", text: "hm" },
      { type: "text", text: "1" },
    ],
    outcome: "completed",
    rawFinishReason: "stop",
    usage: { inputTokens: 1, outputTokens: 1, cacheReadTokens: 0, cacheWriteTokens: 0 },
    replay: { adapter: "pi-ai", version: 1, data: { signature: "abc" } },
  };
  endTurn(log, first, reply);
  const otherProvider = newId("mpr");
  const second = addTurn(log, {
    text: "two",
    step: {
      provider: { id: otherProvider, name: "Other", protocol: "anthropic-messages", baseUrl: "https://other.test" },
      model: { id: newId("mdl"), modelId: "other-upstream", name: "Other model" },
    },
  });
  endTurn(log, second, textOutput("2"));
  // Events outside turns do not show up in the history.
  log.add({ type: "session.renamed", turnId: null, body: { title: "Numbers", source: "user" } });

  const messages = historyMessages(log.events);
  assert.deepEqual(messages, [
    { role: "user", text: "one" },
    // The output as it was saved, replay included; the source is the step's provider and upstream model name.
    { role: "assistant", output: reply, source: { providerId: PROVIDER_ID, modelId: "upstream-model" } },
    { role: "user", text: "two" },
    { role: "assistant", output: textOutput("2"), source: { providerId: otherProvider, modelId: "other-upstream" } },
  ]);
});

test("a reply without a text block that is not blank is left out, and the user messages stay apart", () => {
  const log = createLog();
  const outputs: AssistantOutput[] = [
    { blocks: [], outcome: "failed", error: { code: "model.network", message: "Network error" } },
    { blocks: [{ type: "thinking", text: "only thoughts" }], outcome: "interrupted" },
    { blocks: [{ type: "text", text: " \n\t" }], outcome: "completed" },
    // Cut short, but something was said: it goes in whatever the outcome.
    { blocks: [{ type: "text", text: "par" }], outcome: "interrupted" },
    {
      blocks: [{ type: "text", text: "half" }],
      outcome: "failed",
      error: { code: "model.timeout", message: "Provider did not respond in time" },
    },
  ];
  for (const [index, output] of outputs.entries()) endTurn(log, addTurn(log, { text: `message ${index}` }), output);

  assert.deepEqual(
    historyMessages(log.events).map((message) =>
      message.role === "user"
        ? message.text
        : message.role === "assistant"
          ? `assistant:${message.output.outcome}`
          : `tool:${message.toolName}`,
    ),
    ["message 0", "message 1", "message 2", "message 3", "assistant:interrupted", "message 4", "assistant:failed"],
  );
});

test("no turn of a retry chain goes in, the retried one included", () => {
  const log = createLog();
  const kept = addTurn(log, { text: "kept" });
  endTurn(log, kept, textOutput("kept reply"));
  const first = addTurn(log, { text: "ask" });
  endTurn(log, first, { blocks: [{ type: "text", text: "half" }], outcome: "interrupted" });
  const second = addTurn(log, { text: "ask", retryOf: first.turnId });
  endTurn(log, second, textOutput("whole, but retried anyway"));

  // Building the request of a third attempt: its turn.started is not appended yet.
  assert.deepEqual(
    historyMessages(log.events, second.turnId).map((message) => (message.role === "user" ? message.text : "reply")),
    ["kept", "reply"],
  );
  // Without the pending retry the second attempt is the live one.
  assert.deepEqual(
    historyMessages(log.events).map((message) => (message.role === "user" ? message.text : "reply")),
    ["kept", "reply", "ask", "reply"],
  );
});

test("the request takes the model, the level and the limit from the step and renders its prompt", () => {
  const body = stepSnapshot({
    reasoning: "medium",
    maxOutputTokens: 777,
    project: { name: "Sokami", path: "D:\\Project\\Sokami" },
  });
  const request = stepRequest(body, [{ role: "user", text: "hello" }]);
  assert.deepEqual(request, {
    modelId: body.model.id,
    protocol: body.provider.protocol,
    system: renderSystemPrompt(1, { date: body.date, os: body.os, project: body.project }),
    messages: [{ role: "user", text: "hello" }],
    reasoning: "medium",
    maxOutputTokens: 777,
  });
  assert.match(request.system, /- Project: Sokami \(D:\\Project\\Sokami\)\./);
});

test("an assistant message whose step is missing is an error, not a gap", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello" });
  endTurn(log, turn, textOutput("hi"));
  const withoutStep = log.events.filter((event) => event.type !== "step.started");
  assert.throws(() => historyMessages(withoutStep), /No step\.started for the assistant message at seq 5/);
});

test("every request can be built again, word for word, from its step.started and the events before it", () => {
  const log = createLog();
  const sent: { request: ModelRequest; seq: number }[] = [];
  const record = (result: ReturnType<typeof send>): ReturnType<typeof send>["turn"] => {
    sent.push({ request: result.request, seq: result.turn.step.seq });
    return result.turn;
  };

  const first = record(send(log, { text: "one", step: { date: "2026-11-21" } }));
  // Changes while the turn runs take a seq, not a place in the request.
  log.add({ type: "session.model_changed", turnId: null, body: { modelId: newId("mdl"), reasoning: "high" } });
  endTurn(log, first, {
    blocks: [
      { type: "thinking", text: "hm" },
      { type: "text", text: "1" },
    ],
    outcome: "completed",
    replay: { adapter: "pi-ai", version: 1, data: ["state"] },
  });
  const second = record(send(log, { text: "two", step: { reasoning: "high" } }));
  endTurn(log, second, { blocks: [], outcome: "failed", error: { code: "model.server_error", message: "x" } });
  const third = record(send(log, { text: "two", retryOf: second.turnId }));
  endTurn(log, third, { blocks: [{ type: "text", text: "2, par" }], outcome: "interrupted" });
  const fourth = record(
    send(log, { text: "two", retryOf: third.turnId, step: { project: { name: "P", path: "/p" } } }),
  );
  endTurn(log, fourth, textOutput("2"));
  log.add({ type: "session.renamed", turnId: null, body: { title: "Numbers", source: "auto" } });
  const fifth = record(send(log, { text: "three" }));
  endTurn(log, fifth, textOutput("3"));

  assert.equal(sent.length, 5);
  for (const { request, seq } of sent) assert.deepEqual(rebuild(log.events, seq), request, `step at seq ${seq}`);

  // What the requests looked like: a later retry does not reach back into an earlier request.
  const texts = (request: ModelRequest): string[] =>
    request.messages.map((message) => (message.role === "user" ? `user:${message.text}` : "assistant"));
  assert.deepEqual(texts(sent[1]?.request ?? fail()), ["user:one", "assistant", "user:two"]);
  assert.deepEqual(texts(sent[2]?.request ?? fail()), ["user:one", "assistant", "user:two"]);
  assert.deepEqual(texts(sent[3]?.request ?? fail()), ["user:one", "assistant", "user:two"]);
  assert.deepEqual(texts(sent[4]?.request ?? fail()), ["user:one", "assistant", "user:two", "assistant", "user:three"]);
});

function fail(): never {
  throw new Error("missing request");
}
