// Host plugin `git`: full Git workflow RPCs (status, file/hunk staging, discard, AI commit message, branches, remotes, worktrees).

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ParamsOf, type ProjectId } from "@sokami/contracts";
import type {} from "@sokami/host-models";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import { z } from "zod";
import { GitService } from "./service.ts";

export {
  buildSingleHunkPatch,
  parseBranchesOutput,
  parsePorcelainV2Status,
  parseUnifiedPatch,
  parseWorktreeListPorcelain,
} from "./parsers.ts";
export type {
  GitBranchesResult,
  GitBranchInfo,
  GitDiffHunk,
  GitDiffResult,
  GitFileEntry,
  GitFileStatusKind,
  GitStatusResult,
  GitWorktreeInfo,
} from "./protocol.ts";
export { GitErrorCode } from "./protocol.ts";
export { GitService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    git: GitService;
  }
}

export const name = "git";
export const inject = ["projects", "models", "settings", "rpc"];

export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");
const modelIdSchema = z.custom<ModelId>((value) => isId("mdl", value), "must be a model ID");

const projectOnlySchema: z.ZodType<ParamsOf<"git/status">> = z.strictObject({
  projectId: projectIdSchema,
});

const diffSchema: z.ZodType<ParamsOf<"git/diff">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  staged: z.boolean(),
});

const stageSchema: z.ZodType<ParamsOf<"git/stage">> = z.strictObject({
  projectId: projectIdSchema,
  paths: z.array(z.string().min(1).max(4096)).max(2000).exactOptional(),
  all: z.boolean().exactOptional(),
});

const hunkSchema: z.ZodType<ParamsOf<"git/stageHunk">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  hunkIndex: z.number().int().min(0).max(10_000),
});

const discardSchema: z.ZodType<ParamsOf<"git/discard">> = z.strictObject({
  projectId: projectIdSchema,
  paths: z.array(z.string().min(1).max(4096)).min(1).max(2000),
});

const genMsgSchema: z.ZodType<ParamsOf<"git/generateCommitMessage">> = z.strictObject({
  projectId: projectIdSchema,
  modelId: modelIdSchema.exactOptional(),
});

const commitSchema: z.ZodType<ParamsOf<"git/commit">> = z.strictObject({
  projectId: projectIdSchema,
  message: z.string().min(1).max(65_536),
  amend: z.boolean().exactOptional(),
});

const checkoutSchema: z.ZodType<ParamsOf<"git/checkout">> = z.strictObject({
  projectId: projectIdSchema,
  branch: z.string().min(1).max(256),
});

const createBranchSchema: z.ZodType<ParamsOf<"git/createBranch">> = z.strictObject({
  projectId: projectIdSchema,
  name: z.string().min(1).max(256),
  startPoint: z.string().min(1).max(256).exactOptional(),
  checkout: z.boolean().exactOptional(),
});

const pushSchema: z.ZodType<ParamsOf<"git/push">> = z.strictObject({
  projectId: projectIdSchema,
  setUpstream: z.boolean().exactOptional(),
});

const createWorktreeSchema: z.ZodType<ParamsOf<"git/createWorktree">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  branch: z.string().min(1).max(256),
  createBranch: z.boolean().exactOptional(),
  registerAsProject: z.boolean().exactOptional(),
});

const removeWorktreeSchema: z.ZodType<ParamsOf<"git/removeWorktree">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  force: z.boolean().exactOptional(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const service = new GitService(ctx, {
    projects: ctx.projects,
    models: ctx.models,
    getDefaultModelId: () => ctx.settings.get("models.defaultModel"),
  });

  ctx.rpc.method("git/status", { params: projectOnlySchema, handler: ({ projectId }) => service.status(projectId) });
  ctx.rpc.method("git/diff", {
    params: diffSchema,
    handler: ({ projectId, path, staged }) => service.diff(projectId, path, staged),
  });
  ctx.rpc.method("git/stage", {
    params: stageSchema,
    handler: async ({ projectId, paths, all }) => {
      await service.stage(projectId, {
        ...(paths !== undefined ? { paths } : {}),
        ...(all !== undefined ? { all } : {}),
      });
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/unstage", {
    params: stageSchema,
    handler: async ({ projectId, paths, all }) => {
      await service.unstage(projectId, {
        ...(paths !== undefined ? { paths } : {}),
        ...(all !== undefined ? { all } : {}),
      });
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/stageHunk", {
    params: hunkSchema,
    handler: async ({ projectId, path, hunkIndex }) => {
      await service.stageHunk(projectId, path, hunkIndex);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/unstageHunk", {
    params: hunkSchema,
    handler: async ({ projectId, path, hunkIndex }) => {
      await service.unstageHunk(projectId, path, hunkIndex);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/discard", {
    params: discardSchema,
    handler: async ({ projectId, paths }) => {
      await service.discard(projectId, paths);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/generateCommitMessage", {
    params: genMsgSchema,
    handler: async ({ projectId, modelId }) => ({ message: await service.generateCommitMessage(projectId, modelId) }),
  });
  ctx.rpc.method("git/commit", {
    params: commitSchema,
    handler: ({ projectId, message, amend }) => service.commit(projectId, message, amend),
  });
  ctx.rpc.method("git/branches", {
    params: projectOnlySchema,
    handler: ({ projectId }) => service.branches(projectId),
  });
  ctx.rpc.method("git/checkout", {
    params: checkoutSchema,
    handler: async ({ projectId, branch }) => {
      await service.checkout(projectId, branch);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/createBranch", {
    params: createBranchSchema,
    handler: async ({ projectId, name: branchName, startPoint, checkout }) => {
      await service.createBranch(projectId, branchName, {
        ...(startPoint !== undefined ? { startPoint } : {}),
        ...(checkout !== undefined ? { checkout } : {}),
      });
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/fetch", {
    params: projectOnlySchema,
    handler: async ({ projectId }) => ({ output: await service.fetch(projectId) }),
  });
  ctx.rpc.method("git/pull", {
    params: projectOnlySchema,
    handler: async ({ projectId }) => ({ output: await service.pull(projectId) }),
  });
  ctx.rpc.method("git/push", {
    params: pushSchema,
    handler: async ({ projectId, setUpstream }) => ({ output: await service.push(projectId, setUpstream) }),
  });
  ctx.rpc.method("git/worktrees", {
    params: projectOnlySchema,
    handler: async ({ projectId }) => ({ worktrees: await service.worktrees(projectId) }),
  });
  ctx.rpc.method("git/createWorktree", {
    params: createWorktreeSchema,
    handler: ({ projectId, path, branch, createBranch, registerAsProject }) =>
      service.createWorktree(projectId, {
        path,
        branch,
        ...(createBranch !== undefined ? { createBranch } : {}),
        ...(registerAsProject !== undefined ? { registerAsProject } : {}),
      }),
  });
  ctx.rpc.method("git/removeWorktree", {
    params: removeWorktreeSchema,
    handler: async ({ projectId, path, force }) => {
      await service.removeWorktree(projectId, path, force);
      return { ok: true as const };
    },
  });
}
