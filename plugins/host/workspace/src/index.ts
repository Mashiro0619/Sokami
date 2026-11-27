// Host plugin `workspace`: project-confined file tree, optimistic-lock text I/O, ripgrep search, and shallow watch.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ParamsOf, type ProjectId } from "@sokami/contracts";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-tools";
import { z } from "zod";
import { WorkspaceLimits } from "./protocol.ts";
import { WorkspaceService } from "./service.ts";
import { createWatchManager } from "./watcher.ts";

export { findProjectFiles, scoreFileMatch } from "./find-files.ts";
export type {
  WorkspaceChangedNotification,
  WorkspaceEntry,
  WorkspaceEntryKind,
  WorkspaceFindFileMatch,
  WorkspaceFindFilesResult,
  WorkspaceListResult,
  WorkspaceReadFileResult,
  WorkspaceWriteFileResult,
} from "./protocol.ts";
export { WorkspaceErrorCode, WorkspaceLimits } from "./protocol.ts";
export { WorkspaceService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    workspace: WorkspaceService;
  }
}

export const name = "workspace";
export const inject = ["projects", "tools", "rpc"];

export const Config = z.strictObject({
  maxReadBytes: z.number().int().min(1024).default(WorkspaceLimits.maxReadBytes),
});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");

const listParamsSchema: z.ZodType<ParamsOf<"workspace/list">> = z.strictObject({
  projectId: projectIdSchema,
  relPath: z.string().max(4096).exactOptional(),
  showHidden: z.boolean().exactOptional(),
});

const readParamsSchema: z.ZodType<ParamsOf<"workspace/readFile">> = z.strictObject({
  projectId: projectIdSchema,
  relPath: z.string().min(1).max(4096),
});

const writeParamsSchema: z.ZodType<ParamsOf<"workspace/writeFile">> = z.strictObject({
  projectId: projectIdSchema,
  relPath: z.string().min(1).max(4096),
  content: z.string().max(4 * 1024 * 1024),
  baseHash: z.string().length(64).exactOptional(),
  force: z.boolean().exactOptional(),
});

const findParamsSchema: z.ZodType<ParamsOf<"workspace/findFiles">> = z.strictObject({
  projectId: projectIdSchema,
  query: z.string().max(512),
  limit: z.number().int().min(1).max(WorkspaceLimits.maxFindResults).exactOptional(),
});

const watchParamsSchema: z.ZodType<ParamsOf<"workspace/watch">> = z.strictObject({
  projectId: projectIdSchema,
  relPaths: z.array(z.string().max(4096)).max(WorkspaceLimits.maxWatchedDirsPerProject),
});

export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const watcher = createWatchManager({
    onChanged: (payload) => {
      ctx.rpc.notify("workspace/changed", payload);
    },
    logWarn: (message, fields) => logger.warn(message, fields),
  });

  const service = new WorkspaceService(ctx, {
    projects: ctx.projects,
    tools: ctx.tools,
    watcher,
    maxReadBytes: config.maxReadBytes,
  });

  ctx.effect(() => () => {
    void watcher.dispose();
  });

  ctx.on("projects/removed", (projectId) => {
    void service.dropProject(projectId);
  });

  ctx.rpc.method("workspace/list", {
    params: listParamsSchema,
    handler: ({ projectId, relPath, showHidden }) => service.list(projectId, relPath, showHidden),
  });
  ctx.rpc.method("workspace/readFile", {
    params: readParamsSchema,
    handler: ({ projectId, relPath }) => service.readFile(projectId, relPath),
  });
  ctx.rpc.method("workspace/writeFile", {
    params: writeParamsSchema,
    handler: ({ projectId, relPath, content, baseHash, force }) =>
      service.writeFile(projectId, relPath, content, {
        ...(baseHash !== undefined ? { baseHash } : {}),
        ...(force !== undefined ? { force } : {}),
      }),
  });
  ctx.rpc.method("workspace/findFiles", {
    params: findParamsSchema,
    handler: ({ projectId, query, limit }) => service.findFiles(projectId, query, limit),
  });
  ctx.rpc.method("workspace/watch", {
    params: watchParamsSchema,
    handler: ({ projectId, relPaths }) => ({ watched: service.watch(projectId, relPaths) }),
  });
  ctx.rpc.method("workspace/unwatch", {
    params: watchParamsSchema,
    handler: async ({ projectId, relPaths }) => ({ watched: await service.unwatch(projectId, relPaths) }),
  });
}
