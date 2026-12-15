import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { type ModelId, newId, type ProjectId, type SessionId, type StepId, type TurnId } from "@sokami/contracts";
import type { PermissionMode } from "@sokami/host-permissions/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { Migration } from "@sokami/host-storage";
import { expandWorkerNames, parseMentions, validateWorkerName, wouldCreateTaskCycle } from "./mentions.ts";
import { SwarmService } from "./service.ts";

function makeInMemoryStorage() {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  let version = 0;
  return {
    db,
    migrate(_plugin: string, migrations: readonly Migration[]) {
      for (const m of migrations) {
        if (m.version > version) {
          db.exec(m.sql);
          version = m.version;
        }
      }
    },
    prepare(sql: string) {
      return db.prepare(sql);
    },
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
}

function makeHarness(
  options: {
    startTime?: number;
    rootWorktreePath?: string;
    failWorktreeAtCall?: number;
    stop?: (id: SessionId) => "fail" | "pending" | "jobFailed" | "exit";
    settings?: Record<string, unknown>;
  } = {},
) {
  let clock = options.startTime ?? 1_700_000_000_000;
  const ctx = new Context();
  const storage = makeInMemoryStorage();
  const projectId: ProjectId = newId("prj");
  const modelA: ModelId = newId("mdl");
  const modelB: ModelId = newId("mdl");
  const modelNoReason: ModelId = newId("mdl");
  const rootId: SessionId = newId("ses");
  const sessionsMap = new Map<SessionId, SessionSummary>();
  const deletedSessions: SessionId[] = [];
  const sessionModes = new Map<SessionId, PermissionMode>([[rootId, "full_access"]]);
  const running = new Set<SessionId>();
  const wakeups: { sessionId: SessionId; text: string; mode: "live" | "system" }[] = [];
  const createdWorktrees: string[] = [];
  const cleanedWorktrees: { path: string; force: boolean }[] = [];
  const rpcUpdates: unknown[] = [];
  const settingsMap = new Map<string, unknown>(Object.entries(options.settings ?? {}));
  let wtCalls = 0;

  const mkSummary = (id: SessionId, overrides: Partial<SessionSummary> = {}): SessionSummary =>
    ({
      id,
      projectId,
      modelId: modelA,
      protocol: null,
      reasoning: "medium",
      title: "Root Session",
      kind: "root",
      delegationDepth: 0,
      createdAt: clock,
      updatedAt: clock,
      lastTurn: null,
      ...overrides,
    }) as SessionSummary;

  sessionsMap.set(
    rootId,
    mkSummary(
      rootId,
      options.rootWorktreePath !== undefined
        ? {
            worktree: {
              id: newId("wkt"),
              path: options.rootWorktreePath,
              branch: "sokami/root-branch",
              baseBranch: "main",
            },
          }
        : {},
    ),
  );

  // Mirror real `PermissionService.initSessionMode`: return early when a row exists unless `override === true`!
  const initSessionMode = (
    sessionId: SessionId,
    mode?: PermissionMode,
    opts?: { override?: boolean },
  ): PermissionMode => {
    const existing = sessionModes.get(sessionId);
    if (existing !== undefined && opts?.override !== true) return existing;
    const resolved = mode ?? "full_access";
    sessionModes.set(sessionId, resolved);
    return resolved;
  };

  const service = new SwarmService(ctx, {
    storage,
    now: () => clock,
    coalesceMs: 10,
    maxCoalesceMs: 40,
    watchdogIntervalMs: 0,
    sessions: {
      getSummary: (id: SessionId) => sessionsMap.get(id),
      isRunning: (id: SessionId) => running.has(id),
      isCompacting: () => false,
      create: (input: {
        projectId: ProjectId | null;
        modelId: ModelId;
        protocol?: SessionSummary["protocol"];
        reasoning: SessionSummary["reasoning"];
        kind?: SessionSummary["kind"];
        parentSessionId?: SessionId;
        agentRole?: string;
        delegationDepth?: number;
        worktree?: SessionSummary["worktree"];
      }) => {
        const id = newId("ses");
        const s = mkSummary(id, {
          projectId: input.projectId,
          modelId: input.modelId,
          protocol: input.protocol ?? null,
          reasoning: input.reasoning,
          kind: input.kind ?? "subagent",
          ...(input.parentSessionId !== undefined ? { parentSessionId: input.parentSessionId } : {}),
          ...(input.agentRole !== undefined ? { agentRole: input.agentRole } : {}),
          ...(input.delegationDepth !== undefined ? { delegationDepth: input.delegationDepth } : {}),
          ...(input.worktree !== undefined ? { worktree: input.worktree } : {}),
        });
        sessionsMap.set(id, s);
        // Simulate synchronous `sessions/created` listener initializing permission from root ceiling (`full_access`).
        initSessionMode(id, "full_access");
        return s;
      },
      delete: async (id: SessionId) => {
        deletedSessions.push(id);
        sessionsMap.delete(id);
        running.delete(id);
      },
      updateMeta: (id: SessionId, patch: { worktree?: SessionSummary["worktree"] | null }) => {
        const prev = sessionsMap.get(id);
        if (prev !== undefined && patch.worktree === null) {
          const { worktree: _drop, ...rest } = prev;
          sessionsMap.set(id, rest as SessionSummary);
        }
        return sessionsMap.get(id) as SessionSummary;
      },
      rename: (id: SessionId, title: string) => {
        const prev = sessionsMap.get(id);
        if (prev) sessionsMap.set(id, { ...prev, title });
        return sessionsMap.get(id) as SessionSummary;
      },
      setModel: (
        id: SessionId,
        modelId: ModelId,
        reasoning: SessionSummary["reasoning"],
        protocol: SessionSummary["protocol"] = null,
      ) => {
        const prev = sessionsMap.get(id) as SessionSummary;
        const next = { ...prev, modelId, reasoning, protocol };
        sessionsMap.set(id, next);
        return next;
      },
      stopTurn: async (id: SessionId) => {
        running.delete(id);
      },
      stopExecutionSet: async (scope: ReadonlySet<SessionId>) => {
        const results = [];
        for (const id of scope) {
          const status = options.stop?.(id);
          if (status === "fail") results.push({ sessionId: id, kind: "turn", id: "turn", state: "failed" });
          else if (status !== "pending") running.delete(id);
          if (status === "jobFailed") results.push({ sessionId: id, kind: "job", id: "shell", state: "failed" });
        }
        for (const target of service.pendingExecutions()) {
          if (scope.has(target.sessionId)) await target.stop();
        }
        return { operationId: "test", status: "settled", results };
      },
      appendContextMessage: (id: SessionId, item: { text: string }) => {
        wakeups.push({ sessionId: id, text: item.text, mode: "live" });
      },
      deliverTurnContext: (id: SessionId, item: { text: string; onPersist?: () => void }) => {
        wakeups.push({ sessionId: id, text: item.text, mode: "live" });
        item.onPersist?.();
        return true;
      },
      startSystemTurn: (id: SessionId, items: readonly { text: string; onPersist?: () => void }[]) => {
        running.add(id);
        for (const item of items) item.onPersist?.();
        wakeups.push({ sessionId: id, text: items.map((i) => i.text).join("\n"), mode: "system" });
        return newId("trn") as TurnId;
      },
      startTurn: (id: SessionId, input: { text: string; onTurnPersist?: (turnId: TurnId) => void }) => {
        running.add(id);
        const turnId = newId("trn") as TurnId;
        input.onTurnPersist?.(turnId);
        wakeups.push({ sessionId: id, text: input.text, mode: "system" });
        return turnId;
      },
    } as unknown as ConstructorParameters<typeof SwarmService>[1]["sessions"],
    getPermissions: () => ({
      getMode: (id: SessionId) => sessionModes.get(id) ?? "full_access",
      initSessionMode,
      listPending: () => ({ approvals: [], clarifications: [], plans: [] }),
    }),
    getModels: () => ({
      getModel: (id) => {
        if (id === modelB) {
          return { id: modelB, modelId: "m-b", name: "Model B", reasoningLevels: ["low", "high"] } as never;
        }
        if (id === modelNoReason) {
          return { id: modelNoReason, modelId: "m-nr", name: "NoReason", reasoningLevels: [] } as never;
        }
        return { id: modelA, modelId: "m-a", name: "Model A", reasoningLevels: ["low", "medium", "high"] } as never;
      },
      listProviders: () => [
        {
          name: "Test",
          models: [
            { id: modelA, modelId: "m-a", name: "Model A", reasoningLevels: ["low", "medium", "high"] },
            { id: modelB, modelId: "m-b", name: "Model B", reasoningLevels: ["low", "high"] },
            { id: modelNoReason, modelId: "m-nr", name: "NoReason", reasoningLevels: [] },
          ],
        } as never,
      ],
    }),
    getGit: () => ({
      createManagedWorktree: async (_pid, input) => {
        wtCalls += 1;
        if (options.failWorktreeAtCall === wtCalls) {
          throw new Error("simulated git worktree failure");
        }
        const wtPath = `F:\\work\\wt\\${input?.slug ?? "x"}-${wtCalls}`;
        createdWorktrees.push(wtPath);
        return {
          worktreeId: newId("wkt"),
          path: wtPath,
          branch: `sokami/${input?.slug ?? "x"}-${wtCalls}`,
          baseBranch: "main",
          headSha: "abc123",
          mainDirtyWarning: false,
        };
      },
      cleanupManagedWorktree: async (_pid, input) => {
        cleanedWorktrees.push({ path: input.path, force: input.force === true });
        if (input.ownerSessionId) {
          const owner = sessionsMap.get(input.ownerSessionId);
          if (owner) {
            const { worktree: _removed, ...rest } = owner;
            sessionsMap.set(owner.id, rest);
          }
        }
        return { ok: true as const, branchDeleted: true };
      },
    }),
    getSettings: () => ({ get: (key: string) => settingsMap.get(key) }) as never,
    getRpc: () => ({ notify: (_m, payload) => rpcUpdates.push(payload) }),
  });

  const makeExecCtx = (sessionId: SessionId) =>
    ({
      sessionId,
      turnId: newId("trn"),
      stepId: newId("stp") as StepId,
      cwd: "F:\\work\\repo",
      signal: new AbortController().signal,
    }) as never;

  return {
    service,
    storage,
    rootId,
    projectId,
    modelA,
    modelB,
    modelNoReason,
    sessionsMap,
    deletedSessions,
    sessionModes,
    settingsMap,
    running,
    wakeups,
    createdWorktrees,
    cleanedWorktrees,
    rpcUpdates,
    mkSummary,
    makeExecCtx,
    advance: (ms: number) => {
      clock += ms;
    },
    close: () => {
      service.dispose();
      storage.db.close();
    },
  };
}

describe("@sokami/host-swarm mentions & naming", () => {
  it("validates worker names and rejects reserved names", () => {
    assert.equal(validateWorkerName("alice").ok, true);
    assert.equal(validateWorkerName("api-1_test").ok, true);
    assert.equal(validateWorkerName("all").ok, false);
    assert.equal(validateWorkerName("coordinator").ok, false);
    assert.equal(validateWorkerName("coordinator-1").ok, false);
    assert.equal(validateWorkerName("Alice").ok, false);
    assert.equal(validateWorkerName("a".repeat(25)).ok, false);
  });

  it("expands sharded names for tasks and n copies, rejecting both simultaneously", () => {
    const sharded = expandWorkerNames("rev", { tasks: ["src/a.ts", "src/b.ts"] });
    assert.equal(sharded.ok, true);
    if (sharded.ok) {
      assert.deepEqual(sharded.specs, [
        { name: "rev-1", sliceTarget: "src/a.ts" },
        { name: "rev-2", sliceTarget: "src/b.ts" },
      ]);
    }
    const copies = expandWorkerNames("coder", { n: 3 });
    assert.equal(copies.ok, true);
    if (copies.ok)
      assert.deepEqual(
        copies.specs.map((s) => s.name),
        ["coder-1", "coder-2", "coder-3"],
      );

    assert.equal(expandWorkerNames("x", { n: 2, tasks: ["a.ts"] }).ok, false);
    assert.equal(expandWorkerNames("x", { tasks: Array.from({ length: 17 }, (_, i) => `f${i}`) }).ok, false);
  });

  it("extracts @mentions ignoring fences (incl. 4-tick & unclosed), multi-tick inline spans, emails, and @scope/pkg", () => {
    const body = [
      "Hi @alice and @Coordinator, ignore foo@bar.com, @sokami/host-swarm, `@bob`, and ``@double``.",
      "Inline triple tick ` ``` ` should NOT swallow @real!",
      "````md",
      "```ts",
      "@inside_nested",
      "```",
      "````",
      "Also ping @all and @alice again.",
      "```js",
      "// unclosed fence @eof_ghost",
    ].join("\n");
    assert.deepEqual(parseMentions(body), ["alice", "coordinator", "real", "all"]);
  });

  it("detects task dependency cycles", () => {
    const edges = new Map<string, readonly string[]>([
      ["a", ["b"]],
      ["b", ["c"]],
    ]);
    assert.equal(wouldCreateTaskCycle("c", ["a"], edges), true);
    assert.equal(wouldCreateTaskCycle("d", ["a"], edges), false);
  });
});

describe("@sokami/host-swarm service", () => {
  it("creates team, spawns sharded worktree workers, wakes peer-to-peer via @mention, switches model, and cleans up worktree on kill", async () => {
    const h = makeHarness();
    try {
      const snap = h.service.ensureTeam(h.rootId, "Build Auth");
      assert.equal(snap.members.length, 1);
      assert.equal(snap.members[0]?.name, "coordinator");

      const added = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "dev",
        brief: "Implement slice (do NOT wake @coordinator from inside brief!)",
        workspace: "share",
        tasks: ["auth/login.ts", "auth/token.ts"],
      });
      assert.equal(added.length, 2);
      const dev1 = added[0];
      const dev2 = added[1];
      assert.ok(dev1 !== undefined && dev2 !== undefined);
      assert.equal(h.createdWorktrees.length, 2);

      // Flush scheduled initial wakeup deliveries — only dev-1 and dev-2 wake, NOT coordinator!
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(h.wakeups.length, 2);
      assert.ok(h.wakeups[0]?.text.includes('Swarm worker "@dev-1"'));

      // Direct peer-to-peer post from dev-1 mentioning @dev-2 (while dev-2 is idle).
      h.running.clear();
      h.service.handleTurnCompleted(dev1.sessionId, "completed");
      h.service.handleTurnCompleted(dev2.sessionId, "completed");
      const post = h.service.postMessage({
        swarmId: snap.team.id,
        senderName: "dev-1",
        senderKind: "agent",
        body: "@dev-2 please expose verifyToken() type",
      });
      assert.deepEqual(post.woken, ["dev-2"]);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(h.wakeups[h.wakeups.length - 1]?.sessionId, dev2.sessionId);

      // Switch model of idle dev-1 (reject while busy, succeed while waiting; leading `@` normalized).
      h.running.add(dev1.sessionId);
      assert.throws(() =>
        h.service.setMemberModel({
          swarmId: snap.team.id,
          name: "@dev-1",
          model: h.modelB,
          callerName: "coordinator",
        }),
      );
      h.running.delete(dev1.sessionId);
      const switched = h.service.setMemberModel({
        swarmId: snap.team.id,
        name: "@dev-1",
        model: h.modelB,
        callerName: "coordinator",
      });
      assert.equal(switched.modelName, "Model B");

      // Worker dev-1 cannot kill peer dev-2 that coordinator added.
      await assert.rejects(() => h.service.killMember({ swarmId: snap.team.id, name: "dev-2", callerName: "dev-1" }));

      // Coordinator kills dev-2: removes worktree AND clears `SessionSummary.worktree`.
      const killed = await h.service.killMember({ swarmId: snap.team.id, name: "dev-2", callerName: "coordinator" });
      assert.equal(killed.member.state, "killed");
      assert.equal(killed.worktreeRemoved, true);
      assert.equal(h.cleanedWorktrees.length, 1);
      assert.equal(h.sessionsMap.get(dev2.sessionId)?.worktree, undefined);

      // Killed worker cannot post or receive new task assignment.
      assert.throws(() =>
        h.service.postMessage({ swarmId: snap.team.id, senderName: "dev-2", senderKind: "agent", body: "@all hi" }),
      );
      assert.throws(() =>
        h.service.createTask({ swarmId: snap.team.id, title: "Nope", assignee: "dev-2", createdBy: "coordinator" }),
      );

      // Watchdog triggers nudge after threshold — wakes ONLY @coordinator (not @dev-1), capped at 2!
      h.running.clear();
      h.service.handleTurnCompleted(dev1.sessionId, "completed");
      assert.equal(h.service.runWatchdogTick(), 0);
      h.advance(200_000);
      const beforeWake = h.wakeups.length;
      assert.equal(h.service.runWatchdogTick(), 1);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(h.wakeups.length, beforeWake + 1);
      assert.equal(h.wakeups[h.wakeups.length - 1]?.sessionId, h.rootId);
      // Repeated tick without new messages does not spam nudge.
      assert.equal(h.service.runWatchdogTick(), 0);
      // Disabled setting stops watchdog.
      h.settingsMap.set("swarm.enabled", false);
      h.advance(500_000);
      assert.equal(h.service.runWatchdogTick(), 0);
      h.settingsMap.set("swarm.enabled", true);

      // Closing allows starting a fresh Swarm team later on the same root session.
      await h.service.closeSwarm(snap.team.id, { callerName: "coordinator" });
      const fresh = h.service.ensureTeam(h.rootId, "Second Wave");
      assert.notEqual(fresh.team.id, snap.team.id);
      assert.equal(fresh.team.status, "active");
    } finally {
      h.close();
    }
  });

  it("enforces monotonic permission clamping ({ override: true }), caller parentSessionId, and depth cap", async () => {
    const h = makeHarness({ settings: { "swarm.maxDepth": 2 } });
    try {
      const snap = h.service.ensureTeam(h.rootId, "Clamping");
      const [alice] = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "alice",
        brief: "Lead worker",
      });
      assert.ok(alice !== undefined);
      // Downgrade alice to `plan` while root stays `full_access`.
      h.sessionModes.set(alice.sessionId, "plan");

      const [helper] = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "alice",
        callerSessionId: alice.sessionId,
        name: "helper",
        brief: "Sub helper",
      });
      assert.ok(helper !== undefined);
      assert.equal(h.sessionModes.get(helper.sessionId), "plan");
      assert.equal(h.sessionsMap.get(helper.sessionId)?.parentSessionId, alice.sessionId);

      // Helper is at delegationDepth = 2 === maxDepth, so spawning deeper fails.
      await assert.rejects(
        () =>
          h.service.addMembers({
            swarmId: snap.team.id,
            addedBy: "helper",
            callerSessionId: helper.sessionId,
            name: "too-deep",
            brief: "Blocked",
          }),
        /depth cap/u,
      );
    } finally {
      h.close();
    }
  });

  it("stops pending-only wakeups before the interrupted turn flush without erasing board messages or later mentions", async () => {
    const h = makeHarness();
    try {
      const swarmId = h.service.ensureTeam(h.rootId, "Stop").team.id;
      const post = (body: string) => h.service.postMessage({ swarmId, senderName: "user", senderKind: "user", body });
      const old = post("@coordinator old");
      const [job] = h.service.pendingExecutions();
      assert.ok(job && job.sessionId === h.rootId && job.kind === "job");
      assert.equal(h.running.size, 0);
      h.service.handleTurnCompleted(h.rootId, "interrupted");
      assert.equal(await job.stop(), true);
      assert.equal(h.service.pendingExecutions().length, 0);
      assert.equal(h.storage.prepare("SELECT * FROM swarm_delivery_outbox").all().length, 0);
      assert.ok(h.service.buildSnapshot(swarmId).messages.some((m) => m.id === old.message.id));
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(h.wakeups.length, 0);
      post("@coordinator new");
      assert.equal(await job.stop(), false);
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(h.wakeups.length, 1);
      assert.match(h.wakeups[0]?.text ?? "", /@coordinator new/);
      assert.doesNotMatch(h.wakeups[0]?.text ?? "", /@coordinator old/);
    } finally {
      h.close();
    }
  });

  it("allows a new mention during stop confirmation and skips watchdog nudges until explicitly woken", async () => {
    const h = makeHarness();
    try {
      const swarmId = h.service.ensureTeam(h.rootId, "Stop").team.id;
      const [worker] = await h.service.addMembers({
        swarmId,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "builder",
        brief: "Build",
      });
      assert.ok(worker);
      h.service.createTask({ swarmId, title: "Open task", createdBy: "coordinator" });
      const post = (body: string) => h.service.postMessage({ swarmId, senderName: "user", senderKind: "user", body });
      post("@coordinator pause");
      const stop = () => h.service.stopMember({ swarmId, callerName: "user", name: "coordinator" });
      await stop();
      await new Promise((r) => setTimeout(r, 35));
      h.running.delete(worker.sessionId);
      h.service.handleTurnCompleted(worker.sessionId, "completed");
      h.advance(200_000);
      assert.equal(h.service.runWatchdogTick(), 0);
      post("@coordinator cancel");
      const stopping = stop();
      assert.deepEqual(post("@coordinator resume").woken, ["coordinator"]);
      await stopping;
      await new Promise((r) => setTimeout(r, 35));
      const deliveries = h.wakeups.filter((w) => w.sessionId === h.rootId);
      assert.equal(deliveries.length, 1);
      assert.match(deliveries[0]?.text ?? "", /@coordinator resume/);
      assert.doesNotMatch(deliveries[0]?.text ?? "", /@coordinator (pause|cancel)/);
    } finally {
      h.close();
    }
  });

  it("checks idle worker jobs before closing and leaves the coordinator running", async () => {
    let jobFailed = true;
    const stopped: SessionId[] = [];
    const h = makeHarness({
      stop: (id) => {
        stopped.push(id);
        return jobFailed ? "jobFailed" : "exit";
      },
    });
    try {
      const swarmId = h.service.ensureTeam(h.rootId, "Stop").team.id;
      const [worker] = await h.service.addMembers({
        swarmId,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "builder",
        brief: "Build",
      });
      assert.ok(worker);
      h.service.postMessage({ swarmId, senderName: "user", senderKind: "user", body: "@coordinator update" });
      h.running.add(h.rootId);
      await assert.rejects(h.service.closeSwarm(swarmId, { callerName: "user" }), { code: "swarm.member_busy" });
      assert.equal(h.service.buildSnapshot(swarmId).team.status, "active");
      assert.equal(h.service.pendingExecutions().length, 0);
      jobFailed = false;
      assert.equal((await h.service.closeSwarm(swarmId, { callerName: "user" })).status, "closed");
      assert.deepEqual(stopped, [worker.sessionId, worker.sessionId]);
      assert.ok(h.running.has(h.rootId));
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(h.wakeups.length, 0);
    } finally {
      h.close();
    }
  });

  it("keeps the team retryable when a worker rejects stopping or still runs after its reply", async () => {
    const pending = new Set<SessionId>();
    const failed = new Set<SessionId>();
    const h = makeHarness({ stop: (id) => (pending.has(id) ? "pending" : failed.has(id) ? "fail" : "exit") });
    try {
      const swarmId = h.service.ensureTeam(h.rootId, "Stop").team.id;
      const members = await h.service.addMembers({
        swarmId,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "test",
        brief: "Test",
        n: 3,
      });
      const [a, b, c] = members;
      assert.ok(a && b && c);
      for (const m of members) h.running.add(m.sessionId);
      pending.add(a.sessionId);
      failed.add(b.sessionId);
      await assert.rejects(h.service.stopMember({ swarmId, name: a.name, callerName: "user" }), {
        code: "swarm.member_busy",
      });
      await assert.rejects(h.service.killMember({ swarmId, name: b.name, callerName: "user" }), {
        code: "swarm.member_busy",
      });
      await assert.rejects(h.service.closeSwarm(swarmId, { callerName: "user" }), { code: "swarm.member_busy" });
      const partial = h.service.buildSnapshot(swarmId);
      assert.equal(partial.team.status, "active");
      assert.equal(partial.members.find((m) => m.name === c.name)?.state, "stopped");
      for (const member of [a, b]) assert.equal(partial.members.find((m) => m.name === member.name)?.state, "working");
      failed.clear();
      pending.clear();
      assert.equal((await h.service.closeSwarm(swarmId, { callerName: "user" })).status, "closed");
    } finally {
      h.close();
    }
  });

  it("prevents coordinator spoofing by non-Swarm subagents and rejects self-stop deadlock", async () => {
    const h = makeHarness();
    try {
      const snap = h.service.ensureTeam(h.rootId, "Auth");
      const [alice] = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "alice",
        brief: "Worker",
      });
      assert.ok(alice !== undefined);

      const outsiderId = newId("ses");
      h.sessionsMap.set(
        outsiderId,
        h.mkSummary(outsiderId, { kind: "subagent", parentSessionId: h.rootId, agentRole: "researcher" }),
      );

      // F-P1-55: Non-Swarm spawn_agent subagent keeps the same static Swarm tool definitions for Prompt Cache stability,
      // while direct execution strictly rejects spoofing with `SwarmErrorCode.forbidden`.
      const outsiderTools = h.service.buildToolsForSession({ sessionId: outsiderId, projectId: h.projectId } as never);
      assert.equal(outsiderTools.length, 4);

      const tools = h.service.buildToolsForSession({ sessionId: alice.sessionId, projectId: h.projectId } as never);
      const manage = tools.find((t) => t.name === "swarm_manage");
      assert.ok(manage !== undefined);

      // Outsider spawn_agent subagent cannot spoof coordinator to rename or spawn.
      const spoofRes = await manage.execute({ action: "title", title: "Hijacked" }, h.makeExecCtx(outsiderId));
      assert.equal(spoofRes.isError, true);
      assert.equal(h.service.buildSnapshot(snap.team.id).team.title, "Auth");

      // Self-stop via tool rejects immediately instead of deadlocking.
      const selfStop = await manage.execute({ action: "stop", name: "alice" }, h.makeExecCtx(alice.sessionId));
      assert.equal(selfStop.isError, true);
      const missingNameStop = await manage.execute({ action: "stop" }, h.makeExecCtx(alice.sessionId));
      assert.equal(missingNameStop.isError, true);

      // P1-12: After closing the first Swarm on root, `swarm_manage` autoCreate starts a fresh active team.
      await h.service.closeSwarm(snap.team.id, { callerName: "user" });
      const rootTools = h.service.buildToolsForSession({ sessionId: h.rootId, projectId: h.projectId } as never);
      const rootManage = rootTools.find((t) => t.name === "swarm_manage");
      assert.ok(rootManage !== undefined);
      const reopenRes = await rootManage.execute({ action: "title", title: "Round 2" }, h.makeExecCtx(h.rootId));
      assert.equal(reopenRes.isError, false);
      const reopened = h.service.getSnapshot({ rootSessionId: h.rootId });
      assert.ok(reopened !== null && reopened.team.id !== snap.team.id && reopened.team.status === "active");
      assert.equal(reopened.team.title, "Round 2");
    } finally {
      h.close();
    }
  });

  it("rolls back all allocated worktrees atomically when a later shard fails", async () => {
    const h = makeHarness({ failWorktreeAtCall: 2 });
    try {
      const snap = h.service.ensureTeam(h.rootId, "Atomic Shards");
      await assert.rejects(
        () =>
          h.service.addMembers({
            swarmId: snap.team.id,
            addedBy: "coordinator",
            callerSessionId: h.rootId,
            name: "s",
            brief: "Shard work",
            workspace: "worktree",
            tasks: ["a.ts", "b.ts"],
          }),
        /simulated git worktree failure/u,
      );
      // Shard 1 worktree was force-cleaned during rollback; 0 workers or tasks persisted!
      assert.equal(h.createdWorktrees.length, 1);
      assert.equal(h.cleanedWorktrees.length, 1);
      assert.equal(h.cleanedWorktrees[0]?.force, true);
      const after = h.service.buildSnapshot(snap.team.id);
      assert.equal(after.members.length, 1);
      assert.equal(after.tasks.length, 0);
    } finally {
      h.close();
    }
  });

  it("protects coordinator root worktree and uses force=false for worker worktrees on root session deletion", async () => {
    const rootWt = "F:\\work\\wt\\user-root";
    const h = makeHarness({ rootWorktreePath: rootWt });
    try {
      const snap = h.service.ensureTeam(h.rootId, "Root WT");
      const [w1] = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "w1",
        brief: "Edit",
        workspace: "worktree",
      });
      assert.ok(w1 !== undefined);

      await h.service.handleSessionDeleted(h.rootId);
      assert.equal(h.service.getSnapshot({ swarmId: snap.team.id }), null);
      assert.equal(h.deletedSessions.includes(w1.sessionId), true);
      assert.equal(h.cleanedWorktrees.length, 1);
      assert.notEqual(h.cleanedWorktrees[0]?.path, rootWt);
      assert.equal(h.cleanedWorktrees[0]?.force, false);
    } finally {
      h.close();
    }
  });

  it("enforces task ownership, cycle detection on updateTask, dependsOn cleanup on deleteTask, and invalid reasoning rejection", async () => {
    const h = makeHarness();
    try {
      const snap = h.service.ensureTeam(h.rootId, "Tasks");
      const [w1] = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "w1",
        brief: "Worker 1",
      });
      assert.ok(w1 !== undefined);

      // Invalid explicit reasoning on non-reasoning model fails before any worktree call.
      await assert.rejects(
        () =>
          h.service.addMembers({
            swarmId: snap.team.id,
            addedBy: "coordinator",
            callerSessionId: h.rootId,
            name: "bad",
            brief: "Nope",
            model: h.modelNoReason,
            reasoning: "high",
            workspace: "worktree",
          }),
        /does not support reasoning/u,
      );
      assert.equal(h.createdWorktrees.length, 0);

      const t1 = h.service.createTask({ swarmId: snap.team.id, title: "T1", createdBy: "coordinator" });
      const t2 = h.service.createTask({
        swarmId: snap.team.id,
        title: "T2",
        dependsOn: [t1.id],
        createdBy: "coordinator",
      });

      // Cycle detection on updateTask!
      assert.throws(
        () =>
          h.service.updateTask({
            swarmId: snap.team.id,
            taskId: t1.id,
            dependsOn: [t2.id],
            callerName: "coordinator",
          }),
        /cycle/u,
      );

      // Worker cannot delete coordinator's task.
      assert.throws(() => h.service.deleteTask(snap.team.id, t1.id, "w1"));

      // Deleting T1 cleans T2's `dependsOn`.
      assert.equal(h.service.deleteTask(snap.team.id, t1.id, "coordinator"), true);
      const after = h.service.buildSnapshot(snap.team.id);
      assert.deepEqual(after.tasks.find((t) => t.id === t2.id)?.dependsOn, []);
    } finally {
      h.close();
    }
  });

  it("persists pending board deliveries in SQLite outbox across restart, deduplicates requestId, and integrates worker worktrees", async () => {
    const h = makeHarness();
    const integrateCalls: Array<{ path: string; strategy: string }> = [];
    try {
      const snap = h.service.ensureTeam(h.rootId, "Persistent Swarm");
      const [worker] = await h.service.addMembers({
        swarmId: snap.team.id,
        addedBy: "coordinator",
        callerSessionId: h.rootId,
        name: "builder",
        brief: "Build module",
        workspace: "worktree",
      });
      assert.ok(worker !== undefined);

      // A stop captured before the new post must not consume it, even if both share one outbox row.
      const [initial] = h.service.pendingExecutions();
      assert.ok(initial);
      // Idempotent `requestId` prevents duplicate posts.
      const first = h.service.postMessage({
        swarmId: snap.team.id,
        senderName: "coordinator",
        senderKind: "agent",
        body: "@builder check channel message",
        channel: "build",
        threadId: "thr-1",
        requestId: "req-idem-1",
      });
      const dup = h.service.postMessage({
        swarmId: snap.team.id,
        senderName: "coordinator",
        senderKind: "agent",
        body: "@builder check channel message",
        channel: "build",
        threadId: "thr-1",
        requestId: "req-idem-1",
      });
      assert.equal(dup.message.id, first.message.id);
      assert.equal(dup.message.channel, "build");
      assert.equal(dup.message.threadId, "thr-1");
      assert.deepEqual(dup.woken, []);
      assert.equal(await initial.stop(), true);
      assert.equal(await initial.stop(), false);

      // Simulate crash/restart BEFORE the coalesced timer fires by disposing immediately (leaving SQLite outbox row intact!).
      const outboxBefore = h.storage.prepare("SELECT * FROM swarm_delivery_outbox").all() as unknown as Array<{
        session_id: string;
        member_name: string;
      }>;
      assert.ok(outboxBefore.some((r) => r.member_name === "builder"));
      h.service.dispose();

      // Reconstruct a fresh SwarmService against the SAME SQLite database -> hydrates & delivers the outbox!
      const replayedWakeups: Array<{ sessionId: SessionId; text: string }> = [];
      const restarted = new SwarmService(new Context(), {
        storage: h.storage,
        coalesceMs: 5,
        maxCoalesceMs: 20,
        watchdogIntervalMs: 0,
        sessions: {
          getSummary: (id) => h.sessionsMap.get(id),
          create: () => {
            throw new Error("unused");
          },
          rename: () => {
            throw new Error("unused");
          },
          setModel: () => {
            throw new Error("unused");
          },
          stopTurn: async () => {},
          stopExecutionSet: async () => ({ operationId: "test", status: "settled", results: [] }),
          appendContextMessage: () => {},
          startTurn: (id, input) => {
            const turnId = newId("trn");
            input.onTurnPersist?.(turnId);
            replayedWakeups.push({ sessionId: id, text: input.text });
            return turnId;
          },
          startSystemTurn: (id, contexts) => {
            for (const c of contexts) c.onPersist?.();
            replayedWakeups.push({ sessionId: id, text: contexts.map((c) => c.text).join("\n") });
            return newId("trn");
          },
        },
        getPermissions: () => undefined,
        getModels: () => undefined,
        getGit: () => ({
          createManagedWorktree: async () => {
            throw new Error("unused");
          },
          cleanupManagedWorktree: async () => ({ ok: true as const, branchDeleted: true }),
          integrateWorktree: async (_projectId, input) => {
            integrateCalls.push({ path: input.path, strategy: input.strategy });
            return {
              ok: true,
              strategy: input.strategy,
              targetBranch: input.targetBranch ?? "main",
              mergedSha: "abc1234",
              message: "Integrated cleanly",
            };
          },
        }),
        getSettings: () => undefined,
        getRpc: () => undefined,
      });

      try {
        await new Promise((r) => setTimeout(r, 80));
        assert.ok(replayedWakeups.some((w) => w.sessionId === worker.sessionId && w.text.includes("check channel")));
        assert.ok(replayedWakeups.every((w) => !w.text.includes("Build module")));
        const outboxAfter = h.storage.prepare("SELECT * FROM swarm_delivery_outbox").all();
        assert.equal(outboxAfter.length, 0);

        // F-P1-54: Integrating while worker is still `working` MUST be rejected!
        await assert.rejects(
          () =>
            restarted.integrateMemberWorktree({
              swarmId: snap.team.id,
              name: "builder",
              strategy: "squash",
              callerName: "coordinator",
            }),
          /currently working/i,
        );

        // Once the worker finishes its turn (`waiting`), coordinator can integrate its worktree branch.
        restarted.handleTurnCompleted(worker.sessionId, "completed");
        const intRes = await restarted.integrateMemberWorktree({
          swarmId: snap.team.id,
          name: "builder",
          strategy: "squash",
          callerName: "coordinator",
        });
        assert.equal(intRes.ok, true);
        assert.equal(integrateCalls.length, 1);
        assert.equal(integrateCalls[0]?.strategy, "squash");
      } finally {
        restarted.dispose();
      }
    } finally {
      h.close();
    }
  });

  it("F-P1-54 (MA-4): retains swarm_delivery_outbox until onPersist confirms on BOTH running (deliverTurnContext) and idle (startSystemTurn) paths", async () => {
    const storage = makeInMemoryStorage();
    const rootId = newId("ses");
    const workerId = newId("ses");
    const modelId = newId("mdl");
    const workerSummary: SessionSummary = {
      id: workerId,
      projectId: null,
      removedProject: null,
      title: "Worker",
      kind: "subagent",
      parentSessionId: rootId,
      agentRole: "swarm:alpha",
      delegationDepth: 1,
      modelId,
      protocol: null,
      reasoning: "off",
      createdAt: 1,
      lastActivityAt: 1,
      lastTurn: null,
      pinned: false,
      tags: [],
    };
    const sessionsMap = new Map<SessionId, SessionSummary>([
      [
        rootId,
        {
          id: rootId,
          projectId: null,
          removedProject: null,
          title: "Coordinator",
          modelId,
          protocol: null,
          reasoning: "off",
          createdAt: 1,
          lastActivityAt: 1,
          lastTurn: null,
          pinned: false,
          tags: [],
        },
      ],
      [workerId, workerSummary],
    ]);

    const running = new Set<SessionId>();
    const liveCaptures: Array<{ text: string; onPersist?: () => void; isPending?: () => boolean }> = [];
    const idleCaptures: Array<{ text: string; onPersist?: () => void }> = [];
    let allowIdlePersist = false;

    const ctx = new Context();
    const service = new SwarmService(ctx, {
      storage,
      coalesceMs: 10,
      maxCoalesceMs: 20,
      watchdogIntervalMs: 60_000,
      sessions: {
        getSummary: (id: SessionId) => sessionsMap.get(id),
        isRunning: (id: SessionId) => running.has(id),
        create: () => workerSummary,
        rename: () => {},
        setModel: () => {},
        stopTurn: async () => {},
        stopExecutionSet: async () => ({ operationId: "op", status: "settled", results: [] }),
        appendContextMessage: () => {},
        deliverTurnContext: (
          _id: SessionId,
          item: { text: string; onPersist?: () => void; isPending?: () => boolean },
        ) => {
          liveCaptures.push(item);
          // Do NOT call item.onPersist yet — simulates in-memory pendingContinuationContexts before SQLite commit!
          return true;
        },
        startSystemTurn: (id: SessionId, items: ReadonlyArray<{ text: string; onPersist?: () => void }>) => {
          for (const item of items) {
            idleCaptures.push(item);
            if (allowIdlePersist) {
              running.add(id);
              item.onPersist?.();
            }
          }
          return newId("trn");
        },
        startTurn: () => newId("trn"),
      } as unknown as ConstructorParameters<typeof SwarmService>[1]["sessions"],
      getPermissions: () => undefined,
      getModels: () => undefined,
      getGit: () => undefined,
      getSettings: () => undefined,
      getRpc: () => undefined,
    });

    try {
      // Create team and add worker `@alpha`.
      allowIdlePersist = true;
      const { team } = service.ensureTeam(rootId, "Outbox Durability Test");
      await service.addMembers({
        swarmId: team.id,
        addedBy: "coordinator",
        callerSessionId: rootId,
        name: "alpha",
        brief: "Initial assignment",
      });
      // Drain initial assignment cleanly.
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(storage.prepare("SELECT * FROM swarm_delivery_outbox").all().length, 0);

      // 1. Running fast path (`deliverTurnContext` returns true WITHOUT invoking `onPersist` yet):
      running.add(workerId);
      allowIdlePersist = false;
      service.postMessage({
        swarmId: team.id,
        senderName: "coordinator",
        senderKind: "agent",
        body: "@alpha CRITICAL_RUNNING_MENTION",
      });
      assert.equal(liveCaptures.length, 1);
      assert.match(liveCaptures[0]?.text ?? "", /CRITICAL_RUNNING_MENTION/);
      assert.equal(liveCaptures[0]?.isPending?.(), true);
      // Outbox MUST still exist in SQLite because `onPersist` has NOT fired!
      assert.equal(
        storage.prepare("SELECT * FROM swarm_delivery_outbox").all().length,
        1,
        "outbox row must remain persisted until deliverTurnContext onPersist fires",
      );

      // Simulate running turn failing BEFORE `onPersist` fires -> must reclaim & retry on idle path!
      running.delete(workerId);
      service.handleTurnCompleted(workerId, "failed");
      await new Promise((r) => setTimeout(r, 35));

      // Attempt 1 on idle path did NOT invoke `onPersist` (`allowIdlePersist = false`) -> outbox STILL retained!
      assert.ok(idleCaptures.some((c) => c.text.includes("CRITICAL_RUNNING_MENTION")));
      assert.equal(
        storage.prepare("SELECT * FROM swarm_delivery_outbox").all().length,
        1,
        "idle path must retain outbox when startSystemTurn does not confirm persistence",
      );

      // Now allow persistence on retry -> outbox is consumed atomically!
      allowIdlePersist = true;
      await new Promise((r) => setTimeout(r, 120));
      assert.equal(
        storage.prepare("SELECT * FROM swarm_delivery_outbox").all().length,
        0,
        "outbox must be consumed once onPersist commits",
      );
    } finally {
      service.dispose();
      storage.db.close();
    }
  });
});
