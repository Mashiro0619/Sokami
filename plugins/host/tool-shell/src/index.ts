// Host plugin `tool-shell`: Windows-first shell execution with Win32 Job Object process-tree cleanup and
// automatic background job promotion. Registers `shell`, `shell_status`, `shell_wait`, `shell_kill` and `shell/*` RPCs.

import type { Context } from "@deepseek-ai/cordis";
import { type BackgroundJobId, isId, type ParamsOf, type SessionId, SokamiError } from "@sokami/contracts";
// Type only: brings in injected Host service declarations.
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { createShellJobManager, type ShellJobManager } from "./jobs.ts";
import { type BackgroundJobInfo, ShellErrorCode, ShellLimits, type ShellPreference } from "./protocol.ts";
import { buildShellEnvironmentContext, createShellTools } from "./tools.ts";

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

const readJobOutputSchema: z.ZodType<ParamsOf<"shell/readJobOutput">> = z.strictObject({
  jobId: z.custom<BackgroundJobId>((v) => isId("job", v)),
});

const dismissJobSchema: z.ZodType<ParamsOf<"shell/dismissJob">> = z.strictObject({
  jobId: z.custom<BackgroundJobId>((v) => isId("job", v)),
});

const callIdSchema: z.ZodType<ParamsOf<"shell/promoteCall">> = z.strictObject({
  callId: z.string().min(1),
});

/** Registers shell settings, background job RPCs, cleanup hooks and the four shell tools. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  let getPreference = (): ShellPreference => "auto";
  let getAutoBackgroundMs = (): number => ShellLimits.defaultAutoBackgroundMs;
  let getLoadProfile = (): boolean => false;
  let notifyJobUpdated = (_job: BackgroundJobInfo): void => {};
  let notifyJobRemoved = (_jobId: BackgroundJobId): void => {};

  const jobs: ShellJobManager = createShellJobManager({
    now: Date.now,
    onJobUpdated: (job) => notifyJobUpdated(job),
    onJobRemoved: (jobId) => notifyJobRemoved(jobId),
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
      settings.declare("tool-shell.loadProfile", {
        schema: z.boolean(),
        default: false,
      });
      getPreference = () => settings.get("tool-shell.preference");
      getAutoBackgroundMs = () => settings.get("tool-shell.autoBackgroundMs");
      getLoadProfile = () => settings.get("tool-shell.loadProfile");
      inner.effect(() => () => {
        getPreference = () => "auto";
        getAutoBackgroundMs = () => ShellLimits.defaultAutoBackgroundMs;
        getLoadProfile = () => false;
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
      notifyJobRemoved = (jobId) => rpc.notify("shell/jobRemoved", { jobId });
      inner.effect(() => () => {
        notifyJobUpdated = () => {};
        notifyJobRemoved = () => {};
      });
      rpc.method("shell/listJobs", {
        params: listJobsSchema,
        handler: ({ sessionId }) => ({ jobs: jobs.list(sessionId) }),
      });
      rpc.method("shell/killJob", {
        params: killJobSchema,
        handler: ({ jobId }) => ({ killed: jobs.kill(jobId) }),
      });
      rpc.method("shell/readJobOutput", {
        params: readJobOutputSchema,
        handler: ({ jobId }) => {
          const read = jobs.readOutput(jobId);
          if (read === undefined) {
            throw new SokamiError(ShellErrorCode.jobNotFound, `Background job "${jobId}" not found.`);
          }
          return read;
        },
      });
      rpc.method("shell/dismissJob", {
        params: dismissJobSchema,
        handler: ({ jobId }) => ({ dismissed: jobs.dismiss(jobId) }),
      });
      rpc.method("shell/promoteCall", {
        params: callIdSchema,
        handler: ({ callId }) => {
          const job = jobs.promoteCall(callId);
          return job === undefined ? { promoted: false } : { promoted: true, job };
        },
      });
      rpc.method("shell/killCall", {
        params: callIdSchema,
        handler: ({ callId }) => ({ killed: jobs.killCall(callId) }),
      });
    },
  });

  const definitions = createShellTools({
    tools: ctx.tools,
    jobs,
    getPreference: () => getPreference(),
    getAutoBackgroundMs: () => getAutoBackgroundMs(),
    getLoadProfile: () => getLoadProfile(),
  });
  for (const def of definitions) {
    ctx.tools.register(def);
  }

  // Emit active shell & syntax rules via append-only context message so changing `tool-shell.preference`
  // never mutates the `shell` tool schema or invalidates the prompt cache prefix.
  ctx.plugin({
    name: "tool-shell-context",
    inject: ["sessions"],
    apply(inner: Context) {
      inner.sessions.registerContextSource({
        id: "environment-shell",
        order: 42,
        refreshWhenChanged: true,
        collect: () => buildShellEnvironmentContext(getPreference()),
      });
    },
  });
}
