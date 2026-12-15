// Tests for Slice 1D in `@sokami/host-sessions`:
// - Dual-metric Context Inspector (provider usage anchor + tail heuristic + 6 buckets)
// - Locked `system.snapshot`, `promptOutdated` flag, and explicit `session/refreshPrompt`
// - Manual compaction (`prefix_replay` & auxiliary model `serialized_transcript`), cumulative `readFiles`/`modifiedFiles`
// - Auto compaction on `model.context_overflow` (1x emergency retry)
// - `session/fork` guard (`after` allowed, `before` rejected with `turn.not_forkable`)
// - `recoverTurns` closing dangling `compaction.requested` on `host_restarted`

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { type ModelId, newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type {
  AssistantOutput,
  Model,
  ModelProvider,
  ModelRequest,
  ModelStreamEvent,
} from "@sokami/host-models/protocol";
import * as promptsPlugin from "@sokami/host-prompts";
import * as storagePlugin from "@sokami/host-storage";
import { evictImagesWithHysteresis } from "./build-request.ts";
import { resolveSafeFirstKeptSeq, transcriptBatches } from "./compaction.ts";
import {
  estimateImagePartTokens,
  estimateMessageTokens,
  estimateProjectedInput,
  estimateTextTokens,
  inspectSessionContext,
  parseBase64ImageDimensions,
} from "./context-inspector.ts";
import type { SessionEvent } from "./events.ts";
import * as sessionsPlugin from "./index.ts";
import { SESSION_MIGRATIONS } from "./migrations.ts";
import { createOutlineReader } from "./outline.ts";
import { TurnErrorCode } from "./protocol.ts";
import { recoverTurns } from "./recover-turns.ts";
import { createSessionStore } from "./store.ts";

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: this.data, credentials: join(this.data, "..", "cred"), logs: join(this.data, "..", "logs") };
  }
}

class FakeRpc extends Service {
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  constructor(ctx: Context) {
    super(ctx, "rpc");
  }
  method(): () => void {
    return () => {};
  }
  notify(method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
  notifyOrigin(_origin: string, method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
  notifyTopic(_topic: string, method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
  subscribe(): void {}
  unsubscribe(): void {}
  clearTopic(): void {}
}

class FakeProjects extends Service {
  constructor(ctx: Context) {
    super(ctx, "projects");
  }
  get(_id: ProjectId) {
    return undefined;
  }
}

class FakeModels extends Service {
  readonly requests: ModelRequest[] = [];
  private readonly provider: ModelProvider;
  private readonly modelsMap = new Map<ModelId, Model>();
  private readonly handlers: Array<(req: ModelRequest) => AssistantOutput> = [];

  constructor(ctx: Context) {
    super(ctx, "models");
    const pid = newId("mpr");
    const m1: Model = {
      id: newId("mdl"),
      providerId: pid,
      modelId: "main-model",
      name: "Main Model",
      protocol: "openai-completions",
      protocols: null,
      baseUrl: null,
      fullUrl: false,
      contextWindow: 10_000,
      maxOutputTokens: 2048,
      reasoningLevels: [],
      reasoningOffParam: null,
      input: ["text"],
      compat: null,
      authMode: null,
      cacheRetention: null,
      revision: "1",
      createdAt: 1,
      updatedAt: 1,
    };
    const m2: Model = {
      ...m1,
      id: newId("mdl"),
      modelId: "aux-compact-model",
      name: "Aux Compact",
      contextWindow: 32_000,
    };
    this.modelsMap.set(m1.id, m1);
    this.modelsMap.set(m2.id, m2);
    this.provider = {
      id: pid,
      name: "Test Provider",
      protocol: "openai-completions",
      baseUrl: "https://api.example.com/v1",
      fullUrl: false,
      apiKey: { set: true, hint: "1234", envVar: null, envSet: false, unreadable: false },
      authMode: "bearer",
      cacheRetention: "short",
      headers: {},
      compat: null,
      proxy: { mode: "inherit" },
      models: [m1, m2],
      revision: "1",
      createdAt: 1,
      updatedAt: 1,
    };
  }

  get mainModelId(): ModelId {
    return this.provider.models[0]?.id as ModelId;
  }

  get auxModelId(): ModelId {
    return this.provider.models[1]?.id as ModelId;
  }

  enqueueOutput(handler: (req: ModelRequest) => AssistantOutput): void {
    this.handlers.push(handler);
  }

  getModel(id: ModelId) {
    return this.modelsMap.get(id);
  }

  getProvider(id: typeof this.provider.id) {
    return id === this.provider.id ? this.provider : undefined;
  }

  resolveProtocols() {
    return { supported: ["openai-completions" as const], defaultProtocol: "openai-completions" as const };
  }

  resolveEffectiveBaseUrl() {
    return { protocol: "openai-completions" as const, baseUrl: this.provider.baseUrl };
  }

  async *stream(request: ModelRequest): AsyncIterable<ModelStreamEvent> {
    this.requests.push(request);
    const next = this.handlers.shift();
    const output: AssistantOutput =
      next !== undefined
        ? next(request)
        : {
            blocks: [{ type: "text", text: "Default reply" }],
            outcome: "completed",
            usage: { inputTokens: 1200, outputTokens: 80, cacheReadTokens: 300, cacheWriteTokens: 0 },
          };
    yield { type: "start" };
    yield { type: "end", output };
  }
}

async function mountSuite(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sokami-ctx-compact-"));
  const ctx = new Context();
  new FakePlatform(ctx, dir);
  const rpc = new FakeRpc(ctx);
  new FakeProjects(ctx);
  const models = new FakeModels(ctx);
  await ctx.plugin(storagePlugin);
  await ctx.plugin(promptsPlugin, {});
  await ctx.plugin(sessionsPlugin, sessionsPlugin.Config.parse({ autoTitle: false }));

  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const waitCompleted = (sessionId: SessionId, expectedCount = 1) =>
    new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error("timed out waiting for turn/completed")), 5000);
      const poll = setInterval(() => {
        const count = rpc.notifications.filter(
          (n) => n.method === "turn/completed" && (n.params as { sessionId?: string }).sessionId === sessionId,
        ).length;
        if (count >= expectedCount) {
          clearInterval(poll);
          clearTimeout(deadline);
          resolve();
        }
      }, 15);
    });

  return { dir, ctx, rpc, models, waitCompleted };
}

test("the final projected budget counts injected context before any provider request", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  ctx.sessions.registerContextSource({ id: "sized-input", collect: () => "大".repeat(21000) });
  ctx.sessions.startTurn(session.id, { text: "keep my task" });
  await waitCompleted(session.id);
  const log = ctx.sessions.getEvents(session.id);
  assert.ok(log.some((e) => e.type === "user.message" && e.body.text === "keep my task"));
  assert.ok(log.some((e) => e.type === "assistant.message" && e.body.output.error?.code === "model.context_overflow"));
  assert.ok(ctx.sessions.inspectContext(session.id).usage.totalTokens > 10000);
  assert.equal(
    models.requests.filter((r) => r.messages.some((m) => m.role === "user" && m.text === "keep my task")).length,
    0,
  );
});

test("optional sources only use space left by the task and mandatory context, and replay sees the same choices", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  ctx.sessions.registerContextSource({ id: "catalog", order: 1, auxiliary: true, collect: () => "目录".repeat(4900) });
  ctx.sessions.registerContextSource({ id: "recall", order: 2, auxiliary: true, collect: () => "recall-short" });
  ctx.sessions.registerContextSource({ id: "project-rules", order: 50, collect: () => "must follow project rules" });
  const task = "保留".repeat(2250);
  ctx.sessions.startTurn(session.id, { text: task });
  await waitCompleted(session.id);
  const log = ctx.sessions.getEvents(session.id);
  const injected = log.filter((e) => e.type === "context.message").map((e) => e.body.source);
  assert.ok(injected.includes("recall"));
  assert.ok(injected.includes("project-rules"));
  assert.ok(!injected.includes("catalog"));
  const request = models.requests.find((r) => r.messages.some((m) => m.role === "user" && m.text === task));
  assert.ok(request);
  const sent = JSON.stringify(request.messages);
  assert.ok(sent.includes("recall-short") && sent.includes("must follow project rules"));
  assert.ok(!sent.includes("目录"));
  assert.ok(estimateProjectedInput(request) < 10000);
});

test("only native tool timelines retain previous declarations and incremental changes", () => {
  const old = { name: "old", parameters: {}, description: "x".repeat(8000) };
  const next = { name: "current", parameters: {}, description: "ok" };
  const input = {
    system: "policy",
    messages: [],
    tools: [next],
    toolTimeline: [
      { beforeMessageIndex: 0, tools: [old] },
      { beforeMessageIndex: 1, tools: [next] },
    ],
  };
  assert.ok(estimateProjectedInput(input, true) > estimateProjectedInput(input) + 2000);
});

test("Context Inspector anchors to provider usage, detects promptOutdated, and refreshes system.snapshot", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });

  models.enqueueOutput(() => ({
    blocks: [{ type: "text", text: "Hello!" }],
    outcome: "completed",
    usage: { inputTokens: 1000, outputTokens: 50, cacheReadTokens: 500, cacheWriteTokens: 200 },
  }));

  ctx.sessions.startTurn(session.id, { text: "Hi there" });
  await waitCompleted(session.id, 1);

  const insp1 = ctx.sessions.inspectContext(session.id);
  assert.equal(insp1.usage.anchored, true);
  // 1000 + 500 + 200 = 1700 anchor + assistant message tail tokens
  assert.ok(insp1.usage.totalTokens >= 1700);
  assert.equal(insp1.usage.promptOutdated, false);
  assert.ok(insp1.usage.buckets.systemPrompt.tokens > 0);
  assert.ok(insp1.usage.buckets.conversation.tokens > 0);

  // Changing global system prompt marks existing session as outdated without silently mutating its cache prefix!
  ctx.prompts.setTemplate({
    slot: "system",
    scope: "global",
    content: "Always answer in bullet points.",
    mode: "append",
  });
  const insp2 = ctx.sessions.inspectContext(session.id);
  assert.equal(insp2.usage.promptOutdated, true);

  // Explicit refresh appends a new system.snapshot and clears outdated flag
  const refreshed = ctx.sessions.refreshPrompt(session.id);
  assert.equal(refreshed.updated, true);
  const insp3 = ctx.sessions.inspectContext(session.id);
  assert.equal(insp3.usage.promptOutdated, false);
  assert.ok(insp3.systemPromptPreview.includes("Always answer in bullet points."));
});

test("serialized compaction preserves complete oversized user messages across Unicode-safe batches", () => {
  const text = `first\n${"x".repeat(7100)}${"🍏中文".repeat(1000)}\nlast correction`;
  const parts = [...transcriptBatches([{ role: "user", text }], 160)];
  assert.ok(parts.length > 2);
  assert.equal(parts.join(""), `### USER\n${text}`);
  for (const part of parts) {
    assert.ok(estimateTextTokens(part) <= 160);
    assert.equal(Buffer.from(part).toString(), part);
  }
});

test("incomplete compaction never supersedes the original history", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  models.enqueueOutput(() => ({ blocks: [{ type: "text", text: "original answer" }], outcome: "completed" }));
  ctx.sessions.startTurn(session.id, { text: "original user constraint" });
  await waitCompleted(session.id, 1);
  models.enqueueOutput(() => ({ blocks: [{ type: "text", text: "partial" }], outcome: "truncated" }));
  const truncated = await ctx.sessions.compact(session.id);
  assert.equal(truncated.status, "failed");
  assert.equal(truncated.summary, "");
  models.enqueueOutput(() => ({
    blocks: [
      { type: "text", text: "tool preamble" },
      { type: "toolCall", id: "c", name: "read", arguments: {} },
    ],
    outcome: "completed",
  }));
  const mixed = await ctx.sessions.compact(session.id);
  assert.equal(mixed.status, "failed");
  assert.equal(mixed.summary, "");
  let replay = "";
  models.enqueueOutput((req) => {
    replay = JSON.stringify(req.messages);
    return { blocks: [{ type: "text", text: "ok" }], outcome: "completed" };
  });
  ctx.sessions.startTurn(session.id, { text: "continue" });
  await waitCompleted(session.id, 2);
  assert.match(replay, /original user constraint/);
  assert.match(replay, /original answer/);
  assert.doesNotMatch(replay, /tool preamble|partial/);
});

test("Manual compaction runs prefix_replay, guards fork(before) with turn.not_forkable, and recovers dangling compaction", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });

  models.enqueueOutput(() => ({
    blocks: [{ type: "text", text: "Turn 1 answer" }],
    outcome: "completed",
    usage: { inputTokens: 2000, outputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }));
  const turn1Id = ctx.sessions.startTurn(session.id, { text: "Please implement feature X" });
  await waitCompleted(session.id, 1);

  // Manual compaction (uses session model -> prefix_replay)
  models.enqueueOutput((req) => {
    assert.ok(
      req.messages.length >= 3,
      "prefix_replay should include full conversation prefix + compaction instruction",
    );
    return {
      blocks: [{ type: "text", text: "## Goal & Requirements\nImplement feature X." }],
      outcome: "completed",
    };
  });
  const compacted = await ctx.sessions.compact(session.id, "Keep feature X specs");
  assert.equal(compacted.status, "completed");
  assert.equal(compacted.mode, "prefix_replay");
  assert.ok(compacted.summary.includes("Implement feature X."));

  // Forking `after` compacted turn is allowed, while `before` is rejected with `turn.not_forkable`!
  const forkedAfter = ctx.sessions.fork(session.id, turn1Id, "after");
  assert.ok(forkedAfter.id !== session.id);
  assert.throws(
    () => ctx.sessions.fork(session.id, turn1Id, "before"),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.notForkable,
  );

  // Next turn replays compacted summary, volatile `environment` reminder (kept after static prefix per F-P1-86),
  // and new user message (static system omits volatile Date)!
  let postCompactReq: ModelRequest | undefined;
  models.enqueueOutput((req) => {
    postCompactReq = req;
    return { blocks: [{ type: "text", text: "Continuing feature X!" }], outcome: "completed" };
  });
  ctx.sessions.startTurn(session.id, { text: "Continue" });
  await waitCompleted(session.id, 2);
  assert.ok(postCompactReq !== undefined);
  assert.equal(postCompactReq.system.includes("- Date:"), false);
  assert.equal(
    postCompactReq.messages.length,
    3,
    "expected compacted summary + volatile environment reminder + new user message",
  );
  assert.ok(
    postCompactReq.messages[0]?.role === "user" && postCompactReq.messages[0].text.includes("Implement feature X."),
    "first message must be compacted summary reminder (volatile environment must not hoist ahead of static prefix)",
  );
  assert.ok(
    postCompactReq.messages[1]?.role === "user" &&
      postCompactReq.messages[1].text.includes('<system-reminder source="environment">'),
    "second message must be volatile environment reminder",
  );
  assert.equal(postCompactReq.messages[2]?.role === "user" ? postCompactReq.messages[2].text : "", "Continue");

  // Dangling compaction.requested recovery on host_restarted
  const store = createSessionStore(ctx.storage);
  const danglingItemId = newId("itm");
  store.write(session.id, Date.now(), (append) =>
    append({
      type: "compaction.requested",
      turnId: null,
      body: {
        itemId: danglingItemId,
        mode: "prefix_replay",
        trigger: "manual",
        modelId: models.mainModelId,
        firstKeptSeq: 1,
      },
    }),
  );
  recoverTurns(store, Date.now);
  const eventsAfterRecover = store.events(session.id);
  const closed = eventsAfterRecover.find((e) => e.type === "compaction.completed" && e.body.itemId === danglingItemId);
  assert.ok(closed !== undefined && closed.type === "compaction.completed");
  assert.equal(closed.body.status, "interrupted");
});

test("first dispatch checks the pending user input against anchored usage and only compacts older turns", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  models.enqueueOutput(() => ({
    outcome: "completed",
    blocks: [{ type: "text", text: "older reply" }],
    usage: { inputTokens: 7700, outputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }));
  ctx.sessions.startTurn(session.id, { text: "older task" });
  await waitCompleted(session.id);
  assert.ok(ctx.sessions.inspectContext(session.id).usage.ratio < 0.8);
  const current = `CURRENT_TASK_${"测".repeat(780)}`;
  models.enqueueOutput(() => ({ outcome: "completed", blocks: [{ type: "text", text: "short checkpoint" }] }));
  const turnId = ctx.sessions.startTurn(session.id, { text: current });
  await waitCompleted(session.id, 2);
  const calls = models.requests.slice(1);
  assert.equal(calls.length, 2);
  assert.ok(!JSON.stringify(calls[0]?.messages).includes("CURRENT_TASK_"));
  assert.ok(calls[1]?.messages.some((m) => m.role === "user" && m.text === current));
  assert.ok(JSON.stringify(calls[1]?.messages).includes("short checkpoint"));
  const log = ctx.sessions.getEvents(session.id);
  const compact = log.find((e) => e.type === "compaction.completed");
  assert.ok(compact?.type === "compaction.completed" && compact.body.status === "completed");
  assert.ok(compact.body.firstKeptSeq <= (log.find((e) => e.turnId === turnId)?.seq ?? 0));
  // F-P1-10: preflight compaction MUST be persisted strictly BEFORE `step.started` of the new turn!
  const turn2Step = log.find((e) => e.type === "step.started" && e.turnId === turnId);
  assert.ok(turn2Step !== undefined);
  assert.ok(
    compact.seq < turn2Step.seq,
    `F-P1-10: compaction.completed (seq=${compact.seq}) must precede step.started (seq=${turn2Step.seq})`,
  );
});

test("an unsuccessful first-step threshold summary keeps the current request intact", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  models.enqueueOutput(() => ({
    outcome: "completed",
    blocks: [{ type: "text", text: "old answer" }],
    usage: { inputTokens: 8250, outputTokens: 15, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }));
  ctx.sessions.startTurn(session.id, { text: "earlier user task" });
  await waitCompleted(session.id);
  models.enqueueOutput(() => ({ outcome: "truncated", blocks: [{ type: "text", text: "invalid partial" }] }));
  ctx.sessions.startTurn(session.id, { text: "current request" });
  await waitCompleted(session.id, 2);
  assert.equal(models.requests.length, 3);
  const final = JSON.stringify(models.requests.at(-1)?.messages);
  assert.ok(
    final.includes("current request") && final.includes("earlier user task") && !final.includes("invalid partial"),
  );
  assert.ok(
    ctx.sessions.getEvents(session.id).every((e) => e.type !== "compaction.completed" || e.body.status !== "completed"),
  );
});

test("a failed threshold summary never bypasses an anchored hard limit or consumes the pending task", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  models.enqueueOutput(() => ({
    outcome: "completed",
    blocks: [{ type: "text", text: "large measured prefix" }],
    usage: { inputTokens: 9990, outputTokens: 9, cacheReadTokens: 0, cacheWriteTokens: 0 },
  }));
  ctx.sessions.startTurn(session.id, { text: "earlier task" });
  await waitCompleted(session.id);
  models.enqueueOutput(() => ({ outcome: "truncated", blocks: [] }));
  ctx.sessions.startTurn(session.id, { text: "do not drop this task" });
  await waitCompleted(session.id, 2);
  assert.equal(models.requests.length, 2);
  assert.ok(!JSON.stringify(models.requests.at(-1)?.messages).includes("do not drop this task"));
  assert.ok(
    ctx.sessions
      .getEvents(session.id)
      .some((e) => e.type === "assistant.message" && e.body.output.error?.code === "model.context_overflow"),
  );
});

test("Emergency 1x auto-compaction triggers on model.context_overflow and retries step seamlessly", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });

  // 1st call returns context_overflow
  models.enqueueOutput(() => ({
    blocks: [],
    outcome: "failed",
    error: { code: "model.context_overflow", message: "prompt too long" },
  }));
  // 2nd call is the emergency compaction summary
  models.enqueueOutput(() => ({
    blocks: [{ type: "text", text: "## Goal & Requirements\nRecovered after overflow." }],
    outcome: "completed",
  }));
  // 3rd call is the retried step succeeding!
  models.enqueueOutput(() => ({
    blocks: [{ type: "text", text: "Recovered and answered!" }],
    outcome: "completed",
  }));

  ctx.sessions.startTurn(session.id, { text: "Huge context question" });
  await waitCompleted(session.id, 1);

  const content = ctx.sessions.subscribe(
    "conn-1" as unknown as Parameters<typeof ctx.sessions.subscribe>[0],
    session.id,
  );
  assert.equal(content.turns[0]?.turn.status, "completed");
  assert.ok((content.compactions?.length ?? 0) >= 1);
  assert.equal(content.compactions?.[0]?.trigger, "overflow");
});

test("P0-3 & P1-16: Turn 2 overflow forces serialized_transcript, preserves Turn 2 user question, prefix_replay sets toolChoice none, and retry behind compaction is rejected", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });

  // Turn 1 completes normally.
  models.enqueueOutput(() => ({
    blocks: [{ type: "text", text: "Turn 1 completed successfully." }],
    outcome: "completed",
  }));
  const turn1Id = ctx.sessions.startTurn(session.id, { text: "Earlier task context" });
  await waitCompleted(session.id, 1);

  // Turn 2 hits context_overflow -> compaction MUST use serialized_transcript (no tools!) and retry MUST preserve Turn 2 question!
  models.enqueueOutput(() => ({
    blocks: [],
    outcome: "failed",
    error: { code: "model.context_overflow", message: "context length exceeded" },
  }));
  let compactionReqTools: unknown;
  models.enqueueOutput((req) => {
    compactionReqTools = req.tools;
    return {
      blocks: [{ type: "text", text: "## Goal & Requirements\nEarlier task summarized cleanly." }],
      outcome: "completed",
      usage: { inputTokens: 400, outputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0 },
    };
  });
  let retryReqMessages: ModelRequest["messages"] = [];
  models.enqueueOutput((req) => {
    retryReqMessages = req.messages;
    return { blocks: [{ type: "text", text: "Answered Turn 2!" }], outcome: "completed" };
  });

  ctx.sessions.startTurn(session.id, { text: "CRITICAL_TURN2_QUESTION" });
  await waitCompleted(session.id, 2);

  assert.equal(compactionReqTools, undefined, "overflow serialized_transcript must omit tools");
  assert.ok(
    retryReqMessages.some((m) => m.role === "user" && m.text.includes("CRITICAL_TURN2_QUESTION")),
    "overflow compaction must preserve the active turn's user question verbatim",
  );
  const content = ctx.sessions.subscribe(
    "conn-overflow" as unknown as Parameters<typeof ctx.sessions.subscribe>[0],
    session.id,
  );
  assert.equal(content.compactions?.[0]?.mode, "serialized_transcript");

  // Manual compaction uses prefix_replay (omits toolChoice when no tools declared, sets toolChoice: "none" when tools exist)
  // and rejects retry on turns behind compaction!
  const lastTurnId = content.turns.at(-1)?.turn.id ?? turn1Id;
  const storeForTools = createSessionStore(ctx.storage);
  storeForTools.write(session.id, Date.now(), (append) =>
    append({
      type: "tools.declared",
      turnId: lastTurnId,
      body: {
        tools: [
          {
            name: "read",
            description: "Read file",
            parameters: { type: "object", properties: {} },
          },
        ],
      },
    }),
  );
  const seenToolChoices: Array<unknown> = [];
  const seenCacheKeys: Array<unknown> = [];
  models.enqueueOutput((req) => {
    seenToolChoices.push(req.toolChoice);
    seenCacheKeys.push(req.cacheKey);
    // Simulate a model unexpectedly emitting only a tool call on attempt 1 -> compaction must retry once with toolChoice: "none".
    return {
      blocks: [{ type: "toolCall", id: "call_stray_1", name: "read", arguments: {} }],
      outcome: "completed",
      usage: { inputTokens: 100, outputTokens: 10, cacheReadTokens: 900, cacheWriteTokens: 0 },
    };
  });
  models.enqueueOutput((req) => {
    seenToolChoices.push(req.toolChoice);
    seenCacheKeys.push(req.cacheKey);
    return {
      blocks: [{ type: "text", text: "## Goal & Requirements\nManual checkpoint." }],
      outcome: "completed",
      usage: { inputTokens: 50, outputTokens: 40, cacheReadTokens: 950, cacheWriteTokens: 0 },
    };
  });
  const manual = await ctx.sessions.compact(session.id);
  assert.equal(manual.mode, "prefix_replay");
  assert.deepEqual(seenToolChoices, [undefined, "none"]);
  assert.deepEqual(seenCacheKeys, [session.id, session.id]);
  assert.ok(manual.summary.includes("Manual checkpoint."));

  assert.throws(
    () => ctx.sessions.retryTurn(session.id, lastTurnId),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.notRetryable,
  );
});

test("P1-4: concurrent manual compaction is rejected and session/delete aborts in-flight compaction cleanly", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  models.enqueueOutput(() => ({ blocks: [{ type: "text", text: "ok" }], outcome: "completed" }));
  ctx.sessions.startTurn(session.id, { text: "seed message" });
  await waitCompleted(session.id, 1);

  // Override models.stream temporarily to hold compaction open until aborted.
  const origStream = models.stream.bind(models);
  let streamStarted!: () => void;
  const startedPromise = new Promise<void>((r) => {
    streamStarted = r;
  });
  models.stream = async function* (_req: ModelRequest, signal?: AbortSignal) {
    yield { type: "start" };
    streamStarted();
    await new Promise<void>((resolve) => {
      if (signal?.aborted) resolve();
      else signal?.addEventListener("abort", () => resolve(), { once: true });
    });
    yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
  } as typeof models.stream;

  const firstCompact = ctx.sessions.compact(session.id);
  await startedPromise;

  // Second concurrent compact AND turn/start must BOTH reject with session.compaction_running!
  await assert.rejects(
    () => ctx.sessions.compact(session.id),
    (err: unknown) => (err as { code?: string })?.code === "session.compaction_running",
  );
  assert.throws(
    () => ctx.sessions.startTurn(session.id, { text: "while compacting" }),
    (err: unknown) => (err as { code?: string })?.code === "session.compaction_running",
  );

  // Deleting the session aborts and awaits the in-flight compaction cleanly without crashing!
  await ctx.sessions.delete(session.id);
  const settled = await firstCompact;
  assert.equal(settled.status, "interrupted");
  models.stream = origStream;
});

test("Context Inspector ignores pre-compaction usage anchors, classifies system catalogs into rulesAndEnv, counts thinking, and calibrates bucket sum", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  ctx.sessions.appendContextMessage(session.id, { source: "skills-catalog", text: "Skill catalog body ".repeat(20) });
  ctx.sessions.appendContextMessage(session.id, { source: "memory-index", text: "Memory index body ".repeat(20) });
  ctx.sessions.appendContextMessage(session.id, { source: "mcp-catalog", text: "MCP catalog body ".repeat(20) });
  ctx.sessions.appendContextMessage(session.id, { source: "hook:SessionStart", text: "Hook note ".repeat(20) });

  models.enqueueOutput(() => ({
    blocks: [
      { type: "thinking", text: "Deep chain of thought ".repeat(30) },
      { type: "text", text: "concise answer" },
    ],
    usage: { inputTokens: 9200, outputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0 },
    outcome: "completed",
  }));
  ctx.sessions.startTurn(session.id, { text: "hello" });
  await waitCompleted(session.id, 1);

  const before = ctx.sessions.inspectContext(session.id);
  assert.equal(before.usage.anchored, true);
  assert.equal(before.usage.totalTokens, 9700);
  // System catalogs & hooks must sit inside `rulesAndEnv`, NOT `attachments` (`[S-07]`).
  assert.equal(before.usage.buckets.attachments.tokens, 0);
  assert.ok(before.usage.buckets.rulesAndEnv.tokens > 0);
  const bucketSum = Object.values(before.usage.buckets).reduce((acc, b) => acc + b.tokens, 0);
  assert.equal(bucketSum, before.usage.totalTokens, "calibrated 6-bucket token sum must match anchored totalTokens");

  // Simulate overflow-style compaction whose `firstKeptSeq` keeps the Turn 1 assistant message (with 9200 inputTokens).
  const store = createSessionStore(ctx.storage);
  const preEvents = store.events(session.id);
  const firstUser = preEvents.find((e) => e.type === "user.message");
  assert.ok(firstUser !== undefined);
  store.write(session.id, Date.now(), (append) =>
    append({
      type: "compaction.completed",
      turnId: null,
      body: {
        itemId: newId("itm"),
        summary: "Compact summary",
        firstKeptSeq: firstUser.seq,
        readFiles: [],
        modifiedFiles: [],
        promptUsed: "summarize",
        status: "completed",
      },
    }),
  );
  const after = inspectSessionContext({
    events: store.events(session.id),
    contextWindow: 10_000,
    currentSystemPrompt: "sys",
    currentSystemRevision: null,
    currentTools: [],
  });
  assert.equal(
    after.usage.anchored,
    false,
    "pre-compaction usage inside kept range must NOT anchor post-compaction ring",
  );
  assert.ok(
    after.usage.totalTokens < 5000,
    `expected post-compaction estimate well below 9700, got ${after.usage.totalTokens}`,
  );
});

test("remote inspectContext redacts host drive/UNC/POSIX paths while preserving URLs verbatim", async (t) => {
  const { ctx, models, waitCompleted } = await mountSuite(t);
  const session = ctx.sessions.create({ projectId: null, modelId: models.mainModelId, reasoning: "off" });
  models.enqueueOutput(() => ({
    blocks: [
      {
        type: "text",
        text: [
          "See https://github.com/org/repo/issues/42 and http://localhost:3000/home/dashboard",
          "WS ws://127.0.0.1:7420/ws/v1 and CDN //cdn.example.com/assets/app.js",
          "WinDrive C:\\SecretDir\\alpha\\notes.md and D:/SecretDir/beta/config.json",
          "UNC \\\\fileserver\\share\\dir\\vault.txt and //10.0.0.5/share/key.pem",
          "POSIX /Users/alice/private/todo.md and /home/bob/secrets/env.txt",
        ].join("\n"),
      },
    ],
    outcome: "completed",
  }));
  ctx.sessions.startTurn(session.id, { text: "check paths and links" });
  await waitCompleted(session.id, 1);

  const remoteView = ctx.sessions.inspectContext(session.id, { remote: true });
  const assistantPreview = remoteView.messagesPreview.find((m) => m.role === "assistant")?.preview ?? "";

  assert.ok(assistantPreview.includes("https://github.com/org/repo/issues/42"), assistantPreview);
  assert.ok(assistantPreview.includes("http://localhost:3000/home/dashboard"), assistantPreview);
  assert.ok(assistantPreview.includes("ws://127.0.0.1:7420/ws/v1"), assistantPreview);
  assert.ok(assistantPreview.includes("//cdn.example.com/assets/app.js"), assistantPreview);

  assert.ok(assistantPreview.includes("<host>/notes.md"), assistantPreview);
  assert.ok(assistantPreview.includes("<host>/config.json"), assistantPreview);
  assert.ok(assistantPreview.includes("<host>/vault.txt"), assistantPreview);
  assert.ok(assistantPreview.includes("<host>/key.pem"), assistantPreview);
  assert.ok(assistantPreview.includes("<host>/todo.md"), assistantPreview);
  assert.ok(assistantPreview.includes("<host>/env.txt"), assistantPreview);
  assert.ok(!assistantPreview.includes("SecretDir"), assistantPreview);
  assert.ok(!assistantPreview.includes("fileserver"), assistantPreview);
  assert.ok(!assistantPreview.includes("10.0.0.5"), assistantPreview);
  assert.ok(!assistantPreview.includes("/Users/alice"), assistantPreview);
  assert.ok(!assistantPreview.includes("/home/bob"), assistantPreview);
});

test("F-P1-12: resolveSafeFirstKeptSeq preserves recent turns on multi-turn threshold/manual compaction and splits oversized single turns on overflow", () => {
  const t1 = newId("trn", 1);
  const t2 = newId("trn", 2);
  const t3 = newId("trn", 3);
  const stp1 = newId("stp", 1);
  const stp2 = newId("stp", 2);
  const stepBody = {
    itemId: newId("itm", 1),
    stepId: stp1,
    promptVersion: 1,
    date: "2026-12-15",
    os: "win32",
    project: null,
    provider: { id: newId("mpr"), name: "P", protocol: "openai-completions" as const, baseUrl: "http://local" },
    model: { id: newId("mdl"), modelId: "m", name: "M" },
    reasoning: "off" as const,
    maxOutputTokens: 1024,
  };
  const multiTurnEvents: SessionEvent[] = [
    { seq: 1, type: "turn.started" as const, turnId: t1, createdAt: 1, body: {} },
    {
      seq: 2,
      type: "user.message" as const,
      turnId: t1,
      createdAt: 2,
      body: { itemId: newId("itm"), text: "A".repeat(4000) },
    },
    { seq: 3, type: "step.started" as const, turnId: t1, createdAt: 3, body: stepBody },
    {
      seq: 4,
      type: "assistant.message" as const,
      turnId: t1,
      createdAt: 4,
      body: {
        itemId: newId("itm"),
        stepId: stp1,
        output: { blocks: [{ type: "text" as const, text: "B".repeat(4000) }], outcome: "completed" as const },
      },
    },
    { seq: 5, type: "turn.completed" as const, turnId: t1, createdAt: 5, body: { status: "completed" as const } },
    { seq: 6, type: "turn.started" as const, turnId: t2, createdAt: 6, body: {} },
    {
      seq: 7,
      type: "user.message" as const,
      turnId: t2,
      createdAt: 7,
      body: { itemId: newId("itm"), text: "C".repeat(4000) },
    },
    { seq: 8, type: "step.started" as const, turnId: t2, createdAt: 8, body: stepBody },
    {
      seq: 9,
      type: "assistant.message" as const,
      turnId: t2,
      createdAt: 9,
      body: {
        itemId: newId("itm"),
        stepId: stp1,
        output: { blocks: [{ type: "text" as const, text: "D".repeat(4000) }], outcome: "completed" as const },
      },
    },
    { seq: 10, type: "turn.completed" as const, turnId: t2, createdAt: 10, body: { status: "completed" as const } },
    { seq: 11, type: "turn.started" as const, turnId: t3, createdAt: 11, body: {} },
    {
      seq: 12,
      type: "user.message" as const,
      turnId: t3,
      createdAt: 12,
      body: { itemId: newId("itm"), text: "Recent question" },
    },
    { seq: 13, type: "step.started" as const, turnId: t3, createdAt: 13, body: stepBody },
    {
      seq: 14,
      type: "assistant.message" as const,
      turnId: t3,
      createdAt: 14,
      body: {
        itemId: newId("itm"),
        stepId: stp1,
        output: { blocks: [{ type: "text" as const, text: "Recent answer" }], outcome: "completed" as const },
      },
    },
    { seq: 15, type: "turn.completed" as const, turnId: t3, createdAt: 15, body: { status: "completed" as const } },
  ];

  // Multi-turn threshold/manual compaction keeps recent tail turn(s) verbatim instead of wiping firstKeptSeq = 16!
  const thresholdCut = resolveSafeFirstKeptSeq(multiTurnEvents, { trigger: "threshold" }, 100_000);
  assert.ok(
    thresholdCut.firstKeptSeq <= 11,
    `expected recent tail preserved (<= 11), got ${thresholdCut.firstKeptSeq}`,
  );
  assert.ok(thresholdCut.eventsToSummarize.length > 0);

  // Oversized single turn on overflow splits cleanly at an interior step.started boundary (never splitting toolCall/toolResult)!
  const singleTurnEvents: SessionEvent[] = [
    { seq: 1, type: "turn.started" as const, turnId: t1, createdAt: 1, body: {} },
    {
      seq: 2,
      type: "user.message" as const,
      turnId: t1,
      createdAt: 2,
      body: { itemId: newId("itm"), text: "Investigate huge repo" },
    },
    { seq: 3, type: "step.started" as const, turnId: t1, createdAt: 3, body: stepBody },
    {
      seq: 4,
      type: "assistant.message" as const,
      turnId: t1,
      createdAt: 4,
      body: {
        itemId: newId("itm"),
        stepId: stp1,
        output: {
          blocks: [{ type: "toolCall" as const, id: "call_1", name: "read", arguments: { path: "big.ts" } }],
          outcome: "completed" as const,
        },
      },
    },
    {
      seq: 5,
      type: "tool.result" as const,
      turnId: t1,
      createdAt: 5,
      body: {
        itemId: newId("itm"),
        stepId: stp1,
        callId: "call_1",
        toolName: "read",
        content: [{ type: "text" as const, text: "X".repeat(30_000) }],
        isError: false,
        durationMs: 5,
        outcome: "completed" as const,
      },
    },
    { seq: 6, type: "step.started" as const, turnId: t1, createdAt: 6, body: { ...stepBody, stepId: stp2 } },
    {
      seq: 7,
      type: "assistant.message" as const,
      turnId: t1,
      createdAt: 7,
      body: {
        itemId: newId("itm"),
        stepId: stp2,
        output: { blocks: [{ type: "text" as const, text: "Working on step 2" }], outcome: "completed" as const },
      },
    },
  ];
  const overflowCut = resolveSafeFirstKeptSeq(singleTurnEvents, { trigger: "overflow", activeTurnId: t1 }, 10_000);
  assert.equal(
    overflowCut.firstKeptSeq,
    6,
    "overflow on oversized single turn must cut at safe interior step.started boundary",
  );
  assert.ok(
    overflowCut.eventsToSummarize.some((e) => e.seq === 5),
    "prior tool batch must be included in summary prefix",
  );
});

test("F-P1-14: createOutlineReader succeeds on open running turn >512 seq and eventsFromActiveCheckpoint skips pre-compaction turns", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-f-p1-14-"));
  const ctx = new Context();
  const fPlatform = ctx.plugin(FakePlatform, dir);
  const fStorage = ctx.plugin(storagePlugin);
  try {
    await Promise.all([fPlatform, fStorage]);
    ctx.storage.migrate("sessions", SESSION_MIGRATIONS);
    const store = createSessionStore(ctx.storage);
    const sid = newId("ses");
    const pid = newId("prj");
    const mdlId = newId("mdl");
    const provId = newId("mpr");

    store.write(sid, 1000, (append) => {
      append({
        type: "session.created",
        turnId: null,
        body: {
          projectId: pid,
          modelId: mdlId,
          protocol: "openai-completions",
          reasoning: "off",
        },
      });
      append({
        type: "system.snapshot",
        turnId: null,
        body: { content: "System prompt", revision: "rev-1", source: "initial" },
      });
      for (let i = 0; i < 180; i += 1) {
        const tid = newId("trn");
        const stp = newId("stp");
        const stepItemId = newId("itm");
        append({ type: "turn.started", turnId: tid, body: {} });
        append({ type: "user.message", turnId: tid, body: { itemId: newId("itm"), text: `msg ${i}` } });
        append({
          type: "step.started",
          turnId: tid,
          body: {
            itemId: stepItemId,
            stepId: stp,
            promptVersion: 1,
            date: "2026-12-15",
            os: "Windows",
            project: { name: "P", path: dir },
            provider: { id: provId, name: "P", protocol: "openai-completions", baseUrl: "https://example.test/v1" },
            model: { id: mdlId, modelId: "m", name: "M" },
            maxOutputTokens: 4096,
            reasoning: "off",
          },
        });
        append({
          type: "assistant.message",
          turnId: tid,
          body: {
            itemId: stepItemId,
            stepId: stp,
            output: { blocks: [{ type: "text", text: `reply ${i}` }], outcome: "completed" },
          },
        });
        append({ type: "turn.completed", turnId: tid, body: { status: "completed" } });
      }
      // Append compaction boundary near tail, then an OPEN running turn (seq > 512).
      const openTurn = newId("trn");
      const compItemId = newId("itm");
      const firstKept = 1 + 1 + 180 * 5 + 2 + 1;
      append({
        type: "compaction.requested",
        turnId: null,
        body: {
          itemId: compItemId,
          trigger: "threshold",
          mode: "prefix_replay",
          modelId: mdlId,
          firstKeptSeq: firstKept,
        },
      });
      append({
        type: "compaction.completed",
        turnId: null,
        body: {
          itemId: compItemId,
          status: "completed",
          firstKeptSeq: firstKept,
          summary: "Earlier turns compacted.",
          readFiles: ["a.ts"],
          modifiedFiles: ["b.ts"],
          promptUsed: "default",
        },
      });
      append({ type: "turn.started", turnId: openTurn, body: {} });
      append({ type: "user.message", turnId: openTurn, body: { itemId: newId("itm"), text: "in-flight question" } });
    });

    const totalSeq = store.lastSeq(sid);
    assert.ok(totalSeq > 512, `expected >512 events, got ${totalSeq}`);

    // 1. Outline reader MUST NOT return undefined for an open running turn!
    const readOutline = createOutlineReader(ctx.storage);
    const outline = readOutline(sid, (_s, seq) => {
      const found = store.events(sid).find((e) => e.seq === seq);
      if (!found) throw new Error(`missing seq ${seq}`);
      return found;
    });
    assert.ok(outline !== undefined, "createOutlineReader must return outline even when tail turn is running");
    assert.ok(outline.openTurnId !== undefined, "outline must identify the open running turn");

    // 2. Rebuilding history projection on open running turn materializes open turn's items without error.
    ctx.storage.prepare("DELETE FROM sessions_history WHERE session_id = ?").run(sid);
    const window = store.history.page(sid, "local");
    const tailTurn = window.turns.at(-1);
    assert.equal(tailTurn?.turn.status, "running");
    assert.equal(tailTurn?.items.length, 1);
    assert.equal(tailTurn?.items[0]?.type, "userMessage");

    // 3. eventsFromActiveCheckpoint skips pre-compaction turns while retaining session.created & system.snapshot.
    const windowed = store.eventsFromActiveCheckpoint(sid);
    assert.ok(
      windowed.length < 15,
      `expected checkpoint reader to skip pre-compaction history (<15 events), got ${windowed.length}`,
    );
    assert.equal(windowed[0]?.type, "session.created");
    assert.ok(windowed.some((e) => e.type === "system.snapshot"));
    assert.ok(windowed.some((e) => e.type === "compaction.completed"));
    assert.ok(windowed.some((e) => e.type === "user.message" && e.body.text === "in-flight question"));
  } finally {
    await fStorage.dispose();
    await fPlatform.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-P1-15: evictImagesWithHysteresis enforces hard count cap and parses PNG/JPEG/GIF/WebP dimensions uniformly", () => {
  // Build a real minimal PNG header (640 x 480 -> ceil(640/32)*ceil(480/32) = 20*15 = 300 tokens)
  const pngHeader = Buffer.alloc(24);
  pngHeader.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], 0);
  pngHeader.writeUInt32BE(13, 8);
  pngHeader.write("IHDR", 12, "ascii");
  pngHeader.writeUInt32BE(640, 16);
  pngHeader.writeUInt32BE(480, 20);
  const pngBase64 = pngHeader.toString("base64");

  assert.deepEqual(parseBase64ImageDimensions(pngBase64), { width: 640, height: 480 });
  assert.equal(estimateImagePartTokens({ data: pngBase64 }), 300);

  // GIF header (1024 x 768 -> 32 * 24 = 768 tokens)
  const gifHeader = Buffer.alloc(10);
  gifHeader.write("GIF89a", 0, "ascii");
  gifHeader.writeUInt16LE(1024, 6);
  gifHeader.writeUInt16LE(768, 8);
  const gifBase64 = gifHeader.toString("base64");
  assert.deepEqual(parseBase64ImageDimensions(gifBase64), { width: 1024, height: 768 });
  assert.equal(estimateImagePartTokens({ data: gifBase64 }), 768);

  // Verify estimateMessageTokens uses parsed pixel dimensions for BOTH user and toolResult images!
  const userImgTok = estimateMessageTokens({
    role: "user",
    text: "",
    images: [{ type: "image", mimeType: "image/png", data: pngBase64 }],
  });
  const toolImgTok = estimateMessageTokens({
    role: "toolResult",
    toolCallId: "c1",
    toolName: "read",
    isError: false,
    content: [{ type: "image", mimeType: "image/png", data: pngBase64 }],
  });
  assert.equal(userImgTok, 4 + 300);
  assert.equal(toolImgTok, 4 + estimateTextTokens("read") + 4 + 300);

  // Verify hard image count cap hysteresis: at 21 tiny images drops to 12; at 25 stays 16 (<=20) without thrashing!
  const makeShotMsgs = (n: number) =>
    Array.from({ length: n }, (_, i) => ({
      role: "user" as const,
      text: `shot ${i}`,
      images: [{ type: "image" as const, mimeType: "image/png", data: pngBase64 }],
    }));
  const countSurviving = (msgs: ReturnType<typeof evictImagesWithHysteresis>) =>
    msgs.reduce((sum, m) => sum + (m.role === "user" && m.images ? m.images.length : 0), 0);
  assert.equal(countSurviving(evictImagesWithHysteresis(makeShotMsgs(21))), 12);
  assert.equal(countSurviving(evictImagesWithHysteresis(makeShotMsgs(25))), 16);
});
