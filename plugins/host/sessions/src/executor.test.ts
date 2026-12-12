// Tests for the `TurnExecutor` extension point in `@sokami/host-sessions`:
// - registerTurnExecutor / duplicate guard / HMR dispose unregister
// - session/setExecutor (validation, running-turn guard, round-trip persistence in sessions_summary)
// - streaming executorMessage + executorActivity + live subscribe() overlay + executor.input audit
// - interruptTurn aborting active external turn cleanly
// - recoverTurns closing dangling executor.message_started and executor.activity_started (`status: "unknown"`)
// - transcript() portable intact text extraction (no reasoning/tool outputs/superseded turns)
// - historyProjection() folding executor.message back to attributed assistant messages for native handoff
// - retryTurn rejecting external turns with `turn.retry_unsupported` and editTurn with `turn.not_editable`
// - delete() invoking `executor.forget(sessionId)`

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { type ModelId, newId, type SessionId } from "@sokami/contracts";
import * as storagePlugin from "@sokami/host-storage";
import { extractPortableTranscript, historyProjection } from "./build-request.ts";
import type { TurnExecutor } from "./executor.ts";
import { exportSessionToMarkdown } from "./export-markdown.ts";
import { foldContent } from "./fold-events.ts";
import { initial } from "./migrations/0001-initial.ts";
import { sessionProtocol } from "./migrations/0002-session-protocol.ts";
import { queuedMessages } from "./migrations/0003-queued-messages.ts";
import { draftAttachments } from "./migrations/0004-draft-attachments.ts";
import { stage3SessionMeta } from "./migrations/0005-stage3-session-meta.ts";
import { queuePaused } from "./migrations/0006-queue-paused.ts";
import { sessionExecutor } from "./migrations/0007-session-executor.ts";
import { worktreeOwnership } from "./migrations/0008-worktree-ownership.ts";
import { draftRevision } from "./migrations/0009-draft-revision.ts";
import { draftQuotes } from "./migrations/0010-draft-quotes.ts";
import { recoveryIndex } from "./migrations/0011-recovery-index.ts";
import { historyPages } from "./migrations/0012-history-pages.ts";
import { queueBlocked } from "./migrations/0013-queue-blocked.ts";
import { sendReceipts } from "./migrations/0014-send-receipts.ts";
import { historyTimeline } from "./migrations/0015-history-timeline.ts";
import { eventOutline } from "./migrations/0016-event-outline.ts";
import { executionStop } from "./migrations/0017-execution-stop.ts";
import { type SessionExecutorRef, TurnErrorCode } from "./protocol.ts";
import { recoverTurns } from "./recover-turns.ts";
import { createTurnRunner } from "./run-turn.ts";
import { SessionService } from "./service.ts";
import { createSessionStore } from "./store.ts";
import { readSummary } from "./summary.ts";
import { MODEL_ID, PROVIDER_ID } from "./testing.ts";

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths() {
    return {
      data: this.data,
      credentials: join(this.data, "..", "credentials"),
      logs: join(this.data, "..", "logs"),
      plugins: join(this.data, "..", "plugins"),
    };
  }
}

async function createTestSessions(t: test.TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "sokami-exec-test-"));
  const dataDir = join(dir, "data");
  const ctx = new Context();
  new FakePlatform(ctx, dataDir);
  await ctx.plugin(storagePlugin);
  ctx.storage.migrate("sessions", [
    initial,
    sessionProtocol,
    queuedMessages,
    draftAttachments,
    stage3SessionMeta,
    queuePaused,
    sessionExecutor,
    worktreeOwnership,
    draftRevision,
    draftQuotes,
    recoveryIndex,
    historyPages,
    queueBlocked,
    sendReceipts,
    historyTimeline,
    eventOutline,
    executionStop,
  ]);
  const store = createSessionStore(ctx.storage);
  const topicNotes: Array<{ method: string; params: unknown }> = [];
  const broadcastNotes: Array<{ method: string; params: unknown }> = [];
  const rpc = {
    notify: (method: string, params: unknown) => {
      broadcastNotes.push({ method, params });
    },
    notifyTopic: (_topic: string, method: string, params: unknown) => {
      topicNotes.push({ method, params });
    },
    subscribe: () => {},
    unsubscribe: () => {},
    clearTopic: () => {},
  };
  const fakeModel = {
    id: MODEL_ID as ModelId,
    providerId: PROVIDER_ID,
    modelId: "gpt-test",
    name: "GPT Test",
    protocol: "openai-completions" as const,
    protocols: null,
    baseUrl: null,
    fullUrl: false,
    contextWindow: 128_000,
    maxOutputTokens: 4096,
    reasoningLevels: [],
    reasoningOffParam: null,
    input: ["text" as const],
    compat: null,
    authMode: null,
    cacheRetention: null,
    revision: "1",
    createdAt: 1,
    updatedAt: 1,
  };
  const models = {
    getModel: (id: ModelId) => (id === MODEL_ID ? fakeModel : undefined),
    getProvider: () => undefined,
    resolveProtocols: () => ({
      supported: ["openai-completions" as const],
      defaultProtocol: "openai-completions" as const,
    }),
    resolveEffectiveBaseUrl: () => "https://example.com",
    stream: async function* () {
      yield* [];
    },
  };
  let nowVal = 1_700_000_000_000;
  const now = () => {
    nowVal += 10;
    return nowVal;
  };
  const runner = createTurnRunner({
    store,
    models: models as never,
    rpc: rpc as never,
    project: () => null,
    summaryOf: (s) => readSummary(s, () => undefined),
    now,
    os: () => "Windows",
    info: () => {},
    error: () => {},
    onCompleted: () => {},
  });
  const finishing: string[] = [];
  const completed: string[] = [];
  const service = new SessionService(ctx, {
    store,
    runner,
    titles: {
      consider: () => {},
      abort: () => {},
      close: () => {},
      shutdown: async () => {},
    } as never,
    rpc: rpc as never,
    models: models as never,
    project: () => undefined,
    dataDir: () => dataDir,
    onTurnFinishing: ({ status }) => {
      finishing.push(status);
    },
    onTurnCompleted: ({ status }) => {
      completed.push(status);
    },
    now,
  });

  t.after(async () => {
    await service.shutdown();
    await runner.shutdown();
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  return { ctx, store, service, topicNotes, broadcastNotes, finishing, completed, now };
}

test("TurnExecutor: end-to-end streaming, live subscribe overlay, transcript, folding, retry guard, interrupt, forget & HMR unregister", async (t) => {
  const env = await createTestSessions(t);
  const forgotten: SessionId[] = [];
  const validated: SessionExecutorRef[] = [];
  let releaseSecondTurn: (() => void) | undefined;

  const executor: TurnExecutor = {
    kind: "ext.acp",
    validate(ref) {
      validated.push(ref);
      if (ref.id === "agt_bad") {
        throw new Error("unknown agent");
      }
    },
    async runTurn(runCtx) {
      const prior = runCtx.priorTranscript();
      runCtx.recordInput({
        prompt: runCtx.input.text,
        handoffUsed: prior.length > 0,
        handoffMessageCount: prior.length,
        nativeThreadId: "thr_1",
      });
      if (runCtx.input.text === "wait") {
        const msg = runCtx.startMessage();
        msg.appendText("partial ");
        const act = runCtx.startActivity({ activityId: "call_w", kind: "shell", title: "Sleeping" });
        act.update({ appendOutput: "tick\n" });
        await new Promise<void>((resolve) => {
          releaseSecondTurn = resolve;
          runCtx.signal.addEventListener("abort", () => resolve(), { once: true });
        });
        if (runCtx.signal.aborted) {
          act.complete({ status: "interrupted" });
          msg.complete({ outcome: "interrupted" });
          return { status: "interrupted" };
        }
      }
      const act = runCtx.startActivity({
        activityId: "call_1",
        kind: "edit",
        title: "Edit foo.ts",
        detail: "Update greet()",
      });
      act.update({ appendOutput: "patched line 1\n" });
      act.complete({
        status: "completed",
        diffs: [{ path: "foo.ts", oldText: "old", newText: "new" }],
      });
      const msg = runCtx.startMessage(
        prior.length > 0 ? { handoffSummary: `已交接 ${prior.length} 条消息` } : undefined,
      );
      msg.appendThinking("Checking foo.ts...");
      msg.appendText("Hello ");
      msg.appendText("from ACP!");
      msg.complete({
        outcome: "completed",
        usage: { inputTokens: 120, outputTokens: 30, cachedTokens: 40 },
      });
      return { status: "completed" };
    },
    forget(sessionId) {
      forgotten.push(sessionId);
    },
  };

  const unregister = env.service.registerTurnExecutor(executor);
  assert.throws(() => env.service.registerTurnExecutor(executor), /already registered/);

  const session = env.service.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });
  const ref: SessionExecutorRef = { kind: "ext.acp", id: "agt_codex", name: "Codex" };
  await assert.rejects(() => env.service.setExecutor(session.id, { kind: "ext.acp", id: "agt_bad" }), /unknown agent/);
  await assert.rejects(
    () => env.service.setExecutor(session.id, { kind: "ext.missing", id: "x" }),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.executorUnavailable,
  );

  const updated = await env.service.setExecutor(session.id, ref);
  assert.deepEqual(updated.executor, ref);
  assert.equal(validated.length, 2);

  // Run first external turn.
  const turn1 = env.service.startTurn(session.id, { text: "Fix greet()" });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(env.service.isRunning(session.id), false);
  assert.deepEqual(env.finishing, ["completed"]);
  assert.deepEqual(env.completed, ["completed"]);

  const content = env.service.subscribe("conn_1" as never, session.id);
  assert.equal(content.turns.length, 1);
  const firstTurn = content.turns[0];
  assert.ok(firstTurn !== undefined);
  assert.deepEqual(firstTurn.turn.executor, ref);
  assert.equal(firstTurn.turn.status, "completed");
  assert.equal(firstTurn.items.length, 3);
  assert.equal(firstTurn.items[1]?.type, "executorActivity");
  assert.equal(firstTurn.items[2]?.type, "executorMessage");
  if (firstTurn.items[2]?.type === "executorMessage") {
    assert.equal(firstTurn.items[2].text, "Hello from ACP!");
    assert.equal(firstTurn.items[2].thinking, "Checking foo.ts...");
    assert.deepEqual(firstTurn.items[2].usage, { inputTokens: 120, outputTokens: 30, cachedTokens: 40 });
  }

  // executor.input was persisted ("模型能看到的，一定有记录").
  const events = env.service.getEvents(session.id);
  const inputEvt = events.find((e) => e.type === "executor.input");
  assert.ok(inputEvt !== undefined && inputEvt.type === "executor.input");
  assert.equal(inputEvt.body.prompt, "Fix greet()");
  assert.equal(inputEvt.body.nativeThreadId, "thr_1");

  // Retry, edit, and native startSystemTurn are rejected cleanly while external executor is active.
  assert.throws(
    () => env.service.retryTurn(session.id, turn1),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.retryUnsupported,
  );
  assert.throws(
    () => env.service.editTurn(session.id, turn1, { text: "edited" }),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.notEditable,
  );
  assert.throws(
    () => env.service.startSystemTurn(session.id, [{ source: "subagent", text: "wakeup" }]),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.executorUnavailable,
  );
  await assert.rejects(
    () =>
      env.service.createAsync({
        projectId: null,
        modelId: MODEL_ID,
        reasoning: "off",
        executor: { kind: "ext.acp", id: "agt_bad" },
      }),
    /unknown agent/,
  );

  // Portable transcript excludes thinking & tool activities.
  const transcript = env.service.transcript(session.id);
  assert.equal(transcript.length, 2);
  assert.equal(transcript[0]?.role, "user");
  assert.equal(transcript[0]?.text, "Fix greet()");
  assert.equal(transcript[1]?.role, "assistant");
  assert.equal(transcript[1]?.text, "Hello from ACP!");
  assert.deepEqual(transcript[1]?.executor, ref);

  // Folding back to native Sokami ModelMessage preserves attributed assistant reply.
  const projected = historyProjection(events);
  assert.equal(projected.messages.length, 2);
  const assistantMsg = projected.messages[1];
  assert.ok(assistantMsg !== undefined && assistantMsg.role === "assistant");
  assert.equal(assistantMsg.output.blocks[0]?.type, "text");
  if (assistantMsg.output.blocks[0]?.type === "text") {
    assert.ok(assistantMsg.output.blocks[0].text.includes("via Codex"));
    assert.ok(assistantMsg.output.blocks[0].text.includes("Hello from ACP!"));
  }

  // Markdown export includes external executor reply & activity.
  const exported = exportSessionToMarkdown(updated, events, { includeThinking: true, includeToolOutputs: true });
  assert.ok(exported.markdown.includes("Codex"));
  assert.ok(exported.markdown.includes("Hello from ACP!"));
  assert.ok(exported.markdown.includes("Edit foo.ts"));

  // Start second turn, verify live subscribe() overlay, cannot switch executor mid-turn, then interrupt!
  const turn2 = env.service.startTurn(session.id, { text: "wait" });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(env.service.isRunning(session.id), true);
  await assert.rejects(
    () => env.service.setExecutor(session.id, null),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.alreadyRunning,
  );
  const liveContent = env.service.subscribe("conn_2" as never, session.id);
  const liveTurn = liveContent.turns.at(-1);
  assert.ok(liveTurn !== undefined);
  const liveMsg = liveTurn.items.find((i) => i.type === "executorMessage");
  assert.ok(liveMsg?.type === "executorMessage" && liveMsg.text === "partial ");

  await env.service.interruptTurn(session.id, turn2);
  releaseSecondTurn?.();
  assert.equal(env.service.isRunning(session.id), false);
  assert.equal(env.service.getSummary(session.id)?.lastTurn?.status, "interrupted");
  assert.equal(env.service.getSummary(session.id)?.lastTurn?.interruptReason, "user");

  // Delete invokes executor.forget(sessionId).
  await env.service.delete(session.id);
  assert.deepEqual(forgotten, [session.id]);

  // Unregistering (simulating HMR unload) removes executor cleanly.
  const session2 = env.service.create({ projectId: null, modelId: MODEL_ID, reasoning: "off", executor: ref });
  unregister();
  assert.deepEqual(env.service.listTurnExecutors(), []);
  assert.throws(
    () => env.service.startTurn(session2.id, { text: "after unload" }),
    (err: unknown) => (err as { code?: string })?.code === TurnErrorCode.executorUnavailable,
  );
});

test("recoverTurns: closes dangling executor.message_started and executor.activity_started with status unknown", async (t) => {
  const env = await createTestSessions(t);
  const session = env.service.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });
  const ref: SessionExecutorRef = { kind: "ext.acp", id: "agt_1", name: "Claude Agent" };
  const turnId = newId("trn");
  const msgItemId = newId("itm");
  const actItemId = newId("itm");
  env.store.write(session.id, env.now(), (append) => {
    append({ type: "session.executor_changed", turnId: null, body: { executor: ref } });
    append({ type: "turn.started", turnId, body: { executor: ref } });
    append({ type: "user.message", turnId, body: { itemId: newId("itm"), text: "Crash mid-turn" } });
    append({ type: "executor.message_started", turnId, body: { itemId: msgItemId, executor: ref } });
    append({
      type: "executor.activity_started",
      turnId,
      body: { itemId: actItemId, activityId: "act_99", executor: ref, kind: "shell", title: "npm run build" },
    });
  });

  const count = recoverTurns(env.store, env.now);
  assert.equal(count, 1);

  const folded = foldContent(session.id, env.store.events(session.id));
  const recoveredTurn = folded.turns[0];
  assert.ok(recoveredTurn !== undefined);
  assert.equal(recoveredTurn.turn.status, "interrupted");
  assert.equal(recoveredTurn.turn.interruptReason, "host_restarted");
  const act = recoveredTurn.items.find((i) => i.type === "executorActivity");
  assert.ok(act?.type === "executorActivity");
  assert.equal(act.status, "unknown");
  const msg = recoveredTurn.items.find((i) => i.type === "executorMessage");
  assert.ok(msg?.type === "executorMessage");
  assert.equal(msg.outcome, "interrupted");

  // Empty interrupted message is omitted from portable transcript.
  const transcript = extractPortableTranscript(env.store.events(session.id));
  assert.equal(transcript.length, 1);
  assert.equal(transcript[0]?.role, "user");
});
test("external completion remains owned after a failed commit and retries only the original end event", async (t) => {
  const env = await createTestSessions(t);
  let runs = 0;
  env.service.registerTurnExecutor({
    kind: "ext.failure",
    runTurn: async () => {
      runs++;
      return { status: "completed" };
    },
  });
  const session = env.service.create({
    projectId: null,
    modelId: MODEL_ID,
    reasoning: "off",
    executor: { kind: "ext.failure", id: "test" },
  });
  env.ctx.storage
    .prepare(
      "CREATE TRIGGER block_completion BEFORE INSERT ON sessions_event WHEN NEW.type='turn.completed' BEGIN SELECT RAISE(ABORT,'test write failure'); END",
    )
    .run();
  const turnId = env.service.startTurn(session.id, { text: "run once" });
  await new Promise((r) => setImmediate(r));
  assert.equal(env.service.isRunning(session.id), true);
  assert.equal(env.store.requireSummary(session.id).lastTurn?.status, "running");
  assert.throws(() => env.service.startTurn(session.id, { text: "must not replace the execution" }));
  const stop = await env.service.stopExecutions({ scope: "session", sessionId: session.id, includeDescendants: false });
  assert.equal(stop.results[0]?.state, "failed");
  assert.equal(env.service.isRunning(session.id), true);
  assert.equal(env.completed.length, 0);
  env.ctx.storage.prepare("DROP TRIGGER block_completion").run();
  await env.service.interruptTurn(session.id, turnId);
  assert.equal(env.service.isRunning(session.id), false);
  assert.equal(runs, 1);
  assert.deepEqual(env.finishing, ["completed"]);
  assert.deepEqual(env.completed, ["completed"]);
  assert.equal(env.store.events(session.id).filter((e) => e.type === "turn.completed").length, 1);
  assert.equal(env.topicNotes.filter((e) => e.method === "turn/completed").length, 1);
});
