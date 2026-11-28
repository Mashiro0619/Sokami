// Host plugin `tool-shell`: Windows-first shell execution with Win32 Job Object process-tree cleanup and
// automatic background job promotion. Registers `shell`, `shell_status`, `shell_wait`, `shell_kill` and `shell/*` RPCs.

import type { Context } from "@deepseek-ai/cordis";
import { type BackgroundJobId, isId, type ParamsOf, type SessionId } from "@sokami/contracts";
// Type only: brings in injected Host service declarations.
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { createShellJobManager, type ShellJobManager } from "./jobs.ts";
import { type BackgroundJobInfo, ShellLimits, type ShellPreference } from "./protocol.ts";
import { createShellTools } from "./tools.ts";

export { attachProcessTreeGuard, type ProcessTreeGuard } from "@sokami/process-tree";
export { createShellJobManager, type ShellJobManager, type ShellRunOutcome, type ShellRunRequest } from "./jobs.ts";
export type { BackgroundJobInfo, BackgroundJobStatus, ResolvedShellKind, ShellPreference } from "./protocol.ts";
export { ShellErrorCode, ShellLimits } from "./protocol.ts";
export {
  buildPowerShellFileInvocation,
  describeActiveShell,
  resolveShellInvocation,
  type ShellInvocation,
} from "./shell-detect.ts";
export { buildShellToolDescription, createShellTools } from "./tools.ts";

export const name = "tool-shell";
export const inject = ["tools"];

export const Config = z.strictObject({});

const listJobsSchema: z.ZodType<ParamsOf<"shell/listJobs">> = z.strictObject({
  sessionId: z.custom<SessionId>((v) => isId("ses", v)).exactOptional(),
});

const killJobSchema: z.ZodType<ParamsOf<"shell/killJob">> = z.strictObject({
  jobId: z.custom<BackgroundJobId>((v) => isId("job", v)),
});

/** Registers shell settings, background job RPCs, cleanup hooks and the four shell tools. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  let getPreference = (): ShellPreference => "auto";
  let getAutoBackgroundMs = (): number => ShellLimits.defaultAutoBackgroundMs;
  let notifyJobUpdated = (_job: BackgroundJobInfo): void => {};

  const jobs: ShellJobManager = createShellJobManager({
    now: Date.now,
    onJobUpdated: (job) => notifyJobUpdated(job),
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.effect(() => () => jobs.killAll());

  // Clean up background jobs belonging to a deleted session.
  ctx.on(
    "sessions/deleted" as never,
    ((sessionId: SessionId) => {
      jobs.killSession(sessionId);
    }) as never,
  );

  // Optional settings integration (runs when `settings` service is mounted).
  ctx.plugin({
    name: "tool-shell",
    inject: ["settings"],
    apply(inner: Context) {
      const settings = inner.settings;
      settings.declare("tool-shell.preference", {
        schema: z.enum(["auto", "pwsh", "powershell", "git-bash", "wsl"]),
        default: "auto",
      });
      settings.declare("tool-shell.autoBackgroundMs", {
        schema: z.number().int().min(3000).max(ShellLimits.maxForegroundWaitMs),
        default: ShellLimits.defaultAutoBackgroundMs,
      });
      getPreference = () => settings.get("tool-shell.preference");
      getAutoBackgroundMs = () => settings.get("tool-shell.autoBackgroundMs");
      inner.effect(() => () => {
        getPreference = () => "auto";
        getAutoBackgroundMs = () => ShellLimits.defaultAutoBackgroundMs;
      });
    },
  });

  // Optional RPC integration (runs when `rpc` service is mounted).
  ctx.plugin({
    name: "tool-shell",
    inject: ["rpc"],
    apply(inner: Context) {
      const rpc = inner.rpc;
      notifyJobUpdated = (job) => rpc.notify("shell/jobUpdated", { job });
      inner.effect(() => () => {
        notifyJobUpdated = () => {};
      });
      rpc.method("shell/listJobs", {
        params: listJobsSchema,
        handler: ({ sessionId }) => ({ jobs: jobs.list(sessionId) }),
      });
      rpc.method("shell/killJob", {
        params: killJobSchema,
        handler: ({ jobId }) => ({ killed: jobs.kill(jobId) }),
      });
    },
  });

  const definitions = createShellTools({
    tools: ctx.tools,
    jobs,
    getPreference: () => getPreference(),
    getAutoBackgroundMs: () => getAutoBackgroundMs(),
  });
  for (const def of definitions) {
    ctx.tools.register(def);
  }
}
