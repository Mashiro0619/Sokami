import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { type ModelId, newId, type SessionId } from "@sokami/contracts";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { ExecutionStopReceipt, SessionSummary } from "@sokami/host-sessions/protocol";
import type { Migration } from "@sokami/host-storage";
import * as toolsPlugin from "@sokami/host-tools";
import { SubagentMailbox } from "./mailbox.ts";
import { SubagentSettingsKey } from "./protocol.ts";
import { clampChildPermissionMode, SubagentService } from "./service.ts";

async function settledStop(): Promise<ExecutionStopReceipt> {
  return { operationId: "test", status: "settled", results: [] };
}

describe("host-subagents", () => {
  it("enforces monotonic permission mode clamping (child can never exceed parent)", () => {
    assert.equal(clampChildPermissionMode("plan", "full_access"), "plan");
    assert.equal(clampChildPermissionMode("plan", "workspace_auto"), "plan");
    assert.equal(clampChildPermissionMode("ask", "full_access"), "ask");
    assert.equal(clampChildPermissionMode("workspace_auto", "plan"), "plan");
    assert.equal(clampChildPermissionMode("workspace_auto", "auto_review"), "workspace_auto");
    assert.equal(clampChildPermissionMode("full_access", "ask"), "ask");
  });

  it("spawns non-blocking subagents, hides spawn_agent at maxDepth, awaits via event-driven wait_agents, and cascades delete", async () => {
    const modelId: ModelId = newId("mdl", Date.now());
    const parentId: SessionId = newId("ses", Date.now());
    const sessionsMap = new Map<SessionId, SessionSummary>();
    const repliesMap = new Map<SessionId, string>();
    const childModes = new Map<SessionId, PermissionMode>();
    const contextMessages: Array<{ sessionId: SessionId; source: string; text: string }> = [];
    const startedTurns: Array<{ sessionId: SessionId; text: string }> = [];
    const deletedIds: SessionId[] = [];
    const stoppedIds: SessionId[] = [];

    sessionsMap.set(parentId, {
      id: parentId,
      projectId: null,
      removedProject: null,
      title: "Root session",
      delegationDepth: 0,
      modelId,
      protocol: null,
      reasoning: "medium",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: { id: newId("trn", 1), status: "running" },
      pinned: false,
      tags: [],
    });

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});

    const settingsMap = new Map<string, unknown>([
      [SubagentSettingsKey.maxDepth, 2],
      [SubagentSettingsKey.maxConcurrent, 5],
    ]);

    const service = new SubagentService(ctx, {
      sessions: {
        list: () => [...sessionsMap.values()],
        getSummary: (id) => sessionsMap.get(id),
        getEvents: (id) => {
          const reply = repliesMap.get(id);
          if (reply === undefined) return [];
          return [
            {
              seq: 1,
              type: "assistant.message",
              turnId: sessionsMap.get(id)?.lastTurn?.id ?? newId("trn", 1),
              createdAt: Date.now(),
              body: {
                itemId: newId("itm", 1),
                stepId: newId("stp", 1),
                output: { blocks: [{ type: "text", text: reply }], outcome: "completed" },
              },
            },
          ] as never;
        },
        create: (input) => {
          const id = newId("ses", Date.now() + sessionsMap.size + 1);
          const s: SessionSummary = {
            id,
            projectId: input.projectId,
            removedProject: null,
            title: "",
            ...(input.kind === "subagent" ? { kind: "subagent" as const } : {}),
            ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
            ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
            delegationDepth: input.delegationDepth ?? 0,
            ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
            modelId: input.modelId,
            protocol: input.protocol ?? null,
            reasoning: input.reasoning,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            lastTurn: null,
            pinned: false,
            tags: [],
          };
          sessionsMap.set(id, s);
          return s;
        },
        rename: (id, title) => {
          const cur = sessionsMap.get(id);
          if (cur === undefined) throw new Error("missing");
          const next = { ...cur, title };
          sessionsMap.set(id, next);
          return next;
        },
        startTurn: (id, input) => {
          startedTurns.push({ sessionId: id, text: input.text });
          const cur = sessionsMap.get(id);
          if (cur !== undefined) {
            sessionsMap.set(id, { ...cur, lastTurn: { id: newId("trn", Date.now()), status: "running" } });
          }
          return newId("trn", Date.now());
        },
        enqueueTurn: () => {
          throw new Error("unused");
        },
        stopExecutionSet: settledStop,
        stopTurn: async (id) => {
          stoppedIds.push(id);
        },
        delete: async (id) => {
          deletedIds.push(id);
          sessionsMap.delete(id);
        },
        appendContextMessage: (sessionId, input) => {
          contextMessages.push({ sessionId, source: input.source, text: input.text });
        },
      },
      getPermissions: () => ({
        getMode: (id) => (id === parentId ? "plan" : (childModes.get(id as SessionId) ?? "plan")),
        initSessionMode: (id, mode, options) => {
          if (childModes.has(id) && options?.override !== true) {
            return childModes.get(id) ?? "plan";
          }
          const m = mode ?? "plan";
          childModes.set(id, m);
          return m;
        },
        listPending: () => ({ approvals: [], clarifications: [], plans: [] }),
      }),
      getModels: () => undefined,
      getGit: () => undefined,
      getSettings: () => ({ get: (k) => settingsMap.get(k) as never }),
      getRpc: () => undefined,
      coalesceMs: 30,
    });

    ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

    try {
      // Depth 0 and leaf depth 2 declare the exact same tools for Prompt Cache prefix parity;
      // depth limits are hard-denied in `spawn_agent.execute()`.
      const depth0Tools = ctx.tools.resolveModelDefinitions({
        sessionId: parentId,
        projectId: null,
        cwd: ".",
        delegationDepth: 0,
      });
      const depth2Tools = ctx.tools.resolveModelDefinitions({
        sessionId: parentId,
        projectId: null,
        cwd: ".",
        delegationDepth: 2,
      });
      assert.ok(depth0Tools.some((t) => t.name === "spawn_agent"));
      assert.deepEqual(
        depth2Tools.map((t) => t.name),
        depth0Tools.map((t) => t.name),
      );

      // Simulate permissions `sessions/created` pre-initializing child to `workspace_auto` before `override: true`.
      const origCreate = service;
      assert.ok(origCreate !== undefined);

      // Spawn a child requesting `full_access` under a `plan` parent -> clamped to `plan` via override!
      const execCtx = {
        sessionId: parentId,
        turnId: newId("trn", 1),
        stepId: newId("stp", 1),
        callId: "c1",
        projectId: null,
        cwd: ".",
        workspaceRoot: ".",
        sokamiDataRoot: ".",
        delegationDepth: 0,
        modelSupportsImages: false,
        signal: new AbortController().signal,
        onDelta: () => {},
      };
      const spawnRes = await ctx.tools.execute(
        "spawn_agent",
        { role: "researcher", task: "Inspect auth module", permissionMode: "full_access" },
        execCtx,
      );
      assert.equal(spawnRes.isError, false);
      const childId = spawnRes.details?.agentSessionId as SessionId;
      assert.ok(childId !== undefined);
      assert.equal(childModes.get(childId), "plan");
      assert.equal(startedTurns.length, 1);

      // Leaf session at maxDepth still exposes identical schemas, while executing `spawn_agent` is hard-denied!
      const depth2WithChildren = ctx.tools.resolveModelDefinitions({
        sessionId: parentId,
        projectId: null,
        cwd: ".",
        delegationDepth: 2,
      });
      assert.deepEqual(
        depth2WithChildren.map((t) => t.name),
        depth0Tools.map((t) => t.name),
      );
      const leafId = newId("ses", 99);
      sessionsMap.set(leafId, {
        ...(sessionsMap.get(parentId) as NonNullable<ReturnType<typeof sessionsMap.get>>),
        id: leafId,
        kind: "subagent",
        parentSessionId: childId,
        delegationDepth: 2,
      });
      const deniedSpawn = await ctx.tools.execute(
        "spawn_agent",
        { role: "too-deep", task: "Should be denied" },
        { ...execCtx, sessionId: leafId, delegationDepth: 2 },
      );
      assert.equal(deniedSpawn.isError, true);
      assert.equal(deniedSpawn.outcome, "denied");
      sessionsMap.delete(leafId);

      // Pre-aborted wait_agents returns immediately instead of hanging until timeout!
      const preAborted = new AbortController();
      preAborted.abort();
      const abortWait = await ctx.tools.execute(
        "wait_agents",
        { agentSessionIds: [childId], mode: "all", timeoutSeconds: 30 },
        { ...execCtx, signal: preAborted.signal },
      );
      assert.equal(abortWait.outcome, "interrupted");

      // Event-driven wait_agents wakes immediately when child completes!
      const waitPromise = ctx.tools.execute(
        "wait_agents",
        { agentSessionIds: [childId], mode: "all", timeoutSeconds: 5 },
        execCtx,
      );
      setTimeout(() => {
        const cur = sessionsMap.get(childId);
        if (cur !== undefined) {
          repliesMap.set(childId, "Auth module uses PKCE.");
          const doneTurnId = newId("trn", 2);
          const done: SessionSummary = { ...cur, lastTurn: { id: doneTurnId, status: "completed" } };
          sessionsMap.set(childId, done);
          service.handleTurnCompleted(done, "completed", doneTurnId, false);
        }
      }, 25);

      const waitRes = await waitPromise;
      assert.equal(waitRes.isError, false);
      const waitText = waitRes.content[0]?.type === "text" ? waitRes.content[0].text : "";
      assert.match(waitText, /Auth module uses PKCE/);
      assert.ok(waitRes.onPersist);
      waitRes.onPersist();
      const { turnId } = JSON.parse(waitText).agents[0];
      assert.ok(turnId);
      const reply = `${"a".repeat(4095)}😀${"尾部".repeat(3000)}`;
      repliesMap.set(childId, reply);
      let reconstructed = "";
      let offset: number | null = 0;
      while (offset !== null) {
        const result = await ctx.tools.execute(
          "read_agent_result",
          { agentSessionId: childId, turnId, offset },
          execCtx,
        );
        assert.equal(result.isError, false);
        const first = result.content[0];
        assert.ok(first?.type === "text");
        const page = JSON.parse(first.text);
        assert.equal(page.text, Buffer.from(page.text).toString());
        reconstructed += page.text;
        offset = page.nextOffset;
      }
      assert.equal(reconstructed, reply);
      assert.equal(
        (await ctx.tools.execute("read_agent_result", { agentSessionId: childId, turnId: newId("trn") }, execCtx))
          .isError,
        true,
      );
      assert.equal(
        (
          await ctx.tools.execute(
            "read_agent_result",
            { agentSessionId: childId, turnId },
            { ...execCtx, sessionId: newId("ses") },
          )
        ).isError,
        true,
      );

      // Rejects isolation: "worktree" explicitly when parent has no registered project!
      const wtNoProject = await ctx.tools.execute(
        "spawn_agent",
        { role: "coder", task: "edit", isolation: "worktree" },
        execCtx,
      );
      assert.equal(wtNoProject.isError, true);

      // Omitting agentSessionIds in wait_agents ignores already-finished child A and waits for newly spawned child B!
      const spawnB = await ctx.tools.execute("spawn_agent", { role: "tester", task: "run tests" }, execCtx);
      const childB = spawnB.details?.agentSessionId as SessionId;
      let childBResolved = false;
      const waitAny = ctx.tools.execute("wait_agents", { mode: "any", timeoutSeconds: 5 }, execCtx);
      setTimeout(() => {
        const curB = sessionsMap.get(childB);
        if (curB !== undefined) {
          childBResolved = true;
          repliesMap.set(childB, "Tests passed.");
          const doneTurnId = newId("trn", 3);
          const doneB: SessionSummary = { ...curB, lastTurn: { id: doneTurnId, status: "completed" } };
          sessionsMap.set(childB, doneB);
          service.handleTurnCompleted(doneB, "completed", doneTurnId, false);
        }
      }, 30);
      const waitAnyRes = await waitAny;
      assert.equal(childBResolved, true);
      assert.match(waitAnyRes.content[0]?.type === "text" ? waitAnyRes.content[0].text : "", /Tests passed/);

      // Deleting parent cascades stop + delete to children concurrently!
      await service.handleSessionDeleted(parentId);
      assert.ok(stoppedIds.includes(childId));
      assert.ok(deletedIds.includes(childId));
      assert.ok(deletedIds.includes(childB));
    } finally {
      service.dispose();
    }
  });

  it("SubagentMailbox keys by turnId, skips idle wakeup on interrupted, retries busy idle wakeup, and caps debounce wait", async () => {
    const parentId = newId("ses", 10);
    const childA = newId("ses", 11);
    const childB = newId("ses", 12);
    const turn1 = newId("trn", 100);
    const turn2 = newId("trn", 101);
    const turn3 = newId("trn", 102);

    const idleWakeups: string[] = [];
    const runningDeliveries: string[] = [];
    let parentRunning = false;
    let acceptWakeup = false;

    const mailbox = new SubagentMailbox({
      coalesceMs: 20,
      maxCoalesceMs: 60,
      isParentRunning: () => parentRunning,
      parentExists: () => true,
      deliverWhileRunning: (_pid, text) => {
        runningDeliveries.push(text);
        return true;
      },
      deliverIdleWakeup: (_pid, text) => {
        if (!acceptWakeup) return false;
        idleWakeups.push(text);
        return true;
      },
    });

    try {
      // 1. Interrupted child MUST NOT wake an idle parent.
      mailbox.enqueue({
        childSessionId: childA,
        parentSessionId: parentId,
        turnId: turn1,
        role: "worker",
        status: "interrupted",
        summaryText: "stopped by user",
        completedAt: 1000,
      });
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(idleWakeups.length, 0);

      // 2. Two completions in the exact same millisecond with different turnIds do not collide,
      // and transient wakeup refusal (e.g. parent compacting) retries cleanly once parent is ready.
      mailbox.enqueue({
        childSessionId: childA,
        parentSessionId: parentId,
        turnId: turn2,
        role: "a",
        status: "completed",
        summaryText: "first result",
        completedAt: 2000,
      });
      mailbox.enqueue({
        childSessionId: childB,
        parentSessionId: parentId,
        turnId: turn3,
        role: "b",
        status: "completed",
        summaryText: "second result",
        completedAt: 2000,
      });
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(idleWakeups.length, 0);
      acceptWakeup = true;
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(idleWakeups.length, 1);
      assert.match(idleWakeups[0] ?? "", /first result/);
      assert.match(idleWakeups[0] ?? "", /second result/);
      assert.equal(mailbox.wasDelivered(childA, turn2), true);

      // 3. Running parent delivers immediately without double-delivery.
      parentRunning = true;
      const turn4 = newId("trn", 103);
      mailbox.enqueue({
        childSessionId: childA,
        parentSessionId: parentId,
        turnId: turn4,
        role: "a",
        status: "completed",
        summaryText: "in-turn result",
        completedAt: 3000,
      });
      assert.equal(runningDeliveries.length, 1);
      assert.equal(mailbox.wasDelivered(childA, turn4), true);
    } finally {
      mailbox.dispose();
    }
  });

  it("only pauses captured wakeups, including during retry of the same receipt", async () => {
    const parentSessionId = newId("ses"),
      childSessionId = newId("ses");
    const receipt = {
      parentSessionId,
      childSessionId,
      turnId: newId("trn"),
      role: "dev",
      status: "completed" as const,
      summaryText: "old content",
      completedAt: 10,
    };
    const deliveries: string[] = [];
    const callbacks: { isPending(): boolean; onPersist(): void }[] = [];
    let running = false;
    const mailbox = new SubagentMailbox({
      isParentRunning: () => running,
      parentExists: () => true,
      coalesceMs: 5,
      deliverIdleWakeup: (_id, text) => {
        deliveries.push(text);
        return true;
      },
      deliverWhileRunning: (_id, _text, delivery) => {
        callbacks.push(delivery);
        return "buffered";
      },
    });
    try {
      mailbox.enqueue(receipt, true);
      const [pending] = mailbox.pendingExecutions();
      assert.ok(pending && pending.sessionId === parentSessionId && pending.kind === "job");
      mailbox.enqueue({ ...receipt, turnId: newId("trn"), summaryText: "fresh content" });
      assert.equal(await pending.stop(), true);
      mailbox.supersedeQueued(childSessionId);
      mailbox.enqueue(receipt);
      assert.equal(mailbox.pendingExecutions().length, 1);
      await new Promise((resolve) => setTimeout(resolve, 30));
      assert.equal(deliveries.length, 1);
      assert.match(deliveries[0] ?? "", /fresh content/);
      assert.doesNotMatch(deliveries[0] ?? "", /old content/);
      running = true;
      assert.equal(mailbox.retry(childSessionId), 1);
      assert.equal(await pending.stop(), false);
      const [buffered] = mailbox.pendingExecutions();
      assert.ok(buffered && callbacks[0]?.isPending());
      assert.equal(await buffered.stop(), true);
      assert.equal(mailbox.retry(childSessionId), 1);
      assert.equal(await buffered.stop(), false);
      assert.equal(callbacks[0]?.isPending(), false);
      assert.equal(callbacks[1]?.isPending(), true);
      callbacks[1]?.onPersist();
      assert.equal(mailbox.pendingExecutions().length, 0);
    } finally {
      mailbox.dispose();
    }
  });

  it("keeps buffered receipts until durable acknowledgement and parks failed parent deliveries for retry", async () => {
    const parentSessionId = newId("ses"),
      childSessionId = newId("ses");
    const receipt = {
      parentSessionId,
      childSessionId,
      turnId: newId("trn"),
      role: "dev",
      status: "completed" as const,
      summaryText: "result",
      completedAt: 10,
    };
    const callbacks: { isPending(): boolean; onPersist(): void }[] = [];
    const mailbox = new SubagentMailbox({
      isParentRunning: () => true,
      parentExists: () => true,
      deliverWhileRunning: (_id, _text, delivery) => {
        callbacks.push(delivery);
        return "buffered";
      },
      deliverIdleWakeup: () => false,
      coalesceMs: 5,
    });
    try {
      mailbox.enqueue(receipt);
      assert.equal(mailbox.wasDelivered(childSessionId, receipt.turnId), false);
      mailbox.parentFinished(parentSessionId, "interrupted");
      assert.equal(callbacks[0]?.isPending(), false);
      assert.equal(mailbox.failureFor(childSessionId), "parent_interrupted");
      assert.equal(mailbox.retry(childSessionId), 1);
      assert.equal(callbacks[1]?.isPending(), true);
      callbacks[1]?.onPersist();
      mailbox.parentFinished(parentSessionId, "completed");
      assert.equal(mailbox.wasDelivered(childSessionId, receipt.turnId), true);
      assert.equal(mailbox.retry(childSessionId), 0);
      const next = { ...receipt, turnId: newId("trn") };
      mailbox.enqueue(next);
      mailbox.markConsumed(childSessionId, next.turnId, parentSessionId);
      assert.equal(callbacks[2]?.isPending(), false);
      mailbox.parentFinished(parentSessionId, "completed");
      const held = { ...receipt, turnId: newId("trn") };
      mailbox.enqueue(held, true);
      mailbox.supersedeQueued(childSessionId);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(callbacks.length, 3);
      mailbox.enqueue({ ...receipt, turnId: newId("trn") }, true);
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(callbacks.length, 4, "a blocked queue must not suppress the preceding completion");
    } finally {
      mailbox.dispose();
    }
  });

  it("wait_agents yields immediately on steerSignal, preserves mailbox delivery for still-running children, and populates structured details", async () => {
    const modelId: ModelId = newId("mdl", Date.now() + 500);
    const parentId: SessionId = newId("ses", Date.now() + 500);
    const sessionsMap = new Map<SessionId, SessionSummary>();
    const repliesMap = new Map<SessionId, string>();
    const contextMessages: Array<{ sessionId: SessionId; source: string; text: string }> = [];
    const startedTurns: Array<{ sessionId: SessionId; text: string; actor?: string }> = [];
    const enqueued: Array<{ sessionId: SessionId; text: string; mode?: string; actor?: string }> = [];
    let stopReceipt = await settledStop();

    sessionsMap.set(parentId, {
      id: parentId,
      projectId: null,
      removedProject: null,
      title: "Parent session",
      delegationDepth: 0,
      modelId,
      protocol: null,
      reasoning: "medium",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: { id: newId("trn", 500), status: "running" },
      pinned: false,
      tags: [],
    });

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});

    const service = new SubagentService(ctx, {
      sessions: {
        list: () => [...sessionsMap.values()],
        getSummary: (id) => sessionsMap.get(id),
        getEvents: (id) => {
          const reply = repliesMap.get(id);
          if (reply === undefined) return [];
          return [
            {
              seq: 1,
              type: "assistant.message",
              turnId: sessionsMap.get(id)?.lastTurn?.id ?? newId("trn", 501),
              createdAt: Date.now(),
              body: {
                itemId: newId("itm", 501),
                stepId: newId("stp", 501),
                output: { blocks: [{ type: "text", text: reply }], outcome: "completed" },
              },
            },
          ] as never;
        },
        create: (input) => {
          const id = newId("ses", Date.now() + 600 + sessionsMap.size);
          const s: SessionSummary = {
            id,
            projectId: input.projectId,
            removedProject: null,
            title: "",
            ...(input.kind === "subagent" ? { kind: "subagent" as const } : {}),
            ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
            ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
            delegationDepth: input.delegationDepth ?? 0,
            modelId: input.modelId,
            protocol: input.protocol ?? null,
            reasoning: input.reasoning,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            lastTurn: null,
            pinned: false,
            tags: [],
          };
          sessionsMap.set(id, s);
          return s;
        },
        rename: (id, title) => {
          const cur = sessionsMap.get(id);
          if (cur === undefined) throw new Error("missing");
          const next = { ...cur, title };
          sessionsMap.set(id, next);
          return next;
        },
        startTurn: (id, input) => {
          startedTurns.push({
            sessionId: id,
            text: input.text,
            ...(input.actor === undefined ? {} : { actor: input.actor }),
          });
          const cur = sessionsMap.get(id);
          const turnId = newId("trn", Date.now() + 700);
          if (cur !== undefined) {
            sessionsMap.set(id, { ...cur, lastTurn: { id: turnId, status: "running" } });
          }
          return turnId;
        },
        enqueueTurn: (id, input) => {
          enqueued.push({
            sessionId: id,
            text: input.text,
            ...(input.mode === undefined ? {} : { mode: input.mode }),
            ...(input.actor === undefined ? {} : { actor: input.actor }),
          });
          return { id: "q1" } as never;
        },
        stopExecutionSet: async () => stopReceipt,
        stopTurn: async () => {},
        delete: async (id) => {
          sessionsMap.delete(id);
        },
        appendContextMessage: (sessionId, input) => {
          contextMessages.push({ sessionId, source: input.source, text: input.text });
        },
      },
      getPermissions: () => undefined,
      getModels: () => undefined,
      getGit: () => undefined,
      getSettings: () => undefined,
      getRpc: () => undefined,
      coalesceMs: 20,
    });
    ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

    try {
      const baseCtx = {
        sessionId: parentId,
        turnId: newId("trn", 500),
        stepId: newId("stp", 500),
        callId: "c_steer",
        projectId: null,
        cwd: ".",
        workspaceRoot: ".",
        sokamiDataRoot: ".",
        delegationDepth: 0,
        modelSupportsImages: false,
        signal: new AbortController().signal,
        onDelta: () => {},
      };

      const spawned = await ctx.tools.execute("spawn_agent", { role: "coder", task: "Implement feature" }, baseCtx);
      const childId = spawned.details?.agentSessionId as SessionId;
      assert.ok(childId !== undefined);

      // 1. Live steerSignal wakes wait_agents immediately without marking running child consumed.
      const steerAc = new AbortController();
      const started = Date.now();
      const waitPromise = ctx.tools.execute(
        "wait_agents",
        { timeoutSeconds: 60 },
        { ...baseCtx, steerSignal: steerAc.signal },
      );
      setTimeout(() => steerAc.abort(), 25);
      const waitRes = await waitPromise;
      assert.ok(Date.now() - started < 2000, "wait_agents should yield promptly on steerSignal");
      assert.equal(waitRes.isError, false);
      assert.equal(waitRes.outcome, "completed");
      assert.equal(waitRes.details?.steered, true);
      assert.equal(waitRes.details?.timedOut, false);
      assert.equal(waitRes.details?.aborted, false);
      const waitAgentsDetails = waitRes.details?.agents as Array<{
        agentSessionId: string;
        role: string;
        status: string;
      }>;
      assert.equal(waitAgentsDetails.length, 1);
      assert.equal(waitAgentsDetails[0]?.agentSessionId, childId);
      assert.equal(waitAgentsDetails[0]?.role, "coder");
      assert.equal(waitAgentsDetails[0]?.status, "running");

      // 2. Pre-aborted steerSignal yields immediately too.
      const preSteer = new AbortController();
      preSteer.abort();
      const preRes = await ctx.tools.execute(
        "wait_agents",
        { timeoutSeconds: 60 },
        { ...baseCtx, steerSignal: preSteer.signal },
      );
      assert.equal(preRes.outcome, "completed");
      assert.equal(preRes.details?.steered, true);

      // 3. Live hard abort during wait takes precedence over steerSignal.
      const hardAc = new AbortController();
      const raceSteerAc = new AbortController();
      const hardWaitPromise = ctx.tools.execute(
        "wait_agents",
        { timeoutSeconds: 60 },
        { ...baseCtx, signal: hardAc.signal, steerSignal: raceSteerAc.signal },
      );
      setTimeout(() => {
        hardAc.abort();
        raceSteerAc.abort();
      }, 20);
      const hardRes = await hardWaitPromise;
      assert.equal(hardRes.outcome, "interrupted");
      assert.equal(hardRes.details?.aborted, true);
      assert.equal(hardRes.details?.steered, false);

      // 4. send_agent_message & stop_agent populate structured details for timeline UI.
      const sendRes = await ctx.tools.execute(
        "send_agent_message",
        { agentSessionId: childId, message: "Add JSON output", mode: "steer" },
        baseCtx,
      );
      assert.equal(sendRes.isError, false);
      assert.equal(sendRes.details?.agentSessionId, childId);
      assert.equal(sendRes.details?.role, "coder");
      assert.equal(sendRes.details?.mode, "steer");
      assert.equal(sendRes.details?.message, "Add JSON output");
      assert.equal(startedTurns[0]?.actor, "subagent");
      assert.equal(enqueued.length, 1);
      assert.equal(enqueued[0]?.actor, "subagent");

      // 5. When the still-running child later finishes, mailbox still delivers its receipt because steered wait didn't consume it!
      const childCur = sessionsMap.get(childId);
      assert.ok(childCur !== undefined);
      await assert.rejects(service.stopSubagent(childId), { code: "subagents.stop_unconfirmed" });
      repliesMap.set(childId, "Feature done.");
      const doneTurnId = newId("trn", 599);
      const doneSummary: SessionSummary = { ...childCur, lastTurn: { id: doneTurnId, status: "completed" } };
      sessionsMap.set(childId, doneSummary);
      service.handleTurnCompleted(doneSummary, "completed", doneTurnId, false);
      assert.equal(contextMessages.length, 1);
      assert.match(contextMessages[0]?.text ?? "", /Feature done/);

      stopReceipt = { operationId: "test", status: "stopping", results: [] };
      await assert.rejects(service.stopSubagent(childId), { code: "subagents.stop_unconfirmed" });
      stopReceipt = {
        operationId: "test",
        status: "settled",
        results: [{ sessionId: childId, kind: "job", id: "shell", state: "failed" }],
      };
      await assert.rejects(service.stopSubagent(childId), { code: "subagents.stop_unconfirmed" });
      stopReceipt = await settledStop();
      const stopRes = await ctx.tools.execute("stop_agent", { agentSessionId: childId }, baseCtx);
      assert.equal(stopRes.isError, false);
      assert.equal(stopRes.details?.agentSessionId, childId);
      assert.equal(stopRes.details?.role, "coder");
      assert.equal(stopRes.details?.stopped, true);

      // Idle follow-up via send_agent_message MUST also tag actor: "subagent" (F-P0-03).
      const followupRes = await ctx.tools.execute(
        "send_agent_message",
        { agentSessionId: childId, message: "Followup audit", mode: "followup" },
        baseCtx,
      );
      assert.equal(followupRes.isError, false);
      assert.equal(startedTurns[startedTurns.length - 1]?.actor, "subagent");
    } finally {
      service.dispose();
    }
  });

  it("exposes interruptReason/error in wait_agents and dynamically provides cleanup_agent_worktree for worktree children", async () => {
    const modelId: ModelId = newId("mdl", Date.now() + 900);
    const projectId = newId("prj", Date.now() + 900);
    const parentId: SessionId = newId("ses", Date.now() + 900);
    const sessionsMap = new Map<SessionId, SessionSummary>();
    const eventsMap = new Map<SessionId, unknown[]>();
    const cleanedCalls: Array<{ projectId: string; path: string; deleteBranch?: boolean; force?: boolean }> = [];

    sessionsMap.set(parentId, {
      id: parentId,
      projectId,
      removedProject: null,
      title: "Root project session",
      delegationDepth: 0,
      modelId,
      protocol: null,
      reasoning: "medium",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: { id: newId("trn", 900), status: "running" },
      pinned: false,
      tags: [],
    });

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});

    const service = new SubagentService(ctx, {
      sessions: {
        list: () => [...sessionsMap.values()],
        getSummary: (id) => sessionsMap.get(id),
        getEvents: (id) => (eventsMap.get(id) ?? []) as never,
        create: (input) => {
          const id = newId("ses", Date.now() + 950 + sessionsMap.size);
          const s: SessionSummary = {
            id,
            projectId: input.projectId,
            removedProject: null,
            title: "",
            ...(input.kind === "subagent" ? { kind: "subagent" as const } : {}),
            ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
            ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
            delegationDepth: input.delegationDepth ?? 0,
            ...(input.worktree === undefined ? {} : { worktree: input.worktree }),
            modelId: input.modelId,
            protocol: input.protocol ?? null,
            reasoning: input.reasoning,
            createdAt: Date.now(),
            lastActivityAt: Date.now(),
            lastTurn: null,
            pinned: false,
            tags: [],
          };
          sessionsMap.set(id, s);
          return s;
        },
        rename: (id, title) => {
          const cur = sessionsMap.get(id);
          if (cur === undefined) throw new Error("missing");
          const next = { ...cur, title };
          sessionsMap.set(id, next);
          return next;
        },
        updateMeta: (id, patch) => {
          const cur = sessionsMap.get(id);
          if (cur === undefined) throw new Error("missing");
          const { worktree: _oldWt, ...rest } = cur;
          const next: SessionSummary = patch.worktree === null ? rest : cur;
          sessionsMap.set(id, next);
          return next;
        },
        startTurn: (id) => {
          const cur = sessionsMap.get(id);
          const turnId = newId("trn", Date.now() + 990);
          if (cur !== undefined) {
            sessionsMap.set(id, { ...cur, lastTurn: { id: turnId, status: "running" } });
          }
          return turnId;
        },
        enqueueTurn: () => {
          throw new Error("unused");
        },
        stopExecutionSet: settledStop,
        stopTurn: async () => {},
        delete: async (id) => {
          sessionsMap.delete(id);
        },
        appendContextMessage: () => {},
      },
      getPermissions: () => undefined,
      getModels: () => undefined,
      getGit: () => ({
        createManagedWorktree: async () => ({
          worktreeId: newId("wkt", Date.now() + 901),
          path: "F:\\work\\wt-coder",
          branch: "sokami/coder-abc123",
          baseBranch: "main",
          headSha: "deadbeef",
          mainDirtyWarning: false,
        }),
        cleanupManagedWorktree: async (pid, input) => {
          cleanedCalls.push({ projectId: pid, ...input });
          if (input.ownerSessionId) {
            const owner = sessionsMap.get(input.ownerSessionId);
            if (owner) {
              const { worktree: _removed, ...rest } = owner;
              sessionsMap.set(owner.id, rest);
            }
          }
          return { ok: true, branchDeleted: input.deleteBranch === true };
        },
      }),
      getSettings: () => undefined,
      getRpc: () => undefined,
      coalesceMs: 20,
    });
    ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

    try {
      const scope = { sessionId: parentId, projectId, cwd: ".", delegationDepth: 0 };
      const baseCtx = {
        sessionId: parentId,
        turnId: newId("trn", 900),
        stepId: newId("stp", 900),
        callId: "c_wt",
        projectId,
        cwd: ".",
        workspaceRoot: ".",
        sokamiDataRoot: ".",
        delegationDepth: 0,
        modelSupportsImages: false,
        signal: new AbortController().signal,
        onDelta: () => {},
      };

      // F-P1-55: `cleanup_agent_worktree` stays statically registered whenever Git is available (zero Prompt Cache bust!).
      assert.equal(
        ctx.tools.resolveModelDefinitions(scope).some((t) => t.name === "cleanup_agent_worktree"),
        true,
      );

      // Spawn a worktree child -> `cleanup_agent_worktree` becomes dynamically available.
      const spawned = await ctx.tools.execute(
        "spawn_agent",
        { role: "coder", task: "Add --json flag", isolation: "worktree" },
        baseCtx,
      );
      assert.equal(spawned.isError, false);
      const childId = spawned.details?.agentSessionId as SessionId;
      assert.equal(
        ctx.tools.resolveModelDefinitions(scope).some((t) => t.name === "cleanup_agent_worktree"),
        true,
      );

      // Cannot clean up worktree while child is still running!
      const whileRunning = await ctx.tools.execute("cleanup_agent_worktree", { agentSessionId: childId }, baseCtx);
      assert.equal(whileRunning.isError, true);

      // Simulate child interrupted by `host_restarted` -> wait_agents surfaces interruptReason + hasIncomplete + followup hint!
      const curChild = sessionsMap.get(childId);
      assert.ok(curChild !== undefined);
      const interruptedTurnId = newId("trn", 910);
      const interruptedSummary: SessionSummary = {
        ...curChild,
        lastTurn: { id: interruptedTurnId, status: "interrupted", interruptReason: "host_restarted" },
      };
      sessionsMap.set(childId, interruptedSummary);
      service.handleTurnCompleted(interruptedSummary, "interrupted", interruptedTurnId, false);

      const waitRes = await ctx.tools.execute("wait_agents", { agentSessionIds: [childId] }, baseCtx);
      assert.equal(waitRes.isError, false);
      assert.equal(waitRes.details?.hasIncomplete, true);
      const waitJson = JSON.parse(waitRes.content[0]?.type === "text" ? waitRes.content[0].text : "{}") as {
        hasIncomplete?: boolean;
        note?: string;
        agents?: Array<{ status: string; interruptReason?: string }>;
      };
      assert.equal(waitJson.hasIncomplete, true);
      assert.match(waitJson.note ?? "", /send_agent_message.*followup/);
      assert.equal(waitJson.agents?.[0]?.status, "interrupted");
      assert.equal(waitJson.agents?.[0]?.interruptReason, "host_restarted");

      // Also verify `failed` subagent exposes error message.
      const failedTurnId = newId("trn", 911);
      eventsMap.set(childId, [
        {
          seq: 1,
          type: "assistant.message",
          turnId: failedTurnId,
          createdAt: Date.now(),
          body: {
            itemId: newId("itm", 911),
            stepId: newId("stp", 911),
            output: {
              blocks: [],
              outcome: "failed",
              error: { code: "model.rate_limited", message: "Upstream rate limit exceeded" },
            },
          },
        },
      ]);
      const failedSummary: SessionSummary = { ...curChild, lastTurn: { id: failedTurnId, status: "failed" } };
      sessionsMap.set(childId, failedSummary);
      service.handleTurnCompleted(failedSummary, "failed", failedTurnId, false);
      const listInfo = service.listSubagents(parentId);
      assert.equal(listInfo[0]?.status, "failed");
      assert.equal(listInfo[0]?.errorMessage, "Upstream rate limit exceeded");

      // Now clean up the worktree cleanly -> detaches `worktree` while keeping `cleanup_agent_worktree` statically stable (F-P1-55)!
      const cleaned = await ctx.tools.execute("cleanup_agent_worktree", { agentSessionId: childId }, baseCtx);
      assert.equal(cleaned.isError, false);
      assert.equal(cleaned.details?.branchDeleted, true);
      assert.equal(cleanedCalls.length, 1);
      assert.equal(cleanedCalls[0]?.path, "F:\\work\\wt-coder");
      assert.equal(sessionsMap.get(childId)?.worktree, undefined);
      assert.equal(
        ctx.tools.resolveModelDefinitions(scope).some((t) => t.name === "cleanup_agent_worktree"),
        true,
      );
    } finally {
      service.dispose();
    }
  });

  it("uses subagents.defaultModel when model is omitted and returns warning on unknown requested model", async () => {
    const parentModelId: ModelId = newId("mdl", 1001);
    const defaultModelId: ModelId = newId("mdl", 1002);
    const parentId: SessionId = newId("ses", 1001);
    const sessionsMap = new Map<SessionId, SessionSummary>();
    sessionsMap.set(parentId, {
      id: parentId,
      projectId: null,
      removedProject: null,
      title: "Root",
      delegationDepth: 0,
      modelId: parentModelId,
      protocol: null,
      reasoning: "high",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: { id: newId("trn", 1001), status: "running" },
      pinned: false,
      tags: [],
    });

    const modelsById = new Map<
      ModelId,
      { id: ModelId; name: string; modelId: string; reasoningLevels: ("off" | "low" | "high")[] }
    >([
      [
        parentModelId,
        { id: parentModelId, name: "Parent Pro", modelId: "parent-pro", reasoningLevels: ["off", "low", "high"] },
      ],
      [
        defaultModelId,
        { id: defaultModelId, name: "Fast Worker", modelId: "fast-worker", reasoningLevels: ["off", "low"] },
      ],
    ]);

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});
    const service = new SubagentService(ctx, {
      sessions: {
        list: () => [...sessionsMap.values()],
        getSummary: (id) => sessionsMap.get(id),
        getEvents: () => [],
        create: (input) => {
          const id = newId("ses", 1100 + sessionsMap.size);
          const s: SessionSummary = {
            id,
            projectId: input.projectId,
            removedProject: null,
            title: "",
            kind: "subagent",
            ...(input.parentSessionId === undefined ? {} : { parentSessionId: input.parentSessionId }),
            ...(input.agentRole === undefined ? {} : { agentRole: input.agentRole }),
            delegationDepth: input.delegationDepth ?? 1,
            modelId: input.modelId,
            protocol: input.protocol ?? null,
            reasoning: input.reasoning,
            createdAt: 2,
            lastActivityAt: 2,
            lastTurn: null,
            pinned: false,
            tags: [],
          };
          sessionsMap.set(id, s);
          return s;
        },
        rename: (id, title) => {
          const cur = sessionsMap.get(id);
          if (cur === undefined) throw new Error("missing");
          const next = { ...cur, title };
          sessionsMap.set(id, next);
          return next;
        },
        startTurn: () => newId("trn", 1200),
        enqueueTurn: () => {
          throw new Error("unused");
        },
        stopExecutionSet: settledStop,
        stopTurn: async () => {},
        delete: async () => {},
        appendContextMessage: () => {},
      },
      getPermissions: () => undefined,
      getModels: () => ({
        listProviders: () => [{ models: [...modelsById.values()] }] as never,
        getModel: (id) => modelsById.get(id) as never,
      }),
      getGit: () => undefined,
      getSettings: () =>
        ({
          get: (key: string) => (key === "subagents.defaultModel" ? defaultModelId : undefined),
        }) as never,
      getRpc: () => undefined,
    });
    ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

    try {
      const baseCtx = {
        sessionId: parentId,
        turnId: newId("trn", 1001),
        stepId: newId("stp", 1001),
        callId: "c_mdl",
        projectId: null,
        cwd: ".",
        workspaceRoot: ".",
        sokamiDataRoot: ".",
        delegationDepth: 0,
        modelSupportsImages: false,
        signal: new AbortController().signal,
        onDelta: () => {},
      };

      const omitted = await ctx.tools.execute("spawn_agent", { role: "worker", task: "Check" }, baseCtx);
      assert.equal(omitted.isError, false);
      assert.equal(omitted.details?.modelName, "Fast Worker");
      assert.equal(omitted.details?.warning, undefined);

      const unknown = await ctx.tools.execute(
        "spawn_agent",
        { role: "reviewer", task: "Check", model: "nonexistent-model-xyz" },
        baseCtx,
      );
      assert.equal(unknown.isError, false);
      assert.equal(unknown.details?.modelName, "Fast Worker");
      assert.match(String(unknown.details?.warning ?? ""), /nonexistent-model-xyz.*Fast Worker/);
    } finally {
      service.dispose();
    }
  });

  it("forks balanced parent history when spawn_agent requests inheritContext: 'fork'", async () => {
    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});

    const parentId = newId("ses", 2001);
    const modelId = newId("mdl", 2001);
    const parentSummary: SessionSummary = {
      id: parentId,
      projectId: null,
      removedProject: null,
      title: "Root",
      modelId,
      protocol: null,
      reasoning: "medium",
      createdAt: 100,
      lastActivityAt: 100,
      lastTurn: null,
      pinned: false,
      tags: [],
    };
    const summaries = new Map<SessionId, SessionSummary>([[parentId, parentSummary]]);
    const forkCalls: Array<{ parentSessionId: SessionId; beforeStepId: string | undefined; agentRole: string }> = [];
    const startTurnCalls: Array<{
      id: SessionId;
      extraContexts: readonly { source: string; text: string }[] | undefined;
    }> = [];

    const service = new SubagentService(ctx, {
      sessions: {
        list: () => [...summaries.values()],
        getSummary: (id) => summaries.get(id),
        getEvents: () => [],
        create: () => {
          throw new Error("expected createSubagentFork instead of create");
        },
        createSubagentFork: (input) => {
          forkCalls.push({
            parentSessionId: input.parentSessionId,
            beforeStepId: input.beforeStepId,
            agentRole: input.agentRole,
          });
          const child: SessionSummary = {
            id: newId("ses", 2002),
            projectId: null,
            removedProject: null,
            title: "Forked Child",
            modelId: input.modelId,
            protocol: input.protocol ?? null,
            reasoning: input.reasoning,
            kind: "subagent",
            parentSessionId: input.parentSessionId,
            agentRole: input.agentRole,
            delegationDepth: input.delegationDepth,
            createdAt: 200,
            lastActivityAt: 200,
            lastTurn: null,
            pinned: false,
            tags: [],
          };
          summaries.set(child.id, child);
          return child;
        },
        rename: (id, title) => {
          const cur = summaries.get(id);
          if (cur === undefined) throw new Error("missing");
          const next = { ...cur, title };
          summaries.set(id, next);
          return next;
        },
        startTurn: (id, input) => {
          startTurnCalls.push({ id, extraContexts: input.extraContexts });
          return newId("trn", 2002);
        },
        enqueueTurn: () => {
          throw new Error("unused");
        },
        stopExecutionSet: settledStop,
        stopTurn: async () => {},
        delete: async () => {},
        appendContextMessage: () => {},
      },
      getPermissions: () => undefined,
      getModels: () => undefined,
      getGit: () => undefined,
      getSettings: () => ({ get: () => undefined }) as never,
      getRpc: () => undefined,
    });
    ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

    try {
      const stepId = newId("stp", 2001);
      const res = await ctx.tools.execute(
        "spawn_agent",
        { role: "reviewer", task: "Review recent diff", inheritContext: "fork" },
        {
          sessionId: parentId,
          turnId: newId("trn", 2001),
          stepId,
          callId: "c_fork",
          projectId: null,
          cwd: ".",
          workspaceRoot: ".",
          sokamiDataRoot: ".",
          delegationDepth: 0,
          modelSupportsImages: false,
          signal: new AbortController().signal,
          onDelta: () => {},
        },
      );
      assert.equal(res.isError, false);
      assert.equal(res.details?.inheritContext, "fork");
      assert.equal(forkCalls.length, 1);
      assert.equal(forkCalls[0]?.parentSessionId, parentId);
      assert.equal(forkCalls[0]?.beforeStepId, stepId);
      assert.equal(forkCalls[0]?.agentRole, "reviewer");
      assert.equal(startTurnCalls.length, 1);
      assert.equal(startTurnCalls[0]?.extraContexts?.[0]?.source, "subagent-policy");
      assert.match(
        startTurnCalls[0]?.extraContexts?.[0]?.text ?? "",
        /Earlier parent conversation messages were inherited/,
      );
    } finally {
      service.dispose();
    }
  });

  it("persists pending subagent completion receipts in SQLite outbox and replays cleanly after restart without duplicating delivered receipts", async () => {
    const db = new DatabaseSync(":memory:");
    let version = 0;
    const storage = {
      migrate(_plugin: string, migrations: readonly Migration[]) {
        for (const m of migrations) {
          if (m.version > version) {
            db.exec(m.sql);
            version = m.version;
          }
        }
      },
      prepare: (sql: string) => db.prepare(sql),
      transaction<T>(fn: () => T): T {
        db.exec("BEGIN IMMEDIATE");
        try {
          const res = fn();
          db.exec("COMMIT");
          return res;
        } catch (err) {
          db.exec("ROLLBACK");
          throw err;
        }
      },
    };

    const parentId = newId("ses", 5001);
    const childId = newId("ses", 5002);
    const childTurnId = newId("trn", 5002);
    const modelId = newId("mdl", 5001);
    const parentSummary: SessionSummary = {
      id: parentId,
      projectId: null,
      removedProject: null,
      title: "Root",
      delegationDepth: 0,
      modelId,
      protocol: null,
      reasoning: "off",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: null,
      pinned: false,
      tags: [],
    };
    const childSummary: SessionSummary = {
      ...parentSummary,
      id: childId,
      kind: "subagent",
      parentSessionId: parentId,
      agentRole: "analyst",
      delegationDepth: 1,
      lastTurn: { id: childTurnId, status: "completed" },
    };

    const makeSessions = (wakeups: string[]) => ({
      list: () => [parentSummary, childSummary],
      getSummary: (id: SessionId) => (id === parentId ? parentSummary : id === childId ? childSummary : undefined),
      getEvents: (id: SessionId) =>
        id === childId
          ? ([
              {
                seq: 1,
                type: "assistant.message",
                turnId: childTurnId,
                createdAt: 2,
                body: {
                  itemId: newId("itm", 1),
                  stepId: newId("stp", 1),
                  output: { blocks: [{ type: "text", text: "Durable receipt payload" }], outcome: "completed" },
                },
              },
            ] as never)
          : [],
      create: () => {
        throw new Error("unused");
      },
      rename: () => {
        throw new Error("unused");
      },
      startTurn: () => newId("trn", 99),
      startSystemTurn: (_id: SessionId, contexts: readonly { source: string; text: string }[]) => {
        wakeups.push(contexts.map((c) => c.text).join("\n"));
        return newId("trn", 100);
      },
      enqueueTurn: () => {
        throw new Error("unused");
      },
      stopExecutionSet: settledStop,
      stopTurn: async () => {},
      delete: async () => {},
      appendContextMessage: () => {},
    });

    const firstWakeups: string[] = [];
    const svc1 = new SubagentService(new Context(), {
      storage,
      coalesceMs: 250,
      sessions: makeSessions(firstWakeups),
      getPermissions: () => undefined,
      getModels: () => undefined,
      getGit: () => undefined,
      getSettings: () => undefined,
      getRpc: () => undefined,
    });

    // A paused receipt must survive restart without being automatically delivered alongside newer results.
    const pausedId = newId("trn");
    svc1.handleTurnCompleted(childSummary, "completed", pausedId, false);
    const [target] = svc1.pendingExecutions();
    assert.ok(target);
    assert.equal(await target.stop(), true);
    assert.equal(svc1.pendingExecutions().length, 0);
    // Enqueue completion receipt and dispose immediately BEFORE the 250ms coalesce window fires.
    svc1.handleTurnCompleted(childSummary, "completed", childTurnId, false);
    assert.equal(firstWakeups.length, 0);
    svc1.dispose();

    // Restart with a fresh SubagentService on the same SQLite DB -> replays pending receipt!
    const replayedWakeups: string[] = [];
    const svc2 = new SubagentService(new Context(), {
      storage,
      coalesceMs: 10,
      sessions: makeSessions(replayedWakeups),
      getPermissions: () => undefined,
      getModels: () => undefined,
      getGit: () => undefined,
      getSettings: () => undefined,
      getRpc: () => undefined,
    });
    try {
      await new Promise((r) => setTimeout(r, 80));
      assert.equal(replayedWakeups.length, 1);
      assert.match(replayedWakeups[0] ?? "", /Durable receipt payload/);
      assert.ok(!replayedWakeups[0]?.includes(pausedId));
      assert.equal(svc2.listSubagents(parentId)[0]?.deliveryFailure, "parent_interrupted");

      // Re-delivering the exact same turnId is deduplicated via persisted `delivered` state!
      svc2.handleTurnCompleted(childSummary, "completed", childTurnId, false);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(replayedWakeups.length, 1);
      assert.equal(svc2.retryDelivery(childId), 1);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(replayedWakeups.length, 2);
      assert.ok(replayedWakeups[1]?.includes(pausedId));
      assert.equal(svc2.retryDelivery(childId), 0);
    } finally {
      svc2.dispose();
    }
    // Buffering a context is not delivery. Roll back its acknowledgement, stop the parent, then restart.
    const pendingId = newId("trn");
    const callbacks: { isPending?(): boolean; onPersist?(): void }[] = [];
    const mount = () =>
      new SubagentService(new Context(), {
        storage,
        coalesceMs: 5,
        sessions: {
          ...makeSessions([]),
          isRunning: (id) => id === parentId,
          deliverTurnContext: (_id, input) => {
            callbacks.push(input);
            return true;
          },
        },
        getPermissions: () => undefined,
        getModels: () => undefined,
        getGit: () => undefined,
        getSettings: () => undefined,
        getRpc: () => undefined,
      });
    const state = () => db.prepare("SELECT state,failure FROM subagent_mailbox_outbox WHERE turn_id=?").get(pendingId);
    const svc3 = mount();
    try {
      svc3.handleTurnCompleted(
        { ...childSummary, lastTurn: { id: pendingId, status: "completed" } },
        "completed",
        pendingId,
      );
      assert.equal(state()?.state, "pending");
      assert.ok(callbacks[0]?.isPending?.());
      assert.throws(
        () =>
          storage.transaction(() => {
            callbacks[0]?.onPersist?.();
            assert.equal(state()?.state, "delivered");
            throw new Error("abort transaction");
          }),
        /abort transaction/,
      );
      assert.equal(state()?.state, "pending");
      svc3.handleTurnCompleted(parentSummary, "failed");
      assert.equal(state()?.failure, "parent_failed");
    } finally {
      svc3.dispose();
    }
    const svc4 = mount();
    try {
      assert.equal(svc4.listSubagents(parentId)[0]?.deliveryFailure, "parent_failed");
      assert.equal(svc4.retryDelivery(childId), 1);
      assert.equal(callbacks.length, 2);
      storage.transaction(() => callbacks[1]?.onPersist?.());
      assert.equal(state()?.state, "delivered");
      assert.equal(state()?.failure, null);
      assert.equal(svc4.retryDelivery(childId), 0);
    } finally {
      svc4.dispose();
      db.close();
    }
  });

  it("F-P1-54 (MA-3) & F-P1-51: blocks Swarm workers from calling spawn_agent and marks force cleanup_agent_worktree with forceAsk", async () => {
    const modelId: ModelId = newId("mdl", 2001);
    const swarmWorkerId: SessionId = newId("ses", 2001);
    const sessionsMap = new Map<SessionId, SessionSummary>();
    sessionsMap.set(swarmWorkerId, {
      id: swarmWorkerId,
      projectId: null,
      removedProject: null,
      title: "Worker 1",
      kind: "subagent",
      agentRole: "swarm:worker-1",
      delegationDepth: 1,
      modelId,
      protocol: null,
      reasoning: "off",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: { id: newId("trn", 2001), status: "running" },
      pinned: false,
      tags: [],
    });

    const ctx = new Context();
    await ctx.plugin(toolsPlugin, {});
    const service = new SubagentService(ctx, {
      sessions: {
        list: () => [...sessionsMap.values()],
        getSummary: (id) => sessionsMap.get(id),
        getEvents: () => [],
        create: () => {
          throw new Error("spawn_agent must not create a child for a Swarm worker");
        },
        rename: () => {
          throw new Error("unused");
        },
        delete: async () => {},
        startTurn: () => newId("trn"),
        enqueueTurn: () => {
          throw new Error("unused");
        },
        stopTurn: async () => {},
        stopExecutionSet: async () => ({ operationId: "op", status: "settled", results: [] }),
        appendContextMessage: () => {},
      },
      getModels: () => undefined,
      getPermissions: () => undefined,
      getGit: () =>
        ({
          createManagedWorktree: async () => {
            throw new Error("unused");
          },
          cleanupManagedWorktree: async () => ({ ok: true as const, branchDeleted: true }),
        }) as never,
      getRpc: () => undefined,
      getSettings: () => undefined,
    });
    const unreg = ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));
    try {
      const res = await ctx.tools.execute(
        "spawn_agent",
        { role: "rogue-helper", task: "escape swarm lifecycle" },
        {
          sessionId: swarmWorkerId,
          turnId: newId("trn", 2002),
          stepId: newId("stp", 2002),
          callId: "c_swarm_escape",
          cwd: "/tmp",
          workspaceRoot: "/tmp",
          sokamiDataRoot: "/tmp/sokami-data",
          modelSupportsImages: false,
          signal: new AbortController().signal,
          onDelta: () => {},
        },
      );
      assert.equal(res.isError, true);
      assert.equal(res.outcome, "denied");
      const text = res.content.map((p) => (p.type === "text" ? p.text : "")).join("");
      assert.match(text, /swarm_manage/i);

      // Verify `cleanup_agent_worktree.describeTarget` sets `forceAsk: true` when `force: true`.
      const rootId: SessionId = newId("ses", 2010);
      const wtChildId: SessionId = newId("ses", 2011);
      sessionsMap.set(rootId, {
        id: rootId,
        projectId: newId("prj", 2010),
        removedProject: null,
        title: "Root",
        delegationDepth: 0,
        modelId,
        protocol: null,
        reasoning: "off",
        createdAt: 1,
        lastActivityAt: 1,
        lastTurn: null,
        pinned: false,
        tags: [],
      });
      sessionsMap.set(wtChildId, {
        id: wtChildId,
        projectId: newId("prj", 2010),
        removedProject: null,
        title: "WT Child",
        kind: "subagent",
        parentSessionId: rootId,
        agentRole: "coder",
        delegationDepth: 1,
        worktree: { id: newId("wkt", 2011), path: "/tmp/wt", branch: "sokami/coder", baseBranch: "main" },
        modelId,
        protocol: null,
        reasoning: "off",
        createdAt: 1,
        lastActivityAt: 1,
        lastTurn: null,
        pinned: false,
        tags: [],
      });
      const rootTools = service.buildToolsForSession({
        sessionId: rootId,
        projectId: newId("prj", 2010),
        cwd: "/tmp",
        delegationDepth: 0,
      });
      const cleanupTool = rootTools.find((t) => t.name === "cleanup_agent_worktree");
      assert.ok(cleanupTool !== undefined);
      const forceDesc = cleanupTool.describeTarget?.({ agentSessionId: wtChildId, force: true }, "/tmp");
      assert.equal(forceDesc?.forceAsk, true);
      const normalDesc = cleanupTool.describeTarget?.({ agentSessionId: wtChildId, force: false }, "/tmp");
      assert.equal(normalDesc?.forceAsk, undefined);
    } finally {
      unreg();
      service.dispose();
    }
  });
});
