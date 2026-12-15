import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type TurnId } from "@sokami/contracts";
import type { ModelRequest } from "@sokami/host-models/protocol";
import * as storagePlugin from "@sokami/host-storage";
import { createCacheWarmer } from "./cache-warming.ts";
import type { SessionEvent } from "./events.ts";
import { findLatestBalancedPrefixSeq, planFork } from "./fork.ts";
import { SESSION_MIGRATIONS } from "./migrations.ts";
import { recoverTurns } from "./recover-turns.ts";
import { createRepeatToolTracker, recordRepeatToolCall, resetRepeatToolTracker } from "./run-turn.ts";
import { createSessionStore } from "./store.ts";

test("F-P2-09: repeat tool tracker exempts polling tools, catches A-B-A-B doom loops, and resets on steer", () => {
  const tracker = createRepeatToolTracker();
  for (let i = 0; i < 6; i++) {
    assert.equal(recordRepeatToolCall(tracker, "shell_status", 'shell_status:{"jobId":"j1"}'), null);
    assert.equal(recordRepeatToolCall(tracker, "shell_wait", 'shell_wait:{"jobId":"j1"}'), null);
    assert.equal(recordRepeatToolCall(tracker, "wait_agents", 'wait_agents:{"ids":["a"]}'), null);
  }

  // Alternating A-B-A-B-A-B triggers at 3 full cycles!
  const reminders: string[] = [];
  for (let cycle = 0; cycle < 3; cycle++) {
    const rA = recordRepeatToolCall(tracker, "read", 'read:{"path":"a.ts"}');
    if (rA) reminders.push(rA);
    const rB = recordRepeatToolCall(tracker, "grep", 'grep:{"q":"x"}');
    if (rB) reminders.push(rB);
  }
  assert.equal(reminders.length, 1);
  assert.match(reminders[0] ?? "", /alternating 2-step tool loop/);

  resetRepeatToolTracker(tracker);
  assert.equal(recordRepeatToolCall(tracker, "read", 'read:{"path":"a.ts"}'), null);
  assert.equal(recordRepeatToolCall(tracker, "grep", 'grep:{"q":"x"}'), null);
});

test("F-P2-30: CacheWarmer skips ping instead of paying cold-write cost when wall-clock jumps past refreshDeadlineAt", async () => {
  let clock = 1_000_000;
  let streamCalls = 0;
  const outcomes: string[] = [];
  const warmer = createCacheWarmer({
    isEnabled: () => true,
    delayMs: 25,
    maxSkewMs: 10,
    minPromptTokens: 100,
    now: () => clock,
    stream: async function* () {
      streamCalls += 1;
      yield { type: "end", output: { blocks: [], outcome: "completed" } };
    },
    onPing: (info) => outcomes.push(info.outcome),
  });

  const sessionId = newId("ses");
  const req = {
    model: newId("mdl"),
    reasoning: "off",
    system: "sys",
    messages: [],
  } as unknown as ModelRequest;

  assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 25_000, cacheRetention: "short" }), true);
  // Simulate host waking from 10-minute OS sleep before timer callback runs.
  clock += 600_000;
  await new Promise((r) => setTimeout(r, 60));

  assert.equal(streamCalls, 0);
  assert.deepEqual(outcomes, ["skipped"]);
  assert.equal(warmer.has(sessionId), false);
  warmer.dispose();
});

test("F-P2-39: recoverTurns closes dangling approval.requested and clarification.requested before turn.completed", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-c1b-recover-"));
  const ctx = new Context();
  ctx.provide("platform");
  ctx.set("platform", { paths: () => ({ data: dir }), appVersion: "0.1.0" } as never);
  const fiber = ctx.plugin(storagePlugin);
  await fiber;
  t.after(async () => {
    await fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  ctx.storage.migrate("sessions", SESSION_MIGRATIONS);
  const store = createSessionStore(ctx.storage);
  const now = () => 10_000;
  const sessionId = newId("ses");
  const turnId = newId("trn");
  const approvalId = newId("apr");
  const clarificationId = newId("clr");
  store.write(sessionId, now(), (append) => {
    append({
      type: "session.created",
      turnId: null,
      body: {
        projectId: null,
        modelId: newId("mdl"),
        reasoning: "off",
      },
    });
    append({ type: "turn.started", turnId, body: {} });
    append({
      type: "approval.requested",
      turnId,
      body: {
        approvalId,
        toolName: "shell",
        summary: "run test",
        riskLevel: "high",
        reason: "shell",
      },
    });
    append({
      type: "clarification.requested",
      turnId,
      body: {
        clarificationId,
        questionCount: 1,
        titles: ["Continue?"],
      },
    });
  });

  const recovered = recoverTurns(store, () => 20_000);
  assert.equal(recovered, 1);
  const events = store.events(sessionId);
  const apprResolved = events.find((e) => e.type === "approval.resolved");
  const clrResolved = events.find((e) => e.type === "clarification.resolved");
  const turnCompleted = events.find((e) => e.type === "turn.completed");
  assert.ok(apprResolved && apprResolved.body.decision === "cancelled");
  assert.ok(clrResolved && clrResolved.body.cancelled === true);
  assert.ok(turnCompleted && apprResolved.seq < turnCompleted.seq && clrResolved.seq < turnCompleted.seq);
});

test("F-P2-40: findLatestBalancedPrefixSeq respects open executor items and planFork enforces compaction boundary on steer", () => {
  const turnId = newId("trn") as TurnId;
  const msgItemId = newId("itm");
  const steerItemId = newId("itm");
  const baseEvents: SessionEvent[] = [
    {
      seq: 1,
      turnId: null,
      createdAt: 1,
      type: "session.created",
      body: { projectId: null, modelId: newId("mdl"), reasoning: "off" },
    },
    { seq: 2, turnId, createdAt: 2, type: "turn.started", body: {} },
    { seq: 3, turnId, createdAt: 3, type: "user.message", body: { itemId: newId("itm"), text: "hi" } },
    {
      seq: 4,
      turnId,
      createdAt: 4,
      type: "executor.message_started",
      body: { itemId: msgItemId, executor: { kind: "ext.acp", id: "a1" } },
    },
    {
      seq: 5,
      turnId,
      createdAt: 5,
      type: "context.message",
      body: { itemId: newId("itm"), source: "hook", text: "note" },
    },
  ];

  // Open `executor.message_started` at seq 4 MUST prevent seq 5 from advancing balanced prefix!
  const balanced = findLatestBalancedPrefixSeq(baseEvents);
  assert.equal(balanced.throughSeq, 3);

  // `planFork` steer branch MUST reject steers earlier than `compaction.completed.firstKeptSeq`.
  const compactedEvents: SessionEvent[] = [
    ...baseEvents.slice(0, 3),
    {
      seq: 4,
      turnId,
      createdAt: 4,
      type: "user.message",
      body: { itemId: steerItemId, text: "mid-turn steer", delivery: "steer" },
    },
    {
      seq: 5,
      turnId: null,
      createdAt: 5,
      type: "compaction.completed",
      body: {
        itemId: newId("itm"),
        status: "completed",
        summary: "summary",
        firstKeptSeq: 6,
        readFiles: [],
        modifiedFiles: [],
        promptUsed: "p",
        tokensBefore: 1000,
        tokensAfter: 200,
      },
    },
    { seq: 6, turnId, createdAt: 6, type: "turn.completed", body: { status: "completed" } },
  ];
  assert.equal(planFork(compactedEvents, turnId, "before", steerItemId), "not_forkable");
});
