// Host plugin `tool-shell`: Windows-first shell execution with Win32 Job Object process-tree cleanup and
// automatic background job promotion. Registers `shell`, `shell_status`, `shell_wait`, `shell_kill` and `shell/*` RPCs.

import { join } from "node:path";
import type { Context } from "@deepseek-ai/cordis";
import { type BackgroundJobId, isId, type ParamsOf, type SessionId, SokamiError } from "@sokami/contracts";
// Type only: brings in injected Host service declarations.
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type { SandboxService } from "@sokami/host-sandbox";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { createShellJobManager, type ShellJobManager } from "./jobs.ts";
import { type BackgroundJobInfo, ShellErrorCode, ShellLimits, type ShellPreference } from "./protocol.ts";
import { buildShellEnvironmentContext, createShellTools } from "./tools.ts";

export { createShellJobManager, type ShellJobManager, type ShellRunOutcome, type ShellRunRequest } from "./jobs.ts";
export type { BackgroundJobInfo, BackgroundJobStatus, ResolvedShellKind, ShellPreference } from "./protocol.ts";
export { ShellErrorCode, ShellLimits } from "./protocol.ts";
export {
  buildPowerShellFileInvocation,
  describeActiveShell,
  resolveShellInvocation,
  type ShellInvocation,
} from "./shell-detect.ts";
export { createShellTools } from "./tools.ts";

export const name = "tool-shell";
export const inject = ["tools"];

export const Config = z.strictObject({});

const listJobsSchema: z.ZodType<ParamsOf<"shell/listJobs">> = z.strictObject({
  sessionId: z.custom<SessionId>((v) => isId("ses", v)).exactOptional(),
});

const jobIdSchema: z.ZodType<ParamsOf<"shell/killJob">> = z.strictObject({
  jobId: z.custom<BackgroundJobId>((v) => isId("job", v)),
});

const callIdSchema: z.ZodType<ParamsOf<"shell/promoteCall">> = z.strictObject({
  callId: z.string().min(1),
  sessionId: z.custom<SessionId>((v) => isId("ses", v)).exactOptional(),
});

/** Registers shell settings, background job RPCs, cleanup hooks and the four shell tools. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  let getPreference = (): ShellPreference => "auto";
  let getAutoBackgroundMs = (): number => ShellLimits.defaultAutoBackgroundMs;
  let getLoadProfile = (): boolean => false;
  let notifyJobUpdated = (_job: BackgroundJobInfo): void => {};
  let notifyJobRemoved = (_jobId: BackgroundJobId): void => {};
  let notifyActivity = (): void => {};
  let sandbox:
    | Pick<SandboxService, "prepareShellExecution" | "getOrCreateSessionTempDir" | "getOrCreateShellWrapperDir">
    | undefined;
  let platformDataDir: string | undefined;

  const jobs: ShellJobManager = createShellJobManager({
    now: Date.now,
    onJobUpdated: (job) => {
      notifyJobUpdated(job);
      notifyActivity();
    },
    onJobRemoved: (jobId) => {
      notifyJobRemoved(jobId);
      notifyActivity();
    },
    getSandbox: () => sandbox,
    getWrapperDir: () => (platformDataDir !== undefined ? join(platformDataDir, "shell-wrappers") : undefined),
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.on("git/collectWorktreeUsage", (report) => {
    for (const job of jobs.active()) {
      if (job.status === "running") report(job.cwd, { kind: "job", id: job.id, sessionId: job.sessionId });
    }
  });
  ctx.on("git/prepareWorktreeRemoval", ({ contains, block, onCheck }) => {
    onCheck(() => {
      for (const job of jobs.active()) {
        if (job.status === "running" && contains(job.cwd)) block(`job ${job.id} (session ${job.sessionId})`);
      }
    });
  });

  ctx.plugin({
    name: "tool-shell-sandbox",
    inject: ["sandbox"],
    apply(inner: Context) {
      sandbox = inner.sandbox;
      inner.effect(() => () => {
        sandbox = undefined;
      });
    },
  });

  ctx.plugin({
    name: "tool-shell-activity",
    inject: ["platform"],
    apply(inner: Context) {
      platformDataDir = inner.platform.paths().data;
      notifyActivity = () => inner.platform.notifyActivityChanged();
      inner.platform.registerActivityProvider("jobs", () => {
        const active = jobs.list().filter((j) => j.status === "running");
        return {
          backgroundJobs: active.length,
          items: active.slice(0, 6).map((j) => ({
            kind: "background_job" as const,
            label: j.command.slice(0, 60),
          })),
        };
      });
      inner.effect(() => () => {
        platformDataDir = undefined;
        notifyActivity = () => {};
      });
    },
  });

  ctx.effect(() => () => jobs.killAll());

  // Clean up background jobs belonging to a deleted session.
  ctx.on("sessions/deleted", async (sessionId) => {
    await jobs.killSession(sessionId);
  });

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
      notifyJobUpdated = (job) => rpc.notifyOrigin("local", "shell/jobUpdated", { job });
      notifyJobRemoved = (jobId) => rpc.notifyOrigin("local", "shell/jobRemoved", { jobId });
      inner.effect(() => () => {
        notifyJobUpdated = () => {};
        notifyJobRemoved = () => {};
      });
      rpc.method("shell/listJobs", {
        params: listJobsSchema,
        handler: ({ sessionId }) => ({ jobs: jobs.list(sessionId) }),
      });
      rpc.method("shell/killJob", {
        params: jobIdSchema,
        handler: async ({ jobId }) => ({ killed: await jobs.kill(jobId) }),
      });
      rpc.method("shell/readJobOutput", {
        params: jobIdSchema,
        handler: ({ jobId }) => {
          const read = jobs.readOutput(jobId);
          if (read === undefined) {
            throw new SokamiError(ShellErrorCode.jobNotFound, `Background job "${jobId}" not found.`);
          }
          return read;
        },
      });
      rpc.method("shell/dismissJob", {
        params: jobIdSchema,
        handler: ({ jobId }) => ({ dismissed: jobs.dismiss(jobId) }),
      });
      rpc.method("shell/promoteCall", {
        params: callIdSchema,
        handler: ({ callId, sessionId }) => {
          const job = jobs.promoteCall(callId, sessionId);
          return job === undefined ? { promoted: false } : { promoted: true, job };
        },
      });
      rpc.method("shell/killCall", {
        params: callIdSchema,
        handler: async ({ callId, sessionId }) => ({ killed: await jobs.killCall(callId, sessionId) }),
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
      inner.effect(() =>
        inner.sessions.registerExecutionProvider(() =>
          jobs
            .list()
            .filter((job) => job.status === "running")
            .map(({ sessionId, id }) => ({
              sessionId,
              id,
              kind: "job" as const,
              stop: () => jobs.kill(id),
            })),
        ),
      );
      inner.sessions.registerContextSource({
        id: "environment-shell",
        order: 42,
        refreshWhenChanged: true,
        collect: () => buildShellEnvironmentContext(getPreference()),
      });
    },
  });
}
