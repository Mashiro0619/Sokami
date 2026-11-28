// Unit tests for whole-log session telemetry folding (`foldSessionStats`).

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import { foldContent } from "./fold-events.ts";
import { createEmptySessionStats, foldSessionStats, hasSessionStatsActivity, isStatsRelevantEvent } from "./stats.ts";
import { addTurn, createLog, endTurn, MODEL_ID, stepSnapshot } from "./testing.ts";

test("empty session produces zero stats and reports no activity", () => {
  const log = createLog();
  const stats = foldSessionStats(log.events);
  assert.deepEqual(stats, createEmptySessionStats());
  assert.equal(hasSessionStatsActivity(stats), false);
  const content = foldContent(log.sessionId, log.events);
  assert.equal("stats" in content, false);
});

test("multi-step agent turn folds turns, steps, TTFT, decode speed, tool time, and cache buckets accurately", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "inspect workspace", at: 10_000 });

  // Step 1: calls a tool, reports exact timing + usage with cache hit & reasoning.
  log.add(
    {
      type: "assistant.message",
      turnId: turn.turnId,
      body: {
        itemId: turn.itemId,
        stepId: turn.stepId,
        output: {
          blocks: [{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "README.md" } }],
          outcome: "completed",
          usage: {
            inputTokens: 1_000,
            outputTokens: 200,
            cacheReadTokens: 8_000,
            cacheWriteTokens: 1_000,
            reasoningTokens: 80,
          },
          timing: { durationMs: 2_400, ttftMs: 400, decodeMs: 2_000 },
        },
      },
    },
    12_500,
  );

  // Tool call + tool result with recorded durationMs.
  const toolItemId = newId("itm");
  log.add(
    {
      type: "tool.call",
      turnId: turn.turnId,
      body: {
        itemId: toolItemId,
        stepId: turn.stepId,
        callId: "call-1",
        toolName: "read",
        arguments: { path: "README.md" },
        cwd: "D:\\work",
      },
    },
    12_510,
  );
  log.add(
    {
      type: "tool.result",
      turnId: turn.turnId,
      body: {
        itemId: toolItemId,
        stepId: turn.stepId,
        callId: "call-1",
        toolName: "read",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        durationMs: 350,
        outcome: "completed",
      },
    },
    12_900,
  );

  // Step 2: final answer inside the same turn.
  const step2 = stepSnapshot();
  log.add({ type: "step.started", turnId: turn.turnId, body: step2 }, 13_000);
  log.add(
    {
      type: "assistant.message",
      turnId: turn.turnId,
      body: {
        itemId: step2.itemId,
        stepId: step2.stepId,
        output: {
          blocks: [{ type: "text", text: "Done." }],
          outcome: "completed",
          usage: {
            inputTokens: 200,
            outputTokens: 300,
            cacheReadTokens: 10_800,
            cacheWriteTokens: 0,
            reasoningTokens: 50,
          },
          timing: { durationMs: 3_600, ttftMs: 600, decodeMs: 3_000 },
        },
      },
    },
    16_700,
  );
  log.add({ type: "turn.completed", turnId: turn.turnId, body: { status: "completed" } }, 16_700);

  const stats = foldSessionStats(log.events);
  assert.deepEqual(stats, {
    turns: 1,
    steps: 2,
    llmMs: 6_000,
    toolMs: 350,
    ttftMs: 1_000,
    ttftSteps: 2,
    decodeMs: 5_000,
    decodeTokens: 500,
    legacyOutputMs: 0,
    legacyOutputTokens: 0,
    usage: {
      inputTokens: 1_200,
      outputTokens: 500,
      cacheReadTokens: 18_800,
      cacheWriteTokens: 1_000,
      reasoningTokens: 130,
    },
    auxiliaryUsage: {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
    },
  });
  assert.equal(hasSessionStatsActivity(stats), true);
  // Folded content exposes both stats and per-step timing on items.
  const content = foldContent(log.sessionId, log.events);
  assert.deepEqual(content.stats, stats);
  const firstAssistant = content.turns[0]?.items[1];
  assert.ok(firstAssistant?.type === "assistantMessage");
  assert.deepEqual(firstAssistant.timing, { durationMs: 2_400, ttftMs: 400, decodeMs: 2_000 });
});

test("superseded retried turns keep logical turn count while accounting for all settled steps and auxiliary usage separately", () => {
  const log = createLog();
  const first = addTurn(log, { text: "try once", at: 1_000 });
  endTurn(
    log,
    first,
    {
      blocks: [],
      outcome: "failed",
      error: { code: "model.network", message: "Network error" },
      timing: { durationMs: 900 },
    },
    1_900,
  );
  const retried = addTurn(log, { text: "try once", retryOf: first.turnId, at: 2_000 });
  endTurn(
    log,
    retried,
    {
      blocks: [{ type: "text", text: "ok" }],
      outcome: "completed",
      usage: { inputTokens: 500, outputTokens: 100, cacheReadTokens: 1_500, cacheWriteTokens: 0 },
      timing: { durationMs: 1_500, ttftMs: 500, decodeMs: 1_000 },
    },
    3_500,
  );

  // Auto-title and compaction usage stay isolated inside `auxiliaryUsage`.
  log.add(
    {
      type: "session.renamed",
      turnId: null,
      body: {
        title: "Summary",
        source: "auto",
        usage: { inputTokens: 300, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
      },
    },
    3_600,
  );
  log.add(
    {
      type: "compaction.completed",
      turnId: null,
      body: {
        itemId: newId("itm"),
        summary: "Condensed",
        firstKeptSeq: 1,
        readFiles: [],
        modifiedFiles: [],
        promptUsed: "compact",
        status: "completed",
        usage: { inputTokens: 4_000, outputTokens: 500, cacheReadTokens: 1_000, cacheWriteTokens: 200 },
      },
    },
    3_700,
  );

  const stats = foldSessionStats(log.events);
  assert.equal(stats.turns, 1);
  assert.equal(stats.steps, 2);
  assert.equal(stats.llmMs, 2_400);
  assert.equal(stats.ttftMs, 500);
  assert.equal(stats.ttftSteps, 1);
  assert.equal(stats.decodeMs, 1_000);
  assert.equal(stats.decodeTokens, 100);
  assert.deepEqual(stats.usage, {
    inputTokens: 500,
    outputTokens: 100,
    cacheReadTokens: 1_500,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  assert.deepEqual(stats.auxiliaryUsage, {
    inputTokens: 4_300,
    outputTokens: 520,
    cacheReadTokens: 1_000,
    cacheWriteTokens: 200,
    reasoningTokens: 0,
  });
});

test("legacy pre-timing steps populate legacyOutput fallback without fabricating TTFT", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "old session", at: 10_000 });
  endTurn(
    log,
    turn,
    {
      blocks: [{ type: "text", text: "legacy reply" }],
      outcome: "completed",
      usage: { inputTokens: 100, outputTokens: 250, cacheReadTokens: 900, cacheWriteTokens: 0 },
    },
    12_500,
  );

  const stats = foldSessionStats(log.events);
  assert.equal(stats.llmMs, 2_500);
  assert.equal(stats.ttftSteps, 0);
  assert.equal(stats.decodeMs, 0);
  assert.equal(stats.decodeTokens, 0);
  assert.equal(stats.legacyOutputMs, 2_500);
  assert.equal(stats.legacyOutputTokens, 250);
});

test("isStatsRelevantEvent filters only events that can change stats", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "hello", at: 1_000 });
  const created = log.events[0];
  const started = log.events[1];
  const userMsg = log.events[2];
  const stepStart = log.events[3];
  assert.ok(created && started && userMsg && stepStart);
  assert.equal(isStatsRelevantEvent(created), false);
  assert.equal(isStatsRelevantEvent(started), false);
  assert.equal(isStatsRelevantEvent(userMsg), false);
  assert.equal(isStatsRelevantEvent(stepStart), false);

  const renamedUser = log.add({ type: "session.renamed", turnId: null, body: { title: "Hi", source: "user" } });
  assert.equal(isStatsRelevantEvent(renamedUser), false);

  const renamedAuto = log.add({
    type: "session.renamed",
    turnId: null,
    body: {
      title: "Hi",
      source: "auto",
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0 },
    },
  });
  assert.equal(isStatsRelevantEvent(renamedAuto), true);

  const retried = log.add({
    type: "turn.started",
    turnId: newId("trn"),
    body: { retryOf: turn.turnId },
  });
  assert.equal(isStatsRelevantEvent(retried), true);
  assert.equal(
    isStatsRelevantEvent(
      log.add({
        type: "session.model_changed",
        turnId: null,
        body: { modelId: MODEL_ID, reasoning: "off" },
      }),
    ),
    false,
  );
});

test("Guardian auto-review usage in tool.result details folds into auxiliaryUsage without polluting main usage", () => {
  const log = createLog();
  const turn = addTurn(log, { text: "run tests", at: 1_000 });
  const item1 = newId("itm");
  const item2 = newId("itm");
  const item3 = newId("itm");

  // Completed tool approved by Guardian
  log.add(
    {
      type: "tool.result",
      turnId: turn.turnId,
      body: {
        itemId: item1,
        stepId: turn.stepId,
        callId: "c1",
        toolName: "shell",
        content: [{ type: "text", text: "ok" }],
        isError: false,
        durationMs: 120,
        outcome: "completed",
        details: {
          guardian: {
            verdict: "approved",
            riskLevel: "low",
            userAuthorization: "high",
            rationale: "Tests requested.",
            modelName: "Guardian Mini",
            usage: {
              inputTokens: 400,
              outputTokens: 50,
              cacheReadTokens: 1_200,
              cacheWriteTokens: 100,
              reasoningTokens: 20,
            },
          },
        },
      },
    },
    1_500,
  );

  // Interrupted tool that spent Guardian tokens before abort (no verdict field)
  log.add(
    {
      type: "tool.result",
      turnId: turn.turnId,
      body: {
        itemId: item2,
        stepId: turn.stepId,
        callId: "c2",
        toolName: "shell",
        content: [{ type: "text", text: "cancelled" }],
        isError: true,
        durationMs: 40,
        outcome: "interrupted",
        details: {
          guardian: {
            modelName: "Guardian Mini",
            usage: { inputTokens: 150, outputTokens: 10, cacheReadTokens: 800, cacheWriteTokens: 0 },
          },
        },
      },
    },
    1_700,
  );

  // Malformed or zero guardian usage should be ignored cleanly
  log.add(
    {
      type: "tool.result",
      turnId: turn.turnId,
      body: {
        itemId: item3,
        stepId: turn.stepId,
        callId: "c3",
        toolName: "shell",
        content: [{ type: "text", text: "denied" }],
        isError: true,
        durationMs: 10,
        outcome: "denied",
        details: {
          guardian: { verdict: "denied", usage: { inputTokens: -5, outputTokens: 0 } },
        },
      },
    },
    1_800,
  );

  const stats = foldSessionStats(log.events);
  assert.equal(hasSessionStatsActivity(stats), true);
  assert.deepEqual(stats.usage, {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  });
  assert.deepEqual(stats.auxiliaryUsage, {
    inputTokens: 550,
    outputTokens: 60,
    cacheReadTokens: 2_000,
    cacheWriteTokens: 100,
    reasoningTokens: 20,
  });
});
