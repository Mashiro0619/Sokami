// Host plugin `swarm`: full multi-agent Swarm collaboration (coexists with lightweight `spawn_agent`).

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ProjectId, type SessionId, type SwarmId, type SwarmTaskId } from "@sokami/contracts";
import type { GitService } from "@sokami/host-git";
import type { ModelService } from "@sokami/host-models";
import type { PermissionService } from "@sokami/host-permissions";
import type { PlatformService } from "@sokami/host-platform";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import {
  expandWorkerNames,
  normalizeMemberName,
  parseMentions,
  stripMarkdownCode,
  validateWorkerName,
  wouldCreateTaskCycle,
} from "./mentions.ts";
import { SwarmErrorCode, SwarmSettingsKey } from "./protocol.ts";
import { SwarmService } from "./service.ts";

export type {
  SwarmMember,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMessage,
  SwarmSenderKind,
  SwarmSnapshot,
  SwarmStats,
  SwarmStatus,
  SwarmSummary,
  SwarmTask,
  SwarmTaskStatus,
  SwarmTeam,
  SwarmWorkspaceInput,
  SwarmWorkspaceMode,
} from "./protocol.ts";
export {
  expandWorkerNames,
  normalizeMemberName,
  parseMentions,
  SwarmErrorCode,
  SwarmService,
  SwarmSettingsKey,
  stripMarkdownCode,
  validateWorkerName,
  wouldCreateTaskCycle,
};

declare module "@deepseek-ai/cordis" {
  interface Context {
    swarm: SwarmService;
  }
}

export const name = "swarm";
export const inject = ["storage", "sessions", "tools", "rpc", "settings"] as const;
export const Config = z.strictObject({});

const swarmIdSchema = z.custom<SwarmId>((v) => isId("swm", v));
const sessionIdSchema = z.custom<SessionId>((v) => isId("ses", v));
const projectIdSchema = z.custom<ProjectId>((v) => isId("prj", v));
const modelIdSchema = z.custom<ModelId>((v) => isId("mdl", v));
const taskIdSchema = z.custom<SwarmTaskId>((v) => isId("stk", v));
const reasoningSchema = z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const workspaceSchema = z.enum(["inherit", "share", "branch", "worktree"]);
const taskStatusSchema = z.enum(["pending", "in_progress", "blocked", "done", "failed"]);

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare(SwarmSettingsKey.enabled, { schema: z.boolean(), default: true });
  ctx.settings.declare(SwarmSettingsKey.maxWorkers, { schema: z.number().int().min(1).max(24), default: 8 });
  ctx.settings.declare(SwarmSettingsKey.maxDepth, { schema: z.number().int().min(1).max(8), default: 3 });
  ctx.settings.declare(SwarmSettingsKey.stallThresholdSec, { schema: z.number().int().min(0).max(3600), default: 180 });

  let permissions: Pick<PermissionService, "getMode" | "initSessionMode" | "listPending"> | undefined;
  let models: Pick<ModelService, "listProviders" | "getModel"> | undefined;
  let git:
    | (Pick<GitService, "createManagedWorktree" | "cleanupManagedWorktree"> &
        Partial<Pick<GitService, "inspectWorktree" | "integrateWorktree">>)
    | undefined;
  let platform: Pick<PlatformService, "registerActivityProvider" | "notifyActivityChanged"> | undefined;

  const service = new SwarmService(ctx, {
    storage: ctx.storage,
    sessions: ctx.sessions,
    getPermissions: () => permissions,
    getModels: () => models,
    getGit: () => git,
    getSettings: () => ctx.settings,
    getRpc: () => ctx.rpc,
    onActivityChanged: () => platform?.notifyActivityChanged(),
    deferReplayUntilReady: true,
  });
  ctx.on("host/ready", () => {
    service.replayPendingOutbox();
  });
  ctx.effect(() => ctx.sessions.registerExecutionProvider(() => service.pendingExecutions()));
  ctx.effect(() => () => service.dispose());

  ctx.plugin({
    name: "swarm-platform",
    inject: ["platform"],
    apply(inner: Context) {
      platform = inner.platform;
      const disposeActivity = inner.platform.registerActivityProvider("swarm", () => service.getActivityContribution());
      inner.effect(() => () => {
        disposeActivity();
        platform = undefined;
      });
    },
  });

  ctx.plugin({
    name: "swarm-permissions",
    inject: ["permissions"],
    apply(inner: Context) {
      permissions = inner.permissions;
      // `permissions/pendingChanged` fires on request, resolve, and abort (avoid double-notifying via `approvalRequested`).
      inner.on("permissions/pendingChanged", (sessionId) => service.handleApprovalChanged(sessionId));
      inner.effect(() => () => {
        permissions = undefined;
      });
    },
  });
  ctx.plugin({
    name: "swarm-models",
    inject: ["models"],
    apply(inner: Context) {
      models = inner.models;
      inner.effect(() => () => {
        models = undefined;
      });
    },
  });
  ctx.plugin({
    name: "swarm-git",
    inject: ["git"],
    apply(inner: Context) {
      git = inner.git;
      inner.effect(() => () => {
        git = undefined;
      });
    },
  });

  ctx.on("sessions/turnStarted", (info) => service.handleTurnStarted(info.sessionId));
  ctx.on("sessions/turnCompleted", (info) =>
    service.handleTurnCompleted(info.sessionId, info.status, info.hasQueuedMessages),
  );
  ctx.on("sessions/eventAppended", ({ sessionId, event }) => {
    service.handleSessionEvent(sessionId, event.type);
  });
  ctx.on("sessions/rewound", ({ sessionId }) => service.handleSessionRewound(sessionId));
  ctx.on("sessions/deleted", (sessionId) => service.handleSessionDeleted(sessionId));
  ctx.on("projects/removed", (projectId) => service.handleProjectRemoved(projectId));

  ctx.tools.registerDynamicProvider((scope) => service.buildToolsForSession(scope));

  // RPC methods
  ctx.rpc.method("swarm/get", {
    params: z.strictObject({
      swarmId: swarmIdSchema.exactOptional(),
      rootSessionId: sessionIdSchema.exactOptional(),
      messageLimit: z.number().int().min(1).max(500).exactOptional(),
      beforeSeq: z.number().int().min(1).exactOptional(),
    }),
    allowRemote: true,
    handler: (params) => ({ snapshot: service.getSnapshot(params) }),
  });

  ctx.rpc.method("swarm/list", {
    params: z.strictObject({
      projectId: projectIdSchema.exactOptional(),
      includeClosed: z.boolean().exactOptional(),
    }),
    handler: (params) => ({ swarms: service.listSwarms(params) }),
  });

  ctx.rpc.method("swarm/create", {
    params: z.strictObject({
      rootSessionId: sessionIdSchema,
      title: z.string().min(1).max(120).exactOptional(),
    }),
    allowRemote: true,
    handler: (params) => {
      service.assertEnabled();
      return { snapshot: service.ensureTeam(params.rootSessionId, params.title) };
    },
  });

  ctx.rpc.method("swarm/setTitle", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      title: z.string().min(1).max(120),
    }),
    handler: (params) => {
      service.assertEnabled();
      return { team: service.setTitle(params.swarmId, params.title, "user") };
    },
  });

  ctx.rpc.method("swarm/addMember", {
    params: z
      .strictObject({
        swarmId: swarmIdSchema,
        name: z.string().min(1).max(40),
        brief: z.string().min(1).max(16_000),
        modelId: modelIdSchema.exactOptional(),
        reasoning: reasoningSchema.exactOptional(),
        workspace: workspaceSchema.exactOptional(),
        fork: z.string().min(1).max(40).exactOptional(),
        n: z.number().int().min(1).max(16).exactOptional(),
        tasks: z.array(z.string().min(1).max(400)).min(1).max(16).exactOptional(),
      })
      .refine((v) => !(v.n !== undefined && v.tasks !== undefined), {
        message: "Specify either `n` or `tasks`, not both.",
      }),
    handler: async (params) => {
      service.assertEnabled();
      const snap = service.buildSnapshot(params.swarmId, 1);
      const added = await service.addMembers({
        swarmId: params.swarmId,
        addedBy: "user",
        callerSessionId: snap.team.rootSessionId,
        name: params.name,
        brief: params.brief,
        ...(params.modelId !== undefined ? { model: params.modelId } : {}),
        ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
        ...(params.workspace !== undefined ? { workspace: params.workspace } : {}),
        ...(params.fork !== undefined ? { fork: params.fork } : {}),
        ...(params.n !== undefined ? { n: params.n } : {}),
        ...(params.tasks !== undefined ? { tasks: params.tasks } : {}),
      });
      return { added, snapshot: service.buildSnapshot(params.swarmId) };
    },
  });

  ctx.rpc.method("swarm/setMemberModel", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      name: z.string().min(1).max(40),
      modelId: modelIdSchema,
      reasoning: reasoningSchema.exactOptional(),
      resume: z.boolean().exactOptional(),
    }),
    handler: (params) => {
      service.assertEnabled();
      return {
        member: service.setMemberModel({
          swarmId: params.swarmId,
          name: params.name,
          model: params.modelId,
          ...(params.reasoning !== undefined ? { reasoning: params.reasoning } : {}),
          ...(params.resume !== undefined ? { resume: params.resume } : {}),
          callerName: "user",
        }),
      };
    },
  });

  ctx.rpc.method("swarm/stopMember", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      name: z.string().min(1).max(40),
    }),
    handler: async (params) => ({
      member: await service.stopMember({ swarmId: params.swarmId, name: params.name, callerName: "user" }),
    }),
  });

  ctx.rpc.method("swarm/killMember", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      name: z.string().min(1).max(40),
      cleanupWorktree: z.boolean().exactOptional(),
      force: z.boolean().exactOptional(),
    }),
    handler: (params) =>
      service.killMember({
        swarmId: params.swarmId,
        name: params.name,
        callerName: "user",
        ...(params.cleanupWorktree !== undefined ? { cleanupWorktree: params.cleanupWorktree } : {}),
        ...(params.force !== undefined ? { force: params.force } : {}),
      }),
  });

  ctx.rpc.method("swarm/postMessage", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      body: z.string().min(1).max(32_000),
      channel: z.string().min(1).max(64).exactOptional(),
      threadId: z.string().min(1).max(128).exactOptional(),
      requestId: z.string().min(1).max(128).exactOptional(),
    }),
    allowRemote: true,
    handler: (params) => {
      service.assertEnabled();
      return service.postMessage({
        swarmId: params.swarmId,
        senderName: "user",
        senderKind: "user",
        body: params.body,
        ...(params.channel !== undefined ? { channel: params.channel } : {}),
        ...(params.threadId !== undefined ? { threadId: params.threadId } : {}),
        ...(params.requestId !== undefined ? { requestId: params.requestId } : {}),
      });
    },
  });

  ctx.rpc.method("swarm/integrateMember", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      name: z.string().min(1).max(40),
      targetBranch: z.string().min(1).max(160).exactOptional(),
      strategy: z.enum(["merge", "squash", "cherry_pick", "patch"]).exactOptional(),
    }),
    handler: (params) => {
      service.assertEnabled();
      return service.integrateMemberWorktree({
        swarmId: params.swarmId,
        name: params.name,
        callerName: "user",
        ...(params.targetBranch !== undefined ? { targetBranch: params.targetBranch } : {}),
        ...(params.strategy !== undefined ? { strategy: params.strategy } : {}),
      });
    },
  });

  ctx.rpc.method("swarm/createTask", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      title: z.string().min(1).max(200),
      description: z.string().max(8_000).exactOptional(),
      sliceTarget: z.string().max(400).exactOptional(),
      assignee: z.string().max(40).nullable().exactOptional(),
      dependsOn: z.array(taskIdSchema).max(24).exactOptional(),
    }),
    allowRemote: true,
    handler: (params) => {
      service.assertEnabled();
      return {
        task: service.createTask({
          swarmId: params.swarmId,
          title: params.title,
          ...(params.description !== undefined ? { description: params.description } : {}),
          ...(params.sliceTarget !== undefined ? { sliceTarget: params.sliceTarget } : {}),
          ...(params.assignee !== undefined ? { assignee: params.assignee } : {}),
          ...(params.dependsOn !== undefined ? { dependsOn: params.dependsOn } : {}),
          createdBy: "user",
        }),
      };
    },
  });

  ctx.rpc.method("swarm/updateTask", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      taskId: taskIdSchema,
      title: z.string().min(1).max(200).exactOptional(),
      description: z.string().max(8_000).exactOptional(),
      sliceTarget: z.string().max(400).nullable().exactOptional(),
      status: taskStatusSchema.exactOptional(),
      assignee: z.string().max(40).nullable().exactOptional(),
      dependsOn: z.array(taskIdSchema).max(24).exactOptional(),
      note: z.string().max(2_000).nullable().exactOptional(),
    }),
    allowRemote: true,
    handler: (params) => {
      service.assertEnabled();
      return { task: service.updateTask({ ...params, callerName: "user" }) };
    },
  });

  ctx.rpc.method("swarm/deleteTask", {
    params: z.strictObject({
      swarmId: swarmIdSchema,
      taskId: taskIdSchema,
    }),
    handler: (params) => {
      service.assertEnabled();
      return { deleted: service.deleteTask(params.swarmId, params.taskId, "user") };
    },
  });

  ctx.rpc.method("swarm/close", {
    params: z.strictObject({ swarmId: swarmIdSchema }),
    handler: async (params) => ({
      team: await service.closeSwarm(params.swarmId, { callerName: "user" }),
    }),
  });
}
