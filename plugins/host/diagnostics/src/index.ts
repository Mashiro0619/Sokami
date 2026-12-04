// Host plugin `diagnostics`: registers Tier 1/2 diagnostics RPCs, settings, and post-edit tool enrichment hook.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId } from "@sokami/contracts";
import type {} from "@sokami/host-changes";
import type {} from "@sokami/host-lsp";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-tools";
import type {} from "@sokami/host-workspace";
import { z } from "zod";
import { DiagnosticsService } from "./service.ts";

export {
  finalizeDiagnostics,
  parseBiomeRdjson,
  parseCargoJson,
  parseEslintJson,
  parseGenericOutput,
  parseGoVetOutput,
  parseOxlintJson,
  parseRuffJson,
  parseTscOutput,
} from "./parsers.ts";
export type {
  DiagnosticItem,
  DiagnosticRunnerInfo,
  DiagnosticRunnerOrigin,
  DiagnosticSeverity,
  ProjectDiagnosticsSnapshot,
} from "./protocol.ts";
export { DiagnosticsErrorCode } from "./protocol.ts";
export {
  authorizeDiagnosticRunners,
  detectProjectRunners,
  resolveSafeSubprocessLaunch,
  runFastFileDiagnostics,
  runProjectDiagnostics,
} from "./runners.ts";
export { DiagnosticsService, formatDiagnosticsForModel } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    diagnostics: DiagnosticsService;
  }
}

export const name = "diagnostics";
export const inject = ["projects", "tools", "settings", "rpc", "lsp"];

export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");

const listSchema: z.ZodType<ParamsOf<"diagnostics/list">> = z.strictObject({
  projectId: projectIdSchema,
});

const runSchema: z.ZodType<ParamsOf<"diagnostics/run">> = z.strictObject({
  projectId: projectIdSchema,
  filePath: z.string().min(1).max(4096).exactOptional(),
  runnerIds: z.array(z.string().min(1).max(64)).max(16).exactOptional(),
});

const setTrustSchema: z.ZodType<ParamsOf<"diagnostics/setProjectTrust">> = z.strictObject({
  projectId: projectIdSchema,
  trusted: z.boolean(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  ctx.settings.declare("diagnostics.enabled", { schema: z.boolean(), default: true });
  ctx.settings.declare("diagnostics.autoAfterEdit", { schema: z.boolean(), default: true });
  ctx.settings.declare("diagnostics.customCommand", { schema: z.string().max(1024), default: "" });
  ctx.settings.declare("diagnostics.trustedProjects", {
    schema: z.record(z.string().min(1).max(128), z.string().min(1).max(4096)),
    default: {},
  });

  const service = new DiagnosticsService(ctx, {
    projects: ctx.projects,
    lsp: ctx.lsp,
    isEnabled: () => ctx.settings.get("diagnostics.enabled"),
    isAutoAfterEdit: () => ctx.settings.get("diagnostics.autoAfterEdit"),
    getCustomCommand: () => ctx.settings.get("diagnostics.customCommand"),
    getTrustedProjects: () => ctx.settings.get("diagnostics.trustedProjects"),
    setTrustedProjects: (value) => ctx.settings.set("diagnostics.trustedProjects", value),
    notifyUpdated: (snapshot) => {
      ctx.rpc.notify("diagnostics/updated", snapshot);
    },
  });

  // Drop cached snapshots immediately when a project is removed or relocated.
  ctx.on("projects/removed", (projectId) => {
    service.dropProject(projectId);
  });
  ctx.on("projects/relocated", (projectId) => {
    service.dropProject(projectId);
  });

  // Refresh single-file diagnostics when users save in the built-in editor or run manual Undo/Redo.
  ctx.on("workspace/fileWritten", ({ projectId, absPath }) => {
    if (projectId !== null) {
      void service.refreshFile(projectId, absPath);
    }
  });
  ctx.on("changes/applied", ({ cwd, paths }) => {
    void service.refreshFilesInDir(cwd, paths);
  });

  // Automatically inspect files edited/written by AI tools and enrich `tool.result` for self-healing.
  ctx.tools.addPostExecuteHook(async ({ tool, ctx: execCtx, result }) => {
    if (tool.name !== "edit" && tool.name !== "write") return undefined;
    const modified = result.paths?.modified;
    if (modified === undefined || modified.length === 0) return undefined;
    return service.enrichAfterEdit(execCtx.cwd, modified, result);
  });

  ctx.rpc.method("diagnostics/list", {
    params: listSchema,
    handler: ({ projectId }) => service.list(projectId),
  });
  ctx.rpc.method("diagnostics/run", {
    params: runSchema,
    handler: ({ projectId, filePath, runnerIds }) =>
      service.run(projectId, {
        ...(filePath !== undefined ? { filePath } : {}),
        ...(runnerIds !== undefined ? { runnerIds } : {}),
      }),
  });
  ctx.rpc.method("diagnostics/runners", {
    params: listSchema,
    handler: async ({ projectId }) => ({ runners: await service.runners(projectId) }),
  });
  ctx.rpc.method("diagnostics/setProjectTrust", {
    params: setTrustSchema,
    handler: ({ projectId, trusted }) => service.setProjectTrust(projectId, trusted),
  });
}
