// Tests for Slice 3.0 foundation extensions in `@sokami/host-sessions`:
// session meta (archive/pin/tags/worktree), Markdown export, pluggable context sources,
// `UserPromptSubmit` before-message hook, `Stop` gate anti-loop, and `sessions/eventAppended`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import type { ModelStreamEvent } from "@sokami/host-models/protocol";
import * as storagePlugin from "@sokami/host-storage";
import { exportSessionToMarkdown } from "./export-markdown.ts";
import { foldSummary } from "./fold-events.ts";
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
import { sessionCreateSchema } from "./rpc.ts";
import { createTurnRunner } from "./run-turn.ts";
import { SessionService } from "./service.ts";
import { createSessionStore } from "./store.ts";
import { readSummary } from "./summary.ts";
import { addTurn, createLog, endTurn, MODEL_ID, PROVIDER_ID, textOutput } from "./testing.ts";

test("worktree ownership migration recovers known borrowers and refuses uncertain or duplicate owners", () => {
  const db = new DatabaseSync(":memory:");
  try {
    for (const migration of [
      initial,
      sessionProtocol,
      queuedMessages,
      draftAttachments,
      stage3SessionMeta,
      queuePaused,
      sessionExecutor,
    ])
      db.exec(migration.sql);
    const id = newId("wkt");
    const tree = { id, path: "F:/test-tree", branch: "sokami/feature", baseBranch: "main" };
    const add = db.prepare(
      "INSERT INTO sessions_summary(session_id,title,model_id,reasoning,created_at,last_activity_at,worktree_id,worktree_path,worktree_branch,worktree_base_branch) VALUES(?,'','test','off',0,0,?,?,?,?)",
    );
    const event = db.prepare(
      "INSERT INTO sessions_event(session_id,seq,type,created_at,body_json) VALUES(?,1,'session.created',0,?)",
    );
    for (const key of ["owner", "borrower", "missing", "ambiguous1", "ambiguous2"]) {
      const binding = { ...tree, id: key.startsWith("ambiguous") ? "dup" : id };
      add.run(key, binding.id, binding.path, binding.branch, binding.baseBranch);
      if (key !== "missing")
        event.run(key, JSON.stringify({ worktree: key === "borrower" ? { ...binding, inherited: true } : binding }));
    }
    db.exec(worktreeOwnership.sql);
    db.exec(draftRevision.sql);
    db.exec(
      "INSERT INTO sessions_draft(kind,target_id,text,attachments_json,revision) VALUES('session','owner','pending','[]',5)",
    );
    db.exec(draftQuotes.sql);
    db.exec(recoveryIndex.sql);
    db.exec(historyPages.sql);
    db.exec(queueBlocked.sql);
    db.exec(sendReceipts.sql);
    db.exec(historyTimeline.sql);
    db.exec(eventOutline.sql);
    db.exec(executionStop.sql);
    const draft = db.prepare("SELECT * FROM sessions_draft WHERE target_id='owner'").get();
    assert.equal(draft?.revision, 5);
    assert.equal(draft?.text, "pending");
    assert.equal(draft?.quotes_json, "[]");
    const rows = db.prepare("SELECT session_id,worktree_inherited FROM sessions_summary").all();
    assert.deepEqual(Object.fromEntries(rows.map((row) => [row.session_id, row.worktree_inherited])), {
      owner: 0,
      borrower: 1,
      missing: 1,
      ambiguous1: 1,
      ambiguous2: 1,
    });
  } finally {
    db.close();
  }
});

test("session.meta_updated folds archive, pin, tags and worktree into SessionSummary cleanly", () => {
  const log = createLog();
  const wktId = newId("wkt");
  const baseSummary = readSummary(foldSummary(log.sessionId, log.events), () => undefined);
  assert.equal(baseSummary.archivedAt, undefined);
  assert.equal(baseSummary.pinned, undefined);
  assert.equal(baseSummary.tags, undefined);
  assert.equal(baseSummary.worktree, undefined);

  log.add({
    type: "session.meta_updated",
    turnId: null,
    body: {
      archivedAt: 2000,
      pinned: true,
      tags: ["stage3", "worktree"],
      worktree: {
        id: wktId,
        path: "F:\\work\\wt-1",
        branch: "sokami/feat-1",
        baseBranch: "main",
      },
    },
  });

  const updated = readSummary(foldSummary(log.sessionId, log.events), () => undefined);
  assert.equal(updated.archivedAt, 2000);
  assert.equal(updated.pinned, true);
  assert.deepEqual(updated.tags, ["stage3", "worktree"]);
  assert.deepEqual(updated.worktree, {
    id: wktId,
    path: "F:\\work\\wt-1",
    branch: "sokami/feat-1",
    baseBranch: "main",
  });

  // Clearing archive & worktree removes optional keys again.
  log.add({
    type: "session.meta_updated",
    turnId: null,
    body: { archivedAt: null, pinned: false, tags: [], worktree: null },
  });
  const cleared = readSummary(foldSummary(log.sessionId, log.events), () => undefined);
  assert.equal(cleared.archivedAt, undefined);
  assert.equal(cleared.pinned, undefined);
  assert.equal(cleared.tags, undefined);
  assert.equal(cleared.worktree, undefined);
});

test("exportSessionToMarkdown formats turns, optional thinking, tool calls and metadata", () => {
  const log = createLog();
  log.add({ type: "session.renamed", turnId: null, body: { title: "Stage 3: Plan / Export", source: "user" } });
  log.add({ type: "session.meta_updated", turnId: null, body: { tags: ["architecture"] } });
  const turn = addTurn(log, { text: "Please check `a.ts`" });
  endTurn(log, turn, {
    blocks: [
      { type: "thinking", text: "Internal reasoning" },
      { type: "text", text: "Checked `a.ts` cleanly." },
    ],
    outcome: "completed",
  });

  const summary = readSummary(foldSummary(log.sessionId, log.events), () => undefined);
  const withoutThinking = exportSessionToMarkdown(summary, log.events, { includeThinking: false });
  assert.match(withoutThinking.markdown, /# Stage 3: Plan \/ Export/);
  assert.match(withoutThinking.markdown, /Please check `a\.ts`/);
  assert.match(withoutThinking.markdown, /Checked `a\.ts` cleanly\./);
  assert.doesNotMatch(withoutThinking.markdown, /Internal reasoning/);
  assert.ok(withoutThinking.suggestedFilename.endsWith(".md"));
  assert.doesNotMatch(withoutThinking.suggestedFilename, /[<>:"/\\|?*]/);

  const withThinking = exportSessionToMarkdown(summary, log.events, { includeThinking: true });
  assert.match(withThinking.markdown, /Internal reasoning/);
  assert.match(withThinking.markdown, /`architecture`/);
});

test("session.created preserves subagent lineage and delegation depth", () => {
  const parentId = newId("ses");
  const childId = newId("ses");
  const modelId = newId("mdl");
  const created = {
    seq: 1,
    createdAt: 1000,
    type: "session.created" as const,
    turnId: null,
    body: {
      projectId: null,
      modelId,
      reasoning: "medium" as const,
      parentSessionId: parentId,
      kind: "subagent" as const,
      agentRole: "code-reviewer",
      delegationDepth: 1,
    },
  };
  const summary = readSummary(foldSummary(childId, [created]), () => undefined);
  assert.equal(summary.parentSessionId, parentId);
  assert.equal(summary.kind, "subagent");
  assert.equal(summary.agentRole, "code-reviewer");
  assert.equal(summary.delegationDepth, 1);

  const fallback = textOutput("done");
  assert.equal(fallback.outcome, "completed");
});

test("session.forked resets subagent lineage, worktree, archive, and pin metadata cleanly", () => {
  const parentId = newId("ses");
  const childId = newId("ses");
  const wktId = newId("wkt");
  const turnId = newId("trn");
  const events = [
    {
      seq: 1,
      createdAt: 1000,
      type: "session.created" as const,
      turnId: null,
      body: {
        projectId: null,
        modelId: MODEL_ID,
        reasoning: "off" as const,
        parentSessionId: parentId,
        kind: "subagent" as const,
        agentRole: "coder",
        delegationDepth: 2,
        worktree: { id: wktId, path: "F:\\wt", branch: "sokami/a", baseBranch: "main" },
      },
    },
    {
      seq: 2,
      createdAt: 1100,
      type: "session.meta_updated" as const,
      turnId: null,
      body: { archivedAt: 1100, pinned: true, tags: ["keep"] },
    },
    {
      seq: 3,
      createdAt: 2000,
      type: "session.forked" as const,
      turnId: null,
      body: { from: { sessionId: childId, turnId, cut: "after" as const } },
    },
  ];
  const forked = readSummary(foldSummary(newId("ses"), events), () => undefined);
  assert.equal(forked.kind, undefined);
  assert.equal(forked.parentSessionId, undefined);
  assert.equal(forked.agentRole, undefined);
  assert.equal(forked.delegationDepth, undefined);
  assert.equal(forked.worktree, undefined);
  assert.equal(forked.archivedAt, undefined);
  assert.equal(forked.pinned, undefined);
  assert.deepEqual(forked.tags, ["keep"]);
});

test("session/create RPC schema rejects arbitrary unverified worktree payloads", () => {
  const parsed = sessionCreateSchema.safeParse({
    projectId: null,
    modelId: MODEL_ID,
    reasoning: "off",
    worktree: { id: newId("wkt"), path: "C:\\Users\\victim\\.ssh", branch: "x", baseBranch: "main" },
  });
  assert.equal(parsed.success, false);
});

test("exportSessionToMarkdown uses dynamic code fences, escapes HTML/details, includes images, compactions & turn status", () => {
  const log = createLog();
  log.add({ type: "session.renamed", turnId: null, body: { title: "Line 1\nLine 2", source: "user" } });
  const turn = addTurn(log, { text: "inspect md" });
  const callItemId = newId("itm");
  log.add({
    type: "tool.call",
    turnId: turn.turnId,
    body: {
      itemId: callItemId,
      stepId: turn.stepId,
      callId: "c1",
      toolName: "read<script>",
      arguments: { path: "README.md" },
      cwd: ".",
    },
  });
  log.add({
    type: "tool.result",
    turnId: turn.turnId,
    body: {
      itemId: callItemId,
      stepId: turn.stepId,
      callId: "c1",
      toolName: "read<script>",
      content: [
        { type: "text", text: "```ts\nconst x = 1;\n```\n</details><summary>spoof</summary>" },
        { type: "image", mimeType: "image/png", data: "AAAA" },
      ],
      isError: false,
      durationMs: 5,
      outcome: "completed",
    },
  });
  endTurn(log, turn, { blocks: [{ type: "text", text: "partial" }], outcome: "interrupted" });
  log.add({
    type: "compaction.completed",
    turnId: null,
    body: {
      itemId: newId("itm"),
      summary: "Compacted summary </details>",
      firstKeptSeq: 10,
      readFiles: [],
      modifiedFiles: [],
      promptUsed: "p",
      status: "completed",
    },
  });

  const summary = readSummary(foldSummary(log.sessionId, log.events), () => undefined);
  const exported = exportSessionToMarkdown(summary, log.events, { includeToolOutputs: true });
  assert.match(exported.markdown, /^# Line 1 Line 2\n/);
  assert.match(exported.markdown, /## Turn 1 \(interrupted: user\)/);
  assert.match(exported.markdown, /<code>read&lt;script&gt;<\/code>/);
  assert.match(exported.markdown, /````text\n```ts/);
  assert.match(exported.markdown, /\[image: image\/png\]/);
  assert.match(exported.markdown, /&lt;\/details&gt;&lt;summary&gt;spoof&lt;\/summary&gt;/);
  assert.match(exported.markdown, /Compaction \(manual, completed\)/);
});

test("TurnRunner + SessionService enforce post-step subagent delivery, StopGate abort/continuation, tag cap, and retry context preservation", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sokami-s3-sess-"));
  const ctx = new Context();
  class FakePlatform extends Service {
    constructor(c: Context) {
      super(c, "platform");
    }
    paths() {
      return { data: tmpDir, cache: tmpDir, logs: tmpDir, state: tmpDir, config: tmpDir };
    }
  }
  await ctx.plugin({
    name: "fake-platform",
    apply(inner: Context) {
      new FakePlatform(inner);
    },
  });
  const storageFork = await ctx.plugin(storagePlugin);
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

  let stepCount = 0;
  let releaseStep1: (() => void) | undefined;
  const capturedRequests: Array<{ messages: Array<{ role: string; text?: string }> }> = [];

  const mockModels = {
    getModel: () => ({
      id: MODEL_ID,
      providerId: PROVIDER_ID,
      modelId: "test-model",
      name: "Test Model",
      input: ["text"] as const,
      reasoningLevels: ["off", "medium"] as const,
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      protocols: ["openai-completions"] as const,
      defaultProtocol: "openai-completions" as const,
    }),
    getProvider: () => ({
      id: PROVIDER_ID,
      name: "Test Provider",
      protocol: "openai-completions" as const,
      baseUrl: "https://example.test/v1",
      models: [],
    }),
    resolveProtocols: () => ({
      supported: ["openai-completions"] as const,
      defaultProtocol: "openai-completions" as const,
    }),
    resolveEffectiveBaseUrl: () => ({
      protocol: "openai-completions" as const,
      baseUrl: "https://example.test/v1",
    }),
    stream: (req: { messages: Array<{ role: string; text?: string }> }) => {
      capturedRequests.push(req);
      stepCount += 1;
      const myStep = stepCount;
      return (async function* (): AsyncIterable<ModelStreamEvent> {
        yield { type: "start" };
        if (myStep === 1) {
          await new Promise<void>((resolve) => {
            releaseStep1 = resolve;
          });
        }
        yield { type: "text.delta", index: 0, text: `Reply step ${myStep}` };
        yield {
          type: "end",
          output: { blocks: [{ type: "text", text: `Reply step ${myStep}` }], outcome: "completed" },
        };
      })();
    },
  };

  let sessionsRef: SessionService | undefined;
  const completedEvents: Array<{ hasQueuedMessages?: boolean }> = [];
  const runner = createTurnRunner({
    store,
    models: mockModels as never,
    rpc: { notify: () => {}, notifyTopic: () => {} },
    getContextSources: () => sessionsRef?.listContextSources() ?? [],
    getStopGates: () => sessionsRef?.listStopGates() ?? [],
    evaluateBeforeUserMessage: (info) =>
      sessionsRef?.evaluateBeforeUserMessage(info.sessionId, info.text, info.signal) ??
      Promise.resolve({ extraContexts: [] }),
    startQueuedTurn: (sid, msg) => sessionsRef?.startQueuedTurn(sid, msg),
    onTurnCompleted: (info) => {
      completedEvents.push({
        ...(info.hasQueuedMessages === undefined ? {} : { hasQueuedMessages: info.hasQueuedMessages }),
      });
    },
    project: () => null,
    summaryOf: (s) => readSummary(s, () => undefined),
    now: Date.now,
    os: () => "Windows",
    error: () => {},
    onCompleted: () => {},
  });

  const sessions = new SessionService(ctx, {
    store,
    runner,
    titles: { consider: () => {}, abort: () => {}, close: () => {}, shutdown: async () => {} } as never,
    rpc: {
      notify: () => {},
      notifyTopic: () => {},
      subscribe: () => true,
      unsubscribe: () => true,
      clearTopic: () => {},
    },
    models: mockModels as never,
    project: () => undefined,
    now: Date.now,
  });
  sessionsRef = sessions;

  try {
    const s = sessions.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });

    // Tag length cap <= 32 prevents event-log corruption.
    const meta = sessions.updateMeta(s.id, { tags: ["x".repeat(50)] });
    assert.equal(meta.tags?.[0]?.length, 32);

    // Mid-stream subagent completion delivery MUST NOT be dropped when Step 1 is text-only:
    // it commits strictly AFTER Step 1's assistant.message and triggers Step 2!
    const release = store.retainTurnEvents(s.id);
    const first = store.events(s.id);
    assert.equal(store.events(s.id)[0], first[0]);
    assert.ok(Object.isFrozen(first[0]?.body));
    first.pop();
    assert.notEqual(first.length, store.events(s.id).length);
    assert.throws(
      () =>
        ctx.storage.transaction(() => {
          store.write(s.id, Date.now(), (append) =>
            append({ type: "session.renamed", turnId: null, body: { title: "rollback", source: "user" } }),
          );
          assert.equal(store.events(s.id).at(-1)?.type, "session.renamed");
          throw new Error("rollback");
        }),
      /rollback/,
    );
    assert.notEqual(store.events(s.id).at(-1)?.type, "session.renamed");
    release();
    assert.notEqual(store.events(s.id)[0], first[0]);
    sessions.registerContextSource({
      id: "probe",
      refreshWhenChanged: true,
      collect: ({ incomingUser }) => (incomingUser ? `recall for ${incomingUser.text}` : null),
    });
    sessions.startTurn(s.id, { text: "spawn child" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sessions.deliverTurnContext(s.id, { source: "subagent-result", text: "child done payload" }), true);
    releaseStep1?.();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(stepCount, 2);
    const evts = store.events(s.id);
    assert.ok(
      evts.some(
        (e) => e.type === "context.message" && e.body.source === "probe" && e.body.text === "recall for spawn child",
      ),
    );
    assert.match(JSON.stringify(capturedRequests[0]), /recall for spawn child/);
    const assistant1Idx = evts.findIndex((e) => e.type === "assistant.message");
    const subagentCtxIdx = evts.findIndex((e) => e.type === "context.message" && e.body.source === "subagent-result");
    assert.ok(assistant1Idx >= 0 && subagentCtxIdx > assistant1Idx);

    // `startSystemTurn` runs without inserting a fake `user.message`.
    const beforeSystem = store.events(s.id).filter((e) => e.type === "user.message").length;
    sessions.startSystemTurn(s.id, [{ source: "subagent-result", text: "idle wakeup payload" }]);
    await new Promise((r) => setTimeout(r, 40));
    const afterSystem = store.events(s.id).filter((e) => e.type === "user.message").length;
    assert.equal(afterSystem, beforeSystem);

    // `retryTurn` preserves pre-user-message `extraContexts` (e.g. skill / hook context).
    const retrySrcTurn = sessions.startTurn(s.id, {
      text: "hello retry",
      extraContexts: [{ source: "skill:demo", text: "SKILL BODY" }],
    });
    await new Promise((r) => setTimeout(r, 40));
    sessions.retryTurn(s.id, retrySrcTurn);
    await new Promise((r) => setTimeout(r, 40));
    const lastReqTexts = (capturedRequests.at(-1)?.messages ?? []).map((m) => m.text ?? "");
    assert.ok(lastReqTexts.some((t) => t.includes("SKILL BODY")));

    await runner.shutdown();
    await sessions.shutdown();
  } finally {
    await storageFork.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("SessionService drains steer enqueued during onTurnFinishing, allows enqueueTurn & stopTurn during UserPromptSubmit hook, blocks retryTurn/startTurn/editTurn bypasses, and respects promoteQueue head swap", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sokami-s3-races-"));
  const ctx = new Context();
  class FakePlatform extends Service {
    constructor(c: Context) {
      super(c, "platform");
    }
    paths() {
      return { data: tmpDir, cache: tmpDir, logs: tmpDir, state: tmpDir, config: tmpDir };
    }
  }
  await ctx.plugin({
    name: "fake-platform",
    apply(inner: Context) {
      new FakePlatform(inner);
    },
  });
  const storageFork = await ctx.plugin(storagePlugin);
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

  const startedUserTexts: string[] = [];
  const mockModels = {
    getModel: () => ({
      id: MODEL_ID,
      providerId: PROVIDER_ID,
      modelId: "test-model",
      name: "Test Model",
      input: ["text"] as const,
      reasoningLevels: ["off"] as const,
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      protocols: ["openai-completions"] as const,
      defaultProtocol: "openai-completions" as const,
    }),
    getProvider: () => ({
      id: PROVIDER_ID,
      name: "Test Provider",
      protocol: "openai-completions" as const,
      baseUrl: "https://example.test/v1",
      models: [],
    }),
    resolveProtocols: () => ({
      supported: ["openai-completions"] as const,
      defaultProtocol: "openai-completions" as const,
    }),
    resolveEffectiveBaseUrl: () => ({
      protocol: "openai-completions" as const,
      baseUrl: "https://example.test/v1",
    }),
    stream: (req: { messages: Array<{ role: string; text?: string }> }) => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
      if (lastUser?.text !== undefined) startedUserTexts.push(lastUser.text);
      return (async function* (): AsyncIterable<ModelStreamEvent> {
        yield { type: "start" };
        yield { type: "text.delta", index: 0, text: "ok" };
        yield { type: "end", output: { blocks: [{ type: "text", text: "ok" }], outcome: "completed" } };
      })();
    },
  };

  let finishingGate: Promise<void> | null = null;
  let onFinishingEntered: (() => void) | null = null;
  let sessionsRef: SessionService | undefined;
  const runner = createTurnRunner({
    store,
    models: mockModels as never,
    rpc: { notify: () => {}, notifyTopic: () => {} },
    getContextSources: () => [],
    getStopGates: () => [],
    evaluateBeforeUserMessage: (info) =>
      sessionsRef?.evaluateBeforeUserMessage(info.sessionId, info.text, info.signal) ??
      Promise.resolve({ extraContexts: [] }),
    startQueuedTurn: (sid, msg) => sessionsRef?.startQueuedTurn(sid, msg),
    onTurnFinishing: async () => {
      onFinishingEntered?.();
      if (finishingGate !== null) await finishingGate;
    },
    project: () => null,
    summaryOf: (s) => readSummary(s, () => undefined),
    now: Date.now,
    os: () => "Windows",
    error: () => {},
    onCompleted: () => {},
  });
  const sessions = new SessionService(ctx, {
    store,
    runner,
    titles: { consider: () => {}, abort: () => {}, close: () => {}, shutdown: async () => {} } as never,
    rpc: {
      notify: () => {},
      notifyTopic: () => {},
      subscribe: () => true,
      unsubscribe: () => true,
      clearTopic: () => {},
    },
    models: mockModels as never,
    project: () => undefined,
    now: Date.now,
  });
  sessionsRef = sessions;

  try {
    const s = sessions.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });

    // 1. P1-10: steer enqueued during async `onTurnFinishing` must auto-drain on `commitTurnEnd` (not stay stranded!).
    let releaseFinishing: (() => void) | undefined;
    finishingGate = new Promise<void>((resolve) => {
      releaseFinishing = resolve;
    });
    const enteredFinishing = new Promise<void>((resolve) => {
      onFinishingEntered = resolve;
    });
    const firstTurnId = await sessions.startTurnAsync(s.id, { text: "turn-1" });
    await enteredFinishing;
    sessions.enqueueTurn(s.id, { text: "urgent-steer-during-finish", mode: "steer" });
    finishingGate = null;
    onFinishingEntered = null;
    releaseFinishing?.();
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(sessions.listQueue(s.id).length, 0, "steer enqueued during onTurnFinishing must be drained");
    assert.ok(startedUserTexts.includes("urgent-steer-during-finish"));

    // 2. P1-11 & P1-12: During UserPromptSubmit hook wait, enqueueTurn succeeds, stopTurn aborts, and sync starters reject!
    let releaseHook1: (() => void) | undefined;
    let hook1Entered: (() => void) | undefined;
    const hook1EnteredP = new Promise<void>((resolve) => {
      hook1Entered = resolve;
    });
    const disposeHook1 = sessions.addBeforeUserMessageHook(async () => {
      hook1Entered?.();
      await new Promise<void>((resolve) => {
        releaseHook1 = resolve;
      });
      return undefined;
    });
    const startP = sessions.startTurnAsync(s.id, { text: "aborted-hooked-turn" });
    await hook1EnteredP;

    const isAlreadyRunning = (err: unknown): boolean =>
      err instanceof Error && "code" in err && err.code === "turn.already_running";
    await assert.rejects(() => sessions.startTurnAsync(s.id, { text: "dup" }), isAlreadyRunning);
    assert.throws(() => sessions.retryTurn(s.id, firstTurnId), isAlreadyRunning);
    assert.throws(() => sessions.startTurn(s.id, { text: "sync-bypass" }), isAlreadyRunning);
    assert.throws(() => sessions.editTurn(s.id, firstTurnId, { text: "edit-bypass" }), isAlreadyRunning);

    const enqDuringHook = sessions.enqueueTurn(s.id, { text: "queued-during-hook", mode: "queue" });
    assert.equal(enqDuringHook.text, "queued-during-hook");

    const rejected = assert.rejects(startP);
    const stopping = sessions.stopTurn(s.id);
    await Promise.resolve();
    assert.equal(sessions.isRunning(s.id), true, "a cancelling hook still owns its execution");
    releaseHook1?.();
    await Promise.all([stopping, rejected]);
    assert.equal(sessions.isRunning(s.id), false);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(startedUserTexts.includes("aborted-hooked-turn"), false, "aborted hooked turn must never start");
    // Remove paused queued message before testing promoteQueue ordering.
    sessions.removeQueue(s.id, enqDuringHook.id);
    disposeHook1();

    // 3. P2-9: Promoting non-head M2 while M1 waits in UserPromptSubmit hook must run M2 before M1!
    const executedOrder: string[] = [];
    let m1HookStarted: (() => void) | undefined;
    const m1HookStartedP = new Promise<void>((resolve) => {
      m1HookStarted = resolve;
    });
    let releaseM1: (() => void) | undefined;
    let heldM1Once = false;
    const disposeHook2 = sessions.addBeforeUserMessageHook(async ({ text, signal }) => {
      if (text === "M1" && !heldM1Once) {
        heldM1Once = true;
        m1HookStarted?.();
        await new Promise<void>((resolve) => {
          releaseM1 = resolve;
          signal?.addEventListener("abort", () => resolve(), { once: true });
        });
      }
      return undefined;
    });
    const m1 = store.enqueueMessage(s.id, { mode: "queue", text: "M1", now: Date.now() });
    const m2 = store.enqueueMessage(s.id, { mode: "queue", text: "M2", now: Date.now() + 1 });
    const countBefore = startedUserTexts.length;
    sessions.startQueuedTurn(s.id, m1);
    await m1HookStartedP;
    sessions.promoteQueue(s.id, m2.id);
    releaseM1?.();
    await new Promise((r) => setTimeout(r, 200));
    executedOrder.push(...startedUserTexts.slice(countBefore));
    assert.equal(executedOrder[0], "M2", `expected promoted M2 before M1, got ${JSON.stringify(executedOrder)}`);
    assert.equal(executedOrder[1], "M1", `expected M1 after M2, got ${JSON.stringify(executedOrder)}`);
    disposeHook2();

    await runner.shutdown();
    await sessions.shutdown();
  } finally {
    await storageFork.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("auto-started steer keeps Step 1 tools enabled, blocked steer does not drop turn, and blocked start preserves paused queue", async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), "sokami-sess-steer-reg-"));
  const ctx = new Context();
  class FakePlatform extends Service {
    constructor(c: Context) {
      super(c, "platform");
    }
    paths() {
      return { data: tmpDir, cache: tmpDir, logs: tmpDir, state: tmpDir, config: tmpDir };
    }
  }
  await ctx.plugin({
    name: "fake-platform",
    apply(inner: Context) {
      new FakePlatform(inner);
    },
  });
  const storageFork = await ctx.plugin(storagePlugin);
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

  let toolExecuted = 0;
  let mode: "tool-on-steer" | "hook-wait-steer" | "mid-turn-blocked-steer" | "paused-queue" = "tool-on-steer";
  let midTurnFirstStreamEntered: (() => void) | undefined;
  let midTurnCallCount = 0;
  const startedTexts: string[] = [];
  const mockModels = {
    getModel: () => ({
      id: MODEL_ID,
      providerId: PROVIDER_ID,
      modelId: "test-model",
      name: "Test Model",
      input: ["text"] as const,
      reasoningLevels: ["off"] as const,
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      protocols: ["openai-completions"] as const,
      defaultProtocol: "openai-completions" as const,
    }),
    getProvider: () => ({
      id: PROVIDER_ID,
      name: "Test Provider",
      protocol: "openai-completions" as const,
      baseUrl: "https://example.test/v1",
      models: [],
    }),
    resolveProtocols: () => ({
      supported: ["openai-completions"] as const,
      defaultProtocol: "openai-completions" as const,
    }),
    resolveEffectiveBaseUrl: () => ({ protocol: "openai-completions" as const, baseUrl: "https://example.test/v1" }),
    stream: (req: { messages: Array<{ role: string; text?: string }> }, signal: AbortSignal) => {
      const lastUser = [...req.messages].reverse().find((m) => m.role === "user")?.text ?? "";
      startedTexts.push(lastUser);
      return (async function* (): AsyncIterable<ModelStreamEvent> {
        yield { type: "start" };
        if (mode === "tool-on-steer" && lastUser === "steer-with-tool" && toolExecuted === 0) {
          yield {
            type: "end",
            output: {
              blocks: [{ type: "toolCall", id: "call_1", name: "echo_tool", arguments: {} }],
              outcome: "completed",
            },
          };
          return;
        }
        if (mode === "mid-turn-blocked-steer") {
          midTurnCallCount++;
          if (midTurnCallCount === 1) {
            midTurnFirstStreamEntered?.();
            await new Promise<void>((resolve) => {
              const t = setTimeout(resolve, 400);
              signal.addEventListener(
                "abort",
                () => {
                  clearTimeout(t);
                  resolve();
                },
                { once: true },
              );
            });
            if (signal.aborted) {
              yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
              return;
            }
          }
          yield { type: "end", output: { blocks: [{ type: "text", text: "resumed-answer" }], outcome: "completed" } };
          return;
        }
        if (mode === "paused-queue" && lastUser === "interrupt-me") {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 400);
            signal.addEventListener(
              "abort",
              () => {
                clearTimeout(t);
                resolve();
              },
              { once: true },
            );
          });
          yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
          return;
        }
        if (signal.aborted) {
          yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
          return;
        }
        yield { type: "end", output: { blocks: [{ type: "text", text: `reply:${lastUser}` }], outcome: "completed" } };
      })();
    },
  };

  let finishingGate: Promise<void> | null = null;
  let onFinishingEntered: (() => void) | null = null;
  let sessionsRef: SessionService | undefined;
  const runner = createTurnRunner({
    store,
    models: mockModels as never,
    getTools: () =>
      ({
        listModelDefinitions: () => [
          { name: "echo_tool", description: "echo", parameters: { type: "object", properties: {} } },
        ],
        list: () => [{ name: "echo_tool", description: "echo", parameters: { type: "object", properties: {} } }],
        get: (name: string) =>
          name === "echo_tool"
            ? {
                name: "echo_tool",
                description: "echo",
                concurrency: "shared",
                parameters: { type: "object", properties: {} },
              }
            : undefined,
        execute: async () => {
          toolExecuted++;
          return { content: [{ type: "text", text: "tool-ran" }], isError: false, outcome: "completed" };
        },
      }) as never,
    rpc: { notify: () => {}, notifyTopic: () => {} },
    getContextSources: () => [],
    getStopGates: () => [],
    evaluateBeforeUserMessage: (info) =>
      sessionsRef?.evaluateBeforeUserMessage(info.sessionId, info.text, info.signal) ??
      Promise.resolve({ extraContexts: [] }),
    startQueuedTurn: (sid, msg) => sessionsRef?.startQueuedTurn(sid, msg),
    onTurnFinishing: async () => {
      onFinishingEntered?.();
      if (finishingGate !== null) await finishingGate;
    },
    project: () => null,
    summaryOf: (s) => readSummary(s, () => undefined),
    now: Date.now,
    os: () => "Windows",
    error: () => {},
    onCompleted: () => {},
  });
  const sessions = new SessionService(ctx, {
    store,
    runner,
    titles: { consider: () => {}, abort: () => {}, close: () => {}, shutdown: async () => {} } as never,
    rpc: {
      notify: () => {},
      notifyTopic: () => {},
      subscribe: () => true,
      unsubscribe: () => true,
      clearTopic: () => {},
    },
    models: mockModels as never,
    project: () => undefined,
    now: Date.now,
  });
  sessionsRef = sessions;

  try {
    // 1. Auto-started `steer` via `startQueuedTurn` must consume atomically before checking `steerController`.
    const s1 = sessions.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });
    let releaseFinish!: () => void;
    finishingGate = new Promise<void>((r) => {
      releaseFinish = r;
    });
    const enteredP = new Promise<void>((r) => {
      onFinishingEntered = r;
    });
    await sessions.startTurnAsync(s1.id, { text: "t1" });
    await enteredP;
    sessions.enqueueTurn(s1.id, { text: "steer-with-tool", mode: "steer" });
    finishingGate = null;
    onFinishingEntered = null;
    releaseFinish();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(toolExecuted, 1, "auto-started steer turn must NOT self-abort its own Step 1 tool calls");
    assert.equal(sessions.listQueue(s1.id).length, 0);

    // 2. Steer enqueued during hook wait & blocked by hook must not abort Step 1 or drop T1's answer.
    mode = "hook-wait-steer";
    const s2 = sessions.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });
    let releaseT1Hook!: () => void;
    let t1Entered!: () => void;
    const t1EnteredP = new Promise<void>((r) => {
      t1Entered = r;
    });
    const disposeHook = sessions.addBeforeUserMessageHook(async ({ text }) => {
      if (text === "T1") {
        t1Entered();
        await new Promise<void>((r) => {
          releaseT1Hook = r;
        });
        return undefined;
      }
      if (text === "blocked-steer" || text === "blocked-new-turn") {
        return { block: true, reason: "policy" };
      }
      return undefined;
    });
    const t1P = sessions.startTurnAsync(s2.id, { text: "T1" });
    await t1EnteredP;
    sessions.enqueueTurn(s2.id, { text: "blocked-steer", mode: "steer" });
    releaseT1Hook();
    await t1P;
    await new Promise((r) => setTimeout(r, 150));
    const s2Assistant = store.events(s2.id).filter((e) => e.type === "assistant.message");
    assert.equal(s2Assistant.length, 1);
    assert.equal(s2Assistant[0]?.body.output.outcome, "completed");
    assert.deepEqual(s2Assistant[0]?.body.output.blocks, [{ type: "text", text: "reply:T1" }]);
    const blocked = sessions.listQueue(s2.id)[0];
    assert.ok(blocked?.paused);
    assert.equal(blocked.blockedReason, "policy");
    assert.equal(blocked.text, "blocked-steer");
    const target = { kind: "session" as const, sessionId: s2.id };
    sessions.setDraft(target, "own text", 0);
    assert.throws(() => sessions.restoreQueuedDraft(s2.id, blocked.id, blocked.updatedAt, 1), /clear/);
    assert.equal(sessions.getDraftRecord(target).text, "own text");
    sessions.setDraft(target, "", 1);
    const reopened = createSessionStore(ctx.storage);
    assert.deepEqual(reopened.listQueue(s2.id), [blocked]);
    assert.equal(reopened.peekNextQueued(s2.id), undefined);
    sessions.updateQueue(s2.id, blocked.id, { text: "edited" });
    assert.throws(() => sessions.restoreQueuedDraft(s2.id, blocked.id, blocked.updatedAt, 2), /changed/);
    const edited = sessions.listQueue(s2.id)[0];
    assert.ok(edited?.paused);
    sessions.restoreQueuedDraft(s2.id, blocked.id, edited.updatedAt, 2);
    assert.equal(sessions.listQueue(s2.id).length, 0);
    assert.equal(sessions.getDraftRecord(target).text, "edited");

    // 3. Mid-turn steer preemption whose steer gets blocked resumes via `beginNextStep` instead of empty completed turn.
    mode = "mid-turn-blocked-steer";
    const s3 = sessions.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });
    const stream1EnteredP = new Promise<void>((r) => {
      midTurnFirstStreamEntered = r;
    });
    await sessions.startTurnAsync(s3.id, { text: "answer-me" });
    await stream1EnteredP;
    sessions.enqueueTurn(s3.id, { text: "blocked-steer", mode: "steer" });
    await new Promise((r) => setTimeout(r, 200));
    const s3Assistant = store.events(s3.id).filter((e) => e.type === "assistant.message");
    assert.equal(sessions.listQueue(s3.id)[0]?.blockedReason, "policy");
    assert.equal(
      s3Assistant.some((e) => e.body.output.outcome === "completed" && e.body.output.blocks[0]?.type === "text"),
      true,
      "turn must resume after a blocked mid-turn steer preempts an incomplete step",
    );

    // 4. Hook-blocked `startTurnAsync` must keep pre-existing paused queued messages paused.
    mode = "paused-queue";
    const s4 = sessions.create({ projectId: null, modelId: MODEL_ID, reasoning: "off" });
    await sessions.startTurnAsync(s4.id, { text: "interrupt-me" });
    sessions.enqueueTurn(s4.id, { text: "paused-Q1", mode: "queue" });
    await sessions.stopTurn(s4.id);
    await new Promise((r) => setTimeout(r, 100));
    await assert.rejects(() => sessions.startTurnAsync(s4.id, { text: "blocked-new-turn" }), /policy/);
    await new Promise((r) => setTimeout(r, 120));
    assert.deepEqual(
      sessions.listQueue(s4.id).map((m) => ({ text: m.text, paused: m.paused })),
      [{ text: "paused-Q1", paused: true }],
      "rejected startTurnAsync must NOT unpause pre-existing paused queued messages",
    );

    // 5. `peekNextQueued` skips paused items and prioritizes active `steer` over active `queue`.
    const q2 = store.enqueueMessage(s4.id, { mode: "queue", text: "active-Q2", now: Date.now() + 1 });
    const urgent = store.enqueueMessage(s4.id, { mode: "steer", text: "urgent-S", now: Date.now() + 2 });
    assert.equal(store.peekNextQueued(s4.id)?.text, "urgent-S");
    store.removeQueuedMessage(s4.id, urgent.id);
    assert.equal(store.peekNextQueued(s4.id)?.text, "active-Q2");
    store.removeQueuedMessage(s4.id, q2.id);
    assert.equal(
      store.peekNextQueued(s4.id),
      undefined,
      "paused-Q1 must remain excluded from automatic peekNextQueued",
    );

    disposeHook();
    await runner.shutdown();
    await sessions.shutdown();
  } finally {
    await storageFork.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
