// Host plugin `hooks`: 8 lifecycle hooks wired cleanly into `host-tools`, `host-sessions`, and `host-permissions`.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type {} from "@sokami/host-permissions";
import type {} from "@sokami/host-platform";
import type { ProjectService } from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type { SandboxService } from "@sokami/host-sandbox";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { initial } from "./migrations/0001-initial.ts";
import { HOOK_EVENTS, type HookEventName, type HookRule, HookSettingsKey } from "./protocol.ts";
import { HooksService } from "./service.ts";

export type { HooksService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    hooks: HooksService;
  }
}

export const name = "hooks";
export const inject = ["storage", "rpc", "settings"];
export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value));
const hookEventSchema = z.enum(HOOK_EVENTS as readonly [HookEventName, ...HookEventName[]]);

const hookRuleSchema: z.ZodType<HookRule> = z.strictObject({
  id: z.string().min(1).max(128).exactOptional(),
  event: hookEventSchema,
  matcher: z.string().max(500).exactOptional(),
  command: z.string().min(1).max(4000),
  timeoutSec: z.number().int().min(1).max(120).exactOptional(),
  async: z.boolean().exactOptional(),
  failClosed: z.boolean().exactOptional(),
  enabled: z.boolean().exactOptional(),
  note: z.string().max(400).exactOptional(),
});

const listSchema: z.ZodType<ParamsOf<"hooks/list">> = z.strictObject({
  projectId: projectIdSchema.nullable().exactOptional(),
});
const saveGlobalSchema: z.ZodType<ParamsOf<"hooks/saveGlobal">> = z.strictObject({
  rules: z.array(hookRuleSchema).max(200),
});
const trustGlobalSchema: z.ZodType<ParamsOf<"hooks/trustGlobal">> = z.strictObject({
  digest: z.string().length(64),
});
const revokeGlobalTrustSchema: z.ZodType<ParamsOf<"hooks/revokeGlobalTrust">> = z.strictObject({});
const trustProjectSchema: z.ZodType<ParamsOf<"hooks/trustProject">> = z.strictObject({
  projectId: projectIdSchema,
  source: z.enum(["project_sokami", "project_claude"]),
  digest: z.string().length(64),
});
const revokeTrustSchema: z.ZodType<ParamsOf<"hooks/revokeProjectTrust">> = z.strictObject({
  projectId: projectIdSchema,
  source: z.enum(["project_sokami", "project_claude"]),
});
const testRunSchema: z.ZodType<ParamsOf<"hooks/testRun">> = z.strictObject({
  rule: hookRuleSchema,
  source: z.enum(["global", "project_sokami", "project_claude"]).exactOptional(),
  projectId: projectIdSchema.nullable().exactOptional(),
  sampleToolName: z.string().max(128).exactOptional(),
  sampleInput: z.record(z.string(), z.unknown()).exactOptional(),
});
const recentRunsSchema: z.ZodType<ParamsOf<"hooks/recentRuns">> = z.strictObject({
  limit: z.number().int().min(1).max(200).exactOptional(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.storage.migrate("hooks", [initial]);
  ctx.settings.declare(HookSettingsKey.enabled, { schema: z.boolean(), default: true });
  ctx.settings.declare(HookSettingsKey.compatClaudeSettings, { schema: z.boolean(), default: true });

  let dataDir: string | undefined;
  let projects: Pick<ProjectService, "get"> | undefined;
  let sessions: Pick<SessionService, "getSummary" | "resolveCwd" | "appendContextMessage"> | undefined;
  let sandbox: Pick<SandboxService, "prepareProcessExecution" | "getMode"> | undefined;

  ctx.plugin({
    name: "hooks",
    inject: ["platform"],
    apply(inner: Context) {
      dataDir = inner.platform.paths().data;
      inner.effect(() => () => {
        dataDir = undefined;
      });
    },
  });
  ctx.plugin({
    name: "hooks",
    inject: ["projects"],
    apply(inner: Context) {
      projects = inner.projects;
      inner.effect(() => () => {
        projects = undefined;
      });
    },
  });
  ctx.plugin({
    name: "hooks-sandbox",
    inject: ["sandbox"],
    apply(inner: Context) {
      sandbox = inner.sandbox;
      inner.effect(() => () => {
        sandbox = undefined;
      });
    },
  });

  const service = new HooksService(ctx, {
    storage: ctx.storage,
    getDataDir: () => dataDir,
    getProjects: () => projects,
    getSettings: () => ctx.settings,
    getSandbox: () => sandbox,
    getRpc: () => ctx.rpc,
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  let getPermissionMode: ((sessionId: SessionId) => string | undefined) | undefined;

  // Wire PreToolUse, PostToolUse, and PostToolUseFailure into `host-tools`.
  ctx.plugin({
    name: "hooks",
    inject: ["tools"],
    apply(inner: Context) {
      inner.tools.addPreGuardHook(({ tool, args, ctx: execCtx }) => {
        const permissionMode = getPermissionMode?.(execCtx.sessionId);
        return service.runPreToolUse({
          sessionId: execCtx.sessionId,
          projectId: execCtx.projectId ?? null,
          cwd: execCtx.cwd,
          ...(permissionMode === undefined ? {} : { permissionMode }),
          toolName: tool.name,
          args,
          signal: execCtx.signal,
        });
      });
      inner.tools.addPostExecuteHook(async ({ tool, args, ctx: execCtx, result }) => {
        const textPreview = result.content
          .filter((p) => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        const event = result.isError ? "PostToolUseFailure" : "PostToolUse";
        const permissionMode = getPermissionMode?.(execCtx.sessionId);
        const extra = await service.runPostToolUse({
          event,
          sessionId: execCtx.sessionId,
          projectId: execCtx.projectId ?? null,
          cwd: execCtx.cwd,
          ...(permissionMode === undefined ? {} : { permissionMode }),
          toolName: tool.name,
          args,
          isError: result.isError,
          textPreview,
          signal: execCtx.signal,
        });
        if (extra === null) return undefined;
        return {
          ...result,
          hookContext: [...(result.hookContext ?? []), { source: `hook:${event}`, text: extra }],
        };
      });
    },
  });

  // Wire SessionStart, UserPromptSubmit, Stop, and PreCompact into `host-sessions`.
  ctx.plugin({
    name: "hooks",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.effect(() => () => {
        sessions = undefined;
      });
      inner.sessions.addBeforeUserMessageHook(async ({ sessionId, projectId, cwd, text, signal }) => {
        const permissionMode = getPermissionMode?.(sessionId);
        const res = await service.runUserPromptSubmit({
          sessionId,
          projectId,
          cwd,
          ...(permissionMode === undefined ? {} : { permissionMode }),
          text,
          ...(signal === undefined ? {} : { signal }),
        });
        if (res.blockReason !== undefined) {
          return { block: true, reason: res.blockReason };
        }
        if (res.additionalContext !== undefined) {
          return {
            block: false,
            additionalContext: res.additionalContext,
            source: "hook:UserPromptSubmit",
          };
        }
        return undefined;
      });

      inner.sessions.addStopGate(async ({ sessionId, projectId, cwd, stopHookActive, signal }) => {
        const permissionMode = getPermissionMode?.(sessionId);
        const res = await service.runStop({
          sessionId,
          projectId,
          cwd,
          ...(permissionMode === undefined ? {} : { permissionMode }),
          stopHookActive,
          signal,
        });
        if (res.action === "continue") {
          return { block: true, reason: res.reason, source: "hook:Stop" };
        }
        if (res.additionalContext !== undefined) {
          try {
            inner.sessions.appendContextMessage(sessionId, {
              source: "hook:Stop",
              text: res.additionalContext,
            });
          } catch {
            // Session may have been deleted before Stop hook completed.
          }
        }
        return { block: false };
      });

      inner.on("sessions/created", (sessionId: SessionId) => {
        const summary = inner.sessions.getSummary(sessionId);
        const projectId = summary?.projectId ?? null;
        const cwd = inner.sessions.resolveCwd(sessionId);
        const permissionMode = getPermissionMode?.(sessionId);
        void service
          .runNotificationEvent(
            "SessionStart",
            {
              sessionId,
              ...(cwd === undefined ? {} : { cwd }),
              ...(permissionMode === undefined ? {} : { permissionMode }),
            },
            projectId,
          )
          .then((res) => {
            if (res.additionalContext !== undefined) {
              try {
                inner.sessions.appendContextMessage(sessionId, {
                  source: "hook:SessionStart",
                  text: res.additionalContext,
                });
              } catch {
                // Ignore if session was already deleted.
              }
            }
          })
          .catch((error: unknown) => {
            ctx.logger.warn("SessionStart hook failed", { sessionId, error });
          });
      });

      inner.on("sessions/preCompact", async ({ sessionId, cwd, projectId, trigger, signal }) => {
        const permissionMode = getPermissionMode?.(sessionId);
        await service.runNotificationEvent(
          "PreCompact",
          { sessionId, cwd, trigger, ...(permissionMode === undefined ? {} : { permissionMode }) },
          projectId,
          undefined,
          signal,
        );
      });
    },
  });

  // Wire PermissionRequest into `host-permissions`.
  ctx.plugin({
    name: "hooks",
    inject: ["permissions"],
    apply(inner: Context) {
      getPermissionMode = (sid: SessionId) =>
        typeof inner.permissions.getMode === "function" ? inner.permissions.getMode(sid) : undefined;
      inner.effect(() => () => {
        getPermissionMode = undefined;
      });
      inner.on("permissions/approvalRequested", (approval) => {
        const projectId = sessions?.getSummary(approval.sessionId)?.projectId ?? null;
        const cwd = sessions?.resolveCwd(approval.sessionId);
        const permissionMode = getPermissionMode?.(approval.sessionId);
        void service
          .runNotificationEvent(
            "PermissionRequest",
            {
              sessionId: approval.sessionId,
              ...(cwd === undefined ? {} : { cwd }),
              ...(permissionMode === undefined ? {} : { permissionMode }),
              toolName: approval.toolName,
              approval: {
                toolName: approval.toolName,
                summary: approval.summary,
                riskLevel: approval.riskLevel,
                reason: approval.reason,
              },
            },
            projectId,
            approval.toolName,
          )
          .then((res) => {
            if (res.additionalContext !== undefined) {
              try {
                sessions?.appendContextMessage(approval.sessionId, {
                  source: "hook:PermissionRequest",
                  text: res.additionalContext,
                });
              } catch {
                // Ignore if session was deleted.
              }
            }
          })
          .catch((error: unknown) => {
            ctx.logger.warn("PermissionRequest hook failed", { sessionId: approval.sessionId, error });
          });
      });
    },
  });

  ctx.rpc.method("hooks/list", {
    params: listSchema,
    handler: ({ projectId }) => service.listGroups(projectId ?? null),
  });
  ctx.rpc.method("hooks/saveGlobal", {
    params: saveGlobalSchema,
    handler: ({ rules }) => ({ rules: service.saveGlobalRules(rules) }),
  });
  ctx.rpc.method("hooks/trustGlobal", {
    params: trustGlobalSchema,
    handler: ({ digest }) => {
      service.trustGlobal(digest);
      return {};
    },
  });
  ctx.rpc.method("hooks/revokeGlobalTrust", {
    params: revokeGlobalTrustSchema,
    handler: () => {
      service.revokeGlobalTrust();
      return {};
    },
  });
  ctx.rpc.method("hooks/trustProject", {
    params: trustProjectSchema,
    handler: ({ projectId, source, digest }) => {
      service.trustProject(projectId, source, digest);
      return {};
    },
  });
  ctx.rpc.method("hooks/revokeProjectTrust", {
    params: revokeTrustSchema,
    handler: ({ projectId, source }) => {
      service.revokeProjectTrust(projectId, source);
      return {};
    },
  });
  ctx.rpc.method("hooks/testRun", {
    params: testRunSchema,
    handler: async (params) => ({ run: await service.testRun(params) }),
  });
  ctx.rpc.method("hooks/recentRuns", {
    params: recentRunsSchema,
    handler: ({ limit }) => ({ runs: service.recentRuns(limit) }),
  });

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.deleteProjectTrust(projectId);
  });
  ctx.on("projects/relocated", (projectId: ProjectId) => {
    service.deleteProjectTrust(projectId);
  });

  ctx.effect(() => () => {
    service.dispose();
  });
}
