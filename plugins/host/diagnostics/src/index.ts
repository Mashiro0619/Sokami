// Host plugin `diagnostics`: registers Tier 1 static diagnostics RPCs, settings, and post-edit tool enrichment hook.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type {} from "@sokami/host-changes";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-sessions";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import type {} from "@sokami/host-workspace";
import { z } from "zod";
import { DiagnosticsErrorCode, type DiagnosticTarget } from "./protocol.ts";
import { DiagnosticsService } from "./service.ts";

export type { DiagnosticsService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    diagnostics: DiagnosticsService;
  }
}

export const name = "diagnostics";
export const inject = ["projects", "tools", "settings", "rpc", "sessions"];

export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");

const sessionIdSchema = z.custom<SessionId>((value) => isId("ses", value), "must be a session ID");
const listSchema: z.ZodType<ParamsOf<"diagnostics/list">> = z.strictObject({
  projectId: projectIdSchema,
  sessionId: sessionIdSchema.exactOptional(),
});

const runSchema: z.ZodType<ParamsOf<"diagnostics/run">> = z.strictObject({
  projectId: projectIdSchema,
  sessionId: sessionIdSchema.exactOptional(),
  filePath: z.string().min(1).max(4096).exactOptional(),
  runnerIds: z.array(z.string().min(1).max(64)).max(16).exactOptional(),
});

const setTrustSchema: z.ZodType<ParamsOf<"diagnostics/setProjectTrust">> = z.strictObject({
  projectId: projectIdSchema,
  sessionId: sessionIdSchema.exactOptional(),
  trusted: z.boolean(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare("diagnostics.enabled", { schema: z.boolean(), default: true });
  ctx.settings.declare("diagnostics.autoAfterEdit", { schema: z.boolean(), default: true });
  ctx.settings.declare("diagnostics.customCommand", { schema: z.string().max(1024), default: "" });
  ctx.settings.declare("diagnostics.trustedProjects", {
    serviceOnly: true,
    schema: z.record(z.string().min(1).max(128), z.string().min(1).max(4096)),
    default: {},
  });

  const sessions = ctx.sessions;
  const resolveTarget = ({ projectId, sessionId }: DiagnosticTarget) => {
    if (!sessionId) return undefined;
    const session = sessions.getSummary(sessionId);
    if (!session?.worktree || session.projectId !== projectId)
      throw new SokamiError(
        DiagnosticsErrorCode.invalidPath,
        "The diagnostic workspace is no longer bound to this session",
      );
    return session.worktree.path;
  };
  const service = new DiagnosticsService(ctx, {
    projects: ctx.projects,
    isEnabled: () => ctx.settings.get("diagnostics.enabled"),
    isAutoAfterEdit: () => ctx.settings.get("diagnostics.autoAfterEdit"),
    getCustomCommand: () => ctx.settings.get("diagnostics.customCommand"),
    getTrustedProjects: () => ctx.settings.get("diagnostics.trustedProjects"),
    setTrustedProjects: (value) => ctx.settings.set("diagnostics.trustedProjects", value),
    notifyUpdated: (snapshot) => {
      ctx.rpc.notifyOrigin("local", "diagnostics/updated", snapshot);
    },
  });

  ctx.effect(() => () => service.reset());
  ctx.settings.watch("diagnostics.enabled", () => service.reset());
  const logFailure = (error: unknown) => ctx.logger.warn("background diagnostics failed", { error });
  // Drop cached snapshots immediately when a project is removed or relocated.
  ctx.on("projects/removed", (projectId) => {
    service.dropProject(projectId);
  });
  ctx.on("projects/relocated", (projectId) => {
    service.dropProject(projectId);
  });

  // Refresh single-file diagnostics when users save in the built-in editor or run manual Undo/Redo.
  ctx.on("workspace/fileWritten", ({ projectId, absPath, workspaceRoot }) => {
    if (projectId !== null) {
      void service.refreshFile(projectId, absPath, workspaceRoot).catch(logFailure);
    }
  });
  ctx.on("changes/applied", ({ cwd, paths, projectId }) => {
    void service.refreshFilesInDir(cwd, paths, projectId ?? undefined).catch(logFailure);
  });

  // Automatically inspect files edited/written by AI tools and enrich `tool.result` for self-healing.
  ctx.tools.addPostExecuteHook(async ({ tool, ctx: execCtx, result }) => {
    if (tool.name !== "edit" && tool.name !== "write") return undefined;
    const modified = result.paths?.modified;
    if (modified === undefined || modified.length === 0) return undefined;
    return service.enrichAfterEdit(execCtx.cwd, modified, result, execCtx.projectId, execCtx.workspaceRoot);
  });

  ctx.rpc.method("diagnostics/list", {
    params: listSchema,
    handler: (target) => service.list(target.projectId, resolveTarget(target)),
  });
  ctx.rpc.method("diagnostics/run", {
    params: runSchema,
    handler: (input) => service.run(input.projectId, { ...input, rootOverride: resolveTarget(input) }),
  });
  ctx.rpc.method("diagnostics/runners", {
    params: listSchema,
    handler: async (target) => ({ runners: await service.runners(target.projectId, resolveTarget(target)) }),
  });
  ctx.rpc.method("diagnostics/setProjectTrust", {
    params: setTrustSchema,
    handler: (target) => service.setProjectTrust(target.projectId, target.trusted, resolveTarget(target)),
  });
}
