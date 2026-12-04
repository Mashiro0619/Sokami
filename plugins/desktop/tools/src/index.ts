// Desktop plugin `tools`: renders `toolCall` items in the conversation transcript with compact summaries,
// unified diffs, streaming shell output, live background job status sync/kill controls, and offloaded output loading.

import type { Context } from "@deepseek-ai/cordis";
// Type only: brings in `commands`, `sessions`, `conversation.item`, `resource/readText`, `shell/*`.
import type {} from "@sokami/desktop-commands";
import type {} from "@sokami/desktop-conversation";
import type {} from "@sokami/desktop-sessions";
import type {} from "@sokami/host-resources/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { ToolCallCard, type ToolItemInjected } from "./components/tool-call-card.tsx";
import { zhCN } from "./locales/zh-CN.ts";

export { extractToolText, summarizeToolCall } from "./summary.ts";

export const name = "tools";
export const inject = ["host", "slots", "i18n", "commands", "sessions"];

export const Config = z.strictObject({});

/** Registers the Chinese dictionary, background job mirror, and `conversation.item` renderer for `toolCall`. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  const jobsStore = createStore<Readonly<Record<string, BackgroundJobInfo>>>({});
  let jobEventSeq = 0;
  let latestSyncId = 0;
  const liveOverrides = new Map<string, { seq: number; job: BackgroundJobInfo }>();
  let disposed = false;
  ctx.effect(() => () => {
    disposed = true;
  });

  const syncJobs = async (): Promise<void> => {
    const syncId = ++latestSyncId;
    const startedAtSeq = jobEventSeq;
    try {
      const res = await host.request("shell/listJobs", {});
      if (disposed || syncId !== latestSyncId) return;
      const map: Record<string, BackgroundJobInfo> = {};
      for (const job of res.jobs) {
        map[job.id] = job;
      }
      // Keep any live `shell/jobUpdated` push that arrived while `shell/listJobs` was in-flight.
      for (const [id, entry] of liveOverrides) {
        if (entry.seq > startedAtSeq) map[id] = entry.job;
        else liveOverrides.delete(id);
      }
      jobsStore.set(map);
    } catch {
      // Retries on next reconnect.
    }
  };

  if (host.connection.getSnapshot().state === "connected") {
    void syncJobs();
  }
  host.onConnected(() => void syncJobs());
  host.onNotification("shell/jobUpdated", ({ job }) => {
    jobEventSeq += 1;
    liveOverrides.set(job.id, { seq: jobEventSeq, job });
    jobsStore.update((prev) => ({ ...prev, [job.id]: job }));
  });
  host.onNotification("shell/jobRemoved", ({ jobId }) => {
    liveOverrides.delete(jobId);
    jobsStore.update((prev) => {
      if (!(jobId in prev)) return prev;
      const next = { ...prev };
      delete next[jobId];
      return next;
    });
  });

  ctx.slots.register(
    {
      name: "conversation.item",
      key: "toolCall",
      inject: (): ToolItemInjected => ({
        sources: { connection: host.connection, jobs: jobsStore, sessions: ctx.sessions.listSource },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onKillJob: async (jobId) => {
          const res = await host.request("shell/killJob", { jobId });
          return res.killed;
        },
        onReadJobOutput: async (jobId) => {
          const res = await host.request("shell/readJobOutput", { jobId });
          return res.output;
        },
        onPromoteCall: async (callId) => {
          const res = await host.request("shell/promoteCall", { callId });
          return res.promoted;
        },
        onKillCall: async (callId) => {
          const res = await host.request("shell/killCall", { callId });
          return res.killed;
        },
        onReadResourceText: async (resourceId) => {
          const res = await host.request("resource/readText", { resourceId, maxBytes: 512 * 1024 });
          return { text: res.text, truncated: res.truncated };
        },
        onOpenSession: (sessionId) => {
          void ctx.commands.run("sessions.open", { sessionId });
        },
        onCopy: async (text) => {
          try {
            await navigator.clipboard.writeText(text);
            return true;
          } catch {
            return false;
          }
        },
      }),
    },
    ToolCallCard,
  );
}
