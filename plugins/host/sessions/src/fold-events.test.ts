// Tests for folding events: what each event type does to the summary and to the turns and items.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import type { SessionEvent } from "./events.ts";
import { applyToSummary, foldContent, foldMarkers, foldSummary } from "./fold-events.ts";
import { addTurn, createLog, endTurn, MODEL_ID, PROVIDER_ID, stepSnapshot, textOutput } from "./testing.ts";

test("session.created makes the summary of a session without turns", () => {
  const log = createLog();
  assert.deepEqual(foldSummary(log.sessionId, log.events), {
    sessionId: log.sessionId,
    projectId: null,
    title: "",
    modelId: MODEL_ID,
    protocol: null,
    reasoning: "off",
    createdAt: 1000,
    lastActivityAt: 1000,
    lastTurn: null,
    parentSessionId: null,
    kind: "root",
    agentRole: null,
    delegationDepth: 0,
    worktree: null,
    archivedAt: null,
    pinned: false,
    tags: [],
    executor: null,
  });
});

test("the project of session.created is kept as recorded", () => {
  const sessionId = newId("ses");
  const projectId = newId("prj");
  const created: SessionEvent = {
    type: "session.created",
    turnId: null,
    body: { projectId, modelId: MODEL_ID, reasoning: "low" },
    seq: 1,
    createdAt: 5,
  };
  const summary = foldSummary(sessionId, [created]);
  assert.equal(summary.projectId, projectId);
  assert.equal(summary.reasoning, "low");
});

test("a turn moves the last turn and the activity time; its end only the status", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello", at: 2000 });
  assert.deepEqual(foldSummary(log.sessionId, log.events).lastTurn, { id: turn.turnId, status: "running" });
  assert.equal(foldSummary(log.sessionId, log.events).lastActivityAt, 2000);

  endTurn(log, turn, textOutput("hi"), 3000);
  const summary = foldSummary(log.sessionId, log.events);
  assert.deepEqual(summary.lastTurn, { id: turn.turnId, status: "completed" });
  assert.equal(summary.lastActivityAt, 2000);
  assert.equal(summary.createdAt, 1000);
});

test("the last turn carries the reason only when it was interrupted", () => {
  const log = createLog();
  const first = addTurn(log, { text: "one" });
  endTurn(log, first, { blocks: [], outcome: "interrupted" });
  assert.deepEqual(foldSummary(log.sessionId, log.events).lastTurn, {
    id: first.turnId,
    status: "interrupted",
    interruptReason: "user",
  });

  const second = addTurn(log, { text: "two" });
  // A new turn starts without the reason of the one before.
  assert.deepEqual(foldSummary(log.sessionId, log.events).lastTurn, { id: second.turnId, status: "running" });
  endTurn(log, second, {
    blocks: [],
    outcome: "failed",
    error: { code: "model.timeout", message: "Provider did not respond in time" },
  });
  assert.deepEqual(foldSummary(log.sessionId, log.events).lastTurn, { id: second.turnId, status: "failed" });
});

test("a truncated reply ends its turn as completed", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "one" });
  endTurn(log, turn, { blocks: [{ type: "text", text: "cut" }], outcome: "truncated" });
  assert.equal(foldSummary(log.sessionId, log.events).lastTurn?.status, "completed");
});

test("the first user message gives the default title, later ones do not", () => {
  const log = createLog();
  const first = addTurn(log, { text: "  how do\n\n I   sort\ta list?  " });
  assert.equal(foldSummary(log.sessionId, log.events).title, "how do I sort a list?");
  endTurn(log, first, textOutput("like this"));
  const second = addTurn(log, { text: "and a map?" });
  endTurn(log, second, textOutput("like that"));
  assert.equal(foldSummary(log.sessionId, log.events).title, "how do I sort a list?");
});

test("a rename sets the title, and a first message after it does not replace it", () => {
  const log = createLog();
  log.add({ type: "session.renamed", turnId: null, body: { title: "Plans", source: "user" } });
  addTurn(log, { text: "hello" });
  assert.equal(foldSummary(log.sessionId, log.events).title, "Plans");
  log.add({ type: "session.renamed", turnId: null, body: { title: "Other plans", source: "auto" } });
  assert.equal(foldSummary(log.sessionId, log.events).title, "Other plans");
});

test("a model change replaces the model and the level; a title request changes nothing", () => {
  const log = createLog();
  const before = foldSummary(log.sessionId, log.events);
  const snapshot = stepSnapshot();
  log.add({
    type: "title.requested",
    turnId: null,
    body: {
      promptVersion: 1,
      itemId: newId("itm"),
      provider: snapshot.provider,
      model: snapshot.model,
      maxOutputTokens: 64,
    },
  });
  assert.deepEqual(foldSummary(log.sessionId, log.events), before);

  const other = newId("mdl");
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: other, protocol: "google-generative-ai", reasoning: "max" },
  });
  assert.deepEqual(foldSummary(log.sessionId, log.events), {
    ...before,
    modelId: other,
    protocol: "google-generative-ai",
    reasoning: "max",
  });
  log.add({ type: "session.model_changed", turnId: null, body: { modelId: other, reasoning: "off" } });
  assert.deepEqual(foldSummary(log.sessionId, log.events), {
    ...before,
    modelId: other,
    protocol: null,
    reasoning: "off",
  });
});

test("the summary cannot start twice or without session.created", () => {
  const log = createLog();
  const created = log.events[0];
  assert.ok(created !== undefined);
  const summary = foldSummary(log.sessionId, log.events);
  assert.throws(() => applyToSummary(summary, log.sessionId, created), /second session\.created at seq 1/);
  const turn = addTurn(log, { text: "x" });
  assert.throws(
    () => foldSummary(log.sessionId, [turn.step]),
    new RegExp(`Session ${log.sessionId}: event at seq 4 comes before session\\.created`),
  );
  assert.throws(() => foldSummary(log.sessionId, []), /no events/);
});

test("only the recorded archive reference identifies tool output, regardless of attachment order", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "inspect" });
  const output = newId("res");
  const resourceIds = [newId("res"), output, newId("res")];
  for (const callId of ["indexed", "legacy"]) {
    const call = { itemId: newId("itm"), stepId: turn.stepId, callId, toolName: "grep" };
    log.add({ type: "tool.call", turnId: turn.turnId, body: { ...call, arguments: {}, cwd: "." } });
    log.add({
      type: "tool.result",
      turnId: turn.turnId,
      body: {
        ...call,
        outcome: "completed",
        isError: false,
        durationMs: 2,
        truncated: true,
        content: [{ type: "text", text: "preview" }],
        resourceIds,
        missingResourceIds: [output],
        ...(callId === "indexed"
          ? { outputRef: { resourceId: output, handleId: `out_${"a".repeat(32)}`, sha256: "b".repeat(64) } }
          : {}),
      },
    });
  }
  endTurn(log, turn, textOutput("ok"));
  const calls = foldContent(log.sessionId, log.events).turns[0]?.items.filter((item) => item.type === "toolCall");
  assert.deepEqual(
    calls?.map((item) => item.outputResourceId),
    [output, undefined],
  );
  assert.deepEqual(calls?.[0]?.missingResourceIds, [output]);
  assert.deepEqual(calls?.[1]?.resourceIds, resourceIds);
});

test("a finished turn folds into the turn, the user message and the assistant message", () => {
  const log = createLog();
  const turn = addTurn(log, {
    text: "hello",
    at: 2000,
    step: { reasoning: "high", project: { name: "Sokami", path: "D:\\Project\\Sokami" } },
  });
  endTurn(
    log,
    turn,
    {
      blocks: [
        { type: "thinking", text: "hm", durationMs: 40 },
        { type: "text", text: "hi" },
      ],
      outcome: "completed",
      rawFinishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
      replay: { adapter: "pi-ai", version: 1, data: { secret: "state" } },
    },
    3000,
  );
  assert.deepEqual(foldContent(log.sessionId, log.events), {
    seq: 6,
    turns: [
      {
        turn: { id: turn.turnId, status: "completed", startedAt: 2000, completedAt: 3000 },
        items: [
          { type: "userMessage", id: turn.userItemId, startedAt: 2000, completedAt: 2000, text: "hello" },
          {
            type: "assistantMessage",
            id: turn.itemId,
            stepId: turn.stepId,
            startedAt: 2000,
            completedAt: 3000,
            // Of the snapshot only what the interface shows: no protocol, no prompt inputs.
            request: {
              provider: { id: PROVIDER_ID, name: "Provider", baseUrl: "https://example.test/v1" },
              model: { id: MODEL_ID, modelId: "upstream-model", name: "Model" },
              reasoning: "high",
            },
            blocks: [
              { type: "thinking", text: "hm", durationMs: 40 },
              { type: "text", text: "hi" },
            ],
            outcome: "completed",
            usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0 },
          },
        ],
      },
    ],
    stats: {
      turns: 1,
      steps: 1,
      llmMs: 1000,
      toolMs: 0,
      ttftMs: 0,
      ttftSteps: 0,
      decodeMs: 0,
      decodeTokens: 0,
      legacyOutputMs: 1000,
      legacyOutputTokens: 4,
      usage: { inputTokens: 10, outputTokens: 4, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
      auxiliaryUsage: { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0 },
    },
  });
});

test("a turn still running has an assistant message without content or end", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello", at: 2000 });
  const content = foldContent(log.sessionId, log.events);
  assert.equal(content.seq, 4);
  assert.deepEqual(content.turns[0]?.turn, { id: turn.turnId, status: "running", startedAt: 2000 });
  const item = content.turns[0]?.items[1];
  assert.ok(item?.type === "assistantMessage");
  assert.deepEqual(item.blocks, []);
  assert.equal("completedAt" in item, false);
  assert.equal("outcome" in item, false);
});

test("a failed and a retried turn keep the error, the reason and the link", () => {
  const log = createLog();
  const first = addTurn(log, { text: "hello", at: 2000 });
  const error = { code: "model.rate_limited", message: "Provider rate limit reached", rawMessage: "429" } as const;
  endTurn(log, first, { blocks: [], outcome: "failed", error }, 2500);
  const second = addTurn(log, { text: "hello", retryOf: first.turnId, at: 3000 });
  endTurn(log, second, { blocks: [{ type: "text", text: "par" }], outcome: "interrupted" }, 3500);

  const { turns } = foldContent(log.sessionId, log.events);
  assert.deepEqual(turns[0]?.turn, { id: first.turnId, status: "failed", startedAt: 2000, completedAt: 2500 });
  const failed = turns[0]?.items[1];
  assert.ok(failed?.type === "assistantMessage");
  assert.equal(failed.outcome, "failed");
  assert.deepEqual(failed.error, error);
  assert.deepEqual(turns[1]?.turn, {
    id: second.turnId,
    status: "interrupted",
    interruptReason: "user",
    retryOf: first.turnId,
    startedAt: 3000,
    completedAt: 3500,
  });
  const partial = turns[1]?.items[1];
  assert.ok(partial?.type === "assistantMessage");
  assert.equal(partial.outcome, "interrupted");
  assert.deepEqual(partial.blocks, [{ type: "text", text: "par" }]);
  assert.equal("error" in partial, false);
});

test("with afterSeq only the turns that changed since and the running one are returned", () => {
  const log = createLog();
  const first = addTurn(log, { text: "one" });
  endTurn(log, first, textOutput("1"));
  const second = addTurn(log, { text: "two" });
  endTurn(log, second, textOutput("2"));
  // A session event after the last turn moves the seq, not the turns.
  log.add({ type: "session.renamed", turnId: null, body: { title: "Numbers", source: "user" } });
  const all = foldContent(log.sessionId, log.events);
  assert.equal(all.seq, 12);
  assert.deepEqual(
    all.turns.map(({ turn }) => turn.id),
    [first.turnId, second.turnId],
  );

  // The second turn's events are 7 to 11.
  assert.deepEqual(foldContent(log.sessionId, log.events, 6).turns, [all.turns[1]]);
  assert.deepEqual(foldContent(log.sessionId, log.events, 10).turns, [all.turns[1]]);
  assert.deepEqual(foldContent(log.sessionId, log.events, 11), { seq: 12, turns: [], stats: all.stats });
  assert.deepEqual(foldContent(log.sessionId, log.events, 0), all);

  const third = addTurn(log, { text: "three" });
  const running = foldContent(log.sessionId, log.events, 15);
  assert.equal(running.seq, 15);
  assert.deepEqual(
    running.turns.map(({ turn }) => turn.id),
    [third.turnId],
  );
  // The running turn comes whole, not only what is new.
  assert.equal(running.turns[0]?.items.length, 2);
});

test("a fork's marker makes its time the session's creation and last activity, and changes nothing else", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello", at: 2000 });
  endTurn(log, turn, textOutput("hi"), 3000);
  const before = foldSummary(log.sessionId, log.events);
  const from = { sessionId: newId("ses"), turnId: turn.turnId, cut: "after" } as const;
  log.add({ type: "session.forked", turnId: null, body: { from } }, 5000);
  assert.deepEqual(foldSummary(log.sessionId, log.events), { ...before, createdAt: 5000, lastActivityAt: 5000 });

  // From there the session goes on like any other.
  addTurn(log, { text: "more", at: 6000 });
  const summary = foldSummary(log.sessionId, log.events);
  assert.equal(summary.createdAt, 5000);
  assert.equal(summary.lastActivityAt, 6000);
  assert.equal(summary.title, "hello");
});

test("the content of a fork says where it was forked and how many turns came along", () => {
  const log = createLog();
  const first = addTurn(log, { text: "one" });
  endTurn(log, first, textOutput("1"));
  const second = addTurn(log, { text: "two" });
  endTurn(log, second, textOutput("2"));
  assert.equal("forkedFrom" in foldContent(log.sessionId, log.events), false);

  const from = { sessionId: newId("ses"), turnId: second.turnId, cut: "after" } as const;
  log.add({ type: "session.forked", turnId: null, body: { from } });
  const own = addTurn(log, { text: "three" });
  const content = foldContent(log.sessionId, log.events);
  assert.deepEqual(content.forkedFrom, { ...from, inheritedTurns: 2 });
  assert.deepEqual(
    content.turns.map(({ turn }) => turn.id),
    [first.turnId, second.turnId, own.turnId],
  );

  // The marker is event 12. With afterSeq fewer turns are returned; the count is still of all that came along.
  const later = foldContent(log.sessionId, log.events, 12);
  assert.deepEqual(
    later.turns.map(({ turn }) => turn.id),
    [own.turnId],
  );
  assert.deepEqual(later.forkedFrom, content.forkedFrom);
});

test("a fork of a fork is described by its own marker, the last one", () => {
  const log = createLog();
  const first = addTurn(log, { text: "one" });
  endTurn(log, first, textOutput("1"));
  const origin = { sessionId: newId("ses"), turnId: first.turnId, cut: "after" } as const;
  log.add({ type: "session.forked", turnId: null, body: { from: origin } }, 4000);
  const second = addTurn(log, { text: "two" });
  endTurn(log, second, textOutput("2"));
  const from = { sessionId: newId("ses"), turnId: second.turnId, cut: "after" } as const;
  log.add({ type: "session.forked", turnId: null, body: { from } }, 7000);

  assert.deepEqual(foldContent(log.sessionId, log.events).forkedFrom, { ...from, inheritedTurns: 2 });
  assert.equal(foldSummary(log.sessionId, log.events).createdAt, 7000);
});

test("an event of a turn that never started fails with the session and the seq", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello" });
  const withoutStart = log.events.filter((event) => event.type !== "turn.started");
  assert.throws(
    () => foldContent(log.sessionId, withoutStart),
    new RegExp(`Session ${log.sessionId}: event at seq 3 belongs to a turn that never started`),
  );
  const withoutStep = log.events.filter((event) => event.type !== "step.started");
  const output = textOutput("hi");
  const orphan: SessionEvent = {
    type: "assistant.message",
    turnId: turn.turnId,
    body: { itemId: turn.itemId, stepId: turn.stepId, output },
    seq: 5,
    createdAt: 9,
  };
  assert.throws(
    () => foldContent(log.sessionId, [...withoutStep, orphan]),
    new RegExp(`Session ${log.sessionId}: assistant message at seq 5 has no step`),
  );
});

test("foldMarkers skips pre-first-turn switches, coalesces bursts, drops net no-ops, and respects fork/compaction barriers", () => {
  const log = createLog();
  const modelB = newId("mdl");
  const modelC = newId("mdl");

  // Switching before any turn starts produces no floating divider.
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: modelB, modelName: "Model B", reasoning: "low" },
  });
  log.add({
    type: "permission.mode_changed",
    turnId: null,
    body: { previousMode: "workspace_auto", mode: "ask" },
  });
  assert.deepEqual(foldMarkers(log.events), []);
  assert.equal("markers" in foldContent(log.sessionId, log.events), false);

  // Turn 1 starts & finishes with Model B.
  const t1 = addTurn(log, {
    text: "hi",
    step: { model: { id: modelB, modelId: "b", name: "Model B" }, reasoning: "low" },
  });
  endTurn(log, t1, textOutput("hello"));

  // Burst switches while idle after Turn 1: B/low -> C/low -> C/high, plus permission ask -> full_access.
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: modelC, modelName: "Model C", reasoning: "low" },
  });
  log.add({
    type: "permission.mode_changed",
    turnId: null,
    body: { previousMode: "ask", mode: "full_access" },
  });
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: modelC, modelName: "Model C", reasoning: "high" },
  });

  const markers = foldMarkers(log.events);
  assert.equal(markers.length, 2);
  assert.equal(markers[0]?.kind, "permissionMode");
  if (markers[0]?.kind === "permissionMode") {
    assert.equal(markers[0].turnId, t1.turnId);
    assert.equal(markers[0].afterItemId, null);
    assert.equal(markers[0].previousMode, "ask");
    assert.equal(markers[0].mode, "full_access");
  }
  assert.equal(markers[1]?.kind, "model");
  if (markers[1]?.kind === "model") {
    assert.equal(markers[1].turnId, t1.turnId);
    assert.equal(markers[1].afterItemId, null);
    assert.equal(markers[1].previousModelId, modelB);
    assert.equal(markers[1].previousModelName, "Model B");
    assert.equal(markers[1].previousReasoning, "low");
    assert.equal(markers[1].modelId, modelC);
    assert.equal(markers[1].modelName, "Model C");
    assert.equal(markers[1].reasoning, "high");
  }

  // Reverting permission back to `ask` before anything happens cancels the permission divider cleanly.
  log.add({
    type: "permission.mode_changed",
    turnId: null,
    body: { previousMode: "full_access", mode: "ask" },
  });
  assert.equal(foldMarkers(log.events).length, 1);
  assert.equal(foldMarkers(log.events)[0]?.kind, "model");

  // Fork barrier: a switch after `session.forked` carries `afterFork: true` and does not coalesce with pre-fork markers.
  log.add({
    type: "session.forked",
    turnId: null,
    body: { from: { sessionId: newId("ses"), turnId: t1.turnId, cut: "after" } },
  });
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: modelB, modelName: "Model B", reasoning: "low" },
  });
  const afterFork = foldMarkers(log.events);
  assert.equal(afterFork.length, 2);
  assert.equal(afterFork[0]?.afterFork, undefined);
  assert.equal(afterFork[1]?.afterFork, true);

  // Fork-of-a-fork: a second `session.forked` clears `afterFork` from earlier forks' markers & compactions
  // so old post-fork markers never teleport to the latest ForkBoundary!
  const compactionItemId = newId("itm");
  log.add({
    type: "compaction.completed",
    turnId: null,
    body: {
      itemId: compactionItemId,
      summary: "summary after first fork",
      firstKeptSeq: 1,
      readFiles: [],
      modifiedFiles: [],
      promptUsed: "p",
      status: "completed",
    },
  });
  assert.equal(foldContent(log.sessionId, log.events).compactions?.[0]?.afterFork, true);

  const t2 = addTurn(log, { text: "second turn" });
  endTurn(log, t2, textOutput("ok"));
  log.add({
    type: "session.forked",
    turnId: null,
    body: { from: { sessionId: newId("ses"), turnId: t2.turnId, cut: "after" } },
  });
  log.add({
    type: "permission.mode_changed",
    turnId: null,
    body: { previousMode: "ask", mode: "plan" },
  });
  const secondForkContent = foldContent(log.sessionId, log.events);
  assert.equal(secondForkContent.compactions?.[0]?.afterFork, undefined);
  assert.equal(secondForkContent.markers?.length, 3);
  assert.equal(secondForkContent.markers?.[0]?.afterFork, undefined);
  assert.equal(secondForkContent.markers?.[1]?.afterFork, undefined);
  assert.equal(secondForkContent.markers?.[2]?.afterFork, true);
});

test("foldMarkers anchors mid-turn switches inline and normalizes trailing switches when the turn ends", () => {
  const log = createLog();
  const modelB = newId("mdl");

  // Running turn with Step 1 -> mid-turn permission switch -> Step 2 (tool call) -> stays inline!
  const t1 = addTurn(log, { text: "run tools" });
  log.add({
    type: "permission.mode_changed",
    turnId: null,
    body: { previousMode: "ask", mode: "workspace_auto" },
  });
  const toolItemId = newId("itm");
  log.add({
    type: "tool.call",
    turnId: t1.turnId,
    body: { itemId: toolItemId, stepId: t1.stepId, callId: "c1", toolName: "read", arguments: {}, cwd: "." },
  });
  // Mid-turn model switch after the last item (toolItemId) with NO further items before turn.completed!
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: modelB, modelName: "Model B", reasoning: "high" },
  });

  // While running, BOTH markers anchor to their exact item.
  const liveMarkers = foldMarkers(log.events);
  assert.equal(liveMarkers.length, 2);
  assert.equal(liveMarkers[0]?.afterItemId, t1.itemId);
  assert.equal(liveMarkers[1]?.afterItemId, toolItemId);

  // Once Turn 1 completes: the first switch keeps its inline anchor (toolItemId came after it),
  // while the trailing model switch normalizes to `afterItemId: null` so it renders below Turn 1's footer.
  log.add({ type: "turn.completed", turnId: t1.turnId, body: { status: "completed" } });
  const settled = foldMarkers(log.events);
  assert.equal(settled.length, 2);
  assert.equal(settled[0]?.afterItemId, t1.itemId);
  assert.equal(settled[1]?.afterItemId, null);

  // A follow-up idle reasoning switch coalesces cleanly with the normalized trailing model switch!
  log.add({
    type: "session.model_changed",
    turnId: null,
    body: { modelId: modelB, modelName: "Model B", reasoning: "medium" },
  });
  const coalesced = foldMarkers(log.events);
  assert.equal(coalesced.length, 2);
  assert.equal(coalesced[1]?.kind, "model");
  if (coalesced[1]?.kind === "model") {
    assert.equal(coalesced[1].previousModelId, MODEL_ID);
    assert.equal(coalesced[1].modelId, modelB);
    assert.equal(coalesced[1].reasoning, "medium");
    assert.equal(coalesced[1].afterItemId, null);
  }
});
