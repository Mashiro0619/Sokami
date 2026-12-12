import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";
import type { SokamiHostContext, SokamiPreparedStatement } from "@sokami/plugin-sdk/host";
import {
  assertWebhookUrlSafe,
  computeNextCronRun,
  parseCronExpression,
  validateTimeZone,
  validateWebhookUrl,
} from "./cron.ts";
import { mountSchedulesRuntime, type ScheduleJobRecord, type ScheduleRunRecord } from "./host.ts";

function createTestHostContext(db: DatabaseSync): {
  ctx: SokamiHostContext;
  rpcMethods: Map<string, (params: unknown) => unknown>;
  emitEvent: (event: string, ...args: unknown[]) => void;
  createdSessions: Array<{ id: string; projectId: string | null; modelId: string }>;
  pinnedModes: Array<{ sessionId: string; mode: string }>;
  startedTurns: Array<{ sessionId: string; turnId: string; text: string }>;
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
  const startedTurns: Array<{ sessionId: string; turnId: string; text: string }> = [];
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
        startedTurns.push({ sessionId, turnId, text: input.text });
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

  it("executes real Agent sessions with explicit permissionMode, recovers stale runs on boot, delivers safe webhooks, and supports clean ext.schedules purge", async () => {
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
      const runPromise = runNow({ id: saved.job.id }) as Promise<{ run: ScheduleRunRecord }>;
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(env.createdSessions.length, 1);
      assert.equal(env.createdSessions[0]?.projectId, "prj_alpha");
      assert.equal(env.pinnedModes[0]?.mode, "plan");
      assert.equal(env.startedTurns[0]?.text, "Audit repository dependencies");

      const sid = env.createdSessions[0]?.id ?? "";
      const tid = env.startedTurns[0]?.turnId ?? "";
      env.setTranscript(sid, [{ turnId: tid, role: "assistant", text: "Zero vulnerabilities found." }]);
      env.emitEvent("sessions/turnCompleted", { sessionId: sid, turnId: tid, status: "completed" });

      const { run } = await runPromise;
      assert.equal(run.status, "completed");
      assert.equal(run.sessionId, sid);
      assert.equal(run.summary, "Zero vulnerabilities found.");
      assert.equal(webhookBodies.length, 1);
      assert.equal(webhookBodies[0]?.summary, "Zero vulnerabilities found.");
      assert.equal(webhookBodies[0]?.permissionMode, "plan");

      // Pause job mid-run: finishing run must NOT overwrite `next_run_at` with a non-null future schedule!
      const listRpc = env.rpcMethods.get("ext/schedules/list");
      assert.ok(listRpc !== undefined);
      const run2Promise = runNow({ id: saved.job.id }) as Promise<{ run: ScheduleRunRecord }>;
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

      // Insert a synthetic stale `'running'` row and verify boot recovery marks it `'failed'`
      db.prepare(
        "INSERT INTO ext_schedules__run (id, job_id, session_id, started_at, finished_at, status, summary) VALUES (?, ?, ?, ?, ?, ?, ?)",
      ).run("run_stale_1", saved.job.id, null, Date.now() - 60_000, null, "running", "");
      runtime.dispose();

      const rebooted = mountSchedulesRuntime(env.ctx, { tickIntervalMs: 60_000 });
      const historyAfter = env.rpcMethods.get("ext/schedules/history");
      assert.ok(historyAfter !== undefined);
      const recoveredRuns = (historyAfter({ jobId: saved.job.id }) as { runs: ScheduleRunRecord[] }).runs;
      const stale = recoveredRuns.find((r) => r.id === "run_stale_1");
      assert.equal(stale?.status, "failed");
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
