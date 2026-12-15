// Durable delivery is independent from Agent execution. Retrying a POST never starts another turn.
import type { SokamiHostContext } from "@sokami/plugin-sdk/host";
import { resolveGlobalProxyFromSettings, safeFetch } from "@sokami/safe-net";
import { validateWebhookUrl } from "./cron.ts";
import type { SchedulesRuntimeOptions } from "./host.ts";

const RETRY_AFTER_MS = [30_000, 120_000, 600_000];
const MAX_PARALLEL = 4;

interface Delivery {
  id: string;
  job_id: string;
  session_id: string | null;
  name: string;
  webhook_url: string;
  permission_mode: string;
  started_at: number;
  scheduled_at: number | null;
  status: string;
  summary: string;
  delivery_attempts: number;
}

export function createWebhookDelivery(ctx: SokamiHostContext, options: SchedulesRuntimeOptions, notify: () => void) {
  const now = options.now ?? Date.now;
  const prepare = ctx.storage.prepare.bind(ctx.storage);
  const inFlight = new Map<string, { jobId: string; controller: AbortController }>();
  let disposed = false;
  prepare(`UPDATE ext_schedules__run SET delivery_status=CASE WHEN delivery_attempts>? THEN 'failed' ELSE 'pending' END,
    next_delivery_at=CASE WHEN delivery_attempts>? THEN NULL ELSE ? END, delivery_error='interrupted'
    WHERE delivery_status='sending'`).run(RETRY_AFTER_MS.length, RETRY_AFTER_MS.length, now());
  const due = prepare(`SELECT r.*, j.name, j.webhook_url, j.permission_mode FROM ext_schedules__run r
    JOIN ext_schedules__job j ON j.id=r.job_id AND j.generation=r.generation
    WHERE r.delivery_status='pending' AND r.next_delivery_at<=? AND j.enabled=1 AND j.webhook_url IS NOT NULL
    ORDER BY r.next_delivery_at LIMIT ?`);
  const claim = prepare(`UPDATE ext_schedules__run SET delivery_status='sending', delivery_attempts=delivery_attempts+1,
      next_delivery_at=NULL WHERE id=? AND delivery_status='pending'`);
  const settle = prepare(`UPDATE ext_schedules__run SET delivery_status=?,delivery_error=?,next_delivery_at=?
      WHERE id=? AND delivery_status='sending'`);
  const cancelPending = prepare(`UPDATE ext_schedules__run SET delivery_status='cancelled',next_delivery_at=NULL
      WHERE job_id=? AND delivery_status IN ('pending','sending')`);

  const deliver = async (row: Delivery, controller: AbortController) => {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]);
    let failure = "target";
    try {
      const check = validateWebhookUrl(row.webhook_url);
      if (!check.ok) {
        throw new Error(check.reason ?? "Blocked webhook URL.");
      }
      signal.throwIfAborted();
      // Atomic DNS validation + pinned-IP socket (or trusted global proxy) via `@sokami/safe-net` (F-P1-20 & F-P1-60).
      const proxy = resolveGlobalProxyFromSettings(ctx.settings);
      const response = await safeFetch(
        row.webhook_url,
        {
          method: "POST",
          redirect: "manual",
          signal,
          headers: { "Content-Type": "application/json", "Idempotency-Key": row.id },
          body: JSON.stringify({
            jobId: row.job_id,
            jobName: row.name,
            runId: row.id,
            sessionId: row.session_id,
            permissionMode: row.permission_mode,
            status: row.status,
            summary: row.summary,
            scheduledAt: row.scheduled_at === null ? null : new Date(row.scheduled_at).toISOString(),
            triggeredAt: new Date(row.started_at).toISOString(),
          }),
        },
        {
          httpsOnly: true,
          proxy,
          allowProxyDnsFallback: true,
          ...(options.lookupFn !== undefined ? { lookup: options.lookupFn } : {}),
          ...(options.skipDnsCheck === true ? { skipDnsCheck: true } : {}),
          ...(options.fetchFn !== undefined ? { fetchImpl: options.fetchFn } : {}),
        },
      );
      failure = "transport";
      await response.body?.cancel().catch(() => {});
      if (response.status >= 300 && response.status < 400) {
        failure = `http_${response.status}`;
        throw new Error(failure);
      }
      if (!response.ok) {
        failure = `http_${response.status}`;
        throw new Error(failure);
      }
    } catch (err) {
      if (controller.signal.aborted) return;
      if (failure === "target") {
        const msg = err instanceof Error ? err.message : String(err);
        if (!/Blocked|Invalid|DNS|embedded credentials|https:\/\//i.test(msg)) {
          failure = "transport";
        }
      }
      const delay = RETRY_AFTER_MS[row.delivery_attempts];
      settle.run(
        delay === undefined ? "failed" : "pending",
        signal.aborted ? "timeout" : failure,
        delay === undefined ? null : now() + delay,
        row.id,
      );
      return;
    }
    if (!controller.signal.aborted) settle.run("delivered", null, null, row.id);
  };
  return {
    tick() {
      if (disposed || inFlight.size >= MAX_PARALLEL) return;
      const rows = due.all(now(), MAX_PARALLEL - inFlight.size) as unknown as Delivery[];
      for (const row of rows) {
        if (!Number(claim.run(row.id).changes)) continue;
        const controller = new AbortController();
        inFlight.set(row.id, { jobId: row.job_id, controller });
        void deliver(row, controller)
          .finally(() => {
            inFlight.delete(row.id);
            if (!disposed) notify();
          })
          .catch((error: unknown) => ctx.logger.warn("Failed to record webhook delivery", { runId: row.id, error }));
      }
    },
    cancel(jobId: string) {
      cancelPending.run(jobId);
      for (const entry of inFlight.values()) if (entry.jobId === jobId) entry.controller.abort();
    },
    dispose() {
      disposed = true;
      for (const entry of inFlight.values()) entry.controller.abort();
      inFlight.clear();
    },
  };
}
