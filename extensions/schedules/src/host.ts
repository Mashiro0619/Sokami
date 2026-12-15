// Each scheduled slot and its successor are committed before any external effect.
import { newId, SokamiError } from "@sokami/contracts";
import { defineHostPlugin, type SokamiHostContext } from "@sokami/plugin-sdk/host";
import { z } from "zod";
import {
  computeDueCronRun,
  computeNextCronRun,
  parseCronExpression,
  validateTimeZone,
  validateWebhookUrl,
  type WebhookDnsLookupFn,
} from "./cron.ts";
import { createWebhookDelivery } from "./delivery.ts";

export type SchedulePermissionMode = "plan" | "ask" | "workspace_auto" | "auto_review";
export type DeliveryStatus = "none" | "pending" | "sending" | "delivered" | "failed" | "cancelled";
export type RunStatus = "running" | "completed" | "failed" | "unconfirmed";
export interface ScheduleJobRecord {
  readonly id: string;
  readonly name: string;
  readonly cron: string;
  readonly timeZone: string;
  readonly prompt: string;
  readonly projectId: string | null;
  readonly permissionMode: SchedulePermissionMode;
  readonly webhookUrl: string | null;
  readonly enabled: boolean;
  readonly nextRunAt: number | null;
  readonly lastRunAt: number | null;
  readonly lastStatus: RunStatus | null;
  readonly updatedAt: number;
  readonly busy: boolean;
  readonly lastDelivery: DeliveryStatus | null;
  readonly pendingDeliveries: number;
  readonly failedDeliveries: number;
}

export interface ScheduleRunRecord {
  readonly id: string;
  readonly jobId: string;
  readonly sessionId: string | null;
  readonly turnId: string | null;
  readonly scheduledAt: number | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly status: RunStatus;
  readonly summary: string;
  readonly deliveryStatus: DeliveryStatus;
  readonly deliveryAttempts: number;
  readonly deliveryError: string | null;
  readonly nextDeliveryAt: number | null;
}

export const SCHEDULES_MIGRATIONS = [
  {
    version: 1,
    sql: `
      CREATE TABLE ext_schedules__job (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        cron TEXT NOT NULL,
        time_zone TEXT NOT NULL DEFAULT 'UTC',
        prompt TEXT NOT NULL,
        project_id TEXT,
        permission_mode TEXT NOT NULL DEFAULT 'plan' CHECK (permission_mode IN ('plan', 'ask', 'workspace_auto', 'auto_review')),
        webhook_url TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        next_run_at INTEGER,
        last_run_at INTEGER,
        last_status TEXT,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE ext_schedules__run (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL,
        session_id TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'failed')),
        summary TEXT NOT NULL DEFAULT '',
        FOREIGN KEY (job_id) REFERENCES ext_schedules__job(id) ON DELETE CASCADE
      ) STRICT;

      CREATE INDEX idx_ext_schedules_run_job ON ext_schedules__run (job_id, started_at DESC);
    `,
  },
  {
    version: 2,
    sql: `
      ALTER TABLE ext_schedules__job ADD COLUMN generation INTEGER NOT NULL DEFAULT 1;
      ALTER TABLE ext_schedules__run RENAME TO ext_schedules__old_run;
      CREATE TABLE ext_schedules__run (
        id TEXT PRIMARY KEY,
        job_id TEXT NOT NULL REFERENCES ext_schedules__job(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL DEFAULT 0,
        session_id TEXT,
        turn_id TEXT,
        scheduled_at INTEGER,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        status TEXT NOT NULL CHECK (status IN ('running','completed','failed','unconfirmed')),
        summary TEXT NOT NULL DEFAULT '',
        stop_requested INTEGER NOT NULL DEFAULT 0,
        delivery_status TEXT NOT NULL DEFAULT 'none' CHECK (delivery_status IN ('none','pending','sending','delivered','failed','cancelled')),
        delivery_attempts INTEGER NOT NULL DEFAULT 0,
        delivery_error TEXT,
        next_delivery_at INTEGER,
        UNIQUE (job_id, scheduled_at)
      ) STRICT;
      INSERT INTO ext_schedules__run (id, job_id, session_id, started_at, finished_at, status, summary)
        SELECT id, job_id, session_id, started_at, finished_at, status, summary FROM ext_schedules__old_run;
      DROP TABLE ext_schedules__old_run;
      CREATE INDEX idx_ext_schedules_run_job ON ext_schedules__run (job_id, started_at DESC);
      CREATE INDEX idx_ext_schedules_active ON ext_schedules__run (job_id) WHERE finished_at IS NULL;
      CREATE INDEX idx_ext_schedules_due ON ext_schedules__job(next_run_at) WHERE enabled = 1;
      CREATE INDEX idx_ext_schedules_delivery ON ext_schedules__run(next_delivery_at) WHERE delivery_status='pending';
      CREATE INDEX idx_ext_schedules_delivery_job ON ext_schedules__run(job_id, delivery_status);
    `,
  },
  {
    version: 3,
    sql: `ALTER TABLE ext_schedules__run ADD COLUMN stop_cause TEXT CHECK (stop_cause = 'schedule_timeout');`,
  },
];

interface JobRow {
  id: string;
  name: string;
  cron: string;
  time_zone: string;
  prompt: string;
  project_id: string | null;
  permission_mode: SchedulePermissionMode;
  webhook_url: string | null;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  last_status: RunStatus | null;
  updated_at: number;
  generation: number;
  busy: number;
  last_delivery: DeliveryStatus | null;
  pending_deliveries: number;
  failed_deliveries: number;
}

interface RunRow {
  id: string;
  job_id: string;
  generation: number;
  session_id: string | null;
  turn_id: string | null;
  scheduled_at: number | null;
  started_at: number;
  finished_at: number | null;
  status: RunStatus;
  summary: string;
  stop_requested: number;
  stop_cause: "schedule_timeout" | null;
  delivery_status: DeliveryStatus;
  delivery_attempts: number;
  delivery_error: string | null;
  next_delivery_at: number | null;
}

function rowToJob(row: JobRow): ScheduleJobRecord {
  return {
    id: row.id,
    name: row.name,
    cron: row.cron,
    timeZone: row.time_zone,
    prompt: row.prompt,
    projectId: row.project_id,
    permissionMode: row.permission_mode,
    webhookUrl: row.webhook_url,
    enabled: row.enabled === 1,
    nextRunAt: row.next_run_at,
    lastRunAt: row.last_run_at,
    lastStatus: row.last_status,
    updatedAt: row.updated_at,
    busy: row.busy === 1,
    lastDelivery: row.last_delivery,
    pendingDeliveries: row.pending_deliveries,
    failedDeliveries: row.failed_deliveries,
  };
}

function rowToRun(row: RunRow): ScheduleRunRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    sessionId: row.session_id,
    turnId: row.turn_id,
    scheduledAt: row.scheduled_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    summary: row.summary,
    deliveryStatus: row.delivery_status,
    deliveryAttempts: row.delivery_attempts,
    deliveryError: row.delivery_error,
    nextDeliveryAt: row.next_delivery_at,
  };
}

function resolveDefaultModelConfig(ctx: SokamiHostContext): {
  readonly modelId: string;
  readonly protocol: string | null;
  readonly reasoning: string;
} {
  const configured = ctx.settings.get("models.defaultModel");
  const protocolRaw = ctx.settings.get("models.defaultProtocol");
  const reasoningRaw = ctx.settings.get("models.defaultReasoning");
  const protocol = typeof protocolRaw === "string" && protocolRaw !== "" ? protocolRaw : null;
  const reasoning = typeof reasoningRaw === "string" && reasoningRaw !== "" ? reasoningRaw : "off";

  if (typeof configured === "string" && configured !== "") {
    if (ctx.models === undefined || ctx.models.getModel(configured) !== undefined) {
      return { modelId: configured, protocol, reasoning };
    }
  }
  if (ctx.models !== undefined) {
    for (const provider of ctx.models.listProviders()) {
      const first = provider.models[0];
      if (first !== undefined) {
        return { modelId: first.id, protocol: null, reasoning };
      }
    }
  }
  throw new SokamiError("schedules.no_model", "No model is configured in Sokami to execute scheduled jobs.");
}

const permissionModeSchema = z.enum(["plan", "ask", "workspace_auto", "auto_review"]);
const DEFAULT_TURN_TIMEOUT_MS = 10 * 60_000;
const MAX_SUMMARY_CHARS = 8_000;

export interface SchedulesRuntimeOptions {
  readonly fetchFn?: typeof fetch;
  readonly lookupFn?: WebhookDnsLookupFn;
  readonly skipDnsCheck?: boolean;
  readonly turnTimeoutMs?: number;
  readonly tickIntervalMs?: number;
  readonly now?: () => number;
}

const JOB_QUERY = `SELECT j.*,
  EXISTS(SELECT 1 FROM ext_schedules__run WHERE job_id=j.id AND finished_at IS NULL) AS busy,
  (SELECT delivery_status FROM ext_schedules__run WHERE job_id=j.id ORDER BY started_at DESC, rowid DESC LIMIT 1) AS last_delivery,
  (SELECT COUNT(*) FROM ext_schedules__run WHERE job_id=j.id AND delivery_status IN ('pending','sending')) AS pending_deliveries,
  (SELECT COUNT(*) FROM ext_schedules__run WHERE job_id=j.id AND delivery_status='failed') AS failed_deliveries
  FROM ext_schedules__job j`;

function summaryText(text: string) {
  return text.slice(0, MAX_SUMMARY_CHARS).replace(/[\uD800-\uDBFF]$/u, "");
}

export function mountSchedulesRuntime(ctx: SokamiHostContext, options: SchedulesRuntimeOptions = {}) {
  const now = options.now ?? Date.now;
  const transaction = ctx.storage.transaction?.bind(ctx.storage);
  if (!transaction)
    throw new SokamiError("schedules.no_transaction", "Schedule execution requires SQLite transactions.");
  ctx.storage.migrate("ext.schedules", SCHEDULES_MIGRATIONS);
  const prepare = ctx.storage.prepare.bind(ctx.storage);
  const stmtListJobs = prepare(`${JOB_QUERY} ORDER BY j.updated_at DESC`);
  const stmtGetJob = prepare(`${JOB_QUERY} WHERE j.id = ?`);
  const stmtDue = prepare(`SELECT id FROM ext_schedules__job j
    WHERE enabled=1 AND next_run_at<=? AND NOT EXISTS (
      SELECT 1 FROM ext_schedules__run WHERE job_id=j.id AND finished_at IS NULL)
    ORDER BY next_run_at LIMIT 32`);
  const stmtUpsertJob = ctx.storage.prepare(
    `INSERT INTO ext_schedules__job
      (id, name, cron, time_zone, prompt, project_id, permission_mode, webhook_url, enabled, next_run_at, last_run_at, last_status, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       name = excluded.name,
       cron = excluded.cron,
       time_zone = excluded.time_zone,
       prompt = excluded.prompt,
       project_id = excluded.project_id,
       permission_mode = excluded.permission_mode,
       webhook_url = excluded.webhook_url,
       enabled = excluded.enabled,
       next_run_at = excluded.next_run_at,
       generation = generation + 1, updated_at = excluded.updated_at`,
  );
  const stmtDeleteJob = prepare("DELETE FROM ext_schedules__job WHERE id=?");
  const stmtMarkRunning = prepare(
    `UPDATE ext_schedules__job SET next_run_at=?, last_run_at=?, last_status='running' WHERE id=?`,
  );
  const stmtStatus = prepare(`UPDATE ext_schedules__job SET last_status=? WHERE id=?`);
  const stmtInsertRun = prepare(`INSERT INTO ext_schedules__run (id,job_id,generation,scheduled_at,started_at,status)
    VALUES (?,?,?,?,?,'running') ON CONFLICT(job_id,scheduled_at) DO NOTHING`);
  const stmtAttachSession = prepare("UPDATE ext_schedules__run SET session_id=? WHERE id=?");
  const stmtAttachTurn = prepare("UPDATE ext_schedules__run SET turn_id=? WHERE id=?");
  const stmtUnconfirmed = prepare(
    "UPDATE ext_schedules__run SET status='unconfirmed', stop_requested=1, stop_cause=?, summary=? WHERE id=?",
  );
  const stmtFinish = prepare(
    `UPDATE ext_schedules__run SET finished_at=?, status=?, summary=?, delivery_status=?, next_delivery_at=? WHERE id=? AND finished_at IS NULL`,
  );
  const stmtListRuns = prepare(
    "SELECT * FROM ext_schedules__run WHERE job_id=? ORDER BY started_at DESC, rowid DESC LIMIT 30",
  );
  const stmtGetRun = prepare("SELECT * FROM ext_schedules__run WHERE id=?");
  const stmtPending = prepare("SELECT * FROM ext_schedules__run WHERE finished_at IS NULL");
  const readJob = (id: string) => stmtGetJob.get(id) as unknown as JobRow | undefined;
  const readRun = (id: string) => stmtGetRun.get(id) as unknown as RunRow;
  const listAll = () => (stmtListJobs.all() as unknown as JobRow[]).map(rowToJob);
  const active = new Set<string>();
  let disposed = false;
  let notifyQueued = false;
  const notify = () => {
    if (disposed || notifyQueued) return;
    notifyQueued = true;
    queueMicrotask(() => {
      notifyQueued = false;
      if (!disposed) ctx.rpc.notify("ext/schedules/updated", { jobs: listAll() });
    });
  };
  const deliveries = createWebhookDelivery(ctx, options, notify);
  type Completion = { turnId: string; status: string };
  const waiters = new Map<
    string,
    { turnId: string | null; early?: Completion; resolve: (result: Completion) => void }
  >();
  const unsubTurnCompleted = ctx.on?.("sessions/turnCompleted", (raw: unknown) => {
    const info = raw as { sessionId?: string; turnId?: string; status?: string } | undefined;
    if (!info?.sessionId || !info.turnId) return;
    const waiter = waiters.get(info.sessionId);
    if (!waiter) return;
    const result = { turnId: info.turnId, status: info.status ?? "unconfirmed" };
    if (waiter.turnId === null) waiter.early = result;
    else if (waiter.turnId === info.turnId) waiter.resolve(result);
  });

  const unsubSessionDeleted = ctx.on?.("sessions/deleted", (id: unknown) => {
    if (typeof id === "string") waiters.get(id)?.resolve({ turnId: "", status: "deleted" });
  });

  const finish = (id: string, status: Exclude<RunStatus, "running">, summary: string) => {
    const finishedAt = now();
    transaction(() => {
      const run = readRun(id);
      if (run.finished_at !== null) return;
      const job = readJob(run.job_id);
      const send =
        status !== "unconfirmed" && job?.enabled === 1 && !!job.webhook_url && job.generation === run.generation;
      stmtFinish.run(finishedAt, status, summaryText(summary), send ? "pending" : "none", send ? finishedAt : null, id);
      stmtStatus.run(status, run.job_id);
    });
    notify();
    deliveries.tick();
  };

  const finishTurn = (id: string, sessionId: string, result: Completion) => {
    if (result.status === "deleted") {
      finish(id, "failed", "Scheduled session deleted before completion.");
      return;
    }
    if (!["completed", "interrupted", "failed"].includes(result.status)) {
      finish(id, "unconfirmed", "Turn outcome could not be confirmed.");
      return;
    }
    const transcript = ctx.sessions.transcript?.(sessionId) ?? [];
    const assistant = transcript.findLast((entry) => entry.turnId === result.turnId && entry.role === "assistant");
    const text = assistant?.text.trim() || `Scheduled agent turn finished with status "${result.status}".`;
    finish(id, result.status === "completed" ? "completed" : "failed", text);
  };

  const requestStop = async (run: RunRow, message: string, cause: RunRow["stop_cause"] = run.stop_cause) => {
    const sessionId = run.session_id;
    if (!sessionId) {
      finish(run.id, "failed", message);
      return;
    }
    const session = ctx.sessions.getSummary(sessionId);
    const last = session?.lastTurn;
    if (!session) {
      finish(run.id, "unconfirmed", "Scheduled session no longer exists.");
      return;
    }
    if (last && last.id === run.turn_id && !run.stop_requested && last.status !== "running") {
      finishTurn(run.id, sessionId, { turnId: last.id, status: last.status });
      return;
    }
    transaction(() => {
      stmtUnconfirmed.run(cause, summaryText(message), run.id);
      stmtStatus.run("unconfirmed", run.job_id);
    });
    notify();
    // Only the original caller owns a pending startup. After reload it could be a human's new submit hook.
    const running = ctx.sessions.isRunning?.(sessionId);
    if (
      (last?.id ?? null) !== run.turn_id ||
      (!run.turn_id && (run.stop_requested || cause === null)) ||
      (last && last.status !== "running" && running)
    ) {
      if (!running) finish(run.id, "unconfirmed", "The scheduled turn is no longer identifiable.");
      return;
    }
    if (!ctx.sessions.stopExecutions) return;
    const receipt = await ctx.sessions.stopExecutions({
      scope: "session",
      sessionId,
      expectedTurnId: run.turn_id,
      includeDescendants: true,
      ...(cause && { reason: cause }),
    });
    if (disposed) return;
    if (
      receipt.status !== "settled" ||
      receipt.results.some(({ state }) => state === "failed" || state === "unconfirmed") ||
      ctx.sessions.isRunning?.(sessionId)
    )
      return;
    // A completion or manual interruption can win the race against the timeout.
    const actual = ctx.sessions.getSummary(sessionId)?.lastTurn;
    if (
      cause &&
      actual &&
      actual.id === run.turn_id &&
      actual.status !== "running" &&
      actual.interruptReason !== cause
    ) {
      if (actual.interruptReason === "host_restarted")
        finish(run.id, "unconfirmed", "Host restarted during execution. The slot will not be replayed.");
      else finishTurn(run.id, sessionId, { turnId: actual.id, status: actual.status });
      return;
    }
    finish(run.id, "failed", message);
  };

  const timeout = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
  const execute = async (job: JobRow, runId: string, startedAt: number) => {
    if (!ctx.sessions.create || !ctx.sessions.startTurn || !ctx.permissions.initSessionMode) {
      throw new SokamiError("schedules.sessions_unavailable", "Session or permission management is unavailable.");
    }
    const { id: sessionId } = ctx.sessions.create({ projectId: job.project_id, ...resolveDefaultModelConfig(ctx) });
    stmtAttachSession.run(sessionId, runId);
    ctx.permissions.initSessionMode(sessionId, job.permission_mode, { override: true });
    const completed = Promise.withResolvers<Completion>();
    const waiter: NonNullable<ReturnType<typeof waiters.get>> = { turnId: null, resolve: completed.resolve };
    waiters.set(sessionId, waiter);
    const timer = setTimeout(
      () => completed.resolve({ turnId: "", status: "timeout" }),
      Math.max(0, startedAt + timeout - now()),
    );
    timer.unref?.();
    try {
      const input = { text: job.prompt, actor: "schedule" as const };
      const started =
        ctx.sessions.hasBeforeUserMessageHooks?.() && ctx.sessions.startTurnAsync
          ? await Promise.race([ctx.sessions.startTurnAsync(sessionId, input), completed.promise])
          : ctx.sessions.startTurn(sessionId, input);
      if (disposed) return;
      if (typeof started === "string") {
        stmtAttachTurn.run(started, runId);
        waiter.turnId = started;
        if (waiter.early?.turnId === started) completed.resolve(waiter.early);
      }
      const result = typeof started === "string" ? await completed.promise : started;
      if (disposed) return;
      if (result.status === "timeout") {
        await requestStop(readRun(runId), `Scheduled agent turn timed out after ${timeout}ms.`, "schedule_timeout");
      } else {
        finishTurn(runId, sessionId, result);
      }
    } finally {
      clearTimeout(timer);
      waiters.delete(sessionId);
    }
  };

  const recover = async (run: RunRow) => {
    const job = readJob(run.job_id);
    if (!job) return;
    if (run.generation === 0 && job.next_run_at !== null && job.next_run_at <= run.started_at) {
      // Legacy runs never advanced the clock at admission. Consume the committed due slot once.
      const slot = computeDueCronRun(job.cron, job.next_run_at, run.started_at, job.time_zone);
      transaction(() => {
        prepare("UPDATE ext_schedules__run SET scheduled_at=? WHERE id=?").run(slot.scheduledAt, run.id);
        prepare("UPDATE ext_schedules__job SET next_run_at=? WHERE id=?").run(slot.nextRunAt, job.id);
      });
    }
    if (run.stop_requested) {
      await requestStop(run, run.summary);
      return;
    }
    const sessionId = run.session_id;
    const last = sessionId ? ctx.sessions.getSummary(sessionId)?.lastTurn : null;
    if (sessionId && last && last.id === run.turn_id) {
      if (last.status === "interrupted" && last.interruptReason === "host_restarted") {
        finish(run.id, "unconfirmed", "Host restarted during execution. The slot will not be replayed.");
        return;
      }
      if (last.status !== "running") {
        finishTurn(run.id, sessionId, { turnId: last.id, status: last.status });
        return;
      }
      if (now() < run.started_at + timeout) return;
      await requestStop(readRun(run.id), "Scheduled agent turn timed out during recovery.", "schedule_timeout");
      return;
    }
    if (sessionId && ctx.sessions.isRunning?.(sessionId)) return;
    finish(run.id, "unconfirmed", "No matching turn result after host restart. The slot will not be replayed.");
  };

  const report = (jobId: string, error: unknown) => ctx.logger.warn("schedule operation failed", { jobId, error });
  const launch = (jobId: string, manual: boolean) => {
    if (disposed) throw new SokamiError("schedules.disposed", "Scheduler is no longer running.");
    const startedAt = now();
    const runId = `run_${newId("itm")}`;
    const job = transaction(() => {
      const current = readJob(jobId);
      if (!current) throw new SokamiError("schedules.not_found", `Schedule "${jobId}" not found.`);
      if (current.busy) throw new SokamiError("schedules.already_running", `Job "${current.name}" is already running.`);
      const slot =
        !manual && current.enabled && current.next_run_at !== null && current.next_run_at <= startedAt
          ? computeDueCronRun(current.cron, current.next_run_at, startedAt, current.time_zone)
          : null;
      if (!manual && !slot) return undefined;
      const inserted = stmtInsertRun.run(runId, jobId, current.generation, slot?.scheduledAt ?? null, startedAt);
      if (!Number(inserted.changes)) {
        if (slot) prepare("UPDATE ext_schedules__job SET next_run_at=? WHERE id=?").run(slot.nextRunAt, jobId);
        return undefined;
      }
      stmtMarkRunning.run(slot?.nextRunAt ?? current.next_run_at, startedAt, jobId);
      return current;
    });
    if (!job) return undefined;
    active.add(runId);
    const task = execute(job, runId, startedAt)
      .catch(async (error: unknown) => {
        if (disposed) return;
        const run = readRun(runId);
        if (run.finished_at !== null || run.stop_requested) throw error;
        const reason = error instanceof Error ? error.message : String(error);
        if (run.session_id && ctx.sessions.isRunning?.(run.session_id)) await requestStop(run, reason);
        else finish(runId, "failed", reason);
      })
      .finally(() => active.delete(runId));
    void task.catch((error: unknown) => report(jobId, error));
    notify();
    return { runId, task };
  };

  const executeJobById = async (id: string) => {
    const result = launch(id, true);
    if (!result) throw new SokamiError("schedules.not_started", "Could not reserve a manual execution.");
    await result.task;
    return rowToRun(readRun(result.runId));
  };

  const tick = () => {
    if (disposed) return;
    for (const run of stmtPending.all() as unknown as RunRow[]) {
      if (active.has(run.id)) continue;
      active.add(run.id);
      void recover(run)
        .catch((error) => report(run.job_id, error))
        .finally(() => active.delete(run.id));
    }
    const MAX_CONCURRENT_SCHEDULE_RUNS = 4;
    for (const { id } of stmtDue.all(now()) as { id: string }[]) {
      if (active.size >= MAX_CONCURRENT_SCHEDULE_RUNS) break;
      try {
        launch(id, false);
      } catch (error) {
        report(id, error);
      }
    }
    deliveries.tick();
  };
  const timer = setInterval(() => {
    try {
      tick();
    } catch (error) {
      ctx.logger.warn("Schedule tick failed", { error });
    }
  }, options.tickIntervalMs ?? 30_000);
  timer.unref?.();

  const disposeList = ctx.rpc.method("ext/schedules/list", {
    params: z.strictObject({}),
    handler: () => ({ jobs: listAll() }),
  });

  const disposeUpsert = ctx.rpc.method("ext/schedules/upsert", {
    params: z.strictObject({
      id: z.string().min(1).max(64).optional(),
      name: z.string().trim().min(1).max(120),
      cron: z.string().min(1).max(80),
      timeZone: z.string().min(1).max(80).default("UTC"),
      prompt: z.string().trim().min(1).max(16_000),
      projectId: z.string().nullable().optional(),
      permissionMode: permissionModeSchema.default("plan"),
      webhookUrl: z.string().max(512).nullable().optional(),
      enabled: z.boolean().default(true),
    }),
    handler: (params) => {
      try {
        parseCronExpression(params.cron);
      } catch (error) {
        throw new SokamiError(
          "schedules.invalid_cron",
          error instanceof Error ? error.message : "Invalid cron expression.",
        );
      }
      let validTz: string;
      try {
        validTz = validateTimeZone(params.timeZone);
      } catch (error) {
        throw new SokamiError(
          "schedules.invalid_timezone",
          error instanceof Error ? error.message : "Invalid IANA time zone.",
        );
      }
      const webhook = params.webhookUrl?.trim() || null;
      if (webhook !== null) {
        const check = validateWebhookUrl(webhook);
        if (!check.ok) {
          throw new SokamiError("schedules.invalid_webhook", check.reason ?? "Blocked webhook URL");
        }
      }
      const savedAt = now();
      let nextRunAt: number | null = null;
      if (params.enabled) {
        try {
          nextRunAt = computeNextCronRun(params.cron, savedAt, validTz);
        } catch (error) {
          throw new SokamiError(
            "schedules.invalid_cron",
            error instanceof Error ? error.message : "Failed to compute next run time.",
          );
        }
      }
      const id = params.id ?? `sch_${newId("itm")}`;
      const existing = readJob(id);
      const projectId = params.projectId !== undefined ? params.projectId : (existing?.project_id ?? null);
      transaction(() => {
        stmtUpsertJob.run(
          id,
          params.name,
          params.cron.trim(),
          validTz,
          params.prompt,
          projectId,
          params.permissionMode,
          webhook,
          params.enabled ? 1 : 0,
          nextRunAt,
          existing?.last_run_at ?? null,
          existing?.last_status ?? null,
          savedAt,
        );
        deliveries.cancel(id);
      });
      const saved = rowToJob(stmtGetJob.get(id) as unknown as JobRow);
      notify();
      return { job: saved };
    },
  });

  const disposeDelete = ctx.rpc.method("ext/schedules/delete", {
    params: z.strictObject({ id: z.string().min(1).max(64) }),
    handler: ({ id }) => {
      transaction(() => {
        if (readJob(id)?.busy) throw new SokamiError("schedules.already_running", "Scheduled run has not finished.");
        deliveries.cancel(id);
        stmtDeleteJob.run(id);
      });
      notify();
      return { deleted: true };
    },
  });

  const disposeRunNow = ctx.rpc.method("ext/schedules/runNow", {
    params: z.strictObject({ id: z.string().min(1).max(64) }),
    handler: ({ id }) => {
      const started = launch(id, true);
      if (!started) throw new SokamiError("schedules.not_started", "Could not reserve a manual execution.");
      return { run: rowToRun(readRun(started.runId)) };
    },
  });

  const disposeHistory = ctx.rpc.method("ext/schedules/history", {
    params: z.strictObject({ jobId: z.string().min(1).max(64) }),
    handler: ({ jobId }) => ({
      runs: (stmtListRuns.all(jobId) as unknown as RunRow[]).map(rowToRun),
    }),
  });

  const dispose = (): void => {
    if (disposed) return;
    disposed = true;
    clearInterval(timer);
    deliveries.dispose();
    for (const waiter of waiters.values()) waiter.resolve({ turnId: "", status: "disposed" });
    waiters.clear();
    unsubTurnCompleted?.();
    unsubSessionDeleted?.();
    disposeList?.();
    disposeUpsert?.();
    disposeDelete?.();
    disposeRunNow?.();
    disposeHistory?.();
  };

  ctx.effect(() => dispose);
  tick();
  return { executeJobById, tick, dispose };
}

export const plugin = defineHostPlugin({
  name: "ext-schedules",
  inject: ["storage", "rpc", "sessions", "permissions", "models", "settings"],
  apply(ctx: SokamiHostContext) {
    mountSchedulesRuntime(ctx);
  },
});

export const name = plugin.name;
export const inject = plugin.inject;
export const apply = plugin.apply;
