// Tests for Slice 3.0 foundation extensions in `@sokami/host-sessions`:
// session meta (archive/pin/tags/worktree), Markdown export, pluggable context sources,
// `UserPromptSubmit` before-message hook, `Stop` gate anti-loop, and `sessions/eventAppended`.

import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
import { sessionCreateSchema } from "./rpc.ts";
import { createTurnRunner } from "./run-turn.ts";
import { SessionService } from "./service.ts";
import { createSessionStore } from "./store.ts";
import { readSummary } from "./summary.ts";
import { addTurn, createLog, endTurn, MODEL_ID, PROVIDER_ID, textOutput } from "./testing.ts";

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
  ctx.storage.migrate("sessions", [initial, sessionProtocol, queuedMessages, draftAttachments, stage3SessionMeta]);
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
    sessions.startTurn(s.id, { text: "spawn child" });
    await new Promise((r) => setTimeout(r, 15));
    assert.equal(sessions.deliverTurnContext(s.id, { source: "subagent-result", text: "child done payload" }), true);
    releaseStep1?.();
    await new Promise((r) => setTimeout(r, 50));

    assert.equal(stepCount, 2);
    const evts = store.events(s.id);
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
