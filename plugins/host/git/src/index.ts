// Host plugin `git`: full Git workflow RPCs (status, file/hunk staging, discard, AI commit message, branches, remotes, worktrees).

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId, type ParamsOf, type ProjectId, type SessionId } from "@sokami/contracts";
import type {} from "@sokami/host-models";
import type {} from "@sokami/host-platform";
import type {} from "@sokami/host-projects";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import { z } from "zod";
import type { WorktreeOccupant } from "./protocol.ts";
import { GitService } from "./service.ts";

export type { GitService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    git: GitService;
  }
  interface Events {
    "git/collectWorktreeUsage"(report: (cwd: string, occupant: WorktreeOccupant) => void): void;
    /** Every registered occupant can veto removal, including forced cleanup. */
    "git/prepareWorktreeRemoval"(request: {
      readonly projectId: ProjectId;
      readonly path: string;
      readonly ownerSessionId?: SessionId;
      contains(path: string): boolean;
      block(reason: string): void;
      onCheck(fn: () => void): void;
      onRelease(fn: (removed: boolean) => void): void;
    }): void;
  }
}

export const name = "git";
export const inject = ["projects", "models", "settings", "rpc"];

export const Config = z.strictObject({});

const projectIdSchema = z.custom<ProjectId>((value) => isId("prj", value), "must be a project ID");
const modelIdSchema = z.custom<ModelId>((value) => isId("mdl", value), "must be a model ID");
const optionalCwd = z.string().min(1).max(4096).exactOptional();

const projectOnlySchema: z.ZodType<ParamsOf<"git/status">> = z.strictObject({
  projectId: projectIdSchema,
  cwd: optionalCwd,
});

const diffSchema: z.ZodType<ParamsOf<"git/diff">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  staged: z.boolean(),
  cwd: optionalCwd,
});

const stageSchema: z.ZodType<ParamsOf<"git/stage">> = z.strictObject({
  projectId: projectIdSchema,
  paths: z.array(z.string().min(1).max(4096)).max(2000).exactOptional(),
  all: z.boolean().exactOptional(),
  cwd: optionalCwd,
});

const hunkSchema: z.ZodType<ParamsOf<"git/stageHunk">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  hunkIndex: z.number().int().min(0).max(10_000),
  hunkHash: z.string().regex(/^[0-9a-f]{64}$/i, "must be a valid SHA-256 hunk hash"),
  cwd: optionalCwd,
});

const discardSchema: z.ZodType<ParamsOf<"git/discard">> = z.strictObject({
  projectId: projectIdSchema,
  paths: z.array(z.string().min(1).max(4096)).min(1).max(2000),
  cwd: optionalCwd,
});

const genMsgSchema: z.ZodType<ParamsOf<"git/generateCommitMessage">> = z.strictObject({
  projectId: projectIdSchema,
  modelId: modelIdSchema.exactOptional(),
  cwd: optionalCwd,
});

const commitSchema: z.ZodType<ParamsOf<"git/commit">> = z.strictObject({
  projectId: projectIdSchema,
  message: z.string().min(1).max(65_536),
  expectedSnapshot: z
    .string()
    .regex(/^[a-f0-9]{64}$/)
    .exactOptional(),
  amend: z.boolean().exactOptional(),
  cwd: optionalCwd,
});

const checkoutSchema: z.ZodType<ParamsOf<"git/checkout">> = z.strictObject({
  projectId: projectIdSchema,
  branch: z.string().min(1).max(256),
  cwd: optionalCwd,
});

const createBranchSchema: z.ZodType<ParamsOf<"git/createBranch">> = z.strictObject({
  projectId: projectIdSchema,
  name: z.string().min(1).max(256),
  startPoint: z.string().min(1).max(256).exactOptional(),
  checkout: z.boolean().exactOptional(),
  cwd: optionalCwd,
});

const pushSchema: z.ZodType<ParamsOf<"git/push">> = z.strictObject({
  projectId: projectIdSchema,
  setUpstream: z.boolean().exactOptional(),
  cwd: optionalCwd,
});

const worktreesOnlySchema: z.ZodType<ParamsOf<"git/worktrees">> = z.strictObject({
  projectId: projectIdSchema,
  includeUsage: z.boolean().exactOptional(),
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

const createManagedWorktreeSchema: z.ZodType<ParamsOf<"git/createManagedWorktree">> = z.strictObject({
  projectId: projectIdSchema,
  baseRef: z.string().min(1).max(256).exactOptional(),
  slug: z.string().min(1).max(128).exactOptional(),
});

const inspectWorktreeSchema: z.ZodType<ParamsOf<"git/inspectWorktree">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  baseBranch: z.string().min(1).max(256).exactOptional(),
});

const integrateWorktreeSchema: z.ZodType<ParamsOf<"git/integrateWorktree">> = z.strictObject({
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  targetBranch: z.string().min(1).max(256).exactOptional(),
  strategy: z.enum(["merge", "squash", "cherry_pick", "patch"]),
});

const cleanupManagedWorktreeSchema: z.ZodType<ParamsOf<"git/cleanupManagedWorktree">> = z.strictObject({
  ownerSessionId: z.custom<SessionId>((value) => isId("ses", value)).exactOptional(),
  projectId: projectIdSchema,
  path: z.string().min(1).max(4096),
  deleteBranch: z.boolean().exactOptional(),
  force: z.boolean().exactOptional(),
  forceDeleteBranch: z.boolean().exactOptional(),
  baseBranch: z.string().min(1).max(256).exactOptional(),
});

export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  let dataDir: string | undefined;
  ctx.plugin({
    name: "git",
    inject: ["platform"],
    apply(inner: Context) {
      dataDir = inner.platform.paths().data;
      inner.effect(() => () => {
        dataDir = undefined;
      });
    },
  });

  ctx.on("git/collectWorktreeUsage", (report) => {
    for (const project of ctx.projects.list())
      report(project.path, { kind: "project", id: project.id, title: project.name });
  });
  ctx.on("git/prepareWorktreeRemoval", ({ contains, block }) => {
    for (const project of ctx.projects.list())
      if (contains(project.path)) block(`project ${project.name} (${project.id})`);
  });

  const service = new GitService(ctx, {
    projects: ctx.projects,
    models: ctx.models,
    getDefaultModelId: () => ctx.settings.get("models.defaultModel"),
    getDataDir: () => dataDir,
  });

  ctx.rpc.method("git/status", {
    params: projectOnlySchema,
    handler: ({ projectId, cwd }) => service.status(projectId, cwd),
  });
  ctx.rpc.method("git/diff", {
    params: diffSchema,
    handler: ({ projectId, path, staged, cwd }, call) => service.diff(projectId, path, staged, cwd, call.signal),
  });
  ctx.rpc.method("git/stage", {
    params: stageSchema,
    handler: async ({ projectId, paths, all, cwd }) => {
      await service.stage(projectId, {
        ...(paths !== undefined ? { paths } : {}),
        ...(all !== undefined ? { all } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      });
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/unstage", {
    params: stageSchema,
    handler: async ({ projectId, paths, all, cwd }) => {
      await service.unstage(projectId, {
        ...(paths !== undefined ? { paths } : {}),
        ...(all !== undefined ? { all } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      });
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/stageHunk", {
    params: hunkSchema,
    handler: async ({ projectId, path, hunkIndex, hunkHash, cwd }) => {
      await service.stageHunk(projectId, path, hunkIndex, hunkHash, cwd);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/unstageHunk", {
    params: hunkSchema,
    handler: async ({ projectId, path, hunkIndex, hunkHash, cwd }) => {
      await service.unstageHunk(projectId, path, hunkIndex, hunkHash, cwd);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/discardHunk", {
    params: hunkSchema,
    handler: async ({ projectId, path, hunkIndex, hunkHash, cwd }) => {
      await service.discardHunk(projectId, path, hunkIndex, hunkHash, cwd);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/discard", {
    params: discardSchema,
    handler: async ({ projectId, paths, cwd }) => {
      await service.discard(projectId, paths, cwd);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/generateCommitMessage", {
    params: genMsgSchema,
    handler: ({ projectId, modelId, cwd }) => service.generateCommitMessage(projectId, modelId, cwd),
  });
  ctx.rpc.method("git/commit", {
    params: commitSchema,
    handler: ({ projectId, message, amend, cwd, expectedSnapshot }) =>
      service.commit(projectId, message, amend, cwd, expectedSnapshot),
  });
  ctx.rpc.method("git/branches", {
    params: projectOnlySchema,
    handler: ({ projectId, cwd }) => service.branches(projectId, cwd),
  });
  ctx.rpc.method("git/checkout", {
    params: checkoutSchema,
    handler: async ({ projectId, branch, cwd }) => {
      await service.checkout(projectId, branch, cwd);
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/createBranch", {
    params: createBranchSchema,
    handler: async ({ projectId, name: branchName, startPoint, checkout, cwd }) => {
      await service.createBranch(projectId, branchName, {
        ...(startPoint !== undefined ? { startPoint } : {}),
        ...(checkout !== undefined ? { checkout } : {}),
        ...(cwd !== undefined ? { cwd } : {}),
      });
      return { ok: true as const };
    },
  });
  ctx.rpc.method("git/fetch", {
    params: projectOnlySchema,
    handler: async ({ projectId, cwd }) => ({ output: await service.fetch(projectId, cwd) }),
  });
  ctx.rpc.method("git/pull", {
    params: projectOnlySchema,
    handler: async ({ projectId, cwd }) => ({ output: await service.pull(projectId, cwd) }),
  });
  ctx.rpc.method("git/push", {
    params: pushSchema,
    handler: async ({ projectId, setUpstream, cwd }) => ({ output: await service.push(projectId, setUpstream, cwd) }),
  });
  ctx.rpc.method("git/worktrees", {
    params: worktreesOnlySchema,
    handler: async ({ projectId, includeUsage }) => ({ worktrees: await service.worktrees(projectId, includeUsage) }),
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
    handler: ({ projectId, path, force }) => service.removeWorktree(projectId, path, force),
  });
  ctx.rpc.method("git/createManagedWorktree", {
    params: createManagedWorktreeSchema,
    handler: ({ projectId, baseRef, slug }) =>
      service.createManagedWorktree(projectId, {
        ...(baseRef !== undefined ? { baseRef } : {}),
        ...(slug !== undefined ? { slug } : {}),
      }),
  });
  ctx.rpc.method("git/inspectWorktree", {
    params: inspectWorktreeSchema,
    handler: ({ projectId, path, baseBranch }) => service.inspectWorktree(projectId, path, baseBranch),
  });
  ctx.rpc.method("git/integrateWorktree", {
    params: integrateWorktreeSchema,
    handler: ({ projectId, path, targetBranch, strategy }) =>
      service.integrateWorktree(projectId, {
        path,
        ...(targetBranch !== undefined ? { targetBranch } : {}),
        strategy,
      }),
  });
  ctx.rpc.method("git/cleanupManagedWorktree", {
    params: cleanupManagedWorktreeSchema,
    handler: ({ projectId, path, ownerSessionId, deleteBranch, force, forceDeleteBranch, baseBranch }) =>
      service.cleanupManagedWorktree(projectId, {
        path,
        ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
        ...(deleteBranch !== undefined ? { deleteBranch } : {}),
        ...(force !== undefined ? { force } : {}),
        ...(forceDeleteBranch !== undefined ? { forceDeleteBranch } : {}),
        ...(baseBranch !== undefined ? { baseBranch } : {}),
      }),
  });
}
