// Host plugin `permissions`: 5-mode permission enforcement, syntax-level command analysis,
// persistent rules, Guardian auto-review, and `ask_user` / `propose_plan` meta-tools.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type {} from "@sokami/host-projects";
import type { ResourceService } from "@sokami/host-resources";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { createAskUserTool } from "./ask-user.ts";
import { initial } from "./migrations/0001-initial.ts";
import { createProposePlanTool } from "./plan.ts";
import { PERMISSION_MODES, PermissionSettingsKey } from "./protocol.ts";
import { registerPermissionsRpc } from "./rpc.ts";
import { createPermissionStore } from "./rules.ts";
import { PermissionService, type PermissionSessionsBridge } from "./service.ts";

export type { CommandAnalysis, DangerReport, ParsedCommandSegment, ShellFlavor } from "./command-parser.ts";
export type { ExternalApprovalChoice } from "./protocol.ts";
export type { ExternalApprovalInput, ExternalApprovalResult, PermissionService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    permissions: PermissionService;
  }
  interface Events {
    /** Emitted whenever an interactive tool approval is queued (consumed by lifecycle hooks and notifications). */
    "permissions/approvalRequested"(approval: import("./protocol.ts").PendingApproval): void;
    /** Emitted whenever a session's pending approvals/clarifications/plans set changes. */
    "permissions/pendingChanged"(sessionId: SessionId): void;
  }
}

export const name = "permissions";
export const inject = ["storage", "tools", "rpc", "settings"];

export const Config = z.strictObject({});

/** Runs migrations, registers settings/RPC/guard/meta-tools, and provides `ctx.permissions`. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.storage.migrate("permissions", [initial]);
  const store = createPermissionStore(ctx.storage);

  ctx.settings.declare(PermissionSettingsKey.defaultMode, {
    schema: z.enum(PERMISSION_MODES),
    default: "workspace_auto",
  });
  ctx.settings.declare(PermissionSettingsKey.guardianModel, {
    schema: z.custom<ModelId>((value) => isId("mdl", value)).nullable(),
    default: null,
  });
  ctx.settings.declare(PermissionSettingsKey.guardianReasoning, {
    schema: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
    default: "off",
  });
  ctx.settings.declare(PermissionSettingsKey.guardianTimeoutMs, {
    schema: z.number().int().min(5_000).max(300_000),
    default: 90_000,
  });
  ctx.settings.declare(PermissionSettingsKey.fullAccessDangerConfirm, {
    schema: z.boolean(),
    default: true,
  });

  let models: Pick<ModelService, "stream" | "getModel" | "getProvider" | "resolveProtocols"> | undefined;
  let sessions: PermissionSessionsBridge | undefined;
  let resources: Pick<ResourceService, "createFromBuffer" | "isOwnedBySession" | "isBlobOwnedBySession"> | undefined;

  ctx.plugin({
    name: "permissions",
    inject: ["models"],
    apply(inner: Context) {
      models = inner.models;
      inner.effect(() => () => {
        models = undefined;
      });
    },
  });
  let unregisterModeReader: (() => void) | undefined;
  let unregisterPlanContext: (() => void) | undefined;
  ctx.plugin({
    name: "permissions",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.effect(() =>
        inner.sessions.registerInitialMode((id, mode, origin) => {
          if (mode !== undefined && !service.capabilities(undefined, origin).allowedModes.includes(mode)) {
            throw new SokamiError("permission.forbidden", "The requested mode is unavailable for this connection");
          }
          service.initSessionMode(id, mode, { remoteOrigin: origin === "remote" });
        }),
      );
      unregisterModeReader = inner.sessions.registerPermissionModeReader((sid) => service.getMode(sid));
      unregisterPlanContext = inner.sessions.registerContextSource({
        id: "permission-mode",
        // F-P1-86: Volatile permission-mode notice sits in the tail group (order 90) after static catalogs.
        order: 90,
        collect: ({ sessionId }) => {
          if (service.getMode(sessionId) !== "plan") return null;
          return 'Current permission mode is "plan": Plan (read-only planning — file writes and mutating shell commands are blocked; inspect the codebase and call propose_plan when ready rather than substituting todo_write).';
        },
      });
      inner.effect(() => () => {
        unregisterModeReader?.();
        unregisterModeReader = undefined;
        unregisterPlanContext?.();
        unregisterPlanContext = undefined;
        sessions = undefined;
      });
    },
  });
  ctx.plugin({
    name: "permissions",
    inject: ["resources"],
    apply(inner: Context) {
      resources = inner.resources;
      inner.effect(() => () => {
        resources = undefined;
      });
    },
  });

  const service = new PermissionService(ctx, {
    store,
    tools: ctx.tools,
    rpc: ctx.rpc,
    settings: ctx.settings,
    getModels: () => models,
    getSessions: () => sessions,
    getResources: () => resources,
    onApprovalRequested: (approval) => {
      try {
        ctx.emit("permissions/approvalRequested", approval);
      } catch (error) {
        ctx.logger.error("permissions observer listener failed", {
          event: "permissions/approvalRequested",
          sessionId: approval.sessionId,
          approvalId: approval.id,
          error,
        });
      }
    },
    onPendingChanged: (sessionId) => {
      try {
        ctx.emit("permissions/pendingChanged", sessionId);
      } catch (error) {
        ctx.logger.error("permissions observer listener failed", {
          event: "permissions/pendingChanged",
          sessionId,
          error,
        });
      }
    },
    warn: (message, fields) => ctx.logger.warn(message, fields),
  });

  ctx.tools.addGuard(service.createGuard());
  ctx.tools.register(
    createAskUserTool({
      requestClarification: (input) => service.requestClarification(input),
    }),
  );
  ctx.tools.register(
    createProposePlanTool({
      savePlanResource: (sessionId, title, markdown) => service.savePlanResource(sessionId, title, markdown),
      requestPlanReview: (input) => service.requestPlanReview(input),
    }),
  );

  registerPermissionsRpc(ctx, service);

  ctx.on(
    "sessions/created",
    (sessionId: SessionId, meta?: { origin?: "local" | "remote"; sourceSessionId?: SessionId }) => {
      service.initSessionMode(sessionId, undefined, {
        remoteOrigin: meta?.origin === "remote",
        ...(meta?.sourceSessionId === undefined ? {} : { sourceSessionId: meta.sourceSessionId }),
      });
    },
  );

  ctx.on("sessions/deleted", (sessionId: SessionId) => {
    service.clearSession(sessionId);
  });

  ctx.on("sessions/eventAppended", ({ sessionId, event }) => {
    if (event.type === "session.rewound") {
      service.resetGuardianHistory(sessionId);
    }
  });

  ctx.on("projects/removed", (projectId: ProjectId) => {
    service.deleteProjectRules(projectId);
  });
  ctx.on("projects/relocated", (projectId: ProjectId) => {
    service.deleteProjectRules(projectId);
  });

  ctx.effect(() => () => {
    service.cancelAllPending();
  });
}
