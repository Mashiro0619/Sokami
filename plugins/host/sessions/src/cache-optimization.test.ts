// Unit tests for Slice D: Cache-Break attribution diagnostics, adaptive Cache Warming stop-loss guards,
// and warm background pre-compaction commit reuse.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import type { ModelRequest, ModelStreamEvent, ModelUsage } from "@sokami/host-models/protocol";
import * as storagePlugin from "@sokami/host-storage";
import { detectCacheBreak, fingerprintModelRequest } from "./cache-diagnostics.ts";
import { createCacheWarmer } from "./cache-warming.ts";
import { precomputeWarmCompaction, runSessionCompaction } from "./compaction.ts";
import { initial } from "./migrations/0001-initial.ts";
import { sessionProtocol } from "./migrations/0002-session-protocol.ts";
import { queuedMessages } from "./migrations/0003-queued-messages.ts";
import { draftAttachments } from "./migrations/0004-draft-attachments.ts";
import { stage3SessionMeta } from "./migrations/0005-stage3-session-meta.ts";
import { queuePaused } from "./migrations/0006-queue-paused.ts";
import { createSessionStore } from "./store.ts";

function baseRequest(overrides: Partial<ModelRequest> = {}): ModelRequest {
  return {
    modelId: newId("mdl", 1),
    protocol: "anthropic-messages",
    system: "You are helpful.",
    messages: [{ role: "user", text: "Hello" }],
    tools: [{ name: "read", description: "Read a file", parameters: { type: "object" } }],
    reasoning: "medium",
    cacheKey: "ses_root",
    ...overrides,
  };
}

const dropUsage: ModelUsage = {
  inputTokens: 100,
  outputTokens: 50,
  cacheReadTokens: 1000,
  cacheWriteTokens: 9000,
};

test("detectCacheBreak ignores tiny prefixes, disabled caching, and healthy hit rates", () => {
  const req = baseRequest();
  const fp1 = fingerprintModelRequest(req, { cacheRetention: "short", timestamp: 1000 });
  const fp2 = fingerprintModelRequest(req, { cacheRetention: "short", timestamp: 2000 });

  // Previous prefix < 4096 -> ignored.
  assert.equal(detectCacheBreak({ ...fp1, promptTokens: 2048 }, fp2, dropUsage), undefined);
  // cacheRetention === "none" -> ignored.
  const disabledFp = fingerprintModelRequest(req, { cacheRetention: "none", timestamp: 2000 });
  assert.equal(detectCacheBreak({ ...fp1, promptTokens: 10_000 }, disabledFp, dropUsage), undefined);
  // cacheReadTokens >= 50% of prevPromptTokens -> healthy, no break.
  assert.equal(
    detectCacheBreak({ ...fp1, promptTokens: 10_000 }, fp2, {
      inputTokens: 100,
      outputTokens: 20,
      cacheReadTokens: 5000,
      cacheWriteTokens: 100,
    }),
    undefined,
  );
});

test("detectCacheBreak classifies params, tools, system, prefix, and ttl causes deterministically", () => {
  const modelId = newId("mdl", 1);
  const req = baseRequest({ modelId });
  const prev = {
    ...fingerprintModelRequest(req, { cacheRetention: "short", timestamp: 10_000 }),
    promptTokens: 10_000,
  };

  // 1. params_changed
  const paramDiff = detectCacheBreak(
    prev,
    fingerprintModelRequest(baseRequest({ modelId, reasoning: "high" }), {
      cacheRetention: "short",
      timestamp: 12_000,
    }),
    dropUsage,
  );
  assert.equal(paramDiff?.reason, "params_changed");
  assert.deepEqual(paramDiff?.changedParams, ["reasoning"]);

  // 2. tools_changed (+added, -removed, ~modified)
  const toolsDiff = detectCacheBreak(
    prev,
    fingerprintModelRequest(
      baseRequest({
        modelId,
        tools: [
          { name: "read", description: "Read a file (updated)", parameters: { type: "object" } },
          { name: "write", description: "Write a file", parameters: { type: "object" } },
        ],
      }),
      { cacheRetention: "short", timestamp: 12_000 },
    ),
    dropUsage,
  );
  assert.equal(toolsDiff?.reason, "tools_changed");
  assert.deepEqual(toolsDiff?.addedTools, ["write"]);
  assert.deepEqual(toolsDiff?.modifiedTools, ["read"]);

  // 3. system_changed
  const sysDiff = detectCacheBreak(
    prev,
    fingerprintModelRequest(baseRequest({ modelId, system: "Changed prompt." }), {
      cacheRetention: "short",
      timestamp: 12_000,
    }),
    dropUsage,
  );
  assert.equal(sysDiff?.reason, "system_changed");

  // 4. prefix_mutated
  const prefixDiff = detectCacheBreak(
    prev,
    fingerprintModelRequest(
      baseRequest({
        modelId,
        messages: [
          { role: "user", text: "Edited earlier message" },
          { role: "user", text: "Follow-up" },
        ],
      }),
      { cacheRetention: "short", timestamp: 12_000 },
    ),
    dropUsage,
  );
  assert.equal(prefixDiff?.reason, "prefix_mutated");
  assert.equal(prefixDiff?.firstDiffIndex, 0);

  // 5. ttl_or_upstream_evicted (pure append, identical prefix)
  const ttlDiff = detectCacheBreak(
    prev,
    fingerprintModelRequest(
      baseRequest({
        modelId,
        messages: [
          { role: "user", text: "Hello" },
          { role: "user", text: "After 6 minutes" },
        ],
      }),
      { cacheRetention: "short", timestamp: 370_000 },
    ),
    dropUsage,
  );
  assert.equal(ttlDiff?.reason, "ttl_or_upstream_evicted");
  assert.equal(ttlDiff?.elapsedMs, 360_000);
});

test("createCacheWarmer enforces opt-in, 20K/short threshold, max 2 pings, and cold stop-loss", async () => {
  const sessionId = newId("ses", 10);
  const req = baseRequest();
  let enabled = false;
  const pings: Array<{ ping: number; outcome: string; warming?: boolean }> = [];
  const responses: ModelUsage[] = [];

  const warmer = createCacheWarmer({
    isEnabled: () => enabled,
    delayMs: 15,
    maxPings: 2,
    minPromptTokens: 20_000,
    stream: (r) =>
      (async function* (): AsyncGenerator<ModelStreamEvent> {
        const usage = responses.shift();
        if (usage === undefined) {
          yield { type: "end", output: { blocks: [], outcome: "completed" } };
          return;
        }
        assert.equal(r.cacheWarming, true);
        yield { type: "end", output: { blocks: [], outcome: "completed", usage } };
      })(),
    onPing: (info) => pings.push({ ping: info.ping, outcome: info.outcome }),
  });

  try {
    // Guard 1: disabled by default, requires short retention and >= 20_000 tokens.
    assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 50_000, cacheRetention: "short" }), false);
    enabled = true;
    assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 19_999, cacheRetention: "short" }), false);
    assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 50_000, cacheRetention: "long" }), false);
    assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 50_000, cacheRetention: "none" }), false);

    // Guard 2: fires at most 2 warm hits per idle gap.
    responses.push(
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 30_000, cacheWriteTokens: 0 },
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 30_000, cacheWriteTokens: 0 },
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 30_000, cacheWriteTokens: 0 },
    );
    assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 30_000, cacheRetention: "short" }), true);
    await new Promise((r) => setTimeout(r, 90));
    assert.deepEqual(pings, [
      { ping: 1, outcome: "hit" },
      { ping: 2, outcome: "hit" },
    ]);
    assert.equal(warmer.has(sessionId), false);

    // Guard 3: stops immediately on ping 1 if cacheReadTokens < cacheWriteTokens (cold cache stop-loss).
    pings.length = 0;
    responses.length = 0;
    responses.push(
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 500, cacheWriteTokens: 29_500 },
      { inputTokens: 1, outputTokens: 1, cacheReadTokens: 30_000, cacheWriteTokens: 0 },
    );
    assert.equal(warmer.arm({ sessionId, request: req, promptTokens: 30_000, cacheRetention: "short" }), true);
    await new Promise((r) => setTimeout(r, 70));
    assert.deepEqual(pings, [{ ping: 1, outcome: "stopped_cold" }]);
    assert.equal(responses.length, 1);
  } finally {
    warmer.dispose();
  }
});

test("precomputeWarmCompaction runs without writing events and runSessionCompaction commits it immediately keeping tail turns", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-precompact-"));
  class TestPlatform extends Service {
    constructor(ctx: Context) {
      super(ctx, "platform");
    }
    paths() {
      return { data: dir, credentials: join(dir, "cred"), logs: join(dir, "logs") };
    }
  }
  const ctx = new Context();
  new TestPlatform(ctx);
  await ctx.plugin(storagePlugin);
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });
  ctx.storage.migrate("sessions", [
    initial,
    sessionProtocol,
    queuedMessages,
    draftAttachments,
    stage3SessionMeta,
    queuePaused,
  ]);
  const store = createSessionStore(ctx.storage);
  const providerId = newId("mpr", 1);
  const modelId = newId("mdl", 1);
  const sid = newId("ses", 1);
  store.write(sid, 100, (append) =>
    append({ type: "session.created", turnId: null, body: { projectId: null, modelId, reasoning: "off" } }),
  );

  const t1 = newId("trn", 1);
  const s1 = newId("stp", 1);
  const a1 = newId("itm", 2);
  const t1Done = store.write(sid, 200, (append) => {
    append({ type: "turn.started", turnId: t1, body: {} });
    append({ type: "user.message", turnId: t1, body: { itemId: newId("itm", 1), text: "Early context turn" } });
    append({
      type: "step.started",
      turnId: t1,
      body: {
        stepId: s1,
        itemId: a1,
        promptVersion: 1,
        date: "2026-12-05",
        os: "Windows",
        project: null,
        provider: { id: providerId, name: "P", protocol: "anthropic-messages", baseUrl: "https://api.anthropic.com" },
        model: { id: modelId, modelId: "claude-sonnet-4-6", name: "Claude" },
        reasoning: "off",
        maxOutputTokens: 4096,
      },
    });
    append({
      type: "assistant.message",
      turnId: t1,
      body: {
        itemId: a1,
        stepId: s1,
        output: { outcome: "completed", blocks: [{ type: "text", text: "Early reply" }] },
      },
    });
    return append({ type: "turn.completed", turnId: t1, body: { status: "completed" } });
  });

  let streamCalls = 0;
  const fakeModels = {
    getModel: () => ({
      id: modelId,
      providerId,
      modelId: "claude-sonnet-4-6",
      name: "Claude",
      protocol: null,
      protocols: null,
      baseUrl: null,
      fullUrl: false,
      contextWindow: 200_000,
      maxOutputTokens: 8192,
      reasoningLevels: [],
      reasoningOffParam: null,
      input: ["text" as const],
      compat: null,
      authMode: null,
      cacheRetention: null,
      revision: "1",
      createdAt: 1,
      updatedAt: 1,
    }),
    getProvider: () => ({
      id: providerId,
      name: "P",
      protocol: "anthropic-messages" as const,
      baseUrl: "https://api.anthropic.com",
      fullUrl: false,
      apiKey: { set: true, hint: "1234", envVar: null, envSet: false, unreadable: false },
      authMode: "default" as const,
      cacheRetention: "short" as const,
      headers: {},
      compat: null,
      proxy: { mode: "inherit" as const },
      revision: "1",
      createdAt: 1,
      updatedAt: 1,
      models: [],
    }),
    resolveProtocols: () => ({
      supported: ["anthropic-messages" as const],
      defaultProtocol: "anthropic-messages" as const,
    }),
    resolveEffectiveBaseUrl: () => ({
      protocol: "anthropic-messages" as const,
      baseUrl: "https://api.anthropic.com",
      fullUrl: false,
    }),
    stream: () => {
      streamCalls += 1;
      return (async function* (): AsyncGenerator<ModelStreamEvent> {
        yield {
          type: "end",
          output: {
            outcome: "completed",
            blocks: [{ type: "text", text: "Warm precomputed checkpoint summary." }],
            usage: { inputTokens: 10, outputTokens: 20, cacheReadTokens: 15_000, cacheWriteTokens: 0 },
          },
        };
      })();
    },
  };

  const countBefore = store.events(sid).length;
  const precomputed = await precomputeWarmCompaction(
    {
      store,
      models: fakeModels,
      now: () => 300,
      getCompactionPrompt: () => "Summarize",
      getFallbackSystemPrompt: () => "System",
      getTools: () => [],
    },
    { sessionId: sid, upToSeq: t1Done.result.seq },
  );
  assert.ok(precomputed !== null);
  assert.equal(streamCalls, 1);
  // Pre-compaction MUST NOT mutate the event log!
  assert.equal(store.events(sid).length, countBefore);

  // Append a newer Turn 2 after pre-computation finished.
  const t2 = newId("trn", 2);
  store.write(sid, 400, (append) => {
    append({ type: "turn.started", turnId: t2, body: {} });
    append({ type: "user.message", turnId: t2, body: { itemId: newId("itm", 3), text: "Fresh turn kept verbatim" } });
  });

  const entry = await runSessionCompaction(
    {
      store,
      models: fakeModels,
      rpc: { notifyTopic: () => {} },
      now: () => 500,
      getCompactionPrompt: () => "Summarize",
      getFallbackSystemPrompt: () => "System",
      getTools: () => [],
    },
    { sessionId: sid, trigger: "threshold", compactionModelId: null, precomputed },
  );
  // Zero extra LLM call when committing precomputed summary!
  assert.equal(streamCalls, 1);
  assert.equal(entry.status, "completed");
  assert.equal(entry.summary, "Warm precomputed checkpoint summary.");
  assert.equal(entry.firstKeptSeq, t1Done.result.seq + 1);
});
