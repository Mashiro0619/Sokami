// GitService: full Git workflow operations (status, diff, file & hunk staging, discard, AI commit message, branches, remotes, worktrees).

import { realpathSync } from "node:fs";
import { lstat, mkdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type ModelId, newId, type ProjectId, SokamiError } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { ProjectService } from "@sokami/host-projects";
import {
  buildSingleHunkPatch,
  parseBranchesOutput,
  parsePorcelainV2Status,
  parseUnifiedPatch,
  parseWorktreeListPorcelain,
} from "./parsers.ts";
import {
  type GitBranchesResult,
  type GitDiffResult,
  GitErrorCode,
  type GitIntegrateStrategy,
  type GitStatusResult,
  type GitWorktreeInfo,
  type ManagedWorktreeCreateResult,
  type ManagedWorktreeInspectResult,
  type ManagedWorktreeIntegrateResult,
} from "./protocol.ts";
import { runGit } from "./runner.ts";

const MAX_COMMIT_DIFF_CHARS = 16_000;
const MAX_UNTRACKED_DIFF_BYTES = 2 * 1024 * 1024;

// Rejects flag injection (`-...`), whitespace, control characters, and illegal Git ref syntax.
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentionally rejecting ASCII control chars in Git refs.
const ILLEGAL_REF_CHARS_RE = /[\x00-\x20\x7f~^:?*[\\]/;

function assertValidGitRef(raw: string, label: string): string {
  const value = raw.trim();
  if (
    value === "" ||
    value.startsWith("-") ||
    value.startsWith("/") ||
    value.endsWith("/") ||
    value.endsWith(".") ||
    value.endsWith(".lock") ||
    value.includes("..") ||
    value.includes("//") ||
    value.includes("@{") ||
    value === "@" ||
    ILLEGAL_REF_CHARS_RE.test(value)
  ) {
    throw new SokamiError(GitErrorCode.invalidArgs, `Invalid ${label}: "${raw}"`);
  }
  return value;
}

function canonicalFsKey(rawPath: string): string {
  let abs = resolve(rawPath);
  try {
    abs = realpathSync.native(abs);
  } catch {
    // Keep resolved path if directory was already pruned/deleted.
  }
  const normalized = abs.replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

export interface GitServiceDeps {
  projects: Pick<ProjectService, "get" | "add">;
  models: Pick<ModelService, "listProviders" | "getModel" | "stream">;
  getDefaultModelId(): ModelId | null;
  getDataDir?: () => string | undefined;
}

function sanitizeWorktreeSlug(raw?: string): string {
  const cleaned = (raw ?? "task")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 28);
  return cleaned === "" ? "task" : cleaned;
}

function cleanGitErr(stderr: string, fallback: string): string {
  const text = stderr.trim();
  return text === "" ? fallback : text;
}

function isSubPath(parent: string, child: string): boolean {
  const normParent = resolve(parent);
  const normChild = resolve(child);
  const cmpP = process.platform === "win32" ? normParent.toLowerCase() : normParent;
  const cmpC = process.platform === "win32" ? normChild.toLowerCase() : normChild;
  return cmpC === cmpP || cmpC.startsWith(`${cmpP}\\`) || cmpC.startsWith(`${cmpP}/`);
}

function isStrictSubPath(parent: string, child: string): boolean {
  return isSubPath(parent, child) && canonicalFsKey(parent) !== canonicalFsKey(child);
}

/** Verifies every existing segment from `rootDir` down to `targetPath` is free of symlinks/junctions. */
async function assertNoSymlinkBetween(rootDir: string, targetPath: string): Promise<void> {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(targetPath);
  if (!isSubPath(absRoot, absTarget)) {
    throw new SokamiError(GitErrorCode.invalidArgs, `Path "${targetPath}" escapes root "${rootDir}"`);
  }
  const rootLst = await lstat(absRoot).catch(() => null);
  if (rootLst?.isSymbolicLink()) {
    throw new SokamiError(GitErrorCode.invalidArgs, `Refusing to traverse symbolic link/junction "${absRoot}"`);
  }
  const rel = relative(absRoot, absTarget);
  if (rel === "" || rel === ".") return;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cursor = absRoot;
  for (const part of parts) {
    cursor = join(cursor, part);
    const lst = await lstat(cursor).catch(() => null);
    if (lst?.isSymbolicLink()) {
      throw new SokamiError(GitErrorCode.invalidArgs, `Refusing to traverse symbolic link/junction "${cursor}"`);
    }
  }
}

/** Returns true only if `candidate` exists as a non-symlink whose canonical realpath lies strictly inside `rootDir`. */
async function isSafeContainedFile(rootDir: string, candidate: string): Promise<boolean> {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(candidate);
  if (!isSubPath(absRoot, absTarget) || absTarget === absRoot) return false;
  try {
    await assertNoSymlinkBetween(absRoot, absTarget);
    const [realRoot, realTarget] = await Promise.all([realpath(absRoot), realpath(absTarget)]);
    return isSubPath(realRoot, realTarget) && realTarget !== realRoot;
  } catch {
    return false;
  }
}

/** Returns true when `candidate` is strictly inside `rootDir` and no ancestor segment is a symlink/junction. */
async function isSafeUnlinkTarget(rootDir: string, candidate: string): Promise<boolean> {
  const absRoot = resolve(rootDir);
  const absTarget = resolve(candidate);
  if (!isSubPath(absRoot, absTarget) || absTarget === absRoot) return false;
  const parentDir = dirname(absTarget);
  try {
    await assertNoSymlinkBetween(absRoot, parentDir);
    const [realRoot, realParent] = await Promise.all([realpath(absRoot), realpath(parentDir)]);
    const cmpRoot = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    const cmpParent = process.platform === "win32" ? realParent.toLowerCase() : realParent;
    if (cmpParent !== cmpRoot && !cmpParent.startsWith(`${cmpRoot}${sep}`)) return false;
    return true;
  } catch {
    return false;
  }
}

export class GitService extends Service {
  private readonly deps: GitServiceDeps;
  private readonly repoLeases = new Map<string, Promise<void>>();

  constructor(ctx: Context, deps: GitServiceDeps) {
    super(ctx, "git");
    this.deps = deps;
  }

  /** Serializes mutating checkout/worktree/merge operations per Git repository to avoid `.git/index.lock` races. */
  private async withRepoLease<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    const prev = this.repoLeases.get(repoKey) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = prev.catch(() => {}).then(() => next);
    this.repoLeases.set(repoKey, tail);
    await prev.catch(() => {});
    try {
      return await task();
    } finally {
      release();
      if (this.repoLeases.get(repoKey) === tail) {
        this.repoLeases.delete(repoKey);
      }
    }
  }

  private getProjectDir(projectId: ProjectId): string {
    const project = this.deps.projects.get(projectId);
    if (project === undefined || "removedAt" in project) {
      throw new SokamiError(GitErrorCode.projectNotFound, `Project "${projectId}" does not exist`, {
        details: { projectId },
      });
    }
    return project.path;
  }

  private async resolveMainRepoRoot(projectId: ProjectId): Promise<string | null> {
    const dir = this.getProjectDir(projectId);
    const res = await runGit(["rev-parse", "--show-toplevel"], { cwd: dir, readOnly: true });
    if (res.code !== 0) return null;
    const root = res.stdout.trim();
    return root === "" ? null : root;
  }

  /** Resolves the active Git working tree root for `projectId`, validating an optional `cwd` against registered worktrees. */
  private async resolveRepoRoot(projectId: ProjectId, cwdOverride?: string): Promise<string | null> {
    const mainRoot = await this.resolveMainRepoRoot(projectId);
    if (mainRoot === null) return null;
    if (cwdOverride === undefined || cwdOverride.trim() === "") return mainRoot;

    const targetKey = canonicalFsKey(cwdOverride);
    if (targetKey === canonicalFsKey(mainRoot)) return mainRoot;

    const wtRes = await runGit(["worktree", "list", "--porcelain"], { cwd: mainRoot, readOnly: true });
    if (wtRes.code === 0) {
      const known = parseWorktreeListPorcelain(wtRes.stdout);
      const matched = known.find((item) => canonicalFsKey(item.path) === targetKey);
      if (matched !== undefined) return matched.path;
    }
    throw new SokamiError(
      GitErrorCode.invalidArgs,
      `CWD "${cwdOverride}" is neither the project root nor a registered Git worktree of project "${projectId}"`,
    );
  }

  private async resolveRepoCommonDir(repoRoot: string): Promise<string> {
    const commonRes = await runGit(["rev-parse", "--git-common-dir"], { cwd: repoRoot, readOnly: true });
    if (commonRes.code === 0 && commonRes.stdout.trim() !== "") {
      return resolve(repoRoot, commonRes.stdout.trim());
    }
    return repoRoot;
  }

  private async resolveLeaseKey(repoRoot: string): Promise<string> {
    return canonicalFsKey(await this.resolveRepoCommonDir(repoRoot));
  }

  private getManagedPoolRoot(projectId: ProjectId, mainRoot: string): string {
    const dataDir = this.deps.getDataDir?.();
    return dataDir !== undefined && dataDir !== ""
      ? join(dataDir, "worktrees", projectId)
      : join(dirname(mainRoot), ".sokami-worktrees", projectId);
  }

  private async requireRepoRoot(projectId: ProjectId, cwdOverride?: string): Promise<string> {
    const root = await this.resolveRepoRoot(projectId, cwdOverride);
    if (root === null) {
      throw new SokamiError(GitErrorCode.notRepo, "Selected project is not a Git repository", {
        details: { projectId },
      });
    }
    return root;
  }

  async status(projectId: ProjectId, cwd?: string): Promise<GitStatusResult> {
    const root = await this.resolveRepoRoot(projectId, cwd);
    if (root === null) {
      return {
        isRepo: false,
        branch: "",
        detached: false,
        ahead: 0,
        behind: 0,
        staged: [],
        unstaged: [],
        untracked: [],
        conflicted: [],
      };
    }
    const res = await runGit(["status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"], {
      cwd: root,
      readOnly: true,
    });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git status failed"));
    }
    return parsePorcelainV2Status(res.stdout, root);
  }

  async diff(projectId: ProjectId, filePath: string, staged: boolean, cwd?: string): Promise<GitDiffResult> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const args = staged
      ? ["diff", "--cached", "--no-color", "--no-ext-diff", "--", filePath]
      : ["diff", "--no-color", "--no-ext-diff", "--", filePath];
    const res = await runGit(args, { cwd: root, readOnly: true });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git diff failed"));
    }

    if (res.stdout.trim() === "" && !staged) {
      // Check if untracked file: synthesize pure-addition hunk so users can inspect untracked files right in Git panel!
      const abs = resolve(root, filePath);
      if (await isSafeContainedFile(root, abs)) {
        const info = await stat(abs).catch(() => null);
        if (info?.isFile()) {
          if (info.size > MAX_UNTRACKED_DIFF_BYTES) {
            return { path: filePath, staged: false, binary: true, hunks: [] };
          }
          const bytes = await readFile(abs).catch(() => null);
          if (bytes !== null) {
            const isBin = bytes.subarray(0, 8192).includes(0);
            if (isBin) {
              return { path: filePath, staged: false, binary: true, hunks: [] };
            }
            const text = bytes.toString("utf8").replace(/\r\n/g, "\n");
            const lines = text === "" ? [] : text.endsWith("\n") ? text.slice(0, -1).split("\n") : text.split("\n");
            return {
              path: filePath,
              staged: false,
              binary: false,
              hunks:
                lines.length === 0
                  ? []
                  : [
                      {
                        oldStart: 0,
                        oldLines: 0,
                        newStart: 1,
                        newLines: lines.length,
                        lines: lines.map((line) => `+${line}`),
                      },
                    ],
            };
          }
        }
      }
    }

    const parsed = parseUnifiedPatch(res.stdout);
    return {
      path: filePath,
      staged,
      binary: parsed.binary,
      hunks: parsed.hunks.map((item) => item.hunk),
    };
  }

  async stage(
    projectId: ProjectId,
    options: { paths?: readonly string[]; all?: boolean; cwd?: string },
  ): Promise<void> {
    const root = await this.requireRepoRoot(projectId, options.cwd);
    const args = options.all === true ? ["add", "-A"] : ["add", "--", ...(options.paths ?? [])];
    if (options.all !== true && (options.paths === undefined || options.paths.length === 0)) return;
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const res = await runGit(args, { cwd: root });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git add failed"));
      }
    });
  }

  async unstage(
    projectId: ProjectId,
    options: { paths?: readonly string[]; all?: boolean; cwd?: string },
  ): Promise<void> {
    const root = await this.requireRepoRoot(projectId, options.cwd);
    if (options.all !== true && (options.paths === undefined || options.paths.length === 0)) return;
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      // Check if HEAD exists (initial unborn branch requires `git rm --cached`).
      const headCheck = await runGit(["rev-parse", "--verify", "HEAD"], { cwd: root, readOnly: true });
      const hasHead = headCheck.code === 0;

      let args: string[];
      if (hasHead) {
        args = options.all === true ? ["reset", "HEAD", "--"] : ["reset", "HEAD", "--", ...(options.paths ?? [])];
      } else {
        args =
          options.all === true
            ? ["rm", "--cached", "-r", "-q", "."]
            : ["rm", "--cached", "-q", "--", ...(options.paths ?? [])];
      }
      const res = await runGit(args, { cwd: root });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git unstage failed"));
      }
    });
  }

  async stageHunk(projectId: ProjectId, filePath: string, hunkIndex: number, cwd?: string): Promise<void> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const diffRes = await runGit(["diff", "--no-color", "--no-ext-diff", "--", filePath], {
        cwd: root,
        readOnly: true,
      });
      if (diffRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(diffRes.stderr, "git diff failed"));
      }
      const parsed = parseUnifiedPatch(diffRes.stdout);
      const patch = buildSingleHunkPatch(parsed, hunkIndex);
      if (patch === null) {
        throw new SokamiError(GitErrorCode.invalidArgs, `Hunk #${hunkIndex} not found for "${filePath}"`);
      }
      const applyRes = await runGit(["apply", "--cached", "--unidiff-zero", "--recount", "-"], {
        cwd: root,
        stdin: patch,
      });
      if (applyRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(applyRes.stderr, "git apply --cached failed"));
      }
    });
  }

  async unstageHunk(projectId: ProjectId, filePath: string, hunkIndex: number, cwd?: string): Promise<void> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const diffRes = await runGit(["diff", "--cached", "--no-color", "--no-ext-diff", "--", filePath], {
        cwd: root,
        readOnly: true,
      });
      if (diffRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(diffRes.stderr, "git diff --cached failed"));
      }
      const parsed = parseUnifiedPatch(diffRes.stdout);
      const patch = buildSingleHunkPatch(parsed, hunkIndex);
      if (patch === null) {
        throw new SokamiError(GitErrorCode.invalidArgs, `Staged hunk #${hunkIndex} not found for "${filePath}"`);
      }
      const applyRes = await runGit(["apply", "--cached", "-R", "--unidiff-zero", "--recount", "-"], {
        cwd: root,
        stdin: patch,
      });
      if (applyRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(applyRes.stderr, "git apply --cached -R failed"));
      }
    });
  }

  async discard(projectId: ProjectId, paths: readonly string[], cwd?: string): Promise<void> {
    if (paths.length === 0) return;
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const currentStatus = await this.status(projectId, cwd);
      const untrackedSet = new Set(currentStatus.untracked.map((item) => item.path));

      const trackedTargets: string[] = [];
      const untrackedTargets: string[] = [];
      for (const p of paths) {
        if (untrackedSet.has(p)) untrackedTargets.push(p);
        else trackedTargets.push(p);
      }

      if (trackedTargets.length > 0) {
        const res = await runGit(["checkout", "--", ...trackedTargets], { cwd: root });
        if (res.code !== 0) {
          throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git checkout -- failed"));
        }
      }

      for (const rel of untrackedTargets) {
        const abs = resolve(root, rel);
        if (!(await isSafeUnlinkTarget(root, abs))) continue;
        const lst = await lstat(abs).catch(() => null);
        if (lst === null) continue;
        // Never recursively follow symlinks; unlink symbolic links directly without descending.
        if (lst.isSymbolicLink()) {
          await rm(abs, { force: true });
        } else {
          await rm(abs, { recursive: true, force: true });
        }
      }
    });
  }

  async generateCommitMessage(projectId: ProjectId, explicitModelId?: ModelId, cwd?: string): Promise<string> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const diffRes = await runGit(["diff", "--cached", "--no-color", "--no-ext-diff"], { cwd: root, readOnly: true });
    const stagedDiff = diffRes.stdout.trim();
    if (stagedDiff === "") {
      throw new SokamiError(GitErrorCode.nothingToCommit, "No staged changes to describe");
    }

    const chosenModelId =
      explicitModelId ??
      this.deps.getDefaultModelId() ??
      this.deps.models.listProviders().flatMap((p) => p.models)[0]?.id;
    if (chosenModelId === undefined) {
      throw new SokamiError(GitErrorCode.noModel, "No model is configured for generating commit messages");
    }

    const logRes = await runGit(["log", "-n", "5", "--pretty=format:%s"], { cwd: root, readOnly: true });
    const recentCommits = logRes.code === 0 ? logRes.stdout.trim() : "";
    const truncatedDiff =
      stagedDiff.length > MAX_COMMIT_DIFF_CHARS
        ? `${stagedDiff.slice(0, MAX_COMMIT_DIFF_CHARS)}\n\n[...diff truncated...]`
        : stagedDiff;

    const systemPrompt = [
      "You write concise, accurate Git commit messages matching the repository's existing commit style (Conventional Commits such as `feat(scope): ...`, `fix: ...`).",
      "Return ONLY the commit message text with no surrounding markdown code fences or commentary.",
      "Keep the subject line under 72 characters. Match the language used in recent commits when clear.",
    ].join("\n");

    const userPrompt = [
      recentCommits !== "" ? `Recent commit subjects:\n${recentCommits}\n` : "",
      `Staged diff:\n${truncatedDiff}`,
    ]
      .filter(Boolean)
      .join("\n");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    timer.unref?.();

    let text = "";
    let streamError: string | null = null;
    try {
      for await (const event of this.deps.models.stream(
        {
          modelId: chosenModelId,
          reasoning: "off",
          system: systemPrompt,
          messages: [{ role: "user", text: userPrompt }],
          maxOutputTokens: 256,
        },
        controller.signal,
      )) {
        if (event.type === "text.delta") text += event.text;
        else if (event.type === "end" && event.output.outcome === "failed") {
          streamError = event.output.error?.message ?? "model request failed";
        }
      }
    } finally {
      clearTimeout(timer);
    }

    if (streamError !== null && text.trim() === "") {
      throw new SokamiError(GitErrorCode.commandFailed, streamError);
    }
    return text
      .trim()
      .replace(/^```[^\n]*\n?/, "")
      .replace(/\n?```$/, "")
      .trim();
  }

  async commit(
    projectId: ProjectId,
    message: string,
    amend = false,
    cwd?: string,
  ): Promise<{ sha: string; summary: string }> {
    const trimmed = message.trim();
    if (trimmed === "") {
      throw new SokamiError(GitErrorCode.invalidArgs, "Commit message cannot be empty");
    }
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    return this.withRepoLease(leaseKey, async () => {
      const args = amend ? ["commit", "--amend", "-m", trimmed] : ["commit", "-m", trimmed];
      const res = await runGit(args, { cwd: root });
      if (res.code !== 0) {
        const err = cleanGitErr(res.stderr || res.stdout, "git commit failed");
        if (/nothing to commit/i.test(err)) {
          throw new SokamiError(GitErrorCode.nothingToCommit, err);
        }
        throw new SokamiError(GitErrorCode.commandFailed, err);
      }
      const shaRes = await runGit(["rev-parse", "--short", "HEAD"], { cwd: root, readOnly: true });
      return {
        sha: shaRes.stdout.trim(),
        summary: trimmed.split(/\r?\n/, 1)[0] ?? trimmed,
      };
    });
  }

  async branches(projectId: ProjectId, cwd?: string): Promise<GitBranchesResult> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const res = await runGit(
      [
        "for-each-ref",
        "--sort=-committerdate",
        "--format=%(HEAD)\t%(refname:short)\t%(objectname:short)\t%(upstream:short)\t%(upstream:track)",
        "refs/heads",
      ],
      { cwd: root, readOnly: true },
    );
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git branch list failed"));
    }
    const list = parseBranchesOutput(res.stdout);
    const active = list.find((item) => item.current);
    return {
      current: active?.name ?? "HEAD",
      detached: active === undefined,
      branches: list,
    };
  }

  async checkout(projectId: ProjectId, branch: string, cwd?: string): Promise<void> {
    const safeBranch = assertValidGitRef(branch, "branch name");
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const res = await runGit(["checkout", safeBranch], { cwd: root });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, `git checkout ${safeBranch} failed`));
      }
    });
  }

  async createBranch(
    projectId: ProjectId,
    name: string,
    options?: { startPoint?: string; checkout?: boolean; cwd?: string },
  ): Promise<void> {
    const safeName = assertValidGitRef(name, "branch name");
    const safeStart =
      options?.startPoint !== undefined && options.startPoint.trim() !== ""
        ? assertValidGitRef(options.startPoint, "start point")
        : undefined;
    const root = await this.requireRepoRoot(projectId, options?.cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const checkout = options?.checkout ?? true;
      const args = checkout
        ? ["checkout", "-b", safeName, ...(safeStart !== undefined ? [safeStart] : [])]
        : ["branch", safeName, ...(safeStart !== undefined ? [safeStart] : [])];
      const res = await runGit(args, { cwd: root });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, `create branch ${safeName} failed`));
      }
    });
  }

  async fetch(projectId: ProjectId, cwd?: string): Promise<string> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const res = await runGit(["fetch", "--prune"], { cwd: root, timeoutMs: 60_000 });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git fetch failed"));
    }
    return (res.stdout + res.stderr).trim();
  }

  async pull(projectId: ProjectId, cwd?: string): Promise<string> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    return this.withRepoLease(leaseKey, async () => {
      const res = await runGit(["pull"], { cwd: root, timeoutMs: 60_000 });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git pull failed"));
      }
      return (res.stdout + res.stderr).trim();
    });
  }

  async push(projectId: ProjectId, setUpstream = false, cwd?: string): Promise<string> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    return this.withRepoLease(leaseKey, async () => {
      let args = ["push"];
      if (setUpstream) {
        const branchRes = await runGit(["rev-parse", "--abbrev-ref", "HEAD"], { cwd: root, readOnly: true });
        const current = branchRes.stdout.trim();
        if (current !== "" && current !== "HEAD") {
          args = ["push", "-u", "origin", current];
        }
      }
      const res = await runGit(args, { cwd: root, timeoutMs: 60_000 });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git push failed"));
      }
      return (res.stdout + res.stderr).trim();
    });
  }

  async worktrees(projectId: ProjectId): Promise<GitWorktreeInfo[]> {
    const root = await this.requireRepoRoot(projectId);
    const res = await runGit(["worktree", "list", "--porcelain"], { cwd: root, readOnly: true });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git worktree list failed"));
    }
    return parseWorktreeListPorcelain(res.stdout);
  }

  async createWorktree(
    projectId: ProjectId,
    input: { path: string; branch: string; createBranch?: boolean; registerAsProject?: boolean },
  ): Promise<{ readonly path: string; readonly projectId?: ProjectId }> {
    const safeBranch = assertValidGitRef(input.branch, "worktree branch");
    const root = await this.requireRepoRoot(projectId);
    const leaseKey = await this.resolveLeaseKey(root);
    return this.withRepoLease(leaseKey, async () => {
      const targetPath = isAbsolute(input.path) ? resolve(input.path) : resolve(dirname(root), input.path);
      const args =
        input.createBranch === true
          ? ["worktree", "add", "-b", safeBranch, "--", targetPath]
          : ["worktree", "add", "--", targetPath, safeBranch];
      const res = await runGit(args, { cwd: root });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git worktree add failed"));
      }
      let addedProjectId: ProjectId | undefined;
      if (input.registerAsProject === true) {
        const added = await this.deps.projects.add({ path: targetPath });
        addedProjectId = added.project.id;
      }
      return {
        path: targetPath,
        ...(addedProjectId !== undefined ? { projectId: addedProjectId } : {}),
      };
    });
  }

  async removeWorktree(projectId: ProjectId, targetPath: string, force = false): Promise<void> {
    const root = await this.requireRepoRoot(projectId);
    const commonDir = await this.resolveRepoCommonDir(root);
    await this.withRepoLease(canonicalFsKey(commonDir), async () => {
      const knownWorktrees = await this.worktrees(projectId);
      const targetKey = canonicalFsKey(targetPath);
      const matched = knownWorktrees.find((item) => canonicalFsKey(item.path) === targetKey);
      if (matched === undefined) {
        throw new SokamiError(
          GitErrorCode.invalidArgs,
          `Path "${targetPath}" is not a registered worktree of this repository`,
        );
      }
      if (matched.main || canonicalFsKey(matched.path) === canonicalFsKey(root)) {
        throw new SokamiError(GitErrorCode.invalidArgs, "Cannot remove the main or active project repository worktree");
      }

      const args = force
        ? ["--git-dir", commonDir, "worktree", "remove", "--force", "--", matched.path]
        : ["--git-dir", commonDir, "worktree", "remove", "--", matched.path];
      const res = await runGit(args, { cwd: commonDir });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git worktree remove failed"));
      }
    });
  }

  /**
   * Allocates an isolated managed Git worktree under `<dataDir>/worktrees/<projectId>/<wkt_short>`
   * on a fresh branch `sokami/<slug>-<short8>`, serialized per repository via common-dir lease.
   */
  async createManagedWorktree(
    projectId: ProjectId,
    input?: { baseRef?: string; slug?: string },
  ): Promise<ManagedWorktreeCreateResult> {
    const mainRoot = await this.requireRepoRoot(projectId);
    const leaseKey = await this.resolveLeaseKey(mainRoot);

    return this.withRepoLease(leaseKey, async () => {
      const mainStatus = await this.status(projectId);
      const mainDirtyWarning =
        mainStatus.staged.length > 0 || mainStatus.unstaged.length > 0 || mainStatus.untracked.length > 0;

      const baseBranch =
        input?.baseRef !== undefined && input.baseRef.trim() !== ""
          ? assertValidGitRef(input.baseRef, "base ref")
          : mainStatus.branch !== "" && !mainStatus.detached
            ? mainStatus.branch
            : (mainStatus.headSha ?? "HEAD");

      const worktreeId = newId("wkt", Date.now());
      const shortId = worktreeId.slice(-8);
      const slug = sanitizeWorktreeSlug(input?.slug);
      const branch = `sokami/${slug}-${shortId}`;

      const poolRoot = this.getManagedPoolRoot(projectId, mainRoot);
      await mkdir(poolRoot, { recursive: true });
      const targetPath = join(poolRoot, shortId);

      const addRes = await runGit(["worktree", "add", "-b", branch, "--", targetPath, baseBranch], {
        cwd: mainRoot,
        timeoutMs: 120_000,
      });
      if (addRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(addRes.stderr, "git worktree add failed"));
      }
      const headRes = await runGit(["rev-parse", "--short", "HEAD"], { cwd: targetPath, readOnly: true });
      return {
        worktreeId,
        path: targetPath,
        branch,
        baseBranch,
        headSha: headRes.stdout.trim(),
        mainDirtyWarning,
      };
    });
  }

  /** Summarizes commits ahead/behind, dirty/untracked count, changed files, and diff stats of a managed worktree. */
  async inspectWorktree(
    projectId: ProjectId,
    worktreePath: string,
    explicitBaseBranch?: string,
  ): Promise<ManagedWorktreeInspectResult> {
    const wtRoot = await this.requireRepoRoot(projectId, worktreePath);
    const mainStatus = await this.status(projectId);
    const wtStatus = await this.status(projectId, wtRoot);
    const baseBranch =
      explicitBaseBranch !== undefined && explicitBaseBranch.trim() !== ""
        ? assertValidGitRef(explicitBaseBranch, "base branch")
        : mainStatus.branch !== "" && !mainStatus.detached
          ? mainStatus.branch
          : (mainStatus.headSha ?? "HEAD");

    let aheadCount = 0;
    let behindCount = 0;
    const revRes = await runGit(["rev-list", "--left-right", "--count", `${baseBranch}...HEAD`], {
      cwd: wtRoot,
      readOnly: true,
    });
    if (revRes.code === 0) {
      const [behindRaw, aheadRaw] = revRes.stdout.trim().split(/\s+/);
      behindCount = Number.parseInt(behindRaw ?? "0", 10) || 0;
      aheadCount = Number.parseInt(aheadRaw ?? "0", 10) || 0;
    }

    const nameStatusRes = await runGit(["diff", "--name-status", `${baseBranch}...HEAD`], {
      cwd: wtRoot,
      readOnly: true,
    });
    const changedMap = new Map<string, string>();
    if (nameStatusRes.code === 0) {
      for (const line of nameStatusRes.stdout.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed === "") continue;
        const [st, ...rest] = trimmed.split("\t");
        const statusCode = st ?? "M";
        const rel =
          (statusCode.startsWith("R") || statusCode.startsWith("C")) && rest.length >= 2
            ? (rest[1] ?? "").trim()
            : rest.join("\t").trim();
        if (rel !== "") changedMap.set(rel, statusCode);
      }
    }
    for (const entry of [...wtStatus.staged, ...wtStatus.unstaged]) {
      changedMap.set(entry.path, entry.status);
    }
    for (const entry of wtStatus.untracked) {
      changedMap.set(entry.path, "untracked");
    }

    // Compare against merge-base -> working tree so diffStat covers committed + staged + unstaged edits accurately.
    const mergeBaseRes = await runGit(["merge-base", baseBranch, "HEAD"], { cwd: wtRoot, readOnly: true });
    const diffStatArgs =
      mergeBaseRes.code === 0 && mergeBaseRes.stdout.trim() !== ""
        ? ["diff", "--stat", mergeBaseRes.stdout.trim()]
        : ["diff", "--stat", `${baseBranch}...HEAD`];
    const diffStatRes = await runGit(diffStatArgs, { cwd: wtRoot, readOnly: true });
    return {
      path: wtRoot,
      branch: wtStatus.branch,
      baseBranch,
      aheadCount,
      behindCount,
      dirtyCount: wtStatus.staged.length + wtStatus.unstaged.length + wtStatus.conflicted.length,
      untrackedCount: wtStatus.untracked.length,
      changedFiles: [...changedMap.entries()].map(([path, status]) => ({ path, status })),
      diffStat: diffStatRes.stdout.trim(),
    };
  }

  /** Safely integrates changes from a worktree branch into `targetBranch` (or main worktree's current branch). */
  async integrateWorktree(
    projectId: ProjectId,
    input: { path: string; targetBranch?: string; strategy: GitIntegrateStrategy },
  ): Promise<ManagedWorktreeIntegrateResult> {
    const mainRoot = await this.requireRepoRoot(projectId);
    const wtRoot = await this.requireRepoRoot(projectId, input.path);
    if (canonicalFsKey(wtRoot) === canonicalFsKey(mainRoot)) {
      throw new SokamiError(GitErrorCode.invalidArgs, "Cannot integrate the main worktree into itself");
    }

    const leaseKey = await this.resolveLeaseKey(mainRoot);
    return this.withRepoLease(leaseKey, async () => {
      const mainStatus = await this.status(projectId);
      if (mainStatus.staged.length > 0 || mainStatus.unstaged.length > 0 || mainStatus.conflicted.length > 0) {
        throw new SokamiError(
          GitErrorCode.dirtyWorktree,
          "Main worktree has uncommitted changes; commit or stash them before integrating a worktree branch",
        );
      }

      const wtStatus = await this.status(projectId, wtRoot);
      const wtDirtyCount =
        wtStatus.staged.length + wtStatus.unstaged.length + wtStatus.untracked.length + wtStatus.conflicted.length;
      if (wtDirtyCount > 0) {
        throw new SokamiError(
          GitErrorCode.dirtyWorktree,
          `Worktree has ${wtDirtyCount} uncommitted or untracked file(s); commit or discard them before integrating`,
        );
      }

      const sourceBranch = wtStatus.branch;
      if (sourceBranch === "" || wtStatus.detached) {
        throw new SokamiError(GitErrorCode.invalidArgs, "Worktree is not on a named branch");
      }

      const explicitTarget = input.targetBranch?.trim() ?? "";
      if (explicitTarget === "" && mainStatus.detached) {
        throw new SokamiError(
          GitErrorCode.invalidArgs,
          "Main worktree is in detached HEAD state; specify a target branch or check out a branch first",
        );
      }
      const targetBranch =
        explicitTarget !== "" ? assertValidGitRef(explicitTarget, "target branch") : mainStatus.branch;
      if (targetBranch === "" || targetBranch === sourceBranch) {
        throw new SokamiError(GitErrorCode.invalidArgs, "Target branch is invalid or identical to worktree branch");
      }

      const preExistingUntracked = new Set(mainStatus.untracked.map((item) => item.path));
      const previousRef = mainStatus.detached ? (mainStatus.headSha ?? "HEAD") : mainStatus.branch;
      const gitDirRes = await runGit(["rev-parse", "--git-dir"], { cwd: mainRoot, readOnly: true });
      const mainGitDir =
        gitDirRes.code === 0 && gitDirRes.stdout.trim() !== "" ? resolve(mainRoot, gitDirRes.stdout.trim()) : mainRoot;

      let switchedBranch = false;
      if (mainStatus.detached || mainStatus.branch !== targetBranch) {
        const co = await runGit(["checkout", targetBranch], { cwd: mainRoot });
        if (co.code !== 0) {
          throw new SokamiError(
            GitErrorCode.commandFailed,
            cleanGitErr(co.stderr, `git checkout ${targetBranch} failed`),
          );
        }
        switchedBranch = true;
      }

      const collectConflicts = async (): Promise<string[]> => {
        const c = await runGit(["diff", "--name-only", "--diff-filter=U"], { cwd: mainRoot, readOnly: true });
        return c.stdout
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
      };

      const rollbackMainWorkingTree = async (): Promise<void> => {
        await runGit(["reset", "--hard", "HEAD"], { cwd: mainRoot }).catch(() => {});
        await rm(join(mainGitDir, "SQUASH_MSG"), { force: true }).catch(() => {});
        const postStatus = await this.status(projectId).catch(() => null);
        if (postStatus !== null) {
          for (const item of postStatus.untracked) {
            if (preExistingUntracked.has(item.path)) continue;
            const abs = resolve(mainRoot, item.path);
            if (await isSafeUnlinkTarget(mainRoot, abs)) {
              await rm(abs, { recursive: true, force: true }).catch(() => {});
            }
          }
        }
      };

      const restoreBranchIfSwitched = async (): Promise<void> => {
        if (switchedBranch && previousRef !== "") {
          await runGit(["checkout", previousRef], { cwd: mainRoot }).catch(() => {});
          switchedBranch = false;
        }
      };

      try {
        if (input.strategy === "merge") {
          const res = await runGit(["merge", "--no-ff", "-m", `Merge worktree branch ${sourceBranch}`, sourceBranch], {
            cwd: mainRoot,
          });
          if (res.code !== 0) {
            const conflicts = await collectConflicts();
            await runGit(["merge", "--abort"], { cwd: mainRoot }).catch(() => {});
            await restoreBranchIfSwitched();
            return {
              ok: false,
              strategy: input.strategy,
              targetBranch,
              ...(conflicts.length > 0 ? { conflicts } : {}),
              message: cleanGitErr(res.stderr || res.stdout, "Merge encountered conflicts and was cleanly aborted"),
            };
          }
        } else if (input.strategy === "squash") {
          const sq = await runGit(["merge", "--squash", sourceBranch], { cwd: mainRoot });
          if (sq.code !== 0) {
            const conflicts = await collectConflicts();
            await rollbackMainWorkingTree();
            await restoreBranchIfSwitched();
            return {
              ok: false,
              strategy: input.strategy,
              targetBranch,
              ...(conflicts.length > 0 ? { conflicts } : {}),
              message: cleanGitErr(
                sq.stderr || sq.stdout,
                "Squash merge encountered conflicts and was cleanly aborted",
              ),
            };
          }
          const commitRes = await runGit(["commit", "-m", `Squash worktree branch ${sourceBranch}`], { cwd: mainRoot });
          if (commitRes.code !== 0) {
            await rollbackMainWorkingTree();
            await restoreBranchIfSwitched();
            return {
              ok: false,
              strategy: input.strategy,
              targetBranch,
              message: cleanGitErr(commitRes.stderr || commitRes.stdout, "Nothing to commit from squash merge"),
            };
          }
        } else if (input.strategy === "cherry_pick") {
          const cp = await runGit(["cherry-pick", `${targetBranch}..${sourceBranch}`], { cwd: mainRoot });
          if (cp.code !== 0) {
            const conflicts = await collectConflicts();
            await runGit(["cherry-pick", "--abort"], { cwd: mainRoot }).catch(() => {});
            await restoreBranchIfSwitched();
            return {
              ok: false,
              strategy: input.strategy,
              targetBranch,
              ...(conflicts.length > 0 ? { conflicts } : {}),
              message: cleanGitErr(cp.stderr || cp.stdout, "Cherry-pick encountered conflicts and was cleanly aborted"),
            };
          }
        } else {
          // `patch`: apply combined diff into main worktree working tree without committing automatically.
          const diffRes = await runGit(["diff", "--binary", `${targetBranch}...${sourceBranch}`], {
            cwd: mainRoot,
            readOnly: true,
          });
          if (diffRes.code !== 0) {
            await restoreBranchIfSwitched();
            throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(diffRes.stderr, "git diff failed"));
          }
          if (diffRes.stdout.trim() === "") {
            return { ok: true, strategy: input.strategy, targetBranch, message: "No diff to apply" };
          }
          const applyRes = await runGit(["apply", "--3way", "-"], { cwd: mainRoot, stdin: diffRes.stdout });
          if (applyRes.code !== 0) {
            const conflicts = await collectConflicts();
            await rollbackMainWorkingTree();
            await restoreBranchIfSwitched();
            return {
              ok: false,
              strategy: input.strategy,
              targetBranch,
              ...(conflicts.length > 0 ? { conflicts } : {}),
              message: cleanGitErr(applyRes.stderr, "Patch apply failed and working tree was cleanly restored"),
            };
          }
          return {
            ok: true,
            strategy: input.strategy,
            targetBranch,
            message: `Applied patch from ${sourceBranch} to ${targetBranch} working tree`,
          };
        }

        const shaRes = await runGit(["rev-parse", "--short", "HEAD"], { cwd: mainRoot, readOnly: true });
        return {
          ok: true,
          strategy: input.strategy,
          targetBranch,
          mergedSha: shaRes.stdout.trim(),
          message: `Integrated ${sourceBranch} into ${targetBranch} via ${input.strategy}`,
        };
      } catch (error) {
        await rollbackMainWorkingTree().catch(() => {});
        await restoreBranchIfSwitched().catch(() => {});
        throw error;
      }
    });
  }

  /**
   * Removes a managed worktree with strict pool ownership & symlink/junction guards: verifies non-main registration
   * strictly inside the managed pool, checks all ancestors for symlinks, verifies clean status (unless `force`),
   * runs via `--git-dir <commonDir>` from `commonDir` to avoid Windows handle locks, prunes, and only deletes
   * `sokami/*` branches.
   */
  async cleanupManagedWorktree(
    projectId: ProjectId,
    input: { path: string; deleteBranch?: boolean; force?: boolean },
  ): Promise<{ ok: true; branchDeleted: boolean }> {
    const mainRoot = await this.requireRepoRoot(projectId);
    const commonDir = await this.resolveRepoCommonDir(mainRoot);
    return this.withRepoLease(canonicalFsKey(commonDir), async () => {
      const knownWorktrees = await this.worktrees(projectId);
      const targetKey = canonicalFsKey(input.path);
      const matched = knownWorktrees.find((item) => canonicalFsKey(item.path) === targetKey);
      if (matched === undefined) {
        throw new SokamiError(
          GitErrorCode.invalidArgs,
          `Path "${input.path}" is not a registered worktree of this repository`,
        );
      }
      if (matched.main || canonicalFsKey(matched.path) === canonicalFsKey(mainRoot)) {
        throw new SokamiError(GitErrorCode.invalidArgs, "Cannot remove the main or active project repository worktree");
      }

      const poolRoot = this.getManagedPoolRoot(projectId, mainRoot);
      if (!isStrictSubPath(poolRoot, matched.path)) {
        throw new SokamiError(
          GitErrorCode.invalidArgs,
          `Refusing to clean up worktree outside Sokami managed pool: "${matched.path}"`,
        );
      }

      // Ancestor + leaf NTFS junction / symbolic link guard: never recursively delete through a symlink!
      await assertNoSymlinkBetween(poolRoot, matched.path);
      const lst = await lstat(matched.path).catch(() => null);

      if (input.force !== true && lst !== null) {
        const wtStatus = await this.status(projectId, matched.path);
        const dirtyCount =
          wtStatus.staged.length + wtStatus.unstaged.length + wtStatus.untracked.length + wtStatus.conflicted.length;
        if (dirtyCount > 0) {
          throw new SokamiError(
            GitErrorCode.dirtyWorktree,
            `Worktree has ${dirtyCount} uncommitted or untracked file(s); commit, integrate, or pass force=true`,
          );
        }
      }

      const removeArgs =
        input.force === true
          ? ["--git-dir", commonDir, "worktree", "remove", "--force", "--", matched.path]
          : ["--git-dir", commonDir, "worktree", "remove", "--", matched.path];
      const remRes = await runGit(removeArgs, { cwd: commonDir, timeoutMs: 60_000 });
      if (remRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(remRes.stderr, "git worktree remove failed"));
      }
      await runGit(["--git-dir", commonDir, "worktree", "prune"], { cwd: commonDir }).catch(() => {});

      let branchDeleted = false;
      if (input.deleteBranch === true && matched.branch !== null && matched.branch.startsWith("sokami/")) {
        const delFlag = input.force === true ? "-D" : "-d";
        const brRes = await runGit(["--git-dir", commonDir, "branch", delFlag, "--", matched.branch], {
          cwd: commonDir,
        });
        branchDeleted = brRes.code === 0;
      }
      return { ok: true, branchDeleted };
    });
  }
}
