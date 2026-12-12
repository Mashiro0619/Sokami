// Host entry of `@sokami/ext-schedules`: SQLite Cron scheduler, REAL Agent session/turn execution
// with explicit Sokami permission modes (never implicit full_access), and DNS-checked SSRF-safe webhooks.

import { newId, SokamiError } from "@sokami/contracts";
import { defineHostPlugin, type SokamiHostContext } from "@sokami/plugin-sdk/host";
import { z } from "zod";
import {
  assertWebhookUrlSafe,
  computeNextCronRun,
  parseCronExpression,
  validateTimeZone,
  validateWebhookUrl,
  type WebhookDnsLookupFn,
} from "./cron.ts";

export type SchedulePermissionMode = "plan" | "ask" | "workspace_auto" | "auto_review";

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
  readonly lastStatus: string | null;
  readonly updatedAt: number;
}

export interface ScheduleRunRecord {
  readonly id: string;
  readonly jobId: string;
  readonly sessionId: string | null;
  readonly startedAt: number;
  readonly finishedAt: number | null;
  readonly status: "running" | "completed" | "failed";
  readonly summary: string;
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
  last_status: string | null;
  updated_at: number;
}

interface RunRow {
  id: string;
  job_id: string;
  session_id: string | null;
  started_at: number;
  finished_at: number | null;
  status: "running" | "completed" | "failed";
  summary: string;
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
  };
}

function rowToRun(row: RunRow): ScheduleRunRecord {
  return {
    id: row.id,
    jobId: row.job_id,
    sessionId: row.session_id,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    status: row.status,
    summary: row.summary,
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
const WEBHOOK_TIMEOUT_MS = 15_000;
const MAX_SUMMARY_CHARS = 8_000;

interface PendingTurnWaiter {
  readonly sessionId: string;
  readonly turnId: string;
  resolve(status: string): void;
  reject(error: Error): void;
}

export interface SchedulesRuntimeOptions {
  readonly fetchFn?: typeof fetch;
  readonly lookupFn?: WebhookDnsLookupFn;
  readonly skipDnsCheck?: boolean;
  readonly turnTimeoutMs?: number;
  readonly tickIntervalMs?: number;
}

/** Mounts the complete `@sokami/ext-schedules` Host runtime onto `ctx` (exported for end-to-end integration tests). */
export function mountSchedulesRuntime(
  ctx: SokamiHostContext,
  options: SchedulesRuntimeOptions = {},
): {
  readonly executeJobById: (id: string) => Promise<ScheduleRunRecord>;
  readonly dispose: () => void;
} {
  // Always use the `ext.<id>` migration namespace so `storage.purgeExternalPlugin("schedules")` removes it cleanly!
  ctx.storage.migrate("ext.schedules", SCHEDULES_MIGRATIONS);

  // Recover any stale `'running'` rows left behind by a previous Host crash or shutdown.
  const bootNow = Date.now();
  ctx.storage
    .prepare(
      `UPDATE ext_schedules__run
       SET status = 'failed', finished_at = ?, summary = 'Interrupted by host restart.'
       WHERE status = 'running'`,
    )
    .run(bootNow);

  const stmtListJobs = ctx.storage.prepare("SELECT * FROM ext_schedules__job ORDER BY updated_at DESC");
  const stmtGetJob = ctx.storage.prepare("SELECT * FROM ext_schedules__job WHERE id = ?");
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
       updated_at = excluded.updated_at`,
  );
  const stmtMarkRunResult = ctx.storage.prepare(
    `UPDATE ext_schedules__job SET last_run_at = ?, last_status = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
  );
  const stmtDeleteJob = ctx.storage.prepare("DELETE FROM ext_schedules__job WHERE id = ?");
  const stmtInsertRun = ctx.storage.prepare(
    `INSERT INTO ext_schedules__run (id, job_id, session_id, started_at, finished_at, status, summary)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtAttachRunSession = ctx.storage.prepare(`UPDATE ext_schedules__run SET session_id = ? WHERE id = ?`);
  const stmtFinishRun = ctx.storage.prepare(
    `UPDATE ext_schedules__run SET finished_at = ?, status = ?, summary = ? WHERE id = ?`,
  );
  const stmtListRuns = ctx.storage.prepare(
    `SELECT * FROM ext_schedules__run WHERE job_id = ? ORDER BY started_at DESC LIMIT 30`,
  );

  const runningJobs = new Set<string>();
  const turnWaiters = new Set<PendingTurnWaiter>();
  const completedTurns = new Map<string, string>();
  const MAX_COMPLETED_TURN_CACHE = 256;
  const abortController = new AbortController();
  let disposed = false;

  const listAll = (): ScheduleJobRecord[] => (stmtListJobs.all() as unknown as JobRow[]).map(rowToJob);

  const waitForTurnCompletion = (sessionId: string, turnId: string): Promise<string> => {
    const turnKey = `${sessionId}::${turnId}`;
    const alreadyDone = completedTurns.get(turnKey);
    if (alreadyDone !== undefined) {
      completedTurns.delete(turnKey);
      return Promise.resolve(alreadyDone);
    }
    const timeoutMs = options.turnTimeoutMs ?? DEFAULT_TURN_TIMEOUT_MS;
    return new Promise<string>((resolve, reject) => {
      const waiter: PendingTurnWaiter = {
        sessionId,
        turnId,
        resolve(status) {
          clearTimeout(timer);
          turnWaiters.delete(waiter);
          resolve(status);
        },
        reject(error) {
          clearTimeout(timer);
          turnWaiters.delete(waiter);
          reject(error);
        },
      };
      const timer = setTimeout(() => {
        turnWaiters.delete(waiter);
        reject(new Error(`Scheduled agent turn "${turnId}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      timer.unref?.();
      turnWaiters.add(waiter);
    });
  };

  const unsubTurnCompleted = ctx.on?.("sessions/turnCompleted", (rawInfo: unknown) => {
    const info = rawInfo as { sessionId?: string; turnId?: string; status?: string } | undefined;
    if (info?.sessionId === undefined || info.turnId === undefined) return;
    const status = info.status ?? "completed";
    let matchedWaiter = false;
    for (const waiter of [...turnWaiters]) {
      if (waiter.sessionId === info.sessionId && waiter.turnId === info.turnId) {
        matchedWaiter = true;
        waiter.resolve(status);
      }
    }
    if (!matchedWaiter) {
      const turnKey = `${info.sessionId}::${info.turnId}`;
      completedTurns.delete(turnKey);
      completedTurns.set(turnKey, status);
      if (completedTurns.size > MAX_COMPLETED_TURN_CACHE) {
        const oldestKey = completedTurns.keys().next().value;
        if (oldestKey !== undefined) completedTurns.delete(oldestKey);
      }
    }
  });

  const unsubSessionDeleted = ctx.on?.("sessions/deleted", (rawSessionId: unknown) => {
    if (typeof rawSessionId !== "string") return;
    for (const waiter of [...turnWaiters]) {
      if (waiter.sessionId === rawSessionId) {
        waiter.reject(new Error(`Scheduled session "${rawSessionId}" was deleted before completion.`));
      }
    }
  });

  const executeJob = async (
    job: ScheduleJobRecord,
    execOpts?: { readonly manual?: boolean },
  ): Promise<ScheduleRunRecord> => {
    if (runningJobs.has(job.id)) {
      throw new SokamiError("schedules.already_running", `Job "${job.name}" is already running.`);
    }
    runningJobs.add(job.id);
    const startedAt = Date.now();
    const runId = `run_${newId("itm").slice(-10)}`;
    stmtInsertRun.run(runId, job.id, null, startedAt, null, "running", "");

    let sessionId: string | null = null;
    let status: "completed" | "failed" = "completed";
    let summary = "";

    try {
      if (ctx.sessions.create === undefined || ctx.sessions.startTurn === undefined) {
        throw new SokamiError("schedules.sessions_unavailable", "Host sessions API is unavailable.");
      }
      const { modelId, protocol, reasoning } = resolveDefaultModelConfig(ctx);
      const created = ctx.sessions.create({
        projectId: job.projectId,
        modelId,
        protocol,
        reasoning,
      });
      sessionId = created.id;
      stmtAttachRunSession.run(sessionId, runId);

      // Explicitly pin the job's configured Sokami permission mode (NEVER implicit full_access).
      ctx.permissions.initSessionMode?.(sessionId, job.permissionMode, { override: true });

      const turnId =
        ctx.sessions.hasBeforeUserMessageHooks?.() && ctx.sessions.startTurnAsync !== undefined
          ? await ctx.sessions.startTurnAsync(sessionId, { text: job.prompt })
          : ctx.sessions.startTurn(sessionId, { text: job.prompt });

      const turnStatus = await waitForTurnCompletion(sessionId, turnId);
      const transcript = ctx.sessions.transcript?.(sessionId) ?? [];
      let assistantText = "";
      for (let i = transcript.length - 1; i >= 0; i -= 1) {
        const entry = transcript[i];
        if (entry === undefined || entry.role !== "assistant") continue;
        if (entry.turnId === turnId) {
          assistantText = entry.text;
          break;
        }
        if (entry.turnId === undefined && assistantText === "") {
          assistantText = entry.text;
        }
      }

      if (turnStatus !== "completed") {
        status = "failed";
        summary =
          assistantText.trim() !== ""
            ? `[${turnStatus}] ${assistantText.trim()}`
            : `Scheduled agent turn finished with status "${turnStatus}".`;
      } else {
        summary =
          assistantText.trim() !== ""
            ? assistantText.trim()
            : `Completed scheduled agent turn in ${job.permissionMode} mode.`;
      }

      summary = summary.slice(0, MAX_SUMMARY_CHARS);

      // Re-fetch live job row BEFORE webhook delivery so deleted, disabled (for scheduled ticks),
      // or URL-changed jobs never post to stale URLs; manual `runNow` still delivers while the job exists.
      const preWebhookRow = !disposed ? (stmtGetJob.get(job.id) as unknown as JobRow | undefined) : undefined;
      const liveJob = preWebhookRow !== undefined ? rowToJob(preWebhookRow) : undefined;
      const webhookAllowed = liveJob !== undefined && (execOpts?.manual === true || liveJob.enabled);
      const targetWebhookUrl = webhookAllowed && liveJob.webhookUrl !== null ? liveJob.webhookUrl.trim() : "";
      if (targetWebhookUrl !== "" && liveJob !== undefined) {
        await assertWebhookUrlSafe(targetWebhookUrl, {
          ...(options.lookupFn !== undefined ? { lookupFn: options.lookupFn } : {}),
          ...(options.skipDnsCheck !== undefined ? { skipDnsCheck: options.skipDnsCheck } : {}),
        });
        const fetchFn = options.fetchFn ?? fetch;
        const signal = AbortSignal.any([AbortSignal.timeout(WEBHOOK_TIMEOUT_MS), abortController.signal]);
        const res = await fetchFn(targetWebhookUrl, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          redirect: "manual",
          signal,
          body: JSON.stringify({
            jobId: liveJob.id,
            jobName: liveJob.name,
            runId,
            sessionId,
            permissionMode: job.permissionMode,
            status,
            summary,
            triggeredAt: new Date(startedAt).toISOString(),
          }),
        });
        try {
          if (res.status >= 300 && res.status < 400) {
            throw new Error(`Webhook delivery blocked: refused HTTP ${res.status} redirect.`);
          }
          if (!res.ok) {
            throw new Error(`Webhook delivery failed with HTTP ${res.status}`);
          }
        } finally {
          await res.body?.cancel().catch(() => {});
        }
      }
    } catch (error) {
      status = "failed";
      summary = (error instanceof Error ? error.message : String(error)).slice(0, MAX_SUMMARY_CHARS);
    } finally {
      runningJobs.delete(job.id);
    }

    const finishedAt = Date.now();
    if (!disposed) {
      const latestRow = stmtGetJob.get(job.id) as unknown as JobRow | undefined;
      if (latestRow !== undefined) {
        const latestJob = rowToJob(latestRow);
        let nextRunAt: number | null = null;
        if (latestJob.enabled) {
          try {
            nextRunAt = computeNextCronRun(latestJob.cron, finishedAt, latestJob.timeZone);
          } catch (error) {
            ctx.logger.warn("failed to compute next cron run", {
              jobId: latestJob.id,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        stmtFinishRun.run(finishedAt, status, summary, runId);
        stmtMarkRunResult.run(finishedAt, status, nextRunAt, finishedAt, latestJob.id);
        ctx.rpc.notify("ext/schedules/updated", { jobs: listAll() });
      }
    }
    return { id: runId, jobId: job.id, sessionId, startedAt, finishedAt, status, summary };
  };

  const executeJobById = async (id: string): Promise<ScheduleRunRecord> => {
    const row = stmtGetJob.get(id) as unknown as JobRow | undefined;
    if (row === undefined) throw new SokamiError("schedules.not_found", `Schedule "${id}" not found.`);
    return executeJob(rowToJob(row), { manual: true });
  };

  const tick = (): void => {
    if (disposed) return;
    const now = Date.now();
    for (const job of listAll()) {
      if (!job.enabled || job.nextRunAt === null || job.nextRunAt > now || runningJobs.has(job.id)) continue;
      void executeJob(job).catch((error) => {
        ctx.logger.warn("scheduled job tick error", { jobId: job.id, error });
      });
    }
  };

  const timer = setInterval(tick, options.tickIntervalMs ?? 30_000);
  timer.unref?.();

  const disposeList = ctx.rpc.method("ext/schedules/list", {
    params: z.strictObject({}),
    handler: () => ({ jobs: listAll() }),
  });

  const disposeUpsert = ctx.rpc.method("ext/schedules/upsert", {
    params: z.strictObject({
      id: z.string().min(1).max(64).optional(),
      name: z.string().min(1).max(120),
      cron: z.string().min(1).max(80),
      timeZone: z.string().min(1).max(80).default("UTC"),
      prompt: z.string().min(1).max(16_000),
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
      const now = Date.now();
      let nextRunAt: number | null = null;
      if (params.enabled) {
        try {
          nextRunAt = computeNextCronRun(params.cron, now, validTz);
        } catch (error) {
          throw new SokamiError(
            "schedules.invalid_cron",
            error instanceof Error ? error.message : "Failed to compute next run time.",
          );
        }
      }
      const id = params.id ?? `sch_${newId("itm").slice(-10)}`;
      const existing = stmtGetJob.get(id) as unknown as JobRow | undefined;
      const projectId = params.projectId !== undefined ? params.projectId : (existing?.project_id ?? null);
      stmtUpsertJob.run(
        id,
        params.name.trim(),
        params.cron.trim(),
        validTz,
        params.prompt.trim(),
        projectId,
        params.permissionMode,
        webhook,
        params.enabled ? 1 : 0,
        nextRunAt,
        existing?.last_run_at ?? null,
        existing?.last_status ?? null,
        now,
      );
      const saved = rowToJob(stmtGetJob.get(id) as unknown as JobRow);
      ctx.rpc.notify("ext/schedules/updated", { jobs: listAll() });
      return { job: saved };
    },
  });

  const disposeDelete = ctx.rpc.method("ext/schedules/delete", {
    params: z.strictObject({ id: z.string().min(1).max(64) }),
    handler: ({ id }) => {
      stmtDeleteJob.run(id);
      ctx.rpc.notify("ext/schedules/updated", { jobs: listAll() });
      return { deleted: true };
    },
  });

  const disposeRunNow = ctx.rpc.method("ext/schedules/runNow", {
    params: z.strictObject({ id: z.string().min(1).max(64) }),
    handler: async ({ id }) => ({ run: await executeJobById(id) }),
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
    abortController.abort();
    for (const waiter of [...turnWaiters]) {
      waiter.reject(new Error("ext-schedules plugin disposed."));
    }
    turnWaiters.clear();
    unsubTurnCompleted?.();
    unsubSessionDeleted?.();
    disposeList?.();
    disposeUpsert?.();
    disposeDelete?.();
    disposeRunNow?.();
    disposeHistory?.();
  };

  ctx.effect(() => dispose);
  return { executeJobById, dispose };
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
