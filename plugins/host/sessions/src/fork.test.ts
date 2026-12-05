// Tests for the cut of a fork: which events come along, and which draft, for each kind of turn.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import { findLatestBalancedPrefixSeq, planFork } from "./fork.ts";
import { addTurn, createLog, endTurn, textOutput } from "./testing.ts";

const NETWORK_ERROR = { code: "model.network", message: "Network error" } as const;

test("after a turn the cut is its turn.completed, whatever came later", () => {
  const log = createLog();
  const first = addTurn(log, { text: "one" });
  endTurn(log, first, textOutput("1"));
  log.add({ type: "session.renamed", turnId: null, body: { title: "Numbers", source: "user" } });
  const second = addTurn(log, { text: "two" });
  endTurn(log, second, textOutput("2"));
  // The first turn's events are 2 to 6, the rename is 7, the second turn's are 8 to 12.
  assert.deepEqual(planFork(log.events, first.turnId, "after"), { throughSeq: 6 });
  assert.deepEqual(planFork(log.events, second.turnId, "after"), { throughSeq: 12 });
});

test("a turn that failed or was stopped has ended too; one that is running has not", () => {
  const log = createLog();
  const failed = addTurn(log, { text: "one" });
  endTurn(log, failed, { blocks: [], outcome: "failed", error: NETWORK_ERROR });
  const stopped = addTurn(log, { text: "two" });
  endTurn(log, stopped, { blocks: [], outcome: "interrupted" });
  const running = addTurn(log, { text: "three" });
  assert.deepEqual(planFork(log.events, failed.turnId, "after"), { throughSeq: 6 });
  assert.deepEqual(planFork(log.events, stopped.turnId, "after"), { throughSeq: 11 });
  assert.equal(planFork(log.events, running.turnId, "after"), "not_ended");
});

test("before a message the cut is the event before its turn.started, and its text is the draft", () => {
  const log = createLog();
  const first = addTurn(log, { text: "  one\n" });
  endTurn(log, first, textOutput("1"));
  log.add({ type: "session.model_changed", turnId: null, body: { modelId: newId("mdl"), reasoning: "off" } });
  const second = addTurn(log, { text: "two" });
  // Before the first message only session.created comes along. The text is kept as it was sent.
  assert.deepEqual(planFork(log.events, first.turnId, "before"), { throughSeq: 1, draft: "  one\n" });
  // What lies between the turns comes along, and the turn itself may still be running.
  assert.deepEqual(planFork(log.events, second.turnId, "before"), { throughSeq: 7, draft: "two" });
});

test("before a message that was retried the cut goes before its first attempt", () => {
  const log = createLog();
  const kept = addTurn(log, { text: "kept" });
  endTurn(log, kept, textOutput("reply"));
  const first = addTurn(log, { text: "ask" });
  endTurn(log, first, { blocks: [], outcome: "failed", error: NETWORK_ERROR });
  const second = addTurn(log, { text: "ask", retryOf: first.turnId });
  endTurn(log, second, { blocks: [], outcome: "interrupted" });
  const third = addTurn(log, { text: "ask", retryOf: second.turnId });
  endTurn(log, third, textOutput("answer"));
  // The kept turn's events are 2 to 6; the three attempts follow with five events each.
  for (const attempt of [first, second, third]) {
    assert.deepEqual(planFork(log.events, attempt.turnId, "before"), { throughSeq: 6, draft: "ask" });
  }
  // After one of them, the attempts up to it come along.
  assert.deepEqual(planFork(log.events, second.turnId, "after"), { throughSeq: 16 });
});

test("a turn the session does not have is not found, with either cut", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "one" });
  endTurn(log, turn, textOutput("1"));
  const unknown = newId("trn");
  assert.equal(planFork(log.events, unknown, "after"), "not_found");
  assert.equal(planFork(log.events, unknown, "before"), "not_found");
});

test("a retry of a turn that never started is an error, not a first attempt", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "ask", retryOf: newId("trn") });
  assert.throws(
    () => planFork(log.events, turn.turnId, "before"),
    new RegExp(`Turn ${turn.turnId}: retries a turn that never started`),
  );
});

test("findLatestBalancedPrefixSeq stops before the active spawn step and skips unclosed tool calls", () => {
  const log = createLog();
  const t1 = addTurn(log, { text: "turn 1" });
  endTurn(log, t1, textOutput("answer 1"));
  const t2 = addTurn(log, { text: "turn 2" });
  log.add({
    type: "assistant.message",
    turnId: t2.turnId,
    body: {
      itemId: t2.step.body.itemId,
      stepId: t2.step.body.stepId,
      output: {
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "call_read_1", name: "read", arguments: { path: "a.ts" } }],
      },
    },
  });
  // Before tool.result arrives, balanced seq stays before the open assistant(toolCall)!
  const t2User = log.events.find((e) => e.type === "user.message" && e.turnId === t2.turnId);
  assert.ok(t2User !== undefined);
  assert.equal(findLatestBalancedPrefixSeq(log.events).throughSeq, t2User.seq);

  const resEvt = log.add({
    type: "tool.result",
    turnId: t2.turnId,
    body: {
      itemId: newId("itm"),
      stepId: t2.step.body.stepId,
      callId: "call_read_1",
      toolName: "read",
      content: [{ type: "text", text: "ok" }],
      isError: false,
      durationMs: 5,
      outcome: "completed",
    },
  });
  const spawnStep = log.add({
    type: "step.started",
    turnId: t2.turnId,
    body: { ...t2.step.body, stepId: newId("stp"), itemId: newId("itm") },
  });
  log.add({
    type: "assistant.message",
    turnId: t2.turnId,
    body: {
      itemId: spawnStep.body.itemId,
      stepId: spawnStep.body.stepId,
      output: {
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "call_spawn_1", name: "spawn_agent", arguments: { role: "r", task: "t" } }],
      },
    },
  });
  const cut = findLatestBalancedPrefixSeq(log.events, spawnStep.body.stepId);
  assert.equal(cut.throughSeq, resEvt.seq);
  assert.equal(cut.openTurnId, t2.turnId);
});

test("findLatestBalancedPrefixSeq skips superseded retryOf turns and handles plan.adopted(clearContext: false)", () => {
  const log = createLog();
  const t1 = addTurn(log, { text: "old attempt" });
  const openStep = log.add({
    type: "assistant.message",
    turnId: t1.turnId,
    body: {
      itemId: t1.step.body.itemId,
      stepId: t1.step.body.stepId,
      output: {
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "orphan_call", name: "read", arguments: { path: "a.ts" } }],
      },
    },
  });
  assert.ok(openStep.seq > 0);
  const t2Id = newId("trn");
  log.add({ type: "turn.started", turnId: t2Id, body: { retryOf: t1.turnId } });
  const planEvt = log.add({
    type: "plan.adopted",
    turnId: t2Id,
    body: { planId: newId("apr"), title: "Plan", markdown: "step 1", clearContext: false },
  });
  const cut = findLatestBalancedPrefixSeq(log.events);
  assert.equal(cut.throughSeq, planEvt.seq);
  assert.equal(cut.openTurnId, t2Id);
});
