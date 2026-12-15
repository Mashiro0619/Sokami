// Host plugin `subagents`: async parallel subagent sessions, 5 collaboration tools, parent mailbox, and worktree creation.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type { GitService } from "@sokami/host-git";
import type { ModelService } from "@sokami/host-models";
import type { PermissionService } from "@sokami/host-permissions";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { SubagentSettingsKey } from "./protocol.ts";
import { clampChildPermissionMode, SubagentService } from "./service.ts";

export { clampChildPermissionMode, SubagentService };

declare module "@deepseek-ai/cordis" {
  interface Context {
    subagents: SubagentService;
  }
}

export const name = "subagents";
export const inject = ["storage", "sessions", "tools", "rpc", "settings"];
export const Config = z.strictObject({});

const sessionIdSchema = z.custom<SessionId>((v) => isId("ses", v));
const projectIdSchema = z.custom<ProjectId>((v) => isId("prj", v));
const modelIdSchema = z.custom<ModelId>((v) => isId("mdl", v));

const listSchema: z.ZodType<ParamsOf<"subagents/list">> = z.strictObject({
  parentSessionId: sessionIdSchema.exactOptional(),
});
const stopSchema: z.ZodType<ParamsOf<"subagents/stop">> = z.strictObject({
  sessionId: sessionIdSchema,
});
const stopAllSchema: z.ZodType<ParamsOf<"subagents/stopAll">> = z.strictObject({
  parentSessionId: sessionIdSchema,
});
const createWtSessionSchema: z.ZodType<ParamsOf<"subagents/createWorktreeSession">> = z.strictObject({
  projectId: projectIdSchema,
  modelId: modelIdSchema,
  protocol: z
    .enum(["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"])
    .nullable()
    .exactOptional(),
  reasoning: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
  baseRef: z.string().min(1).max(256).exactOptional(),
  slug: z.string().min(1).max(128).exactOptional(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(SubagentSettingsKey.maxDepth, { schema: z.number().int().min(1).max(5), default: 2 });
  ctx.settings.declare(SubagentSettingsKey.maxConcurrent, { schema: z.number().int().min(1).max(20), default: 5 });
  ctx.settings.declare(SubagentSettingsKey.defaultModel, { schema: modelIdSchema.nullable(), default: null });

  let permissions: Pick<PermissionService, "getMode" | "initSessionMode" | "listPending"> | undefined;
  let models: Pick<ModelService, "listProviders" | "getModel"> | undefined;
  let git: Pick<GitService, "createManagedWorktree" | "cleanupManagedWorktree"> | undefined;

  ctx.plugin({
    name: "subagents",
    inject: ["permissions"],
    apply(inner: Context) {
      permissions = inner.permissions;
      inner.on("permissions/approvalRequested", (approval) => {
        service.handleApprovalChanged(approval.sessionId);
      });
      inner.on("permissions/pendingChanged", (sessionId) => {
        service.handleApprovalChanged(sessionId);
      });
      inner.effect(() => () => {
        permissions = undefined;
      });
    },
  });
  ctx.plugin({
    name: "subagents",
    inject: ["models"],
    apply(inner: Context) {
      models = inner.models;
      inner.effect(() => () => {
        models = undefined;
      });
    },
  });
  ctx.plugin({
    name: "subagents",
    inject: ["git"],
    apply(inner: Context) {
      git = inner.git;
      inner.effect(() => () => {
        git = undefined;
      });
    },
  });

  const service = new SubagentService(ctx, {
    storage: ctx.storage,
    sessions: ctx.sessions,
    getPermissions: () => permissions,
    getModels: () => models,
    getGit: () => git,
    getSettings: () => ctx.settings,
    getRpc: () => ctx.rpc,
    deferReplayUntilReady: true,
  });
  ctx.on("host/ready", () => {
    service.replayPendingOutbox();
  });
  ctx.effect(() => ctx.sessions.registerExecutionProvider(() => service.pendingExecutions()));

  ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));
  ctx.tools.addPreGuardHook(({ tool, ctx: execCtx }) => {
    if (tool.name !== "spawn_agent") return undefined;
    const parent = ctx.sessions.getSummary(execCtx.sessionId);
    const parentDepth = parent?.delegationDepth ?? execCtx.delegationDepth ?? 0;
    const maxDepth = service.getMaxDepth();
    if (parentDepth >= maxDepth) {
      return {
        decision: "deny",
        outcome: "denied",
        reason: `Subagent delegation depth limit (${maxDepth}) reached.`,
      };
    }
    return undefined;
  });

  ctx.on("sessions/turnStarted", ({ sessionId }) => service.handleTurnStarted(sessionId));
  ctx.on("sessions/turnCompleted", ({ summary, status, turnId, hasQueuedMessages }) => {
    service.handleTurnCompleted(summary, status, turnId, hasQueuedMessages);
  });
  ctx.on("sessions/rewound", ({ sessionId }) => {
    service.handleSessionRewound(sessionId);
  });
  ctx.on("sessions/deleted", async (sessionId, deletedSummary) => {
    await service.handleSessionDeleted(sessionId, deletedSummary);
  });

  ctx.rpc.method("subagents/list", {
    params: listSchema,
    handler: ({ parentSessionId }) => ({ subagents: service.listSubagents(parentSessionId) }),
  });
  ctx.rpc.method("subagents/retryDelivery", {
    params: stopSchema,
    handler: ({ sessionId }) => ({ count: service.retryDelivery(sessionId) }),
  });
  ctx.rpc.method("subagents/stop", {
    params: stopSchema,
    handler: async ({ sessionId }) => {
      await service.stopSubagent(sessionId);
      return {};
    },
  });
  ctx.rpc.method("subagents/stopAll", {
    params: stopAllSchema,
    handler: ({ parentSessionId }) => service.stopAllSubagents(parentSessionId),
  });
  ctx.rpc.method("subagents/createWorktreeSession", {
    params: createWtSessionSchema,
    handler: async (params) => ({ session: await service.createWorktreeSession(params) }),
  });

  ctx.effect(() => () => {
    service.dispose();
  });
}
