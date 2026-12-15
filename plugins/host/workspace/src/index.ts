// Host plugin `workspace`: project-confined file tree, optimistic-lock text I/O, ripgrep search, and shallow watch.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type { SessionService } from "@sokami/host-sessions";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { DocumentClaims } from "./document-claims.ts";
import { WorkspaceLimits } from "./protocol.ts";
import { WorkspaceService } from "./service.ts";
import { createWatchManager } from "./watcher.ts";

export type { WorkspaceService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    workspace: WorkspaceService;
  }
  interface Events {
    /** Emitted after `workspace/writeFile` saves a text file cleanly to disk. */
    "workspace/fileWritten"(info: { projectId: ProjectId | null; absPath: string; workspaceRoot?: string }): void;
  }
}

export const name = "workspace";
export const inject = ["projects", "tools", "rpc"];

export const Config = z.strictObject({
  maxReadBytes: z.number().int().min(1024).default(WorkspaceLimits.maxReadBytes),
});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");
const sessionIdSchema = z.custom<SessionId>((value) => isId("ses", value), "must be a session ID");

const hasTarget = (v: { projectId?: ProjectId | null; sessionId?: SessionId }): boolean =>
  (v.projectId !== undefined && v.projectId !== null) || v.sessionId !== undefined;

const listParamsSchema: z.ZodType<ParamsOf<"workspace/list">> = z
  .strictObject({
    projectId: projectIdSchema.nullable().exactOptional(),
    sessionId: sessionIdSchema.exactOptional(),
    relPath: z.string().max(4096).exactOptional(),
    showHidden: z.boolean().exactOptional(),
    cursor: z.strictObject({ version: z.string().length(64), offset: z.number().int().positive() }).exactOptional(),
  })
  .refine(hasTarget, "projectId or sessionId is required");

const readParamsSchema: z.ZodType<ParamsOf<"workspace/readFile">> = z
  .strictObject({
    projectId: projectIdSchema.nullable().exactOptional(),
    sessionId: sessionIdSchema.exactOptional(),
    relPath: z.string().min(1).max(4096),
  })
  .refine(hasTarget, "projectId or sessionId is required");

const writeParamsSchema: z.ZodType<ParamsOf<"workspace/writeFile">> = z
  .strictObject({
    projectId: projectIdSchema.nullable().exactOptional(),
    sessionId: sessionIdSchema.exactOptional(),
    relPath: z.string().min(1).max(4096),
    content: z.string().max(4 * 1024 * 1024),
    expectedPath: z.string().min(1),
    version: z.discriminatedUnion("kind", [
      z.strictObject({ kind: z.literal("file"), hash: z.string().regex(/^[0-9a-f]{64}$/) }),
      z.strictObject({ kind: z.literal("missing") }),
    ]),
    format: z.strictObject({ lineEnding: z.enum(["lf", "crlf"]), bom: z.boolean() }),
  })
  .refine(hasTarget, "projectId or sessionId is required");

const findParamsSchema: z.ZodType<ParamsOf<"workspace/findFiles">> = z
  .strictObject({
    projectId: projectIdSchema.nullable().exactOptional(),
    sessionId: sessionIdSchema.exactOptional(),
    query: z.string().max(512),
    preview: z.boolean().exactOptional(),
    refresh: z.boolean().exactOptional(),
    limit: z.number().int().min(1).max(WorkspaceLimits.maxFindResults).exactOptional(),
  })
  .refine(hasTarget, "projectId or sessionId is required");

const watchParamsSchema: z.ZodType<ParamsOf<"workspace/watch">> = z
  .strictObject({
    projectId: projectIdSchema.nullable().exactOptional(),
    sessionId: sessionIdSchema.exactOptional(),
    relPaths: z.array(z.string().max(4096)).max(WorkspaceLimits.maxWatchedDirsPerProject),
  })
  .refine(hasTarget, "projectId or sessionId is required");

const exportSessionParamsSchema: z.ZodType<ParamsOf<"workspace/exportSession">> = z.strictObject({
  sessionId: sessionIdSchema,
  targetPath: z.string().min(1).max(4096),
});

export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const watcher = createWatchManager({
    onFailed: (payload) => ctx.rpc.notifyOrigin("local", "workspace/watchFailed", payload),
    onNamesChanged: (root, change) =>
      service.invalidateFiles({
        root,
        ...(change?.removed ? { removed: change.removed } : {}),
        ...(change?.added ? { added: change.added } : {}),
      }),
    onChanged: (payload) => {
      ctx.rpc.notifyOrigin("local", "workspace/changed", payload);
    },
    logWarn: (message, fields) => logger.warn(message, fields),
  });

  let sessions: Pick<SessionService, "getSummary" | "resolveCwd"> | undefined;

  const service = new WorkspaceService(ctx, {
    projects: ctx.projects,
    tools: ctx.tools,
    watcher,
    resolveSessionWorkspace: (sessionId) => {
      if (sessions === undefined) return undefined;
      const summary = sessions.getSummary(sessionId);
      if (summary === undefined) return undefined;
      const wtPath = summary.worktree?.path;
      if (wtPath !== undefined && wtPath !== "") {
        return {
          path: wtPath,
          projectId: summary.projectId,
          ensureDir: false,
          isolated: true,
        };
      }
      if (summary.projectId === null) {
        return {
          path: sessions.resolveCwd(sessionId),
          projectId: null,
          ensureDir: true,
          isolated: true,
        };
      }
      return undefined;
    },
    maxReadBytes: config.maxReadBytes,
  });

  const claims = new DocumentClaims();
  ctx.plugin({
    name: "workspace-sessions",
    inject: ["sessions"],
    apply(inner: Context) {
      sessions = inner.sessions;
      inner.sessions.registerWorkspaceClaimCheck((contains) => claims.blocks(contains));
      inner.sessions.registerWorkspaceExporter((id, target, signal) => service.exportSession(id, target, signal));
      inner.on("sessions/workspaceMutated", (projectId, sessionId) => {
        if (projectId) service.invalidateFiles({ project: projectId });
        else if (sessionId) service.invalidateFiles({ session: sessionId });
      });
      inner.on("sessions/deleted", (sessionId) => service.dropSession(sessionId));
      inner.effect(() => () => {
        sessions = undefined;
      });
    },
  });

  ctx.effect(() => () => {
    void watcher.dispose();
    return service.disposeFileIndex();
  });

  ctx.on("projects/removed", (projectId) => service.dropProject(projectId));
  ctx.on("projects/relocated", (projectId) => service.dropProject(projectId));

  ctx.on("rpc/disconnected", (connection) => {
    claims.disconnect(connection);
    void watcher.disconnect(connection);
  });
  ctx.on("git/collectWorktreeUsage", (report) => {
    for (const entry of claims.entries()) report(entry.path, entry);
  });
  ctx.on("git/prepareWorktreeRemoval", ({ contains, block, onCheck }) => {
    onCheck(() => {
      for (const reason of claims.blockers(contains)) block(reason);
    });
  });
  ctx.rpc.method("workspace/setDocumentClaims", {
    params: z.strictObject({
      owner: z.uuid(),
      paths: z.array(z.string().min(1).max(32767)).max(4096),
      recovery: z.boolean(),
    }),
    handler: (params, call) => {
      claims.update(call.connection, params);
      return {};
    },
  });
  ctx.rpc.method("workspace/list", {
    params: listParamsSchema,
    handler: ({ projectId, sessionId, relPath, showHidden, cursor }) =>
      service.list(projectId, relPath, showHidden, sessionId, cursor),
  });
  ctx.rpc.method("workspace/readFile", {
    params: readParamsSchema,
    handler: ({ projectId, sessionId, relPath }) => service.readFile(projectId, relPath, sessionId),
  });
  ctx.rpc.method("workspace/writeFile", {
    params: writeParamsSchema,
    handler: async ({ projectId, sessionId, relPath, content, expectedPath, version, format }) => {
      const result = await service.writeFile(projectId, relPath, content, {
        expectedPath,
        version,
        format,
        ...(sessionId !== undefined ? { sessionId } : {}),
      });
      if (result.ok) {
        const wtPath = sessionId !== undefined ? sessions?.getSummary(sessionId)?.worktree?.path : undefined;
        ctx
          .parallel("workspace/fileWritten", {
            projectId: projectId ?? null,
            absPath: result.path,
            ...(wtPath !== undefined && wtPath !== "" ? { workspaceRoot: wtPath } : {}),
          })
          .catch(() => {});
      }
      return result;
    },
  });
  ctx.rpc.method("workspace/findFiles", {
    params: findParamsSchema,
    handler: ({ projectId, sessionId, query, limit, ...options }, call) =>
      service.findFiles(projectId, query, limit, sessionId, options, call.signal),
  });
  ctx.rpc.method("workspace/watch", {
    params: watchParamsSchema,
    handler: ({ projectId, sessionId, relPaths }, call) =>
      service.watch(projectId, relPaths, sessionId, call.connection),
  });
  ctx.rpc.method("workspace/unwatch", {
    params: watchParamsSchema,
    handler: async ({ projectId, sessionId, relPaths }, call) => ({
      watched: await service.unwatch(projectId, relPaths, sessionId, call.connection),
    }),
  });
  ctx.rpc.method("workspace/exportSession", {
    params: exportSessionParamsSchema,
    handler: ({ sessionId, targetPath }, call) => service.exportSession(sessionId, targetPath, call.signal),
  });
}
