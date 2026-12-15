import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { SokamiHostContext, SokamiPreparedStatement } from "@sokami/plugin-sdk/host";
import {
  assertWebhookUrlSafe,
  computeDueCronRun,
  computeNextCronRun,
  parseCronExpression,
  validateTimeZone,
  validateWebhookUrl,
} from "./cron.ts";
import { mountSchedulesRuntime, SCHEDULES_MIGRATIONS, type ScheduleJobRecord, type ScheduleRunRecord } from "./host.ts";

function createTestHostContext(db: DatabaseSync): {
  ctx: SokamiHostContext;
  rpcMethods: Map<string, (params: unknown) => unknown>;
  emitEvent: (event: string, ...args: unknown[]) => void;
  createdSessions: Array<{ id: string; projectId: string | null; modelId: string }>;
  pinnedModes: Array<{ sessionId: string; mode: string }>;
  startedTurns: Array<{ sessionId: string; turnId: string; text: string; actor?: string }>;
  setTranscript: (
    sessionId: string,
    entries: Array<{ turnId: string; role: "user" | "assistant"; text: string }>,
  ) => void;
} {
  db.exec(`
    CREATE TABLE IF NOT EXISTS storage_migration (
      plugin TEXT PRIMARY KEY,
      version INTEGER NOT NULL,
      applied_at INTEGER NOT NULL
    ) STRICT;
  `);

  const rpcMethods = new Map<string, (params: unknown) => unknown>();
  const listeners = new Map<string, Set<(...args: unknown[]) => unknown>>();
  const createdSessions: Array<{ id: string; projectId: string | null; modelId: string }> = [];
  const pinnedModes: Array<{ sessionId: string; mode: string }> = [];
  const startedTurns: Array<{ sessionId: string; turnId: string; text: string; actor?: string }> = [];
  const transcripts = new Map<
    string,
    Array<{ turnId: string; role: "user" | "assistant"; text: string; createdAt: number }>
  >();
  let seq = 0;

  const ctx: SokamiHostContext = {
    logger: { info() {}, warn() {}, error() {} },
    storage: {
      migrate(plugin, migrations) {
        const row = db.prepare("SELECT version FROM storage_migration WHERE plugin = ?").get(plugin) as
          | { version: number }
          | undefined;
        const cur = row?.version ?? 0;
        for (const m of migrations.slice(cur)) {
          db.exec(m.sql);
        }
        if (cur < migrations.length) {
          db.prepare(
            "INSERT INTO storage_migration (plugin, version, applied_at) VALUES (?, ?, ?) ON CONFLICT(plugin) DO UPDATE SET version = excluded.version",
          ).run(plugin, migrations.length, Date.now());
        }
      },
      transaction(fn) {
        db.exec("BEGIN IMMEDIATE");
        try {
          const result = fn();
          db.exec("COMMIT");
          return result;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      },
      prepare(sql) {
        return db.prepare(sql) as unknown as SokamiPreparedStatement;
      },
    },
    rpc: {
      method(name, def) {
        rpcMethods.set(name, (raw) => {
          const parsed = def.params.safeParse(raw);
          if (!parsed.success) throw new Error(`Invalid params for ${name}`);
          return def.handler(parsed.data, { connection: "test", signal: new AbortController().signal });
        });
        return () => rpcMethods.delete(name);
      },
      notify() {},
    },
    settings: {
      declare: () => undefined,
      get(key) {
        if (key === "models.defaultModel") return "mdl_sched_1";
        if (key === "models.defaultReasoning") return "off";
        return null;
      },
    },
    models: {
      listProviders: () => [{ id: "prv_1", name: "Test", models: [{ id: "mdl_sched_1", name: "SchedModel" }] }],
      getModel: (id) => (id === "mdl_sched_1" ? { id, name: "SchedModel", providerId: "prv_1" } : undefined),
    },
    sessions: {
      registerTurnExecutor: () => () => {},
      getSummary: (id) => createdSessions.find((s) => s.id === id),
      create(input) {
        seq += 1;
        const summary = { id: `ses_sched_${seq}`, projectId: input.projectId, modelId: input.modelId };
        createdSessions.push(summary);
        return summary;
      },
      startTurn(sessionId, input) {
        seq += 1;
        const turnId = `trn_sched_${seq}`;
        startedTurns.push({
          sessionId,
          turnId,
          text: input.text,
          ...(input.actor === undefined ? {} : { actor: input.actor }),
        });
        return turnId;
      },
      transcript: (sessionId) => transcripts.get(sessionId) ?? [],
    },
    permissions: {
      initSessionMode(sessionId, mode) {
        const eff = mode ?? "plan";
        pinnedModes.push({ sessionId, mode: eff });
        return eff;
      },
      askExternal: async () => ({ outcome: "cancelled" }),
    },
    platform: {
      paths: () => ({ data: "", credentials: "", logs: "", plugins: "" }),
    },
    effect: () => () => {},
    on(event, listener) {
      let set = listeners.get(event);
      if (set === undefined) {
        set = new Set();
        listeners.set(event, set);
      }
      set.add(listener);
      return () => set.delete(listener);
    },
  };

  return {
    ctx,
    rpcMethods,
    emitEvent(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args);
    },
    createdSessions,
    pinnedModes,
    startedTurns,
    setTranscript(sessionId, entries) {
      transcripts.set(
        sessionId,
        entries.map((e) => ({ ...e, createdAt: Date.now() })),
      );
    },
  };
}

describe("@sokami/ext-schedules", () => {
  it("strictly validates 5-field Cron expressions, impossible dates, and IANA time zones", () => {
    const daily = parseCronExpression("@daily");
    assert.deepEqual([...daily.minutes], [0]);
    assert.deepEqual([...daily.hours], [0]);

    const step = parseCronExpression("*/15 9-17 * * 1-5");
    assert.deepEqual([...step.minutes], [0, 15, 30, 45]);
    assert.equal(step.hours.has(9), true);
    assert.equal(step.hours.has(17), true);
    assert.equal(step.daysOfWeek.has(0), false);

    assert.throws(() => parseCronExpression("0 9 * *"), /5 fields/);
    assert.throws(() => parseCronExpression("99 * * * *"), /Out-of-range/);
    assert.throws(() => parseCronExpression("1abc * * * *"), /Invalid cron integer/);
    assert.throws(() => parseCronExpression("*/0 * * * *"), /Invalid cron step/);
    assert.throws(() => parseCronExpression("0 0 31 2 *"), /cannot match any calendar date/);
    assert.throws(() => parseCronExpression("0 0 31 4,6,9,11 *"), /cannot match any calendar date/);
    assert.throws(() => validateTimeZone("Mars/Phobos"), /Invalid IANA time zone/);
    assert.equal(validateTimeZone("America/New_York"), "America/New_York");
  });

  it("never overshoots month/day boundaries, handles 8-year leap centuries, and prevents DST double-firing even after 01:31 EDT", () => {
    // Regression 1: `0 0 1 2 *` after Jan 31 18:00Z MUST land on Feb 1 00:00Z of the SAME year (not 2027)!
    const jan31Late = Date.parse("2026-01-31T18:00:00Z");
    assert.equal(new Date(computeNextCronRun("0 0 1 2 *", jan31Late, "UTC")).toISOString(), "2026-02-01T00:00:00.000Z");

    // Regression 2: `5 0 2 2 *` after Feb 1 23:30Z MUST land on Feb 2 00:05Z of the SAME year (not 2027)!
    const feb1Late = Date.parse("2026-02-01T23:30:00Z");
    assert.equal(new Date(computeNextCronRun("5 0 2 2 *", feb1Late, "UTC")).toISOString(), "2026-02-02T00:05:00.000Z");

    // Regression 3: Leap day across non-leap century year 2100 (2096-02-29 -> 2104-02-29)
    const leap2096 = Date.parse("2096-02-29T00:00:00Z");
    assert.equal(new Date(computeNextCronRun("0 0 29 2 *", leap2096, "UTC")).toISOString(), "2104-02-29T00:00:00.000Z");

    // Regression 4: Spring-forward skipped hour (2026-03-08 02:30 does not exist in America/New_York)
    const beforeSpring = Date.parse("2026-03-08T06:00:00Z"); // 01:00 EST
    assert.equal(
      new Date(computeNextCronRun("30 2 * * *", beforeSpring, "America/New_York")).toISOString(),
      "2026-03-09T06:30:00.000Z",
    );

    // Regression 5: Autumn fall-back repeated hour — neither 01:30 EDT nor 01:31 EDT may re-trigger at 01:30 EST!
    const at0130Edt = Date.parse("2026-11-01T05:30:00Z");
    const at0131Edt = Date.parse("2026-11-01T05:31:00Z");
    assert.equal(
      new Date(computeNextCronRun("30 1 * * *", at0130Edt, "America/New_York")).toISOString(),
      "2026-11-02T06:30:00.000Z",
    );
    assert.equal(
      new Date(computeNextCronRun("30 1 * * *", at0131Edt, "America/New_York")).toISOString(),
      "2026-11-02T06:30:00.000Z",
    );
  });

  it("takes the latest due slot without replaying a backlog or repeating a DST clock hour", () => {
    const now = Date.parse("2026-12-12T10:30:00Z");
    assert.deepEqual(computeDueCronRun("@hourly", Date.parse("2026-12-12T08:00:00Z"), now), {
      scheduledAt: Date.parse("2026-12-12T10:00:00Z"),
      nextRunAt: Date.parse("2026-12-12T11:00:00Z"),
    });
    const fall = computeDueCronRun(
      "30 1 * * *",
      Date.parse("2026-10-25T05:30:00Z"),
      Date.parse("2026-11-01T06:55:00Z"),
      "America/New_York",
    );
    assert.equal(fall.scheduledAt, Date.parse("2026-11-01T05:30:00Z"));
    assert.equal(fall.nextRunAt, Date.parse("2026-11-02T06:30:00Z"));
    const spring = computeDueCronRun(
      "30 2 * * *",
      Date.parse("2026-03-01T07:30:00Z"),
      Date.parse("2026-03-08T08:00:00Z"),
      "America/New_York",
    );
    assert.equal(spring.scheduledAt, Date.parse("2026-03-07T07:30:00Z"));
    assert.equal(spring.nextRunAt, Date.parse("2026-03-09T06:30:00Z"));
  });

  it("blocks HTTP, loopback, RFC1918, IMDS, IPv6-mapped IPv4, fe90::/10, and DNS-rebinding webhook URLs", async () => {
    assert.equal(validateWebhookUrl("https://hooks.example.com/notify").ok, true);
    assert.equal(validateWebhookUrl("http://hooks.example.com/notify").ok, false);
    assert.equal(validateWebhookUrl("https://127.0.0.1/hook").ok, false);
    assert.equal(validateWebhookUrl("https://localhost:8080/hook").ok, false);
    assert.equal(validateWebhookUrl("https://169.254.169.254/latest/meta-data").ok, false);
    assert.equal(validateWebhookUrl("https://192.168.1.50/hook").ok, false);
    assert.equal(validateWebhookUrl("https://[::1]/hook").ok, false);
    assert.equal(validateWebhookUrl("https://[::ffff:127.0.0.1]/hook").ok, false);
    assert.equal(validateWebhookUrl("https://[::ffff:169.254.169.254]/hook").ok, false);
    assert.equal(validateWebhookUrl("https://[fe90::1]/hook").ok, false);
    assert.equal(validateWebhookUrl("https://[fc00::1]/hook").ok, false);

    await assert.rejects(
      () =>
        assertWebhookUrlSafe("https://rebind.example.com/hook", {
          lookupFn: async () => [{ address: "169.254.169.254", family: 4 }],
        }),
      /blocked IP/i,
    );
  });

  it("migrates the legacy history without replaying a still-due interrupted slot", () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    env.ctx.storage.migrate("ext.schedules", SCHEDULES_MIGRATIONS.slice(0, 1));
    const due = Date.parse("2026-12-12T08:00:00Z");
    const started = Date.parse("2026-12-12T10:15:00Z");
    db.prepare(
      "INSERT INTO ext_schedules__job (id,name,cron,prompt,next_run_at,updated_at) VALUES ('j','legacy','@hourly','review',?,?)",
    ).run(due, due);
    db.prepare(
      "INSERT INTO ext_schedules__run (id,job_id,started_at,finished_at,status,summary) VALUES ('ok','j',?,?,'completed','kept')",
    ).run(due - 2000, due - 1000);
    db.prepare("INSERT INTO ext_schedules__run (id,job_id,started_at,status) VALUES ('pending','j',?,'running')").run(
      started,
    );
    const runtime = mountSchedulesRuntime(env.ctx, { now: () => started + 40_000 });
    try {
      assert.equal(env.startedTurns.length, 0);
      assert.equal(db.prepare("SELECT summary FROM ext_schedules__run WHERE id='ok'").get()?.summary, "kept");
      const stale = db.prepare("SELECT status,scheduled_at FROM ext_schedules__run WHERE id='pending'").get();
      assert.equal(stale?.status, "unconfirmed");
      assert.equal(stale.scheduled_at, Date.parse("2026-12-12T10:00:00Z"));
      assert.equal(
        db.prepare("SELECT next_run_at FROM ext_schedules__job").get()?.next_run_at,
        Date.parse("2026-12-12T11:00:00Z"),
      );
      assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("reserves the latest due slot before starting, retries failed inserts and keeps manual runs independent", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    let clock = Date.parse("2026-12-12T07:10:00Z");
    const runtime = mountSchedulesRuntime(env.ctx, { now: () => clock });
    try {
      const save = env.rpcMethods.get("ext/schedules/upsert");
      assert.ok(save);
      const { job } = save({ name: "check", prompt: "review", cron: "@hourly" }) as { job: ScheduleJobRecord };
      const row = () => db.prepare("SELECT * FROM ext_schedules__job WHERE id=?").get(job.id);
      clock = Date.parse("2026-12-12T10:30:00Z");
      db.exec("CREATE TRIGGER deny_run BEFORE INSERT ON ext_schedules__run BEGIN SELECT RAISE(ABORT,'disk full'); END");
      runtime.tick();
      assert.equal(env.createdSessions.length, 0);
      assert.equal(row()?.next_run_at, Date.parse("2026-12-12T08:00:00Z"));
      db.exec("DROP TRIGGER deny_run");
      runtime.tick();
      runtime.tick();
      assert.equal(env.startedTurns.length, 1);
      assert.equal(env.startedTurns[0]?.actor, "schedule");
      assert.equal(row()?.next_run_at, Date.parse("2026-12-12T11:00:00Z"));
      assert.equal(
        db.prepare("SELECT scheduled_at FROM ext_schedules__run").get()?.scheduled_at,
        Date.parse("2026-12-12T10:00:00Z"),
      );
      await assert.rejects(runtime.executeJobById(job.id), /already running/);
      clock = Date.parse("2026-12-12T13:25:00Z");
      runtime.tick();
      assert.equal(env.startedTurns.length, 1);
      assert.equal(env.startedTurns[0]?.actor, "schedule");
      const complete = (i: number) =>
        env.emitEvent("sessions/turnCompleted", { ...env.startedTurns[i], status: "completed" });
      complete(0);
      await new Promise((resolve) => setImmediate(resolve));
      runtime.tick();
      assert.equal(env.startedTurns.length, 2);
      assert.equal(
        db.prepare("SELECT MAX(scheduled_at) AS slot FROM ext_schedules__run").get()?.slot,
        Date.parse("2026-12-12T13:00:00Z"),
      );
      complete(1);
      await new Promise((resolve) => setImmediate(resolve));
      const manual = runtime.executeJobById(job.id);
      complete(2);
      assert.equal((await manual).scheduledAt, null);
      assert.equal(row()?.next_run_at, Date.parse("2026-12-12T14:00:00Z"));
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("keeps the slot fenced until stop is confirmed, including across runtime reloads", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    let confirmed = false;
    let stops = 0;
    env.ctx.sessions.getSummary = (id) => ({
      id,
      lastTurn: { id: env.startedTurns[0]?.turnId ?? "", status: "running" },
    });
    env.ctx.sessions.isRunning = () => !confirmed;
    env.ctx.sessions.stopExecutions = async (request) => {
      assert.equal(request.includeDescendants, true);
      assert.equal(request.reason, "schedule_timeout");
      assert.equal(request.expectedTurnId, env.startedTurns[0]?.turnId);
      stops++;
      return {
        operationId: "stop",
        status: confirmed ? "settled" : "stopping",
        results: [
          { id: "job", sessionId: request.sessionId, kind: "job", state: confirmed ? "stopped" : "unconfirmed" },
        ],
      };
    };
    let runtime = mountSchedulesRuntime(env.ctx, { turnTimeoutMs: 15 });
    try {
      const save = env.rpcMethods.get("ext/schedules/upsert");
      assert.ok(save);
      const { job } = save({ name: "check", prompt: "review", cron: "@hourly" }) as { job: ScheduleJobRecord };
      const pending = runtime.executeJobById(job.id);
      await new Promise((resolve) => setTimeout(resolve, 40));
      const result = await pending;
      assert.equal(result.status, "unconfirmed");
      assert.equal(result.finishedAt, null);
      assert.equal(db.prepare("SELECT stop_cause FROM ext_schedules__run").get()?.stop_cause, "schedule_timeout");
      assert.equal(stops, 1);
      await assert.rejects(runtime.executeJobById(job.id), /already running/);
      runtime.dispose();
      runtime = mountSchedulesRuntime(env.ctx);
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(stops, 2);
      assert.equal(env.startedTurns.length, 1);
      await assert.rejects(runtime.executeJobById(job.id), /already running/);
      confirmed = true;
      runtime.tick();
      await new Promise((resolve) => setImmediate(resolve));
      const row = db.prepare("SELECT status,finished_at FROM ext_schedules__run").get();
      assert.equal(row?.status, "failed");
      assert.ok(row?.finished_at);
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("does not relabel a legacy stop or interrupt a newer human turn when recovering a timeout", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    env.ctx.storage.migrate("ext.schedules", SCHEDULES_MIGRATIONS.slice(0, 2));
    db.exec(`
      INSERT INTO ext_schedules__job(id,name,cron,prompt,updated_at) VALUES ('job','Test','@hourly','test',1);
      INSERT INTO ext_schedules__run(id,job_id,generation,session_id,turn_id,started_at,status,stop_requested,summary)
        VALUES('run','job',1,'ses','scheduled',1,'unconfirmed',1,'Timed out after 123ms.');
    `);
    let current = "scheduled";
    env.ctx.sessions.getSummary = (id) => ({ id, lastTurn: { id: current, status: "running" } });
    env.ctx.sessions.isRunning = () => true;
    const stops: Array<string | undefined> = [];
    env.ctx.sessions.stopExecutions = async (request) => {
      stops.push(request.reason);
      return { operationId: "stop", status: "stopping", results: [] };
    };
    const runtime = mountSchedulesRuntime(env.ctx);
    try {
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(stops, [undefined]);
      assert.equal(db.prepare("SELECT stop_cause FROM ext_schedules__run").get()?.stop_cause, null);
      db.exec("UPDATE ext_schedules__run SET stop_requested=0,status='running'");
      runtime.tick();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(stops, [undefined, "schedule_timeout"]);
      current = "human";
      runtime.tick();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(stops, [undefined, "schedule_timeout"]);
      assert.equal(db.prepare("SELECT finished_at FROM ext_schedules__run").get()?.finished_at, null);
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("keeps the actual outcome if a turn completes while the timeout is being delivered", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    let done = false;
    env.ctx.sessions.getSummary = (id) => ({
      id,
      lastTurn: { id: env.startedTurns[0]?.turnId ?? "", status: done ? "completed" : "running" },
    });
    env.ctx.sessions.isRunning = () => !done;
    env.ctx.sessions.stopExecutions = async () => {
      done = true;
      return { operationId: "stop", status: "settled", results: [] };
    };
    const runtime = mountSchedulesRuntime(env.ctx, { turnTimeoutMs: 15 });
    try {
      const save = env.rpcMethods.get("ext/schedules/upsert");
      assert.ok(save);
      const { job } = save({ name: "race", prompt: "review", cron: "@hourly" }) as { job: ScheduleJobRecord };
      const pending = runtime.executeJobById(job.id);
      await new Promise((resolve) => setTimeout(resolve, 40));
      assert.equal((await pending).status, "completed");
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("recovers the exact recorded turn once and never replays its scheduled slot", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    let clock = Date.parse("2026-12-12T07:10:00Z");
    let runtime = mountSchedulesRuntime(env.ctx, { now: () => clock });
    try {
      const save = env.rpcMethods.get("ext/schedules/upsert");
      assert.ok(save);
      save({ name: "once", prompt: "check", cron: "@hourly" });
      clock = Date.parse("2026-12-12T10:30:00Z");
      runtime.tick();
      const turn = env.startedTurns[0];
      assert.ok(turn);
      runtime.dispose();
      env.ctx.sessions.getSummary = (id) => ({ id, lastTurn: { id: turn.turnId, status: "completed" } });
      env.setTranscript(turn.sessionId, [{ turnId: turn.turnId, role: "assistant", text: "Recovered" }]);
      runtime = mountSchedulesRuntime(env.ctx, { now: () => clock });
      runtime.tick();
      assert.equal(env.startedTurns.length, 1);
      assert.equal(env.startedTurns[0]?.actor, "schedule");
      const row = db.prepare("SELECT status,summary FROM ext_schedules__run").get();
      assert.equal(row?.status, "completed");
      assert.equal(row.summary, "Recovered");
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("retries only webhook delivery after restart, preserving the run summary and cancellation", async () => {
    const db = new DatabaseSync(":memory:");
    const env = createTestHostContext(db);
    const keys: string[] = [];
    let clock = Date.parse("2026-12-12T07:10:00Z");
    const options = {
      now: () => clock,
      skipDnsCheck: true,
      fetchFn: async (_url: unknown, init?: RequestInit) => {
        keys.push(new Headers(init?.headers).get("Idempotency-Key") ?? "");
        return new Response("", { status: keys.length === 2 ? 200 : 503 });
      },
    };
    let runtime = mountSchedulesRuntime(env.ctx, options);
    try {
      const params = { name: "notify", prompt: "review", cron: "@daily", webhookUrl: "https://example.org/result" };
      const save = env.rpcMethods.get("ext/schedules/upsert");
      assert.ok(save);
      const { job } = save(params) as { job: ScheduleJobRecord };
      const complete = async () => {
        const pending = runtime.executeJobById(job.id);
        const turn = env.startedTurns.at(-1);
        assert.ok(turn);
        env.setTranscript(turn.sessionId, [{ turnId: turn.turnId, role: "assistant", text: "ok" }]);
        env.emitEvent("sessions/turnCompleted", { ...turn, status: "completed" });
        const result = await pending;
        await new Promise((resolve) => setImmediate(resolve));
        return db.prepare("SELECT * FROM ext_schedules__run WHERE id=?").get(result.id);
      };
      const first = await complete();
      assert.equal(first?.status, "completed");
      assert.equal(first.summary, "ok");
      assert.equal(first.delivery_status, "pending");
      assert.equal(first.delivery_error, "http_503");
      runtime.dispose();
      runtime = mountSchedulesRuntime(env.ctx, options);
      assert.equal(keys.length, 1);
      clock += 30_000;
      runtime.tick();
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(keys, [first.id, first.id]);
      assert.equal(db.prepare("SELECT delivery_status FROM ext_schedules__run").get()?.delivery_status, "delivered");
      assert.equal(env.startedTurns.length, 1);
      const second = await complete();
      assert.equal(second?.delivery_status, "pending");
      env.rpcMethods.get("ext/schedules/upsert")?.({ ...params, id: job.id, enabled: false });
      clock += 120_000;
      runtime.tick();
      assert.equal(keys.length, 3);
      assert.equal(
        db.prepare("SELECT delivery_status FROM ext_schedules__run WHERE id=?").get(String(second.id))?.delivery_status,
        "cancelled",
      );
    } finally {
      runtime.dispose();
      db.close();
    }
  });

  it("exercises session and permission adapters with explicit permissionMode, recovers stale runs on boot, delivers safe webhooks, and supports clean ext.schedules purge", async () => {
    const db = new DatabaseSync(":memory:");
    const webhookBodies: Array<Record<string, unknown>> = [];
    const env = createTestHostContext(db);
    try {
      const runtime = mountSchedulesRuntime(env.ctx, {
        skipDnsCheck: true,
        tickIntervalMs: 60_000,
        fetchFn: async (_url, init) => {
          webhookBodies.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      });

      // Verify migration namespace is strictly `ext.schedules`
      const migRow = db
        .prepare("SELECT plugin, version FROM storage_migration WHERE plugin = ?")
        .get("ext.schedules") as { plugin: string; version: number } | undefined;
      assert.equal(migRow?.plugin, "ext.schedules");

      const upsert = env.rpcMethods.get("ext/schedules/upsert");
      const runNow = env.rpcMethods.get("ext/schedules/runNow");
      const history = env.rpcMethods.get("ext/schedules/history");
      assert.ok(upsert && runNow && history);

      // Invalid timezone throws clean SokamiError
      assert.throws(
        () =>
          upsert({
            name: "Bad TZ",
            cron: "0 9 * * *",
            timeZone: "Invalid/Zone",
            prompt: "hi",
            permissionMode: "plan",
          }),
        /Invalid IANA time zone/,
      );

      // Create job with explicit `plan` mode & projectId
      const saved = upsert({
        name: "Daily Audit",
        cron: "0 9 * * 1-5",
        timeZone: "UTC",
        prompt: "Audit repository dependencies",
        projectId: "prj_alpha",
        permissionMode: "plan",
        webhookUrl: "https://hooks.example.com/audit",
        enabled: true,
      }) as { job: ScheduleJobRecord };
      assert.equal(saved.job.projectId, "prj_alpha");

      // Run now: executes real Agent session + pins `plan` mode + stores transcript + posts webhook
      const accepted = runNow({ id: saved.job.id }) as { run: ScheduleRunRecord };
      assert.equal(accepted.run.status, "running");
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(env.createdSessions.length, 1);
      assert.equal(env.createdSessions[0]?.projectId, "prj_alpha");
      assert.equal(env.pinnedModes[0]?.mode, "plan");
      assert.equal(env.startedTurns[0]?.text, "Audit repository dependencies");

      const sid = env.createdSessions[0]?.id ?? "";
      const tid = env.startedTurns[0]?.turnId ?? "";
      env.setTranscript(sid, [{ turnId: tid, role: "assistant", text: "Zero vulnerabilities found." }]);
      env.emitEvent("sessions/turnCompleted", { sessionId: sid, turnId: tid, status: "completed" });

      await new Promise((resolve) => setImmediate(resolve));
      const run = (history({ jobId: saved.job.id }) as { runs: ScheduleRunRecord[] }).runs[0];
      assert.ok(run);
      assert.equal(run.status, "completed");
      assert.equal(run.sessionId, sid);
      assert.equal(run.summary, "Zero vulnerabilities found.");
      assert.equal(webhookBodies.length, 1);
      assert.equal(webhookBodies[0]?.summary, "Zero vulnerabilities found.");
      assert.equal(webhookBodies[0]?.permissionMode, "plan");

      // Pause job mid-run: finishing run must NOT overwrite `next_run_at` with a non-null future schedule!
      const listRpc = env.rpcMethods.get("ext/schedules/list");
      assert.ok(listRpc !== undefined);
      const run2Promise = runtime.executeJobById(saved.job.id);
      await new Promise((r) => setTimeout(r, 15));
      const sid2 = env.createdSessions[1]?.id ?? "";
      const tid2 = env.startedTurns[1]?.turnId ?? "";
      upsert({
        id: saved.job.id,
        name: saved.job.name,
        cron: saved.job.cron,
        timeZone: saved.job.timeZone,
        prompt: saved.job.prompt,
        projectId: saved.job.projectId,
        permissionMode: saved.job.permissionMode,
        webhookUrl: saved.job.webhookUrl,
        enabled: false,
      });
      env.setTranscript(sid2, [{ turnId: tid2, role: "assistant", text: "Completed after pause." }]);
      env.emitEvent("sessions/turnCompleted", { sessionId: sid2, turnId: tid2, status: "completed" });
      await run2Promise;
      const jobsAfterPause = (listRpc({}) as { jobs: ScheduleJobRecord[] }).jobs;
      const pausedJob = jobsAfterPause.find((j) => j.id === saved.job.id);
      assert.equal(pausedJob?.enabled, false);
      assert.equal(pausedJob?.nextRunAt, null);

      // An interrupted reservation must never become a fabricated execution result.
      db.prepare(
        "INSERT INTO ext_schedules__run (id, job_id, session_id, started_at, finished_at, status, summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("run_stale_1", saved.job.id, null, Date.now() - 60_000, null, "running", "");
      runtime.dispose();

      const rebooted = mountSchedulesRuntime(env.ctx, { tickIntervalMs: 60_000 });
      const historyAfter = env.rpcMethods.get("ext/schedules/history");
      assert.ok(historyAfter !== undefined);
      const recoveredRuns = (historyAfter({ jobId: saved.job.id }) as { runs: ScheduleRunRecord[] }).runs;
      const stale = recoveredRuns.find((r) => r.id === "run_stale_1");
      assert.equal(stale?.status, "unconfirmed");
      assert.match(stale?.summary ?? "", /host restart/i);

      // Verify clean uninstall purge (`ext.schedules`) + re-mount
      rebooted.dispose();
      db.exec("DROP TABLE ext_schedules__run; DROP TABLE ext_schedules__job;");
      db.prepare("DELETE FROM storage_migration WHERE plugin = ?").run("ext.schedules");
      const reinstalled = mountSchedulesRuntime(env.ctx, { tickIntervalMs: 60_000 });
      reinstalled.dispose();
    } finally {
      db.close();
    }
  });
});
