// RPC handlers and strict Zod boundary schemas for `permission/*`, `approval/*`, `clarification/*`, and `plan/*`.

import type { Context } from "@deepseek-ai/cordis";
import {
  type ApprovalId,
  type ClarificationId,
  isId,
  type ParamsOf,
  type PermissionRuleId,
  type ProjectId,
  type SessionId,
  SokamiError,
} from "@sokami/contracts";
import { z } from "zod";
import { PERMISSION_MODES, type PermissionMode } from "./protocol.ts";
import { permissionRulePatternSchema } from "./rules.ts";
import type { PermissionService } from "./service.ts";

const sessionId = z.custom<SessionId>((value) => isId("ses", value));
const projectId = z.custom<ProjectId>((value) => isId("prj", value));
const ruleId = z.custom<PermissionRuleId>((value) => isId("prl", value));
const approvalId = z.custom<ApprovalId>((value) => isId("apr", value));
const clarificationId = z.custom<ClarificationId>((value) => isId("clr", value));
const permissionMode = z.enum(PERMISSION_MODES as [PermissionMode, ...PermissionMode[]]);
const execMode = z.enum(["ask", "workspace_auto", "auto_review", "full_access"]);

const getModeSchema: z.ZodType<ParamsOf<"permission/getMode">> = z.strictObject({
  sessionId: sessionId.exactOptional(),
});

const setModeSchema: z.ZodType<ParamsOf<"permission/setMode">> = z.strictObject({
  sessionId: sessionId.exactOptional(),
  mode: permissionMode,
});

const listRulesSchema: z.ZodType<ParamsOf<"permission/listRules">> = z.strictObject({
  projectId: projectId.nullable().exactOptional(),
});

const addRuleSchema: z.ZodType<ParamsOf<"permission/addRule">> = z.strictObject({
  scope: z.enum(["global", "project"]),
  projectId: projectId.nullable().exactOptional(),
  toolName: z.string().min(1).max(128),
  pattern: permissionRulePatternSchema,
  decision: z.enum(["allow", "deny"]),
  note: z.string().max(400).nullable().exactOptional(),
});

const removeRuleSchema: z.ZodType<ParamsOf<"permission/removeRule">> = z.strictObject({
  ruleId,
});

const listPendingSchema: z.ZodType<ParamsOf<"approval/listPending">> = z.strictObject({
  sessionId: sessionId.exactOptional(),
});

const respondApprovalSchema: z.ZodType<ParamsOf<"approval/respond">> = z.strictObject({
  approvalId,
  decision: z.enum(["allow_once", "allow_session", "allow_always", "deny"]),
  choiceId: z.string().min(1).max(128).exactOptional(),
  ruleScope: z.enum(["global", "project"]).exactOptional(),
  customPrefix: z.array(z.string().min(1).max(200)).min(1).max(16).exactOptional(),
  reason: z.string().max(1000).exactOptional(),
});

const respondClarificationSchema: z.ZodType<ParamsOf<"clarification/respond">> = z.strictObject({
  clarificationId,
  answers: z
    .array(
      z.strictObject({
        questionId: z.string().min(1).max(64),
        selected: z.array(z.string().max(500)).max(32),
        customText: z.string().max(4000).exactOptional(),
        skipped: z.boolean().exactOptional(),
      }),
    )
    .max(32),
  skippedAll: z.boolean().exactOptional(),
});

const respondPlanSchema: z.ZodType<ParamsOf<"plan/respond">> = z.strictObject({
  planId: approvalId,
  decision: z.enum(["execute_keep_context", "execute_clear_context", "revise"]),
  feedback: z.string().max(8000).exactOptional(),
  nextMode: execMode.exactOptional(),
});

/** Registers all permission, approval, clarification, and plan RPC methods on `ctx.rpc`. */
export function registerPermissionsRpc(ctx: Context, service: PermissionService): void {
  ctx.rpc.method("permission/getMode", {
    params: getModeSchema,
    allowRemote: true,
    handler: ({ sessionId: sid }) => {
      const ceiling = service.getCeiling(sid);
      return {
        mode: service.getMode(sid),
        defaultMode: service.getDefaultMode(),
        ...(ceiling === undefined ? {} : { ceiling }),
      };
    },
  });

  ctx.rpc.method("permission/setMode", {
    params: setModeSchema,
    allowRemote: true,
    handler: ({ sessionId: sid, mode }, call) => {
      if (call.origin === "remote") {
        if (sid === undefined) {
          throw new SokamiError(
            "permission.forbidden",
            "Global default permission mode can only be changed from local connections.",
          );
        }
        if (mode === "full_access") {
          throw new SokamiError(
            "permission.forbidden",
            "Full access permission mode can only be enabled from local connections.",
          );
        }
      }
      return {
        mode: service.setMode(mode, sid),
      };
    },
  });

  ctx.rpc.method("permission/listRules", {
    params: listRulesSchema,
    handler: ({ projectId: pid }) => ({
      rules: service.listRules(pid),
    }),
  });

  ctx.rpc.method("permission/addRule", {
    params: addRuleSchema,
    handler: ({ scope, projectId: pid, toolName, pattern, decision, note }) => ({
      rule: service.addRule({
        scope,
        projectId: pid ?? null,
        toolName,
        pattern,
        decision,
        note: note ?? null,
      }),
    }),
  });

  ctx.rpc.method("permission/removeRule", {
    params: removeRuleSchema,
    handler: ({ ruleId: id }) => {
      service.removeRule(id);
      return {};
    },
  });

  ctx.rpc.method("approval/listPending", {
    params: listPendingSchema,
    allowRemote: true,
    handler: ({ sessionId: sid }) => service.listPending(sid),
  });

  ctx.rpc.method("approval/respond", {
    params: respondApprovalSchema,
    allowRemote: true,
    handler: (params, call) => {
      service.respondApproval(params, { origin: call.origin });
      return {};
    },
  });

  ctx.rpc.method("clarification/respond", {
    params: respondClarificationSchema,
    allowRemote: true,
    handler: (params) => {
      service.respondClarification(params);
      return {};
    },
  });

  ctx.rpc.method("plan/respond", {
    params: respondPlanSchema,
    allowRemote: true,
    handler: (params, call) => {
      if (call.origin === "remote" && params.nextMode === "full_access") {
        throw new SokamiError(
          "permission.forbidden",
          "Full access permission mode can only be enabled from local connections.",
        );
      }
      service.respondPlan(params, { origin: call.origin });
      return {};
    },
  });
}
