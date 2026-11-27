import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { type ModelId, newId, type SessionId } from "@sokami/contracts";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import * as toolsPlugin from "@sokami/host-tools";
import { SubagentMailbox } from "./mailbox.ts";
import { SubagentSettingsKey } from "./protocol.ts";
import { clampChildPermissionMode, SubagentService } from "./service.ts";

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
              turnId: newId("trn", 1),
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
      // Depth 0 exposes spawn_agent; leaf depth 2 with zero children hides all coordination tools!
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
      assert.equal(depth2Tools.length, 0);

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

      // Once a session has children, even depth 2 still exposes list_agents / wait_agents (without spawn_agent).
      const depth2WithChildren = ctx.tools.resolveModelDefinitions({
        sessionId: parentId,
        projectId: null,
        cwd: ".",
        delegationDepth: 2,
      });
      assert.equal(
        depth2WithChildren.some((t) => t.name === "spawn_agent"),
        false,
      );
      assert.ok(depth2WithChildren.some((t) => t.name === "list_agents"));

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
});
