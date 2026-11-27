// GitService: full Git workflow operations (status, diff, file & hunk staging, discard, AI commit message, branches, remotes, worktrees).

import { realpathSync } from "node:fs";
import { readFile, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, resolve } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { type ModelId, type ProjectId, SokamiError } from "@sokami/contracts";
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
  type GitStatusResult,
  type GitWorktreeInfo,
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

export class GitService extends Service {
  private readonly deps: GitServiceDeps;

  constructor(ctx: Context, deps: GitServiceDeps) {
    super(ctx, "git");
    this.deps = deps;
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

  private async resolveRepoRoot(projectId: ProjectId): Promise<string | null> {
    const dir = this.getProjectDir(projectId);
    const res = await runGit(["rev-parse", "--show-toplevel"], { cwd: dir, readOnly: true });
    if (res.code !== 0) return null;
    const root = res.stdout.trim();
    return root === "" ? null : root;
  }

  private async requireRepoRoot(projectId: ProjectId): Promise<string> {
    const root = await this.resolveRepoRoot(projectId);
    if (root === null) {
      throw new SokamiError(GitErrorCode.notRepo, "Selected project is not a Git repository", {
        details: { projectId },
      });
    }
    return root;
  }

  async status(projectId: ProjectId): Promise<GitStatusResult> {
    const root = await this.resolveRepoRoot(projectId);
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

  async diff(projectId: ProjectId, filePath: string, staged: boolean): Promise<GitDiffResult> {
    const root = await this.requireRepoRoot(projectId);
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
      if (isSubPath(root, abs)) {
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

  async stage(projectId: ProjectId, options: { paths?: readonly string[]; all?: boolean }): Promise<void> {
    const root = await this.requireRepoRoot(projectId);
    const args = options.all === true ? ["add", "-A"] : ["add", "--", ...(options.paths ?? [])];
    if (options.all !== true && (options.paths === undefined || options.paths.length === 0)) return;
    const res = await runGit(args, { cwd: root });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git add failed"));
    }
  }

  async unstage(projectId: ProjectId, options: { paths?: readonly string[]; all?: boolean }): Promise<void> {
    const root = await this.requireRepoRoot(projectId);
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
    if (options.all !== true && (options.paths === undefined || options.paths.length === 0)) return;
    const res = await runGit(args, { cwd: root });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git unstage failed"));
    }
  }

  async stageHunk(projectId: ProjectId, filePath: string, hunkIndex: number): Promise<void> {
    const root = await this.requireRepoRoot(projectId);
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
  }

  async unstageHunk(projectId: ProjectId, filePath: string, hunkIndex: number): Promise<void> {
    const root = await this.requireRepoRoot(projectId);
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
  }

  async discard(projectId: ProjectId, paths: readonly string[]): Promise<void> {
    if (paths.length === 0) return;
    const root = await this.requireRepoRoot(projectId);
    const currentStatus = await this.status(projectId);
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
      if (!isSubPath(root, abs) || abs === resolve(root)) continue;
      await rm(abs, { recursive: true, force: true });
    }
  }

  async generateCommitMessage(projectId: ProjectId, explicitModelId?: ModelId): Promise<string> {
    const root = await this.requireRepoRoot(projectId);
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

  async commit(projectId: ProjectId, message: string, amend = false): Promise<{ sha: string; summary: string }> {
    const trimmed = message.trim();
    if (trimmed === "") {
      throw new SokamiError(GitErrorCode.invalidArgs, "Commit message cannot be empty");
    }
    const root = await this.requireRepoRoot(projectId);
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
  }

  async branches(projectId: ProjectId): Promise<GitBranchesResult> {
    const root = await this.requireRepoRoot(projectId);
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

  async checkout(projectId: ProjectId, branch: string): Promise<void> {
    const safeBranch = assertValidGitRef(branch, "branch name");
    const root = await this.requireRepoRoot(projectId);
    const res = await runGit(["checkout", safeBranch], { cwd: root });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, `git checkout ${safeBranch} failed`));
    }
  }

  async createBranch(
    projectId: ProjectId,
    name: string,
    options?: { startPoint?: string; checkout?: boolean },
  ): Promise<void> {
    const safeName = assertValidGitRef(name, "branch name");
    const safeStart =
      options?.startPoint !== undefined && options.startPoint.trim() !== ""
        ? assertValidGitRef(options.startPoint, "start point")
        : undefined;
    const root = await this.requireRepoRoot(projectId);
    const checkout = options?.checkout ?? true;
    const args = checkout
      ? ["checkout", "-b", safeName, ...(safeStart !== undefined ? [safeStart] : [])]
      : ["branch", safeName, ...(safeStart !== undefined ? [safeStart] : [])];
    const res = await runGit(args, { cwd: root });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, `create branch ${safeName} failed`));
    }
  }

  async fetch(projectId: ProjectId): Promise<string> {
    const root = await this.requireRepoRoot(projectId);
    const res = await runGit(["fetch", "--prune"], { cwd: root, timeoutMs: 60_000 });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git fetch failed"));
    }
    return (res.stdout + res.stderr).trim();
  }

  async pull(projectId: ProjectId): Promise<string> {
    const root = await this.requireRepoRoot(projectId);
    const res = await runGit(["pull"], { cwd: root, timeoutMs: 60_000 });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git pull failed"));
    }
    return (res.stdout + res.stderr).trim();
  }

  async push(projectId: ProjectId, setUpstream = false): Promise<string> {
    const root = await this.requireRepoRoot(projectId);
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
  }

  async removeWorktree(projectId: ProjectId, targetPath: string, force = false): Promise<void> {
    const root = await this.requireRepoRoot(projectId);
    const knownWorktrees = await this.worktrees(projectId);
    const targetKey = canonicalFsKey(targetPath);
    const matched = knownWorktrees.find((item) => canonicalFsKey(item.path) === targetKey);
    if (matched === undefined) {
      throw new SokamiError(
        GitErrorCode.invalidArgs,
        `Path "${targetPath}" is not a registered worktree of this repository`,
      );
    }
    if (matched.main) {
      throw new SokamiError(GitErrorCode.invalidArgs, "Cannot remove the main repository worktree");
    }

    // Use the repository commonDir parent (or main worktree root) as cwd so Windows never locks the target worktree directory.
    const commonRes = await runGit(["rev-parse", "--git-common-dir"], { cwd: root, readOnly: true });
    const commonDir =
      commonRes.code === 0 && commonRes.stdout.trim() !== "" ? resolve(root, commonRes.stdout.trim()) : root;
    const safeCwd = dirname(commonDir);

    const args = force
      ? ["worktree", "remove", "--force", "--", matched.path]
      : ["worktree", "remove", "--", matched.path];
    const res = await runGit(args, { cwd: safeCwd });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git worktree remove failed"));
    }
  }
}
