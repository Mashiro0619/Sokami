// Desktop plugin `tools`: renders `toolCall` items in the conversation transcript with compact summaries,
// unified diffs, streaming shell output, live background job status sync/kill controls, and offloaded output loading.

import type { Context } from "@deepseek-ai/cordis";
// Type only: brings in `conversation.item`, `resource/readText`, `shell/*` declarations.
import type {} from "@sokami/desktop-conversation";
import type {} from "@sokami/host-resources/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import { createStore } from "@sokami/store";
import { z } from "zod";
import { ToolCallCard, type ToolItemInjected } from "./components/tool-call-card.tsx";
import { zhCN } from "./locales/zh-CN.ts";

export { extractToolText, summarizeToolCall } from "./summary.ts";

export const name = "tools";
export const inject = ["host", "slots", "i18n"];

export const Config = z.strictObject({});

/** Registers the Chinese dictionary, background job mirror, and `conversation.item` renderer for `toolCall`. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const host = ctx.host;
  const i18n = ctx.i18n;
  i18n.register("zh-CN", zhCN);

  const jobsStore = createStore<Readonly<Record<string, BackgroundJobInfo>>>({});

  const syncJobs = async (): Promise<void> => {
    try {
      const res = await host.request("shell/listJobs", {});
      const map: Record<string, BackgroundJobInfo> = {};
      for (const job of res.jobs) {
        map[job.id] = job;
      }
      jobsStore.set(map);
    } catch {
      // Retries on next reconnect.
    }
  };

  host.onConnected(() => void syncJobs());
  host.onNotification("shell/jobUpdated", ({ job }) => {
    jobsStore.update((prev) => ({ ...prev, [job.id]: job }));
  });

  ctx.slots.register(
    {
      name: "conversation.item",
      key: "toolCall",
      inject: (): ToolItemInjected => ({
        sources: { connection: host.connection, jobs: jobsStore },
        formatDuration: (ms) => i18n.formatDuration(ms),
        onKillJob: async (jobId) => {
          const res = await host.request("shell/killJob", { jobId });
          return res.killed;
        },
        onReadResourceText: async (resourceId) => {
          const res = await host.request("resource/readText", { resourceId, maxBytes: 512 * 1024 });
          return { text: res.text, truncated: res.truncated };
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
