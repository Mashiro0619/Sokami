// Tests for Slice 1B multi-step Agent Loop, bounded shared/exclusive scheduling, repeat-tool reminder,
// mid-turn Steer, Queue auto-drain/pause, and `host_restarted` tool-call crash recovery.

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId, type SessionId } from "@sokami/contracts";
import type { AssistantOutput, ModelRequest, ModelStreamEvent } from "@sokami/host-models/protocol";
import * as storagePlugin from "@sokami/host-storage";
import * as toolsPlugin from "@sokami/host-tools";
import { foldContent } from "./fold-events.ts";
import * as sessionsPlugin from "./index.ts";
import type { SessionContent, Turn } from "./protocol.ts";
import { recoverTurns } from "./recover-turns.ts";
import { createSessionStore } from "./store.ts";

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths() {
    return { data: this.data, credentials: join(this.data, "..", "credentials"), logs: join(this.data, "..", "logs") };
  }
}

class FakeRpc extends Service {
  readonly methods = new Map<
    string,
    {
      params: { safeParse(v: unknown): { success: boolean; data?: unknown } };
      handler(p: unknown, c: unknown): unknown;
    }
  >();
  readonly notifications: { name: string; payload: unknown }[] = [];
  onNotify?: ((name: string, payload: unknown) => void) | undefined;
  constructor(ctx: Context) {
    super(ctx, "rpc");
  }
  method(
    name: string,
    def: {
      params: { safeParse(v: unknown): { success: boolean; data?: unknown } };
      handler(p: unknown, c: unknown): unknown;
    },
  ) {
    return this.ctx.effect(() => {
      this.methods.set(name, def);
      return () => void this.methods.delete(name);
    });
  }
  notify(name: string, payload: unknown): void {
    this.notifications.push({ name, payload });
    this.onNotify?.(name, payload);
  }
  notifyTopic(_topic: string, name: string, payload: unknown): void {
    this.notifications.push({ name, payload });
    this.onNotify?.(name, payload);
  }
  subscribe(): void {}
  unsubscribe(): void {}
  clearTopic(): void {}
}

class FakeProjects extends Service {
  constructor(ctx: Context) {
    super(ctx, "projects");
  }
  get() {
    return undefined;
  }
}

class ScriptedModels extends Service {
  readonly providerId = newId("mpr");
  readonly modelId = newId("mdl");
  readonly seenRequests: ModelRequest[] = [];
  readonly queue: ((req: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelStreamEvent>)[] = [];

  constructor(ctx: Context) {
    super(ctx, "models");
  }
  getModel(id: string) {
    if (id !== this.modelId) return undefined;
    return {
      id: this.modelId,
      providerId: this.providerId,
      modelId: "scripted-1",
      name: "Scripted",
      protocol: null,
      protocols: null,
      baseUrl: null,
      fullUrl: false,
      contextWindow: 128000,
      maxOutputTokens: 4096,
      reasoningLevels: [],
      reasoningOffParam: null,
      input: ["text" as const],
      compat: null,
      authMode: null,
      cacheRetention: null,
      revision: "r1",
      createdAt: 1,
      updatedAt: 1,
    };
  }
  getProvider(id: string) {
    if (id !== this.providerId) return undefined;
    return {
      id: this.providerId,
      name: "ScriptedProvider",
      protocol: "openai-completions" as const,
      baseUrl: "https://scripted.test/v1",
      fullUrl: false,
      apiKey: { set: false, hint: null, envVar: null, envSet: false, unreadable: false },
      authMode: "default" as const,
      cacheRetention: "short",
      headers: {},
      compat: null,
      proxy: { mode: "inherit" as const },
      revision: "r1",
      createdAt: 1,
      updatedAt: 1,
      models: [],
    };
  }
  resolveProtocols() {
    return { supported: ["openai-completions" as const], defaultProtocol: "openai-completions" as const };
  }
  resolveEffectiveBaseUrl() {
    return { protocol: "openai-completions" as const, baseUrl: "https://scripted.test/v1", fullUrl: false };
  }
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent> {
    this.seenRequests.push(request);
    const next = this.queue.shift();
    if (next === undefined) {
      return (async function* () {
        yield { type: "end", output: { blocks: [{ type: "text", text: "done" }], outcome: "completed" } };
      })();
    }
    return next(request, signal);
  }
}

function respondWith(
  output: AssistantOutput,
): (req: ModelRequest, signal: AbortSignal) => AsyncIterable<ModelStreamEvent> {
  return () =>
    (async function* () {
      yield { type: "start" };
      for (let i = 0; i < output.blocks.length; i++) {
        const b = output.blocks[i];
        if (b !== undefined) yield { type: "block.end", index: i, block: b };
      }
      yield { type: "end", output };
    })();
}

async function mountLoopHarness() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-agent-loop-")));
  const dataDir = join(root, "data");
  const ctx = new Context();
  let rpc!: FakeRpc;
  let models!: ScriptedModels;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, dataDir);
      rpc = new FakeRpc(inner);
      new FakeProjects(inner);
      models = new ScriptedModels(inner);
    },
  });
  await ctx.plugin(storagePlugin);
  await ctx.plugin(toolsPlugin, {});
  await ctx.plugin(sessionsPlugin, sessionsPlugin.Config.parse({ autoTitle: false }));

  const listeners = new Set<(name: string, payload: unknown) => void>();
  rpc.onNotify = (name, payload) => {
    for (const listener of [...listeners]) listener(name, payload);
  };
  const waitTurnCompleted = (expectedCount = 1): Promise<Turn> =>
    new Promise((resolve) => {
      let seen = 0;
      const onEvent = (name: string, payload: unknown): void => {
        if (name === "turn/completed") {
          seen += 1;
          if (seen >= expectedCount) {
            listeners.delete(onEvent);
            resolve((payload as { turn: Turn }).turn);
          }
        }
      };
      listeners.add(onEvent);
    });

  return {
    root,
    dataDir,
    ctx,
    rpc,
    models,
    waitTurnCompleted,
    async cleanup() {
      await ctx.fiber.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("a fast parallel tool commits while the first call is pending and replays in declaration order", async () => {
  const h = await mountLoopHarness();
  const release = Promise.withResolvers<void>();
  const fast = Promise.withResolvers<void>();
  try {
    h.ctx.tools.register({
      name: "duration_read",
      description: "Read with gate",
      category: "read",
      concurrency: "shared",
      parameters: { type: "object", properties: { first: { type: "boolean" } } },
      async execute(args) {
        if (args.first) await release.promise;
        else fast.resolve();
        return { content: [{ type: "text", text: args.first ? "one" : "two" }], isError: false };
      },
    });
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [
          { type: "toolCall", id: "slow", name: "duration_read", arguments: { first: true } },
          { type: "toolCall", id: "fast", name: "duration_read", arguments: { first: false } },
        ],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "done" }] }),
    );
    const end = h.waitTurnCompleted();
    h.ctx.sessions.startTurn(session.id, { text: "timing" });
    await fast.promise;
    await new Promise((r) => setImmediate(r));
    const persisted = () =>
      h.ctx.sessions
        .getEvents(session.id)
        .filter((e) => e.type === "tool.result")
        .map((e) => e.body.callId);
    assert.deepEqual(persisted(), ["fast"]);
    release.resolve();
    assert.equal((await end).status, "completed");
    assert.deepEqual(persisted(), ["fast", "slow"]);
    assert.deepEqual(
      h.models.seenRequests
        .at(-1)
        ?.messages.filter((m) => m.role === "toolResult")
        .map((m) => m.toolCallId),
      ["slow", "fast"],
    );
  } finally {
    release.resolve();
    await h.cleanup();
  }
});

test("multi-step loop runs shared tools concurrently, exclusive as barrier, creates scratch workspace, and guards repeats", async () => {
  const h = await mountLoopHarness();
  try {
    let activeShared = 0;
    let maxSharedSeen = 0;
    let exclusiveSawActive = false;
    let recordedCwd = "";

    h.ctx.tools.register({
      name: "shared_read",
      description: "Shared reader",
      parameters: { type: "object", properties: { key: { type: "string" } } },
      category: "read",
      concurrency: "shared",
      async execute(args, execCtx) {
        recordedCwd = execCtx.cwd;
        activeShared += 1;
        maxSharedSeen = Math.max(maxSharedSeen, activeShared);
        await new Promise((r) => setTimeout(r, 30));
        activeShared -= 1;
        return { content: [{ type: "text", text: `read:${String(args.key)}` }], isError: false };
      },
    });
    h.ctx.tools.register({
      name: "exclusive_write",
      description: "Exclusive writer",
      parameters: { type: "object", properties: { key: { type: "string" } } },
      category: "write",
      concurrency: "exclusive",
      async execute(args) {
        if (activeShared > 0) exclusiveSawActive = true;
        return { content: [{ type: "text", text: `wrote:${String(args.key)}` }], isError: false };
      },
    });

    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    // Step 1: 2 shared calls + 1 exclusive call + 1 malformed argumentsError call
    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [
          { type: "toolCall", id: "c1", name: "shared_read", arguments: { key: "a" } },
          { type: "toolCall", id: "c2", name: "shared_read", arguments: { key: "b" } },
          { type: "toolCall", id: "c3", name: "exclusive_write", arguments: { key: "x" } },
          { type: "toolCall", id: "c4", name: "shared_read", arguments: {}, argumentsError: "bad json" },
        ],
      }),
      // Steps 2, 3, 4: repeat identical exclusive_write 3 times to trigger repeat-tool-reminder
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "r1", name: "exclusive_write", arguments: { key: "same" } }],
      }),
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "r2", name: "exclusive_write", arguments: { key: "same" } }],
      }),
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "r3", name: "exclusive_write", arguments: { key: "same" } }],
      }),
      // Step 5: final text reply
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "all finished" }] }),
    );

    const done = h.waitTurnCompleted();
    h.ctx.sessions.startTurn(session.id, { text: "run tools" });
    const turn = await done;

    assert.equal(turn.status, "completed");
    assert.equal(maxSharedSeen, 2, "adjacent shared tools must run concurrently");
    assert.equal(exclusiveSawActive, false, "exclusive tool must wait for shared pool barrier");
    assert.equal(recordedCwd, join(h.dataDir, "workspaces", session.id));
    assert.equal(existsSync(recordedCwd), true);

    // Step 5 request must include tool results AND the repeat-tool-reminder context.message!
    const lastReq = h.models.seenRequests.at(-1);
    assert.ok(lastReq !== undefined);
    assert.ok(lastReq.messages.some((m) => m.role === "toolResult" && m.toolCallId === "c4" && m.isError === true));
    assert.ok(
      lastReq.messages.some(
        (m) => m.role === "user" && m.text.includes('<system-reminder source="repeat-tool-reminder">'),
      ),
      "expected repeat-tool-reminder after 3 consecutive identical tool calls",
    );

    // Deleting the session cleans up its no-project scratch workspace folder.
    await h.ctx.sessions.delete(session.id);
    assert.equal(existsSync(recordedCwd), false);
  } finally {
    await h.cleanup();
  }
});

test("mid-turn Steer injects on next step boundary and Queue auto-starts next turn only after completed", async () => {
  const h = await mountLoopHarness();
  try {
    let releaseTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      h.ctx.tools.register({
        name: "slow_op",
        description: "Slow tool",
        parameters: { type: "object", properties: {} },
        category: "read",
        concurrency: "shared",
        async execute() {
          resolve();
          await new Promise<void>((r) => {
            releaseTool = r;
          });
          return { content: [{ type: "text", text: "tool done" }], isError: false };
        },
      });
    });

    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    h.models.queue.push(
      // Turn 1 step 1 -> calls slow_op
      respondWith({ outcome: "completed", blocks: [{ type: "toolCall", id: "t1", name: "slow_op", arguments: {} }] }),
      // Turn 1 step 2 (after steer injected!) -> finishes turn 1
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "steered reply" }] }),
      // Turn 2 (auto-started from Queue!) -> fails so queued item #2 must NOT auto-start
      respondWith({
        outcome: "failed",
        blocks: [],
        error: { code: "model.server_error", message: "Provider server error" },
      }),
    );

    const turn1Done = h.waitTurnCompleted(1);
    const turn2Done = h.waitTurnCompleted(2);
    h.ctx.sessions.startTurn(session.id, { text: "first task" });

    // Wait until slow_op is mid-execution, then enqueue 1 Steer + 2 Queue items (and test edit/promote).
    await toolStarted;
    h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "change direction now" });
    const q1 = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "follow-up B" });
    const q2 = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "follow-up A" });
    h.ctx.sessions.updateQueue(session.id, q1.id, { text: "follow-up B edited" });
    h.ctx.sessions.promoteQueue(session.id, q2.id); // moves follow-up A ahead of B

    releaseTool();
    const t1 = await turn1Done;
    assert.equal(t1.status, "completed");

    // Verify Turn 1 step 2 saw the steer message right after toolResult!
    const step2Req = h.models.seenRequests[1];
    assert.ok(step2Req !== undefined);
    assert.ok(step2Req.messages.some((m) => m.role === "user" && m.text === "change direction now"));

    // Turn 2 auto-started with promoted "follow-up A" and failed.
    const t2 = await turn2Done;
    assert.equal(t2.status, "failed");
    const turn2Req = h.models.seenRequests[2];
    assert.ok(turn2Req !== undefined);
    const lastMsg = turn2Req.messages.at(-1);
    assert.ok(lastMsg !== undefined && lastMsg.role === "user");
    assert.equal(lastMsg.text, "follow-up A");

    // Because Turn 2 failed, "follow-up B edited" MUST stay paused in the queue (not auto-started)!
    const remaining = h.ctx.sessions.listQueue(session.id);
    assert.equal(remaining.length, 1);
    assert.equal(remaining[0]?.text, "follow-up B edited");
  } finally {
    await h.cleanup();
  }
});

test("truncated assistant output never executes half-parsed tool calls", async () => {
  const h = await mountLoopHarness();
  try {
    let called = false;
    h.ctx.tools.register({
      name: "danger",
      description: "Should not run",
      parameters: { type: "object", properties: {} },
      category: "write",
      concurrency: "exclusive",
      async execute() {
        called = true;
        return { content: [{ type: "text", text: "ran" }], isError: false };
      },
    });
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    h.models.queue.push(
      respondWith({
        outcome: "truncated",
        blocks: [{ type: "toolCall", id: "cut_1", name: "danger", arguments: {} }],
      }),
    );
    const done = h.waitTurnCompleted();
    h.ctx.sessions.startTurn(session.id, { text: "go" });
    const turn = await done;
    assert.equal(turn.status, "completed");
    assert.equal(called, false, "truncated toolCall must never be executed");
  } finally {
    await h.cleanup();
  }
});

test("message search resolves only the indexed session, turn, and message event", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    const turnId = newId("trn");
    const itemId = newId("itm");
    const { result: seq } = createSessionStore(h.ctx.storage).write(session.id, 1000, (append) => {
      append({ type: "turn.started", turnId, body: {} });
      return append({ type: "user.message", turnId, body: { itemId, text: "find me" } }).seq;
    });
    assert.equal(h.ctx.sessions.getMessageItemId(session.id, turnId, seq), itemId);
    assert.equal(h.ctx.sessions.getMessageItemId(session.id, newId("trn"), seq), undefined);
    assert.equal(h.ctx.sessions.getMessageItemId(newId("ses"), turnId, seq), undefined);
    assert.equal(h.ctx.sessions.getMessageItemId(session.id, turnId, seq - 1), undefined);
  } finally {
    await h.cleanup();
  }
});

test("turns reuse only committed event prefixes, evict cold sessions and forget deleted logs", async () => {
  const h = await mountLoopHarness();
  try {
    const store = createSessionStore(h.ctx.storage);
    const create = (id: SessionId) => {
      store.write(id, 1, (append) =>
        append({
          type: "session.created",
          turnId: null,
          body: { projectId: null, modelId: h.models.modelId, reasoning: "off" },
        }),
      );
    };
    const readTurn = (id: SessionId) => {
      const release = store.retainTurnEvents(id);
      try {
        return store.events(id);
      } finally {
        release();
      }
    };
    const id = newId("ses");
    create(id);
    const prefix = readTurn(id)[0];
    assert.ok(prefix && Object.isFrozen(prefix.body));
    const rename = (title: string) =>
      store.write(id, 2, (append) =>
        append({ type: "session.renamed", turnId: null, body: { title, source: "user" } }),
      );
    assert.throws(
      () =>
        h.ctx.storage.transaction(() => {
          rename("rolled back");
          assert.equal(readTurn(id).length, 2);
          throw Error("rollback");
        }),
      /rollback/,
    );
    rename("committed");
    const next = readTurn(id);
    assert.equal(next[0], prefix);
    assert.equal(next[1]?.type, "session.renamed");
    if (next[1]?.type === "session.renamed") assert.equal(next[1].body.title, "committed");
    next.pop();
    assert.equal(readTurn(id).length, 2);
    for (let i = 0; i < 8; i++) {
      const other = newId("ses");
      create(other);
      readTurn(other);
    }
    const reloaded = readTurn(id)[0];
    assert.notEqual(reloaded, prefix);
    store.remove(id);
    create(id);
    const recreated = readTurn(id);
    assert.equal(recreated.length, 1);
    assert.notEqual(recreated[0], reloaded);
  } finally {
    await h.cleanup();
  }
});

test("recoverTurns repairs pending tool calls into TOOL_OUTCOME_UNKNOWN and TOOL_NOT_STARTED on host_restarted", async () => {
  const h = await mountLoopHarness();
  try {
    const store = createSessionStore(h.ctx.storage);
    const sid: SessionId = newId("ses");
    const tid = newId("trn");
    const stp = newId("stp");
    const asstItem = newId("itm");
    const call1Item = newId("itm");

    store.write(sid, 1000, (append) => {
      append({
        type: "session.created",
        turnId: null,
        body: { projectId: null, modelId: h.models.modelId, reasoning: "off" },
      });
      append({ type: "turn.started", turnId: tid, body: {} });
      append({ type: "user.message", turnId: tid, body: { itemId: newId("itm"), text: "edit files" } });
      append({
        type: "step.started",
        turnId: tid,
        body: {
          stepId: stp,
          itemId: asstItem,
          promptVersion: 1,
          date: "2026-11-26",
          os: "win32",
          project: null,
          provider: { id: h.models.providerId, name: "P", protocol: "openai-completions", baseUrl: "https://x" },
          model: { id: h.models.modelId, modelId: "m", name: "M" },
          reasoning: "off",
          maxOutputTokens: 1024,
        },
      });
      append({
        type: "assistant.message",
        turnId: tid,
        body: {
          itemId: asstItem,
          stepId: stp,
          output: {
            outcome: "completed",
            blocks: [
              { type: "toolCall", id: "started_call", name: "write", arguments: { path: "a.ts" } },
              { type: "toolCall", id: "unstarted_call", name: "write", arguments: { path: "b.ts" } },
            ],
          },
        },
      });
      // Only the first tool call had started before the Host crashed.
      append({
        type: "tool.call",
        turnId: tid,
        body: {
          itemId: call1Item,
          stepId: stp,
          callId: "started_call",
          toolName: "write",
          arguments: { path: "a.ts" },
          cwd: h.root,
        },
      });
    });

    const recovered = recoverTurns(store, () => 2000);
    assert.equal(recovered, 1);

    const content: SessionContent = foldContent(sid, store.events(sid));
    assert.equal(content.turns[0]?.turn.status, "interrupted");
    assert.equal(content.turns[0]?.turn.interruptReason, "host_restarted");

    const toolItems = content.turns[0]?.items.filter((i) => i.type === "toolCall") ?? [];
    assert.equal(toolItems.length, 2);
    const firstText = toolItems[0]?.content?.[0]?.type === "text" ? toolItems[0].content[0].text : "";
    const secondText = toolItems[1]?.content?.[0]?.type === "text" ? toolItems[1].content[0].text : "";
    assert.ok(firstText.includes("[TOOL_OUTCOME_UNKNOWN]"));
    assert.ok(secondText.includes("[TOOL_NOT_STARTED]"));
  } finally {
    await h.cleanup();
  }
});

test("P0-1: mid-batch context/plan/mode events flush strictly after all tool.results with zero orphaned toolResults", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    const planId = newId("apr");

    h.ctx.tools.register({
      name: "tool_a",
      description: "First tool that mutates mode & adopts plan mid-batch",
      parameters: { type: "object", properties: {} },
      category: "read",
      concurrency: "exclusive",
      async execute(_args, execCtx) {
        // Simulate mid-batch plan approval (clearContext: true) + permission mode switch while c2 hasn't finished yet!
        h.ctx.sessions.adoptPlan(execCtx.sessionId, {
          planId,
          title: "Refactor Auth",
          markdown: "1. Migrate tokens\n2. Verify tests",
          clearContext: true,
          turnId: execCtx.turnId,
        });
        h.ctx.sessions.recordPermissionModeChanged(execCtx.sessionId, {
          previousMode: "plan",
          mode: "workspace_auto",
          reason: "plan_approved",
        });
        h.ctx.sessions.appendContextMessage(execCtx.sessionId, {
          source: "permission-mode",
          text: "Switched to workspace_auto.",
          turnId: execCtx.turnId,
        });
        return { content: [{ type: "text", text: "plan approved" }], isError: false };
      },
    });
    h.ctx.tools.register({
      name: "tool_b",
      description: "Second tool in same batch",
      parameters: { type: "object", properties: {} },
      category: "read",
      concurrency: "exclusive",
      async execute() {
        return { content: [{ type: "text", text: "second result" }], isError: false };
      },
    });

    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [
          { type: "toolCall", id: "c1", name: "tool_a", arguments: {} },
          { type: "toolCall", id: "c2", name: "tool_b", arguments: {} },
        ],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "executing plan cleanly" }] }),
    );

    const done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "plan and run" });
    const turn = await done;
    assert.equal(turn.status, "completed");

    // Verify SQLite event log ordering: BOTH tool.results appear BEFORE plan.adopted and context.message!
    const store = createSessionStore(h.ctx.storage);
    const events = store.events(session.id);
    const resultSeqs = events.filter((e) => e.type === "tool.result").map((e) => e.seq);
    const planAdoptedSeq = events.find((e) => e.type === "plan.adopted")?.seq ?? -1;
    const modeChangedSeq = events.find((e) => e.type === "permission.mode_changed")?.seq ?? -1;
    const modeNoticeSeq =
      events.find((e) => e.type === "context.message" && e.body.source === "permission-mode")?.seq ?? -1;
    assert.equal(resultSeqs.length, 2);
    assert.ok(planAdoptedSeq > Math.max(...resultSeqs), "plan.adopted must flush AFTER every tool.result");
    assert.ok(modeChangedSeq > planAdoptedSeq, "permission.mode_changed must follow plan.adopted");
    assert.ok(modeNoticeSeq > planAdoptedSeq, "permission-mode notice must survive clearContext");

    // Verify Step 2 ModelRequest has ZERO orphaned toolResult messages and preserves both plan and mode switch!
    const step2Req = h.models.seenRequests[1];
    assert.ok(step2Req !== undefined);
    assert.equal(
      step2Req.messages.some((m) => m.role === "toolResult"),
      false,
      "clearContext plan adoption must leave zero orphaned toolResult messages",
    );
    assert.ok(step2Req.messages.some((m) => m.role === "user" && m.text.includes("Refactor Auth")));
    assert.ok(step2Req.messages.some((m) => m.role === "user" && m.text.includes("Switched to workspace_auto.")));
  } finally {
    await h.cleanup();
  }
});

test("P0-4 & P1-16: interrupting a completed tool-call step strips unexecuted tool calls and retryTurn rejects tool turns", async () => {
  const h = await mountLoopHarness();
  try {
    let toolRan = false;
    h.ctx.tools.register({
      name: "side_effect",
      description: "Mutating tool",
      parameters: { type: "object", properties: {} },
      category: "write",
      concurrency: "exclusive",
      async execute() {
        toolRan = true;
        return { content: [{ type: "text", text: "ran" }], isError: false };
      },
    });

    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    // Step 1 yields a completed toolCall AFTER user already clicked interrupt!
    let resolveStep!: () => void;
    const stepReady = new Promise<void>((r) => {
      resolveStep = r;
    });
    h.models.queue.push(
      (_req, signal) =>
        (async function* () {
          yield { type: "start" };
          resolveStep();
          await new Promise<void>((r) => {
            if (signal.aborted) r();
            else signal.addEventListener("abort", () => r(), { once: true });
          });
          // Simulate provider finishing right as abort fires with a toolCall block.
          yield {
            type: "end",
            output: {
              outcome: "completed",
              blocks: [
                { type: "text", text: "About to run tool" },
                { type: "toolCall", id: "unexecuted_1", name: "side_effect", arguments: {} },
              ],
            },
          };
        })(),
      // Next normal turn must NOT see the unexecuted toolCall in its history!
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "fresh answer" }] }),
    );

    const turn1Done = h.waitTurnCompleted(1);
    const turnId = h.ctx.sessions.startTurn(session.id, { text: "do something" });
    await stepReady;
    // Queue a message while running to verify interrupt pauses the queue instead of auto-starting it.
    h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "should stay paused" });
    await h.ctx.sessions.interruptTurn(session.id, turnId);
    const t1 = await turn1Done;
    assert.equal(t1.status, "interrupted");
    assert.equal(t1.interruptReason, "user");
    assert.equal(toolRan, false, "interrupted tool call must never execute");
    const pausedQueue = h.ctx.sessions.listQueue(session.id);
    assert.equal(pausedQueue.length, 1, "queue must stay paused after interrupt");
    assert.equal(pausedQueue[0]?.paused, true, "interrupted queued item must be marked paused");

    // Start turn 2 manually -> Turn 2 completes cleanly and MUST NOT auto-fire the stale paused queued message (`[P0-09]`).
    const turn2Done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "next question" });
    await turn2Done;
    await new Promise((r) => setTimeout(r, 30));
    const req2 = h.models.seenRequests[1];
    assert.ok(req2 !== undefined);
    for (const msg of req2.messages) {
      if (msg.role === "assistant") {
        assert.equal(
          msg.output.blocks.some((b) => b.type === "toolCall"),
          false,
          "unexecuted toolCall from interrupted step must not replay",
        );
      }
    }
    const stillPaused = h.ctx.sessions.listQueue(session.id);
    assert.equal(stillPaused.length, 1, "stale paused queued message must stay retained after a fresh direct turn");
    assert.equal(stillPaused[0]?.paused, true);

    // Manually promoting the paused item unpauses and runs it immediately!
    const pausedId = stillPaused[0]?.id;
    assert.ok(pausedId !== undefined);
    h.models.queue.push(respondWith({ outcome: "completed", blocks: [{ type: "text", text: "promoted answer" }] }));
    const promotedDone = h.waitTurnCompleted(1);
    h.ctx.sessions.promoteQueue(session.id, pausedId, "steer");
    await promotedDone;
    assert.equal(h.ctx.sessions.listQueue(session.id).length, 0);

    // Now run a real tool-calling turn and verify retryTurn rejects it with turn.not_retryable!
    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "real_1", name: "side_effect", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "done with tool" }] }),
    );
    const turn3Done = h.waitTurnCompleted(1);
    const toolTurnId = h.ctx.sessions.startTurn(session.id, { text: "run tool" });
    await turn3Done;
    assert.equal(toolRan, true);
    assert.throws(
      () => h.ctx.sessions.retryTurn(session.id, toolTurnId),
      (err: unknown) => (err as { code?: string })?.code === "turn.not_retryable",
    );
  } finally {
    await h.cleanup();
  }
});

test("P0-12 & audit events: enqueueTurn rejects idle session, carries steer/queue attachments, and persists audit records", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    // Idle session must reject turn/enqueue with turn.not_running (no ghost steers!).
    assert.throws(
      () => h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "ghost steer" }),
      (err: unknown) => (err as { code?: string })?.code === "turn.not_running",
    );

    // Register permission mode reader & verify step.started records permissionMode + audit helpers persist cleanly.
    const unregister = h.ctx.sessions.registerPermissionModeReader(() => "ask");
    let releaseTool!: () => void;
    const toolStarted = new Promise<void>((resolve) => {
      h.ctx.tools.register({
        name: "gate",
        description: "Gate tool",
        parameters: { type: "object", properties: {} },
        category: "read",
        concurrency: "shared",
        async execute(_args, execCtx) {
          h.ctx.sessions.recordApprovalRequested(execCtx.sessionId, execCtx.turnId, {
            approvalId: newId("apr"),
            toolName: "gate",
            summary: "Run gate",
            riskLevel: "low",
            reason: "test",
          });
          h.ctx.sessions.recordClarificationRequested(execCtx.sessionId, execCtx.turnId, {
            clarificationId: newId("clr"),
            questionCount: 1,
            titles: ["Pick option"],
          });
          resolve();
          await new Promise<void>((r) => {
            releaseTool = r;
          });
          return { content: [{ type: "text", text: "ok" }], isError: false };
        },
      });
    });

    h.models.queue.push(
      respondWith({ outcome: "completed", blocks: [{ type: "toolCall", id: "g1", name: "gate", arguments: {} }] }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "saw attachment" }] }),
    );

    const done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "start" });
    await toolStarted;
    const pasteAtt = {
      resourceId: newId("res"),
      kind: "paste" as const,
      filename: null,
      mimeType: "text/plain",
      sizeBytes: 24,
      inlineText: "STEER_ATTACHED_SNIPPET",
      lineCount: 1,
      charCount: 22,
    };
    h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "check this paste", attachments: [pasteAtt] });
    releaseTool();
    await done;
    unregister();

    const step2Req = h.models.seenRequests[1];
    assert.ok(step2Req !== undefined);
    assert.ok(
      step2Req.messages.some((m) => m.role === "user" && m.text.includes("STEER_ATTACHED_SNIPPET")),
      "steer attachment inlineText must reach the model",
    );

    const store = createSessionStore(h.ctx.storage);
    const events = store.events(session.id);
    const stepEvt = events.find((e) => e.type === "step.started");
    assert.ok(stepEvt !== undefined && stepEvt.type === "step.started");
    assert.equal(stepEvt.body.permissionMode, "ask");
    assert.ok(events.some((e) => e.type === "approval.requested"));
    assert.ok(events.some((e) => e.type === "clarification.requested"));
  } finally {
    await h.cleanup();
  }
});

test("mid-turn steer & promoteQueue wake passive waiting tools via steerSignal, drain into next step, and reset signal for subsequent waits", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    let waitInvocation = 0;
    const waitStartedResolvers: Array<() => void> = [];
    const waitStartedPromises = [
      new Promise<void>((r) => waitStartedResolvers.push(r)),
      new Promise<void>((r) => waitStartedResolvers.push(r)),
      new Promise<void>((r) => waitStartedResolvers.push(r)),
    ];

    h.ctx.tools.register({
      name: "passive_wait",
      description: "Cooperative waiting tool honoring steerSignal",
      parameters: { type: "object", properties: { timeoutSeconds: { type: "number" } } },
      category: "read",
      concurrency: "shared",
      async execute(_args, execCtx) {
        const idx = waitInvocation++;
        waitStartedResolvers[idx]?.();
        if (idx < 2) {
          await new Promise<void>((resolve) => {
            if (execCtx.steerSignal?.aborted || execCtx.signal.aborted) {
              resolve();
              return;
            }
            const onDone = () => {
              execCtx.signal.removeEventListener("abort", onDone);
              execCtx.steerSignal?.removeEventListener("abort", onDone);
              resolve();
            };
            execCtx.signal.addEventListener("abort", onDone, { once: true });
            execCtx.steerSignal?.addEventListener("abort", onDone, { once: true });
          });
          return {
            content: [{ type: "text", text: JSON.stringify({ steered: true, idx }) }],
            isError: false,
            outcome: "completed",
            details: { steered: true },
          };
        }
        // Third call verifies steerSignal was cleanly reset to non-aborted after draining!
        assert.equal(execCtx.steerSignal?.aborted, false, "steerSignal must be reset after draining prior steer");
        return {
          content: [{ type: "text", text: JSON.stringify({ steered: false, done: true }) }],
          isError: false,
          outcome: "completed",
          details: { steered: false },
        };
      },
    });

    h.models.queue.push(
      // Step 1: start passive_wait (woken by direct mode:"steer")
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "w1", name: "passive_wait", arguments: { timeoutSeconds: 180 } }],
      }),
      // Step 2: start same passive_wait again (woken by promoteQueue("steer")) — must NOT trigger repeat-loop guard!
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "w2", name: "passive_wait", arguments: { timeoutSeconds: 180 } }],
      }),
      // Step 3: call passive_wait a third time to verify fresh non-aborted steerSignal
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "w3", name: "passive_wait", arguments: { timeoutSeconds: 180 } }],
      }),
      // Step 4: final reply
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "All steers handled." }] }),
    );

    const done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "wait for agents" });

    // 1. Direct steer wakes wait #1 immediately.
    await waitStartedPromises[0];
    h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "FIRST_STEER_MSG" });

    // 2. Queued message promoted to steer wakes wait #2 immediately.
    await waitStartedPromises[1];
    const queued = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "PROMOTED_STEER_MSG" });
    h.ctx.sessions.promoteQueue(session.id, queued.id, "steer");

    // 3. Wait #3 completes with a fresh non-aborted steerSignal.
    await waitStartedPromises[2];
    const turn = await done;
    assert.equal(turn.status, "completed");
    assert.equal(waitInvocation, 3);
    assert.equal(h.ctx.sessions.listQueue(session.id).length, 0);

    const step2Req = h.models.seenRequests[1];
    const step3Req = h.models.seenRequests[2];
    assert.ok(step2Req?.messages.some((m) => m.role === "user" && m.text.includes("FIRST_STEER_MSG")));
    assert.ok(step3Req?.messages.some((m) => m.role === "user" && m.text.includes("PROMOTED_STEER_MSG")));
    // Steered waits must not trigger false repeat-tool warnings.
    assert.equal(
      step3Req?.messages.some(
        (m) =>
          m.role === "toolResult" && m.content.some((p) => p.type === "text" && p.text.includes("consecutive times")),
      ),
      false,
    );
  } finally {
    await h.cleanup();
  }
});

test("immediate steer preempts an in-flight LLM streaming step, skips remaining unstarted tools, and forwards tool.phase deltas", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });
    let step1Aborted = false;
    let step1Ready!: () => void;
    const step1Started = new Promise<void>((r) => {
      step1Ready = r;
    });

    let tool2Executed = false;
    let releaseTool1!: () => void;
    const tool1Started = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "first_tool",
        description: "Slow first tool emitting phase",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute(_args, execCtx) {
          execCtx.onPhase?.("guardian_reviewing");
          r();
          await new Promise<void>((done) => {
            releaseTool1 = done;
          });
          execCtx.onPhase?.(null);
          return { content: [{ type: "text", text: "tool1 ok" }], isError: false };
        },
      });
    });
    h.ctx.tools.register({
      name: "second_tool",
      description: "Should be skipped on mid-batch steer",
      parameters: { type: "object", properties: {} },
      category: "execute",
      concurrency: "exclusive",
      async execute() {
        tool2Executed = true;
        return { content: [{ type: "text", text: "tool2 ran" }], isError: false };
      },
    });

    h.models.queue.push(
      // Step 1: slow LLM stream that aborts cleanly when preempted by mid-turn steer!
      (_req, signal) =>
        (async function* () {
          yield { type: "start" };
          yield { type: "text.delta", index: 0, text: "Partial before steer" };
          step1Ready();
          await new Promise<void>((resolve) => {
            if (signal.aborted) {
              step1Aborted = true;
              resolve();
              return;
            }
            signal.addEventListener(
              "abort",
              () => {
                step1Aborted = true;
                resolve();
              },
              { once: true },
            );
          });
          yield {
            type: "end",
            output: { blocks: [{ type: "text", text: "Partial before steer" }], outcome: "interrupted" },
          };
        })(),
      // Step 2 (after immediate preemption): emits two sequential tools; steer arrives during first_tool -> second_tool skipped!
      respondWith({
        outcome: "completed",
        blocks: [
          { type: "toolCall", id: "seq_1", name: "first_tool", arguments: {} },
          { type: "toolCall", id: "seq_2", name: "second_tool", arguments: {} },
        ],
      }),
      // Step 3 (after mid-batch steer): finishes cleanly.
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "Handled both steers immediately!" }] }),
    );

    const done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "initial slow prompt" });

    // 1. Enqueue steer during in-flight LLM step -> must preempt step 1 immediately!
    await step1Started;
    h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "PREEMPT_LLM_NOW" });

    // 2. Step 2 starts first_tool -> enqueue steer during first_tool -> must skip second_tool!
    await tool1Started;
    assert.equal(step1Aborted, true, "steer during LLM step must abort the active step stream immediately");
    h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "SKIP_REMAINING_TOOLS" });
    releaseTool1();

    const turn = await done;
    assert.equal(turn.status, "completed");
    assert.equal(tool2Executed, false, "unstarted subsequent tool in batch must be skipped when steer arrives");
    assert.equal(h.ctx.sessions.listQueue(session.id).length, 0);

    // Step 2 saw PREEMPT_LLM_NOW right after partial text; Step 3 saw skipped seq_2 toolResult + SKIP_REMAINING_TOOLS!
    const step2Req = h.models.seenRequests[1];
    assert.ok(step2Req?.messages.some((m) => m.role === "user" && m.text === "PREEMPT_LLM_NOW"));
    const step3Req = h.models.seenRequests[2];
    assert.ok(
      step3Req?.messages.some(
        (m) =>
          m.role === "toolResult" &&
          m.toolCallId === "seq_2" &&
          m.isError === true &&
          m.content.some((p) => p.type === "text" && p.text.includes("user sent a new message")),
      ),
    );
    assert.ok(step3Req?.messages.some((m) => m.role === "user" && m.text === "SKIP_REMAINING_TOOLS"));

    // Verify `item/delta` forwarded `tool.phase` notifications (`guardian_reviewing` then `null`).
    const phaseDeltas = h.rpc.notifications
      .filter((n) => n.name === "item/delta")
      .map((n) => (n.payload as { delta: { type: string; phase?: unknown } }).delta)
      .filter((d) => d.type === "tool.phase")
      .map((d) => d.phase);
    assert.deepEqual(phaseDeltas, ["guardian_reviewing", null]);
  } finally {
    await h.cleanup();
  }
});

test("drainSteerIntoTurn binds hook verdicts to message versions: newly added, edited, and deleted steers during hook await cannot bypass hooks or use stale verdicts", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    let releaseTool1!: () => void;
    const tool1Started = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "gate_tool",
        description: "Gate tool pausing turn before steer drain",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute() {
          r();
          await new Promise<void>((done) => {
            releaseTool1 = done;
          });
          return { content: [{ type: "text", text: "gate ok" }], isError: false };
        },
      });
    });

    const hookCalls: string[] = [];
    let releaseFirstHook!: () => void;
    let firstHookEntered!: () => void;
    const waitFirstHook = new Promise<void>((r) => {
      firstHookEntered = r;
    });

    h.ctx.sessions.addBeforeUserMessageHook(async ({ text }) => {
      hookCalls.push(text);
      if (text === "STEER_A_V1") {
        firstHookEntered();
        await new Promise<void>((resolve) => {
          releaseFirstHook = resolve;
        });
        return { block: false, additionalContext: "STALE_CTX_A_V1" };
      }
      if (text === "STEER_A_V2") {
        return { block: false, additionalContext: "FRESH_CTX_A_V2" };
      }
      if (text === "STEER_B_BLOCKED") {
        return { block: true, reason: "blocked by policy" };
      }
      if (text === "STEER_C_DELETE_ME") {
        return { block: false, additionalContext: "SHOULD_NOT_APPEAR" };
      }
      return { block: false };
    });

    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_gate", name: "gate_tool", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "done after steers" }] }),
    );

    const turnDone = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "start turn" });
    await tool1Started;

    // Enqueue steer A and steer C before releasing tool so both enter Pass 1 snapshot.
    const steerA = h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "STEER_A_V1" });
    const steerC = h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "STEER_C_DELETE_ME" });
    releaseTool1();

    // Pause right inside UserPromptSubmit hook for STEER_A_V1:
    // 1. Edit steer A -> STEER_A_V2 (old verdict STALE_CTX_A_V1 must NOT apply!)
    // 2. Delete steer C (must NOT be sent!)
    // 3. Enqueue steer B (must NOT bypass hook; must be evaluated & blocked!)
    await waitFirstHook;
    h.ctx.sessions.updateQueue(session.id, steerA.id, { text: "STEER_A_V2" });
    h.ctx.sessions.removeQueue(session.id, steerC.id);
    h.ctx.sessions.enqueueTurn(session.id, { mode: "steer", text: "STEER_B_BLOCKED" });
    releaseFirstHook();

    const completed = await turnDone;
    assert.equal(completed.status, "completed");
    assert.deepEqual(
      h.ctx.sessions.listQueue(session.id).map((m) => [m.text, m.paused, m.blockedReason]),
      [["STEER_B_BLOCKED", true, "blocked by policy"]],
    );

    // Hook MUST have evaluated STEER_A_V1, then STEER_A_V2 and STEER_B_BLOCKED (never skipped B!).
    assert.ok(hookCalls.includes("STEER_A_V1"));
    assert.ok(hookCalls.includes("STEER_A_V2"));
    assert.ok(hookCalls.includes("STEER_B_BLOCKED"));

    // Verify what actually reached the model on Step 2:
    const step2Req = h.models.seenRequests[1];
    assert.ok(step2Req !== undefined, "step 2 model request must exist");
    const step2Texts = step2Req.messages.map((m) => (m.role === "user" ? m.text : ""));
    assert.ok(
      step2Texts.some((t) => t.includes("STEER_A_V2")),
      "edited steer v2 must reach model",
    );
    assert.ok(
      step2Texts.some((t) => t.includes("FRESH_CTX_A_V2")),
      "v2 hook context must reach model",
    );
    assert.equal(
      step2Texts.some((t) => t.includes("STEER_A_V1") || t.includes("STALE_CTX_A_V1")),
      false,
      "old steer text and stale v1 hook context must never reach model",
    );
    assert.equal(
      step2Texts.some((t) => t.includes("STEER_B_BLOCKED")),
      false,
      "newly enqueued steer blocked by hook must never bypass hook",
    );
    assert.equal(
      step2Texts.some((t) => t.includes("STEER_C_DELETE_ME") || t.includes("SHOULD_NOT_APPEAR")),
      false,
      "deleted steer must never reach model",
    );
  } finally {
    await h.cleanup();
  }
});

test("startQueuedTurn checks live queue item and version at commit point: deleting cancels start and editing re-runs hooks", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    // --- Part 1: Deleting a queued item while its UserPromptSubmit hook awaits must prevent sending old text ---
    let releaseSlow1!: () => void;
    const slow1Started = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "slow_turn_gate",
        description: "Pauses turn 1 so a queue item can be attached",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute() {
          r();
          await new Promise<void>((done) => {
            releaseSlow1 = done;
          });
          return { content: [{ type: "text", text: "ok" }], isError: false };
        },
      });
    });

    let deleteHookEntered!: () => void;
    const waitDeleteHook = new Promise<void>((r) => {
      deleteHookEntered = r;
    });
    let releaseDeleteHook!: () => void;

    let editHookEntered!: () => void;
    const waitEditHook = new Promise<void>((r) => {
      editHookEntered = r;
    });
    let releaseEditHook!: () => void;
    let editHookSawAbort = false;
    const seenHookTexts: string[] = [];

    h.ctx.sessions.addBeforeUserMessageHook(async ({ text, signal }) => {
      seenHookTexts.push(text);
      if (text === "QUEUED_DELETE_ME") {
        deleteHookEntered();
        // Deliberately ignore AbortSignal to verify commit-point guard even for non-cooperative hooks!
        await new Promise<void>((resolve) => {
          releaseDeleteHook = resolve;
        });
        return { block: false };
      }
      if (text === "QUEUED_EDIT_V1") {
        editHookEntered();
        await new Promise<void>((resolve) => {
          releaseEditHook = resolve;
          signal?.addEventListener(
            "abort",
            () => {
              editHookSawAbort = true;
              resolve();
            },
            { once: true },
          );
        });
        return { block: false, additionalContext: "STALE_QUEUED_V1_CTX" };
      }
      if (text === "QUEUED_EDIT_V2") {
        return { block: false, additionalContext: "FRESH_QUEUED_V2_CTX" };
      }
      return { block: false };
    });

    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_q1", name: "slow_turn_gate", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 1 done" }] }),
      // Turn for Part 2 (edited queued turn):
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_q2", name: "slow_turn_gate", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 2 done" }] }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 3 from edited queue" }] }),
    );

    const turn1Done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "turn 1" });
    await slow1Started;
    const qDelete = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "QUEUED_DELETE_ME" });
    releaseSlow1();
    await turn1Done;

    // Wait until startQueuedTurn enters hook for QUEUED_DELETE_ME, then delete it!
    await waitDeleteHook;
    h.ctx.sessions.removeQueue(session.id, qDelete.id);
    assert.equal(
      h.ctx.sessions.isRunning(session.id),
      false,
      "removing the pending queued item must immediately clear starting state",
    );
    releaseDeleteHook();
    await new Promise((r) => setTimeout(r, 40));

    const userTextsAfterDelete = h.ctx.sessions
      .getEvents(session.id)
      .filter((e) => e.type === "user.message")
      .map((e) => e.body.text);
    assert.equal(
      userTextsAfterDelete.includes("QUEUED_DELETE_ME"),
      false,
      "deleted queued message must never be sent after hook resolves",
    );

    // --- Part 2: Editing a queued item while its UserPromptSubmit hook awaits must re-evaluate hook on v2 ---
    // Register a second gate tool for Turn 2 so we can deterministically attach QUEUED_EDIT_V1.
    let releaseSlow2!: () => void;
    const slow2Started = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "slow_turn_gate_2",
        description: "Pauses turn 2 so an editable queue item can be attached",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute() {
          r();
          await new Promise<void>((done) => {
            releaseSlow2 = done;
          });
          return { content: [{ type: "text", text: "ok2" }], isError: false };
        },
      });
    });

    // Replace the remaining queue items cleanly for Turn 2 + auto-started Turn 3.
    h.models.queue.length = 0;
    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_q2", name: "slow_turn_gate_2", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 2 done" }] }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 3 from edited queue" }] }),
    );

    const turn2And3Done = h.waitTurnCompleted(2);
    h.ctx.sessions.startTurn(session.id, { text: "turn 2" });
    await slow2Started;
    const qEdit = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "QUEUED_EDIT_V1" });
    releaseSlow2();

    // Wait until startQueuedTurn awaits hook for QUEUED_EDIT_V1, then edit it to QUEUED_EDIT_V2!
    await waitEditHook;
    h.ctx.sessions.updateQueue(session.id, qEdit.id, { text: "QUEUED_EDIT_V2" });
    releaseEditHook();

    const turn3 = await turn2And3Done;
    assert.equal(turn3.status, "completed");
    assert.equal(editHookSawAbort, true, "editing pending queued item should cancel stale hook attempt");
    assert.equal(h.ctx.sessions.listQueue(session.id).length, 0);
    assert.ok(seenHookTexts.includes("QUEUED_EDIT_V1"));
    assert.ok(seenHookTexts.includes("QUEUED_EDIT_V2"));

    const lastReq = h.models.seenRequests.at(-1);
    assert.ok(lastReq !== undefined);
    const lastReqTexts = lastReq.messages.map((m) => (m.role === "user" ? m.text : ""));
    assert.ok(
      lastReqTexts.some((t) => t.includes("QUEUED_EDIT_V2")),
      "edited v2 queued text must start",
    );
    assert.ok(
      lastReqTexts.some((t) => t.includes("FRESH_QUEUED_V2_CTX")),
      "v2 hook context must be injected",
    );
    assert.equal(
      lastReqTexts.some((t) => t.includes("QUEUED_EDIT_V1") || t.includes("STALE_QUEUED_V1_CTX")),
      false,
      "stale v1 queued text and hook context must never be sent",
    );
  } finally {
    await h.cleanup();
  }
});

test("startQueuedTurn blocks edited v2 even when v1 hook ignores AbortSignal and returned allow", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    let releaseGate!: () => void;
    const gateStarted = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "block_edit_gate",
        description: "Pauses turn so queued message can be attached",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute() {
          r();
          await new Promise<void>((done) => {
            releaseGate = done;
          });
          return { content: [{ type: "text", text: "ok" }], isError: false };
        },
      });
    });

    let hookEntered!: () => void;
    const waitHook = new Promise<void>((r) => {
      hookEntered = r;
    });
    let releaseHook!: () => void;
    const seen: string[] = [];

    h.ctx.sessions.addBeforeUserMessageHook(async ({ text }) => {
      seen.push(text);
      if (text === "ALLOW_V1") {
        hookEntered();
        // Deliberately ignore AbortSignal and return allow!
        await new Promise<void>((resolve) => {
          releaseHook = resolve;
        });
        return { block: false };
      }
      if (text === "BLOCK_V2") {
        return { block: true, reason: "v2 blocked" };
      }
      return { block: false };
    });

    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_be", name: "block_edit_gate", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 1 done" }] }),
    );

    const turn1Done = h.waitTurnCompleted(1);
    h.ctx.sessions.startTurn(session.id, { text: "turn 1" });
    await gateStarted;
    const q = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "ALLOW_V1" });
    releaseGate();
    await turn1Done;

    await waitHook;
    h.ctx.sessions.updateQueue(session.id, q.id, { text: "BLOCK_V2" });
    releaseHook();
    await new Promise((r) => setTimeout(r, 50));

    assert.deepEqual(seen, ["ALLOW_V1", "BLOCK_V2"]);
    assert.deepEqual(
      h.ctx.sessions.listQueue(session.id).map((m) => [m.id, m.text, m.paused, m.blockedReason]),
      [[q.id, "BLOCK_V2", true, "v2 blocked"]],
    );
    assert.equal(h.models.seenRequests.length, 2, "neither ALLOW_V1 nor BLOCK_V2 may start a model request");
  } finally {
    await h.cleanup();
  }
});

test("cancelling or blocking the head queued message while awaiting hooks automatically advances to the next queued item", async () => {
  const h = await mountLoopHarness();
  try {
    const session = h.ctx.sessions.create({ projectId: null, modelId: h.models.modelId, reasoning: "off" });

    let releaseGate1!: () => void;
    const gate1Started = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "queue_advance_gate_1",
        description: "Pauses turn 1 to enqueue two messages",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute() {
          r();
          await new Promise<void>((done) => {
            releaseGate1 = done;
          });
          return { content: [{ type: "text", text: "ok1" }], isError: false };
        },
      });
    });

    let firstHookEntered!: () => void;
    const waitFirstHook = new Promise<void>((r) => {
      firstHookEntered = r;
    });
    let firstHookAborted = false;
    const seenHooks: string[] = [];

    h.ctx.sessions.addBeforeUserMessageHook(async ({ text, signal }) => {
      seenHooks.push(text);
      if (text === "FIRST_CANCEL_ME") {
        firstHookEntered();
        await new Promise<void>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              firstHookAborted = true;
              resolve();
            },
            { once: true },
          );
        });
        return { block: false };
      }
      if (text === "SECOND_MUST_SEND") {
        return { block: false, additionalContext: "SECOND_CTX" };
      }
      if (text === "THIRD_BLOCKED_BY_HOOK") {
        return { block: true, reason: "policy blocked third" };
      }
      if (text === "FOURTH_AFTER_BLOCK") {
        return { block: false, additionalContext: "FOURTH_CTX" };
      }
      return { block: false };
    });

    // Part 1: Enqueue [FIRST_CANCEL_ME, SECOND_MUST_SEND]; cancel FIRST mid-hook -> SECOND must auto-start!
    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_adv1", name: "queue_advance_gate_1", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 1 done" }] }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 2 replied to second" }] }),
    );

    const twoTurnsDone = h.waitTurnCompleted(2);
    h.ctx.sessions.startTurn(session.id, { text: "turn 1" });
    await gate1Started;
    const q1 = h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "FIRST_CANCEL_ME" });
    h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "SECOND_MUST_SEND" });
    releaseGate1();

    await waitFirstHook;
    h.ctx.sessions.removeQueue(session.id, q1.id);

    const turn2 = await twoTurnsDone;
    assert.equal(turn2.status, "completed");
    assert.equal(firstHookAborted, true, "cancelling head queued item must abort its hook signal");
    assert.equal(h.ctx.sessions.listQueue(session.id).length, 0, "remaining queued item must be drained");

    const userTextsAfterPart1 = h.ctx.sessions
      .getEvents(session.id)
      .filter((e) => e.type === "user.message")
      .map((e) => e.body.text);
    assert.equal(userTextsAfterPart1.includes("FIRST_CANCEL_ME"), false);
    assert.equal(userTextsAfterPart1.includes("SECOND_MUST_SEND"), true);

    // Part 2: Enqueue [THIRD_BLOCKED_BY_HOOK, FOURTH_AFTER_BLOCK]; hook blocks THIRD -> FOURTH must auto-start!
    let releaseGate2!: () => void;
    const gate2Started = new Promise<void>((r) => {
      h.ctx.tools.register({
        name: "queue_advance_gate_2",
        description: "Pauses turn 3 to enqueue blocked + next message",
        parameters: { type: "object", properties: {} },
        category: "execute",
        concurrency: "exclusive",
        async execute() {
          r();
          await new Promise<void>((done) => {
            releaseGate2 = done;
          });
          return { content: [{ type: "text", text: "ok2" }], isError: false };
        },
      });
    });

    h.models.queue.push(
      respondWith({
        outcome: "completed",
        blocks: [{ type: "toolCall", id: "tc_adv2", name: "queue_advance_gate_2", arguments: {} }],
      }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 3 done" }] }),
      respondWith({ outcome: "completed", blocks: [{ type: "text", text: "turn 4 replied to fourth" }] }),
    );

    const nextTwoTurnsDone = h.waitTurnCompleted(2);
    h.ctx.sessions.startTurn(session.id, { text: "turn 3" });
    await gate2Started;
    h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "THIRD_BLOCKED_BY_HOOK" });
    h.ctx.sessions.enqueueTurn(session.id, { mode: "queue", text: "FOURTH_AFTER_BLOCK" });
    releaseGate2();

    const turn4 = await nextTwoTurnsDone;
    assert.equal(turn4.status, "completed");
    assert.deepEqual(
      h.ctx.sessions.listQueue(session.id).map((m) => [m.text, m.paused, m.blockedReason]),
      [["THIRD_BLOCKED_BY_HOOK", true, "policy blocked third"]],
    );
    assert.ok(seenHooks.includes("THIRD_BLOCKED_BY_HOOK"));
    assert.ok(seenHooks.includes("FOURTH_AFTER_BLOCK"));

    const userTextsAfterPart2 = h.ctx.sessions
      .getEvents(session.id)
      .filter((e) => e.type === "user.message")
      .map((e) => e.body.text);
    assert.equal(userTextsAfterPart2.includes("THIRD_BLOCKED_BY_HOOK"), false);
    assert.equal(userTextsAfterPart2.includes("FOURTH_AFTER_BLOCK"), true);
  } finally {
    await h.cleanup();
  }
});
