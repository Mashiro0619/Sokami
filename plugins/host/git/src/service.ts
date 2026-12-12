// GitService: full Git workflow operations (status, diff, file & hunk staging, discard, AI commit message, branches, remotes, worktrees).

import { existsSync, lstatSync, realpathSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, rmdir, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { type Context, Service } from "@deepseek-ai/cordis";
import { KeyedMutex, type ModelId, newId, type ProjectId, type SessionId, SokamiError } from "@sokami/contracts";
import type { ModelService } from "@sokami/host-models";
import type { AssistantOutcome } from "@sokami/host-models/protocol";
import type { ProjectService } from "@sokami/host-projects";
import { chunkArgvPaths as chunkGitPaths } from "@sokami/process-tree";
import {
  buildSingleHunkPatch,
  computeHunkHash,
  parseBranchesOutput,
  parsePorcelainV2Status,
  parseUnifiedPatch,
  parseWorktreeListPorcelain,
} from "./parsers.ts";
import {
  type GeneratedCommitMessage,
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
import { stagedMessageContext, stagedSnapshot, verifyStagedSnapshot } from "./staged-message.ts";
import {
  backupWorktreeRef,
  checkBranchIntegrated,
  computeWorktreeHashPort,
  copyWorktreeIgnoredFiles,
  deleteBranchCas,
  drainWorktreeTrash,
  stageWorktreeToTrash,
  stopFsmonitorDaemon,
} from "./worktree-extras.ts";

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
    // Expand any existing Windows 8.3 ancestor segments even when the leaf was already pruned/deleted.
    abs = expandWin83ShortPath(abs);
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

/** Resolves the exact on-disk relative path casing under `root` without following symlinks/junctions. */
async function isDirectoryCaseInsensitive(gitDir: string): Promise<boolean> {
  const upper = await lstat(join(gitDir, "HEAD"), { bigint: true }).catch(() => null);
  if (upper === null) return process.platform === "win32";
  const lower = await lstat(join(gitDir, "head"), { bigint: true }).catch(() => null);
  return lower !== null && upper.dev === lower.dev && upper.ino === lower.ino;
}

async function exactDiskRelativePath(
  root: string,
  relPath: string,
  caseInsensitive: boolean = process.platform === "win32",
): Promise<string | null> {
  const parts = relPath.split("/").filter((s) => s !== "");
  if (parts.length === 0) return null;
  let current = resolve(root);
  const resolvedParts: string[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    let entries: string[];
    try {
      entries = await readdir(current);
    } catch {
      return null;
    }
    const exact = entries.find((e) => e === part);
    const matched =
      exact ?? (caseInsensitive ? entries.find((e) => e.toLowerCase() === part.toLowerCase()) : undefined);
    if (matched === undefined) return null;
    resolvedParts.push(matched);
    current = join(current, matched);
    if (i < parts.length - 1) {
      const st = await lstat(current).catch(() => null);
      if (st === null || st.isSymbolicLink() || !st.isDirectory()) return null;
    }
  }
  return resolvedParts.join("/");
}

/** True on case-insensitive filesystems only when `addedRel` refers to the exact same on-disk entry currently named `deletedRel`. */
async function isSameCaseInsensitiveAlias(
  root: string,
  addedRel: string,
  deletedRel: string,
  caseInsensitive: boolean = process.platform === "win32",
): Promise<boolean> {
  if (!caseInsensitive) return false;
  const [addedSt, deletedSt] = await Promise.all([
    lstat(resolve(root, addedRel), { bigint: true }).catch(() => null),
    lstat(resolve(root, deletedRel), { bigint: true }).catch(() => null),
  ]);
  if (addedSt === null || deletedSt === null) return false;
  if (addedSt.isDirectory() || deletedSt.isDirectory()) return false;
  if (addedSt.dev !== deletedSt.dev || addedSt.ino !== deletedSt.ino) return false;
  const actual = await exactDiskRelativePath(root, addedRel, caseInsensitive);
  return actual === deletedRel;
}

function isCaseVariantOfRename(actualRel: string, origRel: string, addedRel: string): boolean {
  const actualParts = actualRel.split("/");
  const origParts = origRel.split("/");
  const addedParts = addedRel.split("/");
  if (actualParts.length !== origParts.length || actualParts.length !== addedParts.length) return false;
  return actualParts.every((seg, i) => seg === origParts[i] || seg === addedParts[i]);
}

function isSubPathLexical(parent: string, child: string): boolean {
  const normParent = resolve(parent);
  const normChild = resolve(child);
  const cmpP = process.platform === "win32" ? normParent.toLowerCase() : normParent;
  const cmpC = process.platform === "win32" ? normChild.toLowerCase() : normChild;
  return cmpC === cmpP || cmpC.startsWith(`${cmpP}\\`) || cmpC.startsWith(`${cmpP}/`);
}

/**
 * Expands Windows 8.3 short-name segments (e.g. `RUNNER~1` -> `runneradmin`) without dereferencing any
 * symbolic link or NTFS junction along the path and without rewriting drive/SUBST prefixes.
 */
function expandWin83ShortPath(rawPath: string): string {
  const abs = resolve(rawPath);
  if (process.platform !== "win32" || !abs.includes("~")) return abs;
  const { root } = parse(abs);
  const parts = abs
    .slice(root.length)
    .split(/[\\/]+/)
    .filter(Boolean);
  let cur = root;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i] ?? "";
    const candidate = join(cur, part);
    try {
      const lst = lstatSync(candidate);
      if (!lst.isSymbolicLink() && part.includes("~")) {
        const longName = basename(realpathSync.native(candidate));
        cur = join(cur, longName !== "" ? longName : part);
      } else {
        cur = candidate;
      }
    } catch {
      return join(cur, ...parts.slice(i));
    }
  }
  return cur;
}

function isSubPath(parent: string, child: string): boolean {
  if (isSubPathLexical(parent, child)) return true;
  if (process.platform === "win32" && (parent.includes("~") || child.includes("~"))) {
    return isSubPathLexical(expandWin83ShortPath(parent), expandWin83ShortPath(child));
  }
  return false;
}

function isStrictSubPath(parent: string, child: string): boolean {
  return isSubPath(parent, child) && canonicalFsKey(parent) !== canonicalFsKey(child);
}

/** Verifies every existing segment from `rootDir` down to `targetPath` is free of symlinks/junctions. */
async function assertNoSymlinkBetween(rootDir: string, targetPath: string): Promise<void> {
  const absRoot = expandWin83ShortPath(rootDir);
  const absTarget = expandWin83ShortPath(targetPath);
  if (!isSubPathLexical(absRoot, absTarget)) {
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

function normalizeGitTopologyKey(relPath: string, caseInsensitive: boolean): string {
  return caseInsensitive ? relPath.toLowerCase() : relPath;
}

function gitPathAncestors(relPath: string): string[] {
  const parts = relPath.split("/");
  const ancestors: string[] = [];
  for (let i = 1; i < parts.length; i += 1) {
    ancestors.push(parts.slice(0, i).join("/"));
  }
  return ancestors;
}

function isGitPathAncestor(ancestor: string, descendant: string, caseInsensitive: boolean): boolean {
  const a = normalizeGitTopologyKey(ancestor, caseInsensitive);
  const d = normalizeGitTopologyKey(descendant, caseInsensitive);
  return d.length > a.length && d.startsWith(`${a}/`);
}

/**
 * Groups Git relative paths into connected components whenever two paths are equal (case-insensitively on
 * case-insensitive filesystems such as Windows NTFS / macOS APFS) or stand in an ancestor/descendant file-vs-directory
 * relationship (e.g. `draft` <-> `draft/notes.txt`).
 */
function groupGitPathsByTopology(paths: readonly string[], caseInsensitive: boolean): string[][] {
  if (paths.length === 0) return [];
  const parent = new Map<string, string>();
  const find = (x: string): string => {
    let root = x;
    while (parent.get(root) !== root) {
      root = parent.get(root) ?? root;
    }
    let cur = x;
    while (cur !== root) {
      const next = parent.get(cur) ?? root;
      parent.set(cur, root);
      cur = next;
    }
    return root;
  };
  const union = (a: string, b: string): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  const keyToPaths = new Map<string, string[]>();
  for (const p of paths) {
    parent.set(p, p);
    const key = normalizeGitTopologyKey(p, caseInsensitive);
    const bucket = keyToPaths.get(key);
    if (bucket === undefined) {
      keyToPaths.set(key, [p]);
    } else {
      const first = bucket[0];
      if (first !== undefined) union(first, p);
      bucket.push(p);
    }
  }

  for (const p of paths) {
    for (const anc of gitPathAncestors(p)) {
      const bucket = keyToPaths.get(normalizeGitTopologyKey(anc, caseInsensitive));
      const first = bucket?.[0];
      if (first !== undefined) {
        union(first, p);
      }
    }
  }

  const groups = new Map<string, string[]>();
  for (const p of paths) {
    const root = find(p);
    const members = groups.get(root);
    if (members === undefined) groups.set(root, [p]);
    else members.push(p);
  }
  return [...groups.values()];
}

/**
 * Returns true only when `dirRelPath` on disk contains strictly the expected planned-removal files/symlinks
 * and their intermediate real directories (never following symlinks/junctions, and rejecting any unexpected
 * untracked file, symlink, or empty subdirectory).
 */
async function directoryContainsOnlyPlannedRemovals(
  rootDir: string,
  dirRelPath: string,
  expectedFileKeys: ReadonlySet<string>,
  expectedDirKeys: ReadonlySet<string>,
  caseInsensitive: boolean,
): Promise<boolean> {
  const stack: string[] = [dirRelPath];
  while (stack.length > 0) {
    const curRel = stack.pop();
    if (curRel === undefined) break;
    const curAbs = resolve(rootDir, curRel);
    let entries: string[];
    try {
      entries = await readdir(curAbs);
    } catch {
      return false;
    }
    for (const name of entries) {
      const childRel = `${curRel}/${name}`;
      const childKey = normalizeGitTopologyKey(childRel, caseInsensitive);
      const childAbs = resolve(rootDir, childRel);
      const st = await lstat(childAbs).catch(() => null);
      if (st === null) return false;
      if (st.isSymbolicLink() || !st.isDirectory()) {
        if (!expectedFileKeys.has(childKey)) return false;
      } else {
        if (!expectedDirKeys.has(childKey)) return false;
        stack.push(childRel);
      }
    }
  }
  return true;
}

export class GitService extends Service {
  private readonly deps: GitServiceDeps;
  private readonly repoLeases = new KeyedMutex();

  constructor(ctx: Context, deps: GitServiceDeps) {
    super(ctx, "git");
    this.deps = deps;
  }

  /** Serializes mutating checkout/worktree/merge operations per Git repository to avoid `.git/index.lock` races. */
  private withRepoLease<T>(repoKey: string, task: () => Promise<T>): Promise<T> {
    return this.repoLeases.run(repoKey, task);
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
    const parent = dirname(mainRoot);
    if (parent !== mainRoot) {
      return expandWin83ShortPath(join(parent, ".sokami-worktrees", projectId));
    }
    const dataDir = this.deps.getDataDir?.();
    const rawPool =
      dataDir !== undefined && dataDir !== ""
        ? join(dataDir, "worktrees", projectId)
        : join(mainRoot, ".sokami-worktrees", projectId);
    return expandWin83ShortPath(rawPool);
  }

  private getLegacyManagedPoolRoot(projectId: ProjectId): string | null {
    const dataDir = this.deps.getDataDir?.();
    if (dataDir === undefined || dataDir === "") return null;
    return expandWin83ShortPath(join(dataDir, "worktrees", projectId));
  }

  /** Returns whichever managed pool root (`same-volume sibling` or legacy `<dataDir>/worktrees`) contains `wtPath`. */
  private resolveContainingManagedPool(projectId: ProjectId, mainRoot: string, wtPath: string): string | null {
    const primary = this.getManagedPoolRoot(projectId, mainRoot);
    if (isStrictSubPath(primary, wtPath)) return primary;
    const legacy = this.getLegacyManagedPoolRoot(projectId);
    if (legacy !== null && isStrictSubPath(legacy, wtPath)) return legacy;
    return null;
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
      ? [
          "--literal-pathspecs",
          "diff",
          "--cached",
          "--no-color",
          "--no-ext-diff",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "--",
          filePath,
        ]
      : [
          "--literal-pathspecs",
          "diff",
          "--no-color",
          "--no-ext-diff",
          "--src-prefix=a/",
          "--dst-prefix=b/",
          "--",
          filePath,
        ];
    const res = await runGit(args, { cwd: root, readOnly: true });
    if (res.code !== 0) {
      throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git diff failed"));
    }

    if (res.stdout.trim() === "" && !staged) {
      // Only synthesize additions for the exact untracked path. A clean tracked file and an ignored file both produce no patch.
      const others = await runGit(
        ["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", filePath],
        { cwd: root, readOnly: true },
      );
      if (others.code !== 0)
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(others.stderr, "git ls-files failed"));
      if (others.stdout !== `${filePath}\0`) return { path: filePath, staged, kind: "empty", hunks: [] };
      const absolutePath = resolve(root, filePath);
      if (!(await isSafeContainedFile(root, absolutePath)))
        throw new SokamiError(GitErrorCode.invalidArgs, "The selected file is unavailable or outside the worktree");
      const info = await stat(absolutePath);
      if (!info.isFile()) return { path: filePath, staged, kind: "empty", hunks: [] };
      const limit = MAX_UNTRACKED_DIFF_BYTES;
      if (info.size > limit)
        return { path: filePath, staged, kind: "too_large", size: info.size, limit, absolutePath, hunks: [] };
      const bytes = await readFile(absolutePath);
      if (bytes.byteLength > limit)
        return { path: filePath, staged, kind: "too_large", size: bytes.byteLength, limit, absolutePath, hunks: [] };
      if (bytes.subarray(0, 8192).includes(0)) return { path: filePath, staged, kind: "binary", hunks: [] };
      const text = bytes.toString("utf8").replace(/\r\n/g, "\n");
      if (!text) return { path: filePath, staged, kind: "empty", hunks: [] };
      const lines = (text.endsWith("\n") ? text.slice(0, -1) : text).split("\n").map((line) => `+${line}`);
      return {
        path: filePath,
        staged,
        kind: "text",
        hunks: [
          {
            oldStart: 0,
            oldLines: 0,
            newStart: 1,
            newLines: lines.length,
            lines,
            hash: computeHunkHash(`@@ -0,0 +1,${lines.length} @@`, lines),
          },
        ],
      };
    }

    const parsed = parseUnifiedPatch(res.stdout);
    return {
      path: filePath,
      staged,
      kind: parsed.binary ? "binary" : parsed.hunks.length === 0 ? "empty" : "text",
      hunks: parsed.hunks.map((item) => item.hunk),
    };
  }

  async stage(
    projectId: ProjectId,
    options: { paths?: readonly string[]; all?: boolean; cwd?: string },
  ): Promise<void> {
    const root = await this.requireRepoRoot(projectId, options.cwd);
    const args = options.all === true ? ["add", "-A"] : ["--literal-pathspecs", "add", "--", ...(options.paths ?? [])];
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
        args =
          options.all === true
            ? ["reset", "HEAD", "--"]
            : ["--literal-pathspecs", "reset", "HEAD", "--", ...(options.paths ?? [])];
      } else {
        args =
          options.all === true
            ? ["rm", "--cached", "-r", "-q", "."]
            : ["--literal-pathspecs", "rm", "--cached", "-q", "--", ...(options.paths ?? [])];
      }
      const res = await runGit(args, { cwd: root });
      if (res.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git unstage failed"));
      }
    });
  }

  private async applySingleHunk(
    projectId: ProjectId,
    filePath: string,
    hunkIndex: number,
    hunkHash: string,
    options: { cachedDiff: boolean; applyFlags: readonly string[]; staleLabel: string; failLabel: string },
    cwd?: string,
  ): Promise<void> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    await this.withRepoLease(leaseKey, async () => {
      const diffArgs = [
        "--literal-pathspecs",
        "diff",
        ...(options.cachedDiff ? ["--cached"] : []),
        "--no-color",
        "--no-ext-diff",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        "--",
        filePath,
      ];
      const diffRes = await runGit(diffArgs, { cwd: root, readOnly: true });
      if (diffRes.code !== 0) {
        throw new SokamiError(
          GitErrorCode.commandFailed,
          cleanGitErr(diffRes.stderr, options.cachedDiff ? "git diff --cached failed" : "git diff failed"),
        );
      }
      const parsed = parseUnifiedPatch(diffRes.stdout);
      const built = buildSingleHunkPatch(parsed, hunkIndex, hunkHash);
      if (!built.ok) {
        throw new SokamiError(
          GitErrorCode.staleHunk,
          `${options.staleLabel} changed since viewing "${filePath}"; refresh and re-select the hunk`,
          { details: { path: filePath, hunkIndex } },
        );
      }
      const applyRes = await runGit(
        ["apply", ...options.applyFlags, "--whitespace=nowarn", "--unidiff-zero", "--recount", "-"],
        { cwd: root, stdin: built.patch },
      );
      if (applyRes.code !== 0) {
        throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(applyRes.stderr, options.failLabel));
      }
    });
  }

  stageHunk(projectId: ProjectId, filePath: string, hunkIndex: number, hunkHash: string, cwd?: string): Promise<void> {
    return this.applySingleHunk(
      projectId,
      filePath,
      hunkIndex,
      hunkHash,
      { cachedDiff: false, applyFlags: ["--cached"], staleLabel: "Diff", failLabel: "git apply --cached failed" },
      cwd,
    );
  }

  unstageHunk(
    projectId: ProjectId,
    filePath: string,
    hunkIndex: number,
    hunkHash: string,
    cwd?: string,
  ): Promise<void> {
    return this.applySingleHunk(
      projectId,
      filePath,
      hunkIndex,
      hunkHash,
      {
        cachedDiff: true,
        applyFlags: ["--cached", "-R"],
        staleLabel: "Staged diff",
        failLabel: "git apply --cached -R failed",
      },
      cwd,
    );
  }

  discardHunk(
    projectId: ProjectId,
    filePath: string,
    hunkIndex: number,
    hunkHash: string,
    cwd?: string,
  ): Promise<void> {
    return this.applySingleHunk(
      projectId,
      filePath,
      hunkIndex,
      hunkHash,
      { cachedDiff: false, applyFlags: ["-R"], staleLabel: "Diff", failLabel: "git apply -R failed" },
      cwd,
    );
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
        const res = await runGit(["--literal-pathspecs", "checkout", "--", ...trackedTargets], { cwd: root });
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

  async generateCommitMessage(
    projectId: ProjectId,
    explicitModelId?: ModelId,
    cwd?: string,
  ): Promise<GeneratedCommitMessage> {
    const root = await this.requireRepoRoot(projectId, cwd);
    const lease = await this.resolveLeaseKey(root);
    const snapshot = await this.withRepoLease(lease, () => stagedSnapshot(root));
    const { text: stagedDiff, ...coverage } = await stagedMessageContext(root, snapshot);

    const chosenModelId =
      explicitModelId ??
      this.deps.getDefaultModelId() ??
      this.deps.models.listProviders().flatMap((p) => p.models)[0]?.id;
    if (chosenModelId === undefined) {
      throw new SokamiError(GitErrorCode.noModel, "No model is configured for generating commit messages");
    }

    let recentCommits = "";
    if (snapshot.hasHead) {
      const log = await runGit(["log", "-n", "5", "--pretty=format:%s", snapshot.base, "--"], {
        cwd: root,
        readOnly: true,
      });
      if (log.code !== 0) throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(log.stderr, "git log failed"));
      recentCommits = log.stdout.trim().slice(0, 2048);
    }

    const systemPrompt = [
      "You write concise, accurate Git commit messages matching the repository's existing commit style (Conventional Commits such as `feat(scope): ...`, `fix: ...`).",
      "Return ONLY the commit message text with no surrounding markdown code fences or commentary.",
      "Keep the subject line under 72 characters. Match the language used in recent commits when clear.",
    ].join("\n");

    const userPrompt = [
      recentCommits !== "" ? `Recent commit subjects:\n${recentCommits}\n` : "",
      `Staged diff:\n${stagedDiff}`,
    ]
      .filter(Boolean)
      .join("\n");

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    timer.unref?.();

    let text = "";
    let streamError: string | null = null;
    let streamOutcome: AssistantOutcome | null = null;
    try {
      for await (const event of this.deps.models.stream(
        {
          modelId: chosenModelId,
          reasoning: "off",
          system: systemPrompt,
          messages: [{ role: "user", text: userPrompt }],
          maxOutputTokens: 1024,
        },
        controller.signal,
      )) {
        if (event.type === "text.delta") text += event.text;
        else if (event.type === "end") {
          streamOutcome = event.output.outcome;
          if (event.output.outcome === "failed") {
            streamError = event.output.error?.message ?? "model request failed";
          }
        }
      }
    } finally {
      clearTimeout(timer);
    }

    const cleaned = text
      .trim()
      .replace(/^```[^\n]*\n?/, "")
      .replace(/\n?```$/, "")
      .trim();

    if (controller.signal.aborted) {
      throw new SokamiError(GitErrorCode.commandFailed, "commit message generation timed out");
    }
    if (streamError !== null) {
      throw new SokamiError(GitErrorCode.commandFailed, streamError);
    }
    if (streamOutcome !== "completed") {
      throw new SokamiError(
        GitErrorCode.incompleteMessage,
        "Commit message generation ended without a complete response",
        { details: { outcome: streamOutcome } },
      );
    }
    if (cleaned === "") {
      throw new SokamiError(
        GitErrorCode.commandFailed,
        "model returned an empty commit message (output may have been exhausted by reasoning tokens)",
      );
    }
    await this.withRepoLease(lease, () => verifyStagedSnapshot(root, snapshot.id));
    return { message: cleaned, snapshot: snapshot.id, ...coverage };
  }

  async commit(
    projectId: ProjectId,
    message: string,
    amend = false,
    cwd?: string,
    expectedSnapshot?: string,
  ): Promise<{ sha: string; summary: string }> {
    const trimmed = message.trim();
    if (trimmed === "") {
      throw new SokamiError(GitErrorCode.invalidArgs, "Commit message cannot be empty");
    }
    const root = await this.requireRepoRoot(projectId, cwd);
    const leaseKey = await this.resolveLeaseKey(root);
    return this.withRepoLease(leaseKey, async () => {
      if (expectedSnapshot !== undefined) await verifyStagedSnapshot(root, expectedSnapshot);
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
          const safeBranch = assertValidGitRef(current, "branch");
          args = ["push", "-u", "origin", "--", safeBranch];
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

  private async withRemovalLease<T>(
    projectId: ProjectId,
    path: string,
    ownerSessionId: SessionId | undefined,
    task: (markRemoved: () => void, check: () => void) => Promise<T>,
  ): Promise<T> {
    const root = canonicalFsKey(path);
    const blockers: string[] = [];
    const checks: Array<() => void> = [];
    const release: Array<(removed: boolean) => void> = [];
    let removed = false;
    let result: T;
    const errors: unknown[] = [];
    try {
      await this.ctx.parallel("git/prepareWorktreeRemoval", {
        projectId,
        path,
        ...(ownerSessionId !== undefined ? { ownerSessionId } : {}),
        contains(target) {
          const key = canonicalFsKey(target);
          return key === root || key.startsWith(`${root}/`);
        },
        block(reason) {
          blockers.push(reason);
        },
        onCheck(fn) {
          checks.push(fn);
        },
        onRelease(fn) {
          release.push(fn);
        },
      });
      const check = () => {
        for (const fn of checks) fn();
        if (blockers.length) {
          throw new SokamiError(GitErrorCode.worktreeBusy, `Worktree is still in use by ${blockers.join(", ")}`, {
            details: { path, blockers },
          });
        }
      };
      check();
      result = await task(() => {
        removed = true;
      }, check);
    } finally {
      for (const fn of release) {
        try {
          fn(removed);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length) this.ctx.logger.error("failed to release worktree reservations", { path, errors });
    }
    if (errors.length) throw new AggregateError(errors, "Could not release all worktree reservations");
    return result;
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

      await this.withRemovalLease(projectId, matched.path, undefined, async (markRemoved, check) => {
        await stopFsmonitorDaemon(matched.path);
        check();
        const args = force
          ? ["--git-dir", commonDir, "worktree", "remove", "--force", "--", matched.path]
          : ["--git-dir", commonDir, "worktree", "remove", "--", matched.path];
        const res = await runGit(args, { cwd: commonDir });
        if (res.code !== 0) {
          throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(res.stderr, "git worktree remove failed"));
        }
        markRemoved();
      });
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
    const commonDir = await this.resolveRepoCommonDir(mainRoot);
    const leaseKey = canonicalFsKey(commonDir);
    void drainWorktreeTrash(commonDir);

    const created = await this.withRepoLease(leaseKey, async () => {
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

      let poolRoot = this.getManagedPoolRoot(projectId, mainRoot);
      try {
        await mkdir(poolRoot, { recursive: true });
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        const fallbackPool = this.getLegacyManagedPoolRoot(projectId);
        if (
          (code === "EACCES" || code === "EPERM" || code === "EROFS") &&
          fallbackPool !== null &&
          fallbackPool !== poolRoot
        ) {
          poolRoot = fallbackPool;
          await mkdir(poolRoot, { recursive: true });
        } else {
          throw err;
        }
      }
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
        hashPort: computeWorktreeHashPort(`${projectId}:${branch}`),
      };
    });

    // Run `.worktreeinclude` copy OUTSIDE the repository lease so large COW copies never starve parallel Git ops.
    const copied = await copyWorktreeIgnoredFiles(mainRoot, created.path).catch(() => ({
      copiedFiles: 0,
      skippedEntries: 0,
      truncated: false,
    }));
    if (copied.truncated) {
      this.ctx.logger.warn("worktreeinclude copy reached file limit and truncated remaining entries", {
        projectId,
        worktreePath: created.path,
        copiedFiles: copied.copiedFiles,
        skippedEntries: copied.skippedEntries,
      });
    }
    return {
      ...created,
      copiedIgnoredFiles: copied.copiedFiles,
    };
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

    const nameStatusRes = await runGit(["diff", "--name-status", "-z", `${baseBranch}...HEAD`], {
      cwd: wtRoot,
      readOnly: true,
    });
    const changedMap = new Map<string, string>();
    if (nameStatusRes.code === 0 && nameStatusRes.stdout !== "") {
      const tokens = nameStatusRes.stdout.split("\0");
      for (let i = 0; i < tokens.length; ) {
        const statusCode = tokens[i++] ?? "";
        if (statusCode === "") continue;
        if (statusCode.startsWith("R") || statusCode.startsWith("C")) {
          i++; // skip source path
          const destRel = tokens[i++] ?? "";
          if (destRel !== "") changedMap.set(destRel, statusCode);
        } else {
          const rel = tokens[i++] ?? "";
          if (rel !== "") changedMap.set(rel, statusCode);
        }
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
      const sourceBranch = wtStatus.branch;
      if (sourceBranch === "" || wtStatus.detached) {
        throw new SokamiError(GitErrorCode.invalidArgs, "Worktree is not on a named branch");
      }
      assertValidGitRef(sourceBranch, "worktree branch");
      if (wtStatus.conflicted.length > 0) {
        throw new SokamiError(
          GitErrorCode.dirtyWorktree,
          `Worktree has ${wtStatus.conflicted.length} unresolved conflicted file(s); resolve them before integrating`,
        );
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

      const wtDirtyCount = wtStatus.staged.length + wtStatus.unstaged.length + wtStatus.untracked.length;
      let autoCommitted = false;
      let preAutoCommitHead: string | null = null;
      let preAutoCommitTree: string | null = null;
      let integrationSucceeded = false;
      const rollbackWorktreeIndex = async (): Promise<void> => {
        if (preAutoCommitTree !== null) {
          await runGit(["read-tree", preAutoCommitTree], { cwd: wtRoot }).catch(() => {});
        } else {
          await runGit(["reset", "--mixed", "HEAD"], { cwd: wtRoot }).catch(() => {});
        }
      };
      const rollbackAutoCommitIfNeeded = async (): Promise<void> => {
        if (!autoCommitted || preAutoCommitHead === null) return;
        const resetRes = await runGit(["reset", "--mixed", preAutoCommitHead], { cwd: wtRoot }).catch(() => null);
        if (resetRes === null || resetRes.code !== 0) return;
        if (preAutoCommitTree !== null) {
          await runGit(["read-tree", preAutoCommitTree], { cwd: wtRoot }).catch(() => {});
        }
        autoCommitted = false;
      };
      const patchHasDirtyWorkingTree = wtDirtyCount > 0 && input.strategy === "patch";
      if (wtDirtyCount > 0) {
        const isManagedWorktree =
          sourceBranch.startsWith("sokami/") && this.resolveContainingManagedPool(projectId, mainRoot, wtRoot) !== null;
        if (!isManagedWorktree) {
          throw new SokamiError(
            GitErrorCode.dirtyWorktree,
            `Worktree has ${wtDirtyCount} uncommitted or untracked file(s); commit or discard them before integrating`,
          );
        }
        if (input.strategy !== "patch") {
          const sensitiveUntracked = wtStatus.untracked
            .map((entry) => entry.path)
            .filter((relPath) => {
              const base = relPath.split("/").pop() ?? relPath;
              if (/^\.env\.(?:example|sample|template)$/i.test(base)) return false;
              return /^(?:\.env(?:\.[^.]+)?|.*\.(?:pem|key|p12|pfx)|id_(?:rsa|ed25519|ecdsa))$/i.test(base);
            });
          if (sensitiveUntracked.length > 0) {
            throw new SokamiError(
              GitErrorCode.dirtyWorktree,
              `Refusing to auto-commit untracked sensitive file(s): ${sensitiveUntracked.join(", ")}. Commit, remove, or gitignore them first.`,
            );
          }
          const headRes = await runGit(["rev-parse", "HEAD"], { cwd: wtRoot, readOnly: true });
          if (headRes.code === 0 && headRes.stdout.trim() !== "") {
            preAutoCommitHead = headRes.stdout.trim();
          }
          const treeRes = await runGit(["write-tree"], { cwd: wtRoot, readOnly: true });
          if (treeRes.code === 0 && treeRes.stdout.trim() !== "") {
            preAutoCommitTree = treeRes.stdout.trim();
          }
          const addRes = await runGit(["add", "-A"], { cwd: wtRoot });
          if (addRes.code !== 0) {
            await rollbackWorktreeIndex();
            throw new SokamiError(
              GitErrorCode.commandFailed,
              cleanGitErr(addRes.stderr, "Failed to stage worktree changes before integration"),
            );
          }
          try {
            const nameRes = await runGit(["config", "--get", "user.name"], { cwd: wtRoot, readOnly: true });
            const emailRes = await runGit(["config", "--get", "user.email"], { cwd: wtRoot, readOnly: true });
            const gpgSignRes = await runGit(["config", "--bool", "--get", "commit.gpgsign"], {
              cwd: wtRoot,
              readOnly: true,
            });
            const preserveSigning =
              input.strategy === "merge" && gpgSignRes.code === 0 && gpgSignRes.stdout.trim() === "true";
            const commitArgs: string[] = preserveSigning ? [] : ["-c", "commit.gpgsign=false"];
            if (nameRes.code !== 0 || nameRes.stdout.trim() === "") {
              commitArgs.push("-c", "user.name=Sokami");
            }
            if (emailRes.code !== 0 || emailRes.stdout.trim() === "") {
              commitArgs.push("-c", "user.email=sokami@local");
            }
            commitArgs.push("commit", "-m", "chore(sokami): auto-commit worktree changes before integration");
            const autoCommitRes = await runGit(commitArgs, { cwd: wtRoot });
            if (autoCommitRes.code !== 0) {
              throw new SokamiError(
                GitErrorCode.commandFailed,
                cleanGitErr(autoCommitRes.stderr || autoCommitRes.stdout, "Failed to auto-commit worktree changes"),
              );
            }
            autoCommitted = true;
          } catch (error) {
            await rollbackWorktreeIndex();
            throw error;
          }
        }
      }

      const previousRef = mainStatus.detached ? (mainStatus.headSha ?? "HEAD") : mainStatus.branch;
      let switchedBranch = false;
      let enteredMutationTry = false;
      const restoreBranchIfSwitched = async (): Promise<{ restored: boolean; error?: string }> => {
        if (!switchedBranch || previousRef === "") return { restored: true };
        const co = await runGit(["checkout", previousRef], { cwd: mainRoot }).catch((err: unknown) => ({
          code: 1,
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
        }));
        if (co.code === 0) {
          switchedBranch = false;
          return { restored: true };
        }
        return {
          restored: false,
          error: cleanGitErr(co.stderr || co.stdout, `git checkout ${previousRef} failed`),
        };
      };

      try {
        const gitDirRes = await runGit(["rev-parse", "--git-dir"], { cwd: mainRoot, readOnly: true });
        const mainGitDir =
          gitDirRes.code === 0 && gitDirRes.stdout.trim() !== ""
            ? resolve(mainRoot, gitDirRes.stdout.trim())
            : mainRoot;

        const snapshotIndex = async (): Promise<Map<string, string[]>> => {
          const res = await runGit(["ls-files", "--stage", "-z"], { cwd: mainRoot, readOnly: true });
          const map = new Map<string, string[]>();
          if (res.code !== 0 || res.stdout === "") return map;
          for (const record of res.stdout.split("\0")) {
            if (record === "") continue;
            const tab = record.indexOf("\t");
            if (tab <= 0) continue;
            const meta = record.slice(0, tab);
            const relPath = record.slice(tab + 1);
            const existing = map.get(relPath);
            if (existing === undefined) map.set(relPath, [meta]);
            else existing.push(meta);
          }
          return map;
        };

        const sameIndexEntries = (a: readonly string[] | undefined, b: readonly string[] | undefined): boolean =>
          a !== undefined && b !== undefined && a.length === b.length && a.every((v, idx) => v === b[idx]);

        interface MergeAttributedEntry {
          readonly status: string;
          readonly oldOid: string;
          readonly newOid: string;
        }

        // In-memory 3-way merge preflight (`git merge-tree --write-tree`) for `squash` & `merge` catches conflicts
        // with ZERO writes to `mainRoot` and without even switching branches, AND yields the exact merged tree OID
        // so rollback can attribute every touched/added path (including target-branch renames) strictly to this merge.
        const preflightMergeTree = async (): Promise<
          { ok: true; mergedTreeOid: string | null } | { ok: false; conflicts: string[] }
        > => {
          const mt = await runGit(["merge-tree", "--write-tree", "--name-only", "-z", targetBranch, sourceBranch], {
            cwd: mainRoot,
            readOnly: true,
          });
          if (mt.code === 0) {
            const oid = (mt.stdout.split("\0")[0] ?? "").trim();
            return { ok: true, mergedTreeOid: /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null };
          }
          if (mt.code === 1 && mt.stdout !== "") {
            const tokens = mt.stdout.split("\0");
            const conflicts: string[] = [];
            for (let i = 1; i < tokens.length; i += 1) {
              const tok = tokens[i];
              if (tok === undefined || tok === "") break;
              conflicts.push(tok);
            }
            return { ok: false, conflicts };
          }
          return { ok: true, mergedTreeOid: null };
        };

        let mergeAttributed: Map<string, MergeAttributedEntry> | null = null;
        if (input.strategy === "squash" || input.strategy === "merge") {
          const preflight = await preflightMergeTree();
          if (!preflight.ok) {
            return {
              ok: false,
              strategy: input.strategy,
              targetBranch,
              ...(preflight.conflicts.length > 0 ? { conflicts: preflight.conflicts } : {}),
              message:
                input.strategy === "squash"
                  ? "Squash merge encountered conflicts and was cleanly aborted"
                  : "Merge encountered conflicts and was cleanly aborted",
            };
          }
          if (input.strategy === "squash" && preflight.mergedTreeOid !== null) {
            const dt = await runGit(
              ["diff-tree", "-r", "-z", "--no-renames", "--raw", targetBranch, preflight.mergedTreeOid],
              { cwd: mainRoot, readOnly: true },
            );
            if (dt.code === 0) {
              const attributed = new Map<string, MergeAttributedEntry>();
              const tokens = dt.stdout.split("\0");
              for (let i = 0; i + 1 < tokens.length; ) {
                const header = tokens[i];
                if (!header?.startsWith(":")) {
                  i += 1;
                  continue;
                }
                const relPath = tokens[i + 1] ?? "";
                i += 2;
                if (relPath === "") continue;
                const parts = header.slice(1).trim().split(/\s+/);
                const oldOid = parts[2] ?? "";
                const newOid = parts[3] ?? "";
                const status = (parts[4] ?? "M").charAt(0).toUpperCase();
                attributed.set(relPath, { status, oldOid, newOid });
              }
              mergeAttributed = attributed;
            }
          }
        }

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

        // Snapshot exact index entries strictly AFTER branch checkout and BEFORE any merge/apply mutation.
        // For `squash`, combine `mergeAttributed` (exact `merge-tree` delta onto `targetBranch`) with the index diff
        // captured immediately after `git merge --squash` (BEFORE `git commit` hooks run) so rollback NEVER touches
        // files staged by pre-commit hooks, users, or external tools.
        const repoCaseInsensitive = await isDirectoryCaseInsensitive(mainGitDir);
        const preOpIndex = await snapshotIndex();
        const hadSquashMsgBefore = existsSync(join(mainGitDir, "SQUASH_MSG"));
        const preExistingAttributedAdds = new Set<string>();
        if (mergeAttributed !== null) {
          const deletedPreOpByKey = new Map<string, string[]>();
          if (repoCaseInsensitive) {
            for (const [relPath, info] of mergeAttributed) {
              if (info.status === "D" && preOpIndex.has(relPath)) {
                const key = normalizeGitTopologyKey(relPath, repoCaseInsensitive);
                const list = deletedPreOpByKey.get(key);
                if (list === undefined) deletedPreOpByKey.set(key, [relPath]);
                else list.push(relPath);
              }
            }
          }
          for (const [relPath, info] of mergeAttributed) {
            if (info.status !== "A") continue;
            // On case-insensitive filesystems (Windows NTFS / macOS APFS), a case-only rename (`Draft.txt` -> `draft.txt`)
            // hits the tracked deleted file via `lstat`. Verify `(dev, ino)` AND exact on-disk casing so distinct
            // untracked files in per-directory case-sensitive folders remain protected.
            if (repoCaseInsensitive) {
              const deletedMatches = deletedPreOpByKey.get(normalizeGitTopologyKey(relPath, repoCaseInsensitive)) ?? [];
              let isAlias = false;
              for (const delPath of deletedMatches) {
                if (await isSameCaseInsensitiveAlias(mainRoot, relPath, delPath, repoCaseInsensitive)) {
                  isAlias = true;
                  break;
                }
              }
              if (isAlias) continue;
            }
            // Only record pre-existing non-directory files/symlinks (e.g. an untracked file saved right before merge).
            // A pre-existing directory (e.g. `draft/` holding tracked `draft/notes.txt` in a folder->file swap) is
            // legitimately replaced by `git merge --squash` and MUST still be tracked for rollback & conflict checks.
            const st = await lstat(resolve(mainRoot, relPath)).catch(() => null);
            if (st !== null && !st.isDirectory()) {
              preExistingAttributedAdds.add(relPath);
            }
          }
        }
        const patchTrackedCleanBefore = new Set<string>();
        const patchAddedAbsentBefore = new Set<string>();
        const patchCaseRenameOrig = new Map<string, string>();

        const collectConflicts = async (): Promise<string[]> => {
          const c = await runGit(["diff", "--name-only", "-z", "--diff-filter=U"], { cwd: mainRoot, readOnly: true });
          return c.stdout.split("\0").filter((s) => s !== "");
        };

        const stage0Oid = (entries: readonly string[] | undefined): string | null => {
          if (entries === undefined || entries.length !== 1) return null;
          const parts = (entries[0] ?? "").split(" ");
          if (parts.length !== 3 || parts[2] !== "0") return null;
          return parts[1] ?? null;
        };

        /**
         * Rolls back ONLY the index entries and files attributable to this integration operation whose live index and
         * working-tree contents still match what this operation wrote. File/directory swaps (e.g. `draft/notes.txt` <->
         * `draft`) are validated and rolled back atomically as topological connected components: any subsequent edit or
         * unexpected path inside a component preserves the entire component and reports every preserved path as conflict,
         * while clean components remove added entries & empty parent directories BEFORE restoring HEAD paths.
         */
        const rollbackActualMutations = async (observedIndexSnapshot?: Map<string, string[]>): Promise<string[]> => {
          const observedIndex = observedIndexSnapshot ?? (await snapshotIndex());
          const liveIndex = observedIndexSnapshot === undefined ? observedIndex : await snapshotIndex();
          const rollbackConflicts = new Set<string>();
          const attributedPaths = new Set<string>();

          const toRestore = new Set<string>();
          const deletedToRestore = new Set<string>();
          const addedStage0 = new Set<string>();
          const addedUnmerged = new Set<string>();

          for (const [relPath, preEntries] of preOpIndex) {
            const obsEntries = observedIndex.get(relPath);
            if (sameIndexEntries(preEntries, obsEntries)) continue;
            const isUnmerged = obsEntries?.some((entry) => !entry.endsWith(" 0")) === true;
            if (
              input.strategy === "squash" &&
              mergeAttributed !== null &&
              !mergeAttributed.has(relPath) &&
              !isUnmerged
            ) {
              continue;
            }
            if (input.strategy === "patch" && !patchTrackedCleanBefore.has(relPath) && !isUnmerged) {
              continue;
            }
            attributedPaths.add(relPath);
            // If the live index changed after our merge (e.g. a formatter hook re-staged this tracked file),
            // preserve the subsequent staged/working-tree edits and report a rollback conflict!
            const liveEntries = liveIndex.get(relPath);
            const indexMatchesObserved =
              obsEntries === undefined ? liveEntries === undefined : sameIndexEntries(obsEntries, liveEntries);
            if (!indexMatchesObserved) {
              rollbackConflicts.add(relPath);
              continue;
            }
            toRestore.add(relPath);
            if (obsEntries === undefined) {
              deletedToRestore.add(relPath);
            }
          }
          for (const [relPath, obsEntries] of observedIndex) {
            if (preOpIndex.has(relPath)) continue;
            const oid = stage0Oid(obsEntries);
            if (input.strategy === "squash") {
              if (mergeAttributed !== null) {
                const attr = mergeAttributed.get(relPath);
                if (attr === undefined || attr.status !== "A") continue;
                if (oid !== null && attr.newOid !== "" && oid !== attr.newOid) continue;
              }
              if (preExistingAttributedAdds.has(relPath)) {
                attributedPaths.add(relPath);
                rollbackConflicts.add(relPath);
                continue;
              }
            } else if (input.strategy === "patch") {
              if (!patchAddedAbsentBefore.has(relPath)) continue;
            }
            attributedPaths.add(relPath);
            // Only roll back a newly added index entry if the live index still holds the exact entry this operation wrote.
            if (!sameIndexEntries(obsEntries, liveIndex.get(relPath))) {
              rollbackConflicts.add(relPath);
              continue;
            }
            if (oid !== null) addedStage0.add(relPath);
            else addedUnmerged.add(relPath);
          }

          // For `patch` (`git apply --3way`), cleanly patched tracked files may be modified in the working tree without
          // touching the index; restore only tracked patch targets that were clean before apply and are dirty now.
          if (input.strategy === "patch" && patchTrackedCleanBefore.size > 0) {
            for (const chunk of chunkGitPaths([...patchTrackedCleanBefore])) {
              const dirtyTracked = await runGit(["--literal-pathspecs", "diff", "--name-only", "-z", "--", ...chunk], {
                cwd: mainRoot,
                readOnly: true,
              }).catch(() => null);
              if (dirtyTracked === null || dirtyTracked.code !== 0) {
                for (const p of chunk) {
                  attributedPaths.add(p);
                  rollbackConflicts.add(p);
                }
              } else if (dirtyTracked.stdout !== "") {
                for (const p of dirtyTracked.stdout.split("\0")) {
                  if (p !== "" && preOpIndex.has(p)) {
                    attributedPaths.add(p);
                    toRestore.add(p);
                  }
                }
              }
            }
          }

          // Verify on-disk bytes for stage-0 paths still match the exact staged result via literal `git diff-files`
          // so unstaged hook/editor edits are never overwritten.
          const rejectDirtyStage0 = async (paths: readonly string[], target: Set<string>): Promise<void> => {
            for (const chunk of chunkGitPaths(paths)) {
              const df = await runGit(["--literal-pathspecs", "diff-files", "--name-only", "-z", "--", ...chunk], {
                cwd: mainRoot,
                readOnly: true,
              }).catch(() => null);
              if (df === null || df.code !== 0) {
                for (const p of chunk) {
                  if (target.delete(p)) rollbackConflicts.add(p);
                }
              } else if (df.stdout !== "") {
                for (const p of df.stdout.split("\0")) {
                  if (p !== "" && target.delete(p)) rollbackConflicts.add(p);
                }
              }
            }
          };

          if (input.strategy === "squash") {
            const stage0RestoreChecks = [...toRestore].filter(
              (relPath) => stage0Oid(observedIndex.get(relPath)) !== null,
            );
            if (stage0RestoreChecks.length > 0) await rejectDirtyStage0(stage0RestoreChecks, toRestore);
          }
          if (addedStage0.size > 0) await rejectDirtyStage0([...addedStage0], addedStage0);

          // Never treat a real directory on disk as an unmerged added file to unlink.
          for (const relPath of [...addedUnmerged]) {
            const st = await lstat(resolve(mainRoot, relPath)).catch(() => null);
            if (st !== null && !st.isSymbolicLink() && st.isDirectory()) {
              addedUnmerged.delete(relPath);
              rollbackConflicts.add(relPath);
            }
          }

          // For `patch` (`git apply --3way`), cleanly applied new files are written to disk without staging in index.
          const patchDiskAdded = new Set<string>();
          if (input.strategy === "patch" && patchAddedAbsentBefore.size > 0) {
            for (const relPath of patchAddedAbsentBefore) {
              if (addedStage0.has(relPath) || addedUnmerged.has(relPath) || rollbackConflicts.has(relPath)) continue;
              const st = await lstat(resolve(mainRoot, relPath)).catch(() => null);
              if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) {
                attributedPaths.add(relPath);
                patchDiskAdded.add(relPath);
              }
            }
          }

          const plannedAddedRemoval = new Set<string>([...addedStage0, ...addedUnmerged, ...patchDiskAdded]);
          const plannedAddedKeys = new Set<string>(
            [...plannedAddedRemoval].map((p) => normalizeGitTopologyKey(p, repoCaseInsensitive)),
          );

          // Build O(M * D) lookup tables over `liveIndex` to detect any live index entry overlapping a rollback target.
          const liveKeyToPaths = new Map<string, string[]>();
          const livePrefixToPaths = new Map<string, string[]>();
          for (const q of liveIndex.keys()) {
            const qKey = normalizeGitTopologyKey(q, repoCaseInsensitive);
            const exactBucket = liveKeyToPaths.get(qKey);
            if (exactBucket === undefined) liveKeyToPaths.set(qKey, [q]);
            else exactBucket.push(q);
            for (const anc of gitPathAncestors(q)) {
              const ancKey = normalizeGitTopologyKey(anc, repoCaseInsensitive);
              const prefBucket = livePrefixToPaths.get(ancKey);
              if (prefBucket === undefined) livePrefixToPaths.set(ancKey, [q]);
              else prefBucket.push(q);
            }
          }

          const hasUnexpectedLiveIndexOverlap = (relPath: string, allowedPath?: string): boolean => {
            const key = normalizeGitTopologyKey(relPath, repoCaseInsensitive);
            for (const q of liveKeyToPaths.get(key) ?? []) {
              if (allowedPath !== undefined && q === allowedPath) continue;
              if (!plannedAddedRemoval.has(q)) return true;
            }
            for (const q of livePrefixToPaths.get(key) ?? []) {
              if (!plannedAddedRemoval.has(q)) return true;
            }
            for (const anc of gitPathAncestors(relPath)) {
              for (const q of liveKeyToPaths.get(normalizeGitTopologyKey(anc, repoCaseInsensitive)) ?? []) {
                if (!plannedAddedRemoval.has(q)) return true;
              }
            }
            return false;
          };

          // Topology-aware index + disk obstruction checks for every path scheduled to be restored or removed.
          for (const relPath of [...toRestore]) {
            let obstructed = hasUnexpectedLiveIndexOverlap(
              relPath,
              deletedToRestore.has(relPath) ? undefined : relPath,
            );

            if (!obstructed) {
              for (const anc of gitPathAncestors(relPath)) {
                const ancSt = await lstat(resolve(mainRoot, anc)).catch(() => null);
                if (ancSt === null) continue;
                if (ancSt.isSymbolicLink() || !ancSt.isDirectory()) {
                  if (!plannedAddedKeys.has(normalizeGitTopologyKey(anc, repoCaseInsensitive))) {
                    obstructed = true;
                    break;
                  }
                }
              }
            }

            if (!obstructed && deletedToRestore.has(relPath)) {
              const targetSt = await lstat(resolve(mainRoot, relPath)).catch(() => null);
              if (targetSt !== null) {
                if (targetSt.isSymbolicLink() || !targetSt.isDirectory()) {
                  if (!plannedAddedKeys.has(normalizeGitTopologyKey(relPath, repoCaseInsensitive))) {
                    obstructed = true;
                  }
                } else {
                  const expectedSubfiles = [...plannedAddedRemoval].filter((q) =>
                    isGitPathAncestor(relPath, q, repoCaseInsensitive),
                  );
                  if (expectedSubfiles.length === 0) {
                    obstructed = true;
                  } else {
                    const expectedFileKeys = new Set(
                      expectedSubfiles.map((p) => normalizeGitTopologyKey(p, repoCaseInsensitive)),
                    );
                    const expectedDirKeys = new Set<string>();
                    for (const sub of expectedSubfiles) {
                      for (const anc of gitPathAncestors(sub)) {
                        if (isGitPathAncestor(relPath, anc, repoCaseInsensitive)) {
                          expectedDirKeys.add(normalizeGitTopologyKey(anc, repoCaseInsensitive));
                        }
                      }
                    }
                    const cleanDir = await directoryContainsOnlyPlannedRemovals(
                      mainRoot,
                      relPath,
                      expectedFileKeys,
                      expectedDirKeys,
                      repoCaseInsensitive,
                    );
                    if (!cleanDir) {
                      obstructed = true;
                    }
                  }
                }
              }
            }

            if (obstructed) {
              toRestore.delete(relPath);
              deletedToRestore.delete(relPath);
              rollbackConflicts.add(relPath);
            }
          }

          for (const relPath of [...addedStage0, ...addedUnmerged]) {
            if (hasUnexpectedLiveIndexOverlap(relPath, relPath)) {
              addedStage0.delete(relPath);
              addedUnmerged.delete(relPath);
              rollbackConflicts.add(relPath);
            }
          }

          // Guard `patchDiskAdded` against deleting untouched tracked files (e.g. case-only renames where
          // `git apply --3way` failed before rewriting `Draft.txt` -> `draft.txt`) or any overlapping live index entry.
          const patchDiskUnlinkActual = new Map<string, string>();
          for (const relPath of [...patchDiskAdded]) {
            const origPath = patchCaseRenameOrig.get(relPath);
            if (origPath !== undefined) {
              const actualRel = await exactDiskRelativePath(mainRoot, relPath, repoCaseInsensitive);
              if (actualRel === null || actualRel === origPath) {
                // Original tracked path was never renamed on disk; never delete it.
                patchDiskAdded.delete(relPath);
                continue;
              }
              if (
                !hasUnexpectedLiveIndexOverlap(relPath, origPath) &&
                patchTrackedCleanBefore.has(origPath) &&
                !rollbackConflicts.has(origPath) &&
                isCaseVariantOfRename(actualRel, origPath, relPath)
              ) {
                patchDiskUnlinkActual.set(relPath, actualRel);
                attributedPaths.add(origPath);
                toRestore.add(origPath);
              } else {
                patchDiskAdded.delete(relPath);
                attributedPaths.add(origPath);
                rollbackConflicts.add(relPath);
                rollbackConflicts.add(origPath);
              }
            } else if (hasUnexpectedLiveIndexOverlap(relPath)) {
              patchDiskAdded.delete(relPath);
              rollbackConflicts.add(relPath);
            }
          }

          // Propagate conflicts across file/directory topological connected components: if ANY member in a swap group
          // (e.g. `draft` <-> `draft/notes.txt`) cannot be cleanly rolled back, preserve the ENTIRE group atomically.
          for (const group of groupGitPathsByTopology([...attributedPaths], repoCaseInsensitive)) {
            if (!group.some((member) => rollbackConflicts.has(member))) continue;
            for (const member of group) {
              toRestore.delete(member);
              deletedToRestore.delete(member);
              addedStage0.delete(member);
              addedUnmerged.delete(member);
              patchDiskAdded.delete(member);
              rollbackConflicts.add(member);
            }
          }

          const pruneEmptyParents = async (relPath: string): Promise<void> => {
            let current = dirname(resolve(mainRoot, relPath));
            while (isStrictSubPath(mainRoot, current)) {
              if (!(await isSafeUnlinkTarget(mainRoot, current))) break;
              try {
                await rmdir(current);
              } catch {
                break;
              }
              current = dirname(current);
            }
          };

          const unlinkSafeFile = async (diskRel: string): Promise<boolean> => {
            const abs = resolve(mainRoot, diskRel);
            if (await isSafeUnlinkTarget(mainRoot, abs)) {
              const st = await lstat(abs).catch(() => null);
              if (st !== null && (st.isSymbolicLink() || !st.isDirectory())) {
                try {
                  await rm(abs, { force: true });
                } catch {
                  return false;
                }
              }
            }
            await pruneEmptyParents(diskRel);
            return true;
          };

          // Phase 1: remove newly added index entries, unlink their files/symlinks, and prune empty parent dirs FIRST
          // so directory/file swaps (`draft` <-> `draft/notes.txt`) clear both index and disk before restoring HEAD.
          const safeAddedRollback = [...addedStage0, ...addedUnmerged];
          if (safeAddedRollback.length > 0) {
            const failedCachedRemove = new Set<string>();
            for (const chunk of chunkGitPaths(safeAddedRollback)) {
              const rmIdx = await runGit(
                ["--literal-pathspecs", "rm", "-f", "--cached", "--ignore-unmatch", "--", ...chunk],
                { cwd: mainRoot },
              ).catch(() => null);
              if (rmIdx === null || rmIdx.code !== 0) {
                for (const p of chunk) {
                  failedCachedRemove.add(p);
                  rollbackConflicts.add(p);
                }
              }
            }
            for (const relPath of safeAddedRollback) {
              if (failedCachedRemove.has(relPath)) continue;
              if (!(await unlinkSafeFile(relPath))) rollbackConflicts.add(relPath);
            }
          }

          for (const relPath of patchDiskAdded) {
            if (await unlinkSafeFile(patchDiskUnlinkActual.get(relPath) ?? relPath)) continue;
            rollbackConflicts.add(relPath);
            const orig = patchCaseRenameOrig.get(relPath);
            if (orig !== undefined) {
              toRestore.delete(orig);
              rollbackConflicts.add(orig);
            }
          }

          // Phase 2: restore modified/deleted tracked HEAD entries AFTER conflicting added entries are cleared.
          const restoreList = [...toRestore];
          if (restoreList.length > 0) {
            for (const chunk of chunkGitPaths(restoreList)) {
              const resetRes = await runGit(["--literal-pathspecs", "reset", "HEAD", "--", ...chunk], {
                cwd: mainRoot,
              }).catch(() => null);
              const coRes =
                resetRes !== null && resetRes.code === 0
                  ? await runGit(["--literal-pathspecs", "checkout", "HEAD", "--", ...chunk], { cwd: mainRoot }).catch(
                      () => null,
                    )
                  : null;
              if (resetRes === null || resetRes.code !== 0 || coRes === null || coRes.code !== 0) {
                for (const p of chunk) rollbackConflicts.add(p);
              }
            }
          }

          if (!hadSquashMsgBefore && input.strategy === "squash" && rollbackConflicts.size === 0) {
            await rm(join(mainGitDir, "SQUASH_MSG"), { force: true }).catch(() => {});
          }

          return [...rollbackConflicts].sort();
        };

        const formatRollbackFailureMessage = (
          baseMsg: string,
          rollbackConflicts: readonly string[],
          restoreError?: string,
        ): string => {
          let msg =
            rollbackConflicts.length > 0
              ? `${baseMsg} (preserved modified path(s): ${rollbackConflicts.join(", ")})`
              : baseMsg;
          if (switchedBranch) {
            msg += `; main worktree remains on branch "${targetBranch}"`;
            if (restoreError !== undefined && restoreError !== "") {
              msg += ` (${restoreError})`;
            }
          }
          return msg;
        };

        const failWithAbort = async (
          subcmd: "merge" | "cherry-pick",
          rawErr: string,
          fallbackMsg: string,
        ): Promise<ManagedWorktreeIntegrateResult> => {
          const conflicts = await collectConflicts();
          const abortRes = await runGit([subcmd, "--abort"], { cwd: mainRoot }).catch(() => null);
          const branchRestore =
            abortRes !== null && abortRes.code === 0
              ? await restoreBranchIfSwitched()
              : { restored: false, error: `git ${subcmd} --abort failed` };
          return {
            ok: false,
            strategy: input.strategy,
            targetBranch,
            ...(conflicts.length > 0 ? { conflicts } : {}),
            message: formatRollbackFailureMessage(cleanGitErr(rawErr, fallbackMsg), [], branchRestore.error),
          };
        };

        const failWithRollback = async (
          rawErr: string,
          fallbackMsg: string,
          opts: { readonly includeUnmerged: boolean; readonly snapshot?: Map<string, string[]> },
        ): Promise<ManagedWorktreeIntegrateResult> => {
          const conflicts = opts.includeUnmerged ? await collectConflicts() : [];
          const rollbackConflicts = await rollbackActualMutations(opts.snapshot);
          const allConflicts = opts.includeUnmerged
            ? [...new Set([...conflicts, ...rollbackConflicts])]
            : rollbackConflicts;
          const branchRestore = rollbackConflicts.length === 0 ? await restoreBranchIfSwitched() : { restored: false };
          return {
            ok: false,
            strategy: input.strategy,
            targetBranch,
            ...(allConflicts.length > 0 ? { conflicts: allConflicts } : {}),
            message: formatRollbackFailureMessage(
              cleanGitErr(rawErr, fallbackMsg),
              rollbackConflicts,
              branchRestore.error,
            ),
          };
        };

        let postMergeIndex: Map<string, string[]> | undefined;
        enteredMutationTry = true;
        try {
          if (input.strategy === "merge") {
            const res = await runGit(
              ["merge", "--no-ff", "-m", `Merge worktree branch ${sourceBranch}`, sourceBranch],
              {
                cwd: mainRoot,
              },
            );
            if (res.code !== 0) {
              return await failWithAbort(
                "merge",
                res.stderr || res.stdout,
                "Merge encountered conflicts and was cleanly aborted",
              );
            }
          } else if (input.strategy === "squash") {
            const sq = await runGit(["merge", "--squash", sourceBranch], { cwd: mainRoot });
            postMergeIndex = await snapshotIndex();
            if (sq.code !== 0) {
              return await failWithRollback(
                sq.stderr || sq.stdout,
                "Squash merge encountered conflicts and was cleanly aborted",
                { includeUnmerged: true, snapshot: postMergeIndex },
              );
            }
            const commitRes = await runGit(["commit", "-m", `Squash worktree branch ${sourceBranch}`], {
              cwd: mainRoot,
            });
            if (commitRes.code !== 0) {
              return await failWithRollback(
                commitRes.stderr || commitRes.stdout,
                "Nothing to commit from squash merge",
                {
                  includeUnmerged: false,
                  snapshot: postMergeIndex,
                },
              );
            }
          } else if (input.strategy === "cherry_pick") {
            const cp = await runGit(["cherry-pick", `${targetBranch}..${sourceBranch}`], { cwd: mainRoot });
            if (cp.code !== 0) {
              return await failWithAbort(
                "cherry-pick",
                cp.stderr || cp.stdout,
                "Cherry-pick encountered conflicts and was cleanly aborted",
              );
            }
          } else {
            // `patch`: apply combined diff into main worktree working tree without committing automatically.
            // When a managed worktree has uncommitted/untracked edits, build the full diff via a temporary index
            // so working-tree + committed changes are extracted cleanly without mutating `wtRoot`.
            let diffRes: Awaited<ReturnType<typeof runGit>>;
            let patchNamesRes: Awaited<ReturnType<typeof runGit>>;
            if (patchHasDirtyWorkingTree) {
              const tempDir = await mkdtemp(join(tmpdir(), "sokami-wt-idx-"));
              const tempIndex = join(tempDir, "index");
              try {
                const rtRes = await runGit(["read-tree", "HEAD"], {
                  cwd: wtRoot,
                  env: { GIT_INDEX_FILE: tempIndex },
                });
                if (rtRes.code !== 0) {
                  await restoreBranchIfSwitched();
                  throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(rtRes.stderr, "git read-tree failed"));
                }
                const addRes = await runGit(["add", "-A"], {
                  cwd: wtRoot,
                  env: { GIT_INDEX_FILE: tempIndex },
                });
                if (addRes.code !== 0) {
                  await restoreBranchIfSwitched();
                  throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(addRes.stderr, "git add failed"));
                }
                const mbRes = await runGit(["merge-base", targetBranch, "HEAD"], { cwd: wtRoot, readOnly: true });
                const baseRef = mbRes.code === 0 && mbRes.stdout.trim() !== "" ? mbRes.stdout.trim() : targetBranch;
                diffRes = await runGit(
                  ["diff", "--cached", "--binary", "--no-ext-diff", "--src-prefix=a/", "--dst-prefix=b/", baseRef],
                  { cwd: wtRoot, readOnly: true, env: { GIT_INDEX_FILE: tempIndex } },
                );
                patchNamesRes = await runGit(["diff", "--cached", "--name-status", "-z", "--no-renames", baseRef], {
                  cwd: wtRoot,
                  readOnly: true,
                  env: { GIT_INDEX_FILE: tempIndex },
                });
              } finally {
                await rm(tempDir, { recursive: true, force: true }).catch(() => {});
              }
            } else {
              diffRes = await runGit(
                [
                  "diff",
                  "--binary",
                  "--no-ext-diff",
                  "--src-prefix=a/",
                  "--dst-prefix=b/",
                  `${targetBranch}...${sourceBranch}`,
                ],
                { cwd: mainRoot, readOnly: true },
              );
              patchNamesRes = await runGit(
                ["diff", "--name-status", "-z", "--no-renames", `${targetBranch}...${sourceBranch}`],
                { cwd: mainRoot, readOnly: true },
              );
            }
            if (diffRes.code !== 0) {
              await restoreBranchIfSwitched();
              throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(diffRes.stderr, "git diff failed"));
            }
            if (diffRes.stdout.trim() === "") {
              await restoreBranchIfSwitched();
              return { ok: true, strategy: input.strategy, targetBranch, message: "No diff to apply" };
            }
            if (patchNamesRes.code === 0 && patchNamesRes.stdout !== "") {
              const tokens = patchNamesRes.stdout.split("\0");
              const candidateTracked: string[] = [];
              const candidateAdded: string[] = [];
              const candidateDeleted: string[] = [];
              for (let i = 0; i + 1 < tokens.length; i += 2) {
                const st = tokens[i] ?? "";
                const p = tokens[i + 1] ?? "";
                if (p === "") continue;
                if (st.startsWith("A") && !preOpIndex.has(p)) {
                  candidateAdded.push(p);
                } else if (preOpIndex.has(p)) {
                  candidateTracked.push(p);
                  if (st.startsWith("D")) candidateDeleted.push(p);
                }
              }
              // Check clean tracked paths FIRST (fail-closed on `git diff` error so dirty edits are never overwritten).
              if (candidateTracked.length > 0) {
                for (const chunk of chunkGitPaths(candidateTracked)) {
                  const dfBefore = await runGit(["--literal-pathspecs", "diff", "--name-only", "-z", "--", ...chunk], {
                    cwd: mainRoot,
                    readOnly: true,
                  }).catch(() => null);
                  if (dfBefore === null || dfBefore.code !== 0) continue;
                  const dirtyBefore = new Set<string>();
                  if (dfBefore.stdout !== "") {
                    for (const p of dfBefore.stdout.split("\0")) {
                      if (p !== "") dirtyBefore.add(p);
                    }
                  }
                  for (const p of chunk) {
                    if (!dirtyBefore.has(p)) patchTrackedCleanBefore.add(p);
                  }
                }
              }
              const patchDeletedByKey = new Map<string, string[]>();
              if (repoCaseInsensitive) {
                for (const p of candidateDeleted) {
                  if (!patchTrackedCleanBefore.has(p)) continue;
                  const key = normalizeGitTopologyKey(p, repoCaseInsensitive);
                  const list = patchDeletedByKey.get(key);
                  if (list === undefined) patchDeletedByKey.set(key, [p]);
                  else list.push(p);
                }
              }
              for (const p of candidateAdded) {
                if (repoCaseInsensitive) {
                  const deletedMatches = patchDeletedByKey.get(normalizeGitTopologyKey(p, repoCaseInsensitive)) ?? [];
                  let matchedOrig: string | undefined;
                  for (const delPath of deletedMatches) {
                    if (await isSameCaseInsensitiveAlias(mainRoot, p, delPath, repoCaseInsensitive)) {
                      matchedOrig = delPath;
                      break;
                    }
                  }
                  if (matchedOrig !== undefined) {
                    patchAddedAbsentBefore.add(p);
                    patchCaseRenameOrig.set(p, matchedOrig);
                    continue;
                  }
                }
                const preSt = await lstat(resolve(mainRoot, p)).catch(() => null);
                if (preSt === null || preSt.isDirectory()) patchAddedAbsentBefore.add(p);
              }
            }
            const applyRes = await runGit(["apply", "--3way", "-"], { cwd: mainRoot, stdin: diffRes.stdout });
            if (applyRes.code !== 0) {
              return await failWithRollback(
                applyRes.stderr,
                "Patch apply failed and working tree was cleanly restored",
                {
                  includeUnmerged: true,
                },
              );
            }
            return {
              ok: true,
              strategy: input.strategy,
              targetBranch,
              message: `Applied patch from ${sourceBranch} to ${targetBranch} working tree`,
            };
          }

          integrationSucceeded = true;
        } catch (error) {
          if (integrationSucceeded) throw error;
          let canRestoreBranch = false;
          if (input.strategy === "merge" || input.strategy === "cherry_pick") {
            const subcmd = input.strategy === "merge" ? "merge" : "cherry-pick";
            const abortRes = await runGit([subcmd, "--abort"], { cwd: mainRoot }).catch(() => null);
            canRestoreBranch = abortRes !== null && abortRes.code === 0;
          } else {
            const rollbackConflicts = await rollbackActualMutations(postMergeIndex).catch(() => null);
            canRestoreBranch = rollbackConflicts !== null && rollbackConflicts.length === 0;
          }
          if (canRestoreBranch) {
            await restoreBranchIfSwitched().catch(() => {});
          }
          throw error;
        }

        const shaRes = await runGit(["rev-parse", "--short", "HEAD"], { cwd: mainRoot, readOnly: true }).catch(() => ({
          code: 1,
          stdout: "",
          stderr: "",
        }));
        const mergedSha = shaRes.code === 0 ? shaRes.stdout.trim() : "";
        return {
          ok: true,
          strategy: input.strategy,
          targetBranch,
          ...(mergedSha !== "" ? { mergedSha } : {}),
          ...(autoCommitted ? { autoCommitted: true } : {}),
          message: autoCommitted
            ? `Integrated ${sourceBranch} into ${targetBranch} via ${input.strategy} (auto-committed uncommitted worktree edits)`
            : `Integrated ${sourceBranch} into ${targetBranch} via ${input.strategy}`,
        };
      } finally {
        if (!enteredMutationTry && switchedBranch) {
          await restoreBranchIfSwitched().catch(() => {});
        }
        if (!integrationSucceeded && autoCommitted) {
          await rollbackAutoCommitIfNeeded();
        }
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
    input: {
      path: string;
      ownerSessionId?: SessionId;
      deleteBranch?: boolean;
      force?: boolean;
      forceDeleteBranch?: boolean;
      baseBranch?: string;
    },
  ): Promise<{ ok: true; branchDeleted: boolean; backupRef?: string; integrationReason?: string }> {
    const mainRoot = await this.requireRepoRoot(projectId);
    const commonDir = await this.resolveRepoCommonDir(mainRoot);
    void drainWorktreeTrash(commonDir);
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
      if (matched.locked && input.force !== true) {
        throw new SokamiError(
          GitErrorCode.commandFailed,
          `Worktree "${matched.path}" is locked; unlock it or pass force=true to remove it`,
        );
      }

      const poolRoot = this.resolveContainingManagedPool(projectId, mainRoot, matched.path);
      if (poolRoot === null) {
        throw new SokamiError(
          GitErrorCode.invalidArgs,
          `Refusing to clean up worktree outside Sokami managed pool: "${matched.path}"`,
        );
      }

      return this.withRemovalLease(projectId, matched.path, input.ownerSessionId, async (markRemoved, check) => {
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

        // Record recoverable safety ref before `--force` removal/branch discard.
        let backupRef: string | undefined;
        if (
          (input.force === true || input.forceDeleteBranch === true) &&
          matched.branch !== null &&
          matched.branch.startsWith("sokami/")
        ) {
          const saved = await backupWorktreeRef(commonDir, matched.branch).catch(() => null);
          if (saved !== null) backupRef = saved;
        }

        // Stop Git fsmonitor daemon before staging or deleting directory on Windows.
        if (lst !== null) {
          await stopFsmonitorDaemon(matched.path);
        }

        // Unlock locked worktree before trashing/removing/pruning when `force: true` so `git worktree prune` cleans it.
        let unlockOk = !matched.locked;
        if (matched.locked && input.force === true) {
          const unlockRes = await runGit(["--git-dir", commonDir, "worktree", "unlock", "--", matched.path], {
            cwd: commonDir,
          }).catch(() => ({ code: 1, stdout: "", stderr: "" }));
          unlockOk = unlockRes.code === 0;
        }

        // Fast same-volume atomic rename into `<commonDir>/sokami-trash/` + async drain; fall back to `git worktree remove`.
        // Never trash a still-locked worktree directly, or `git worktree prune` will leave orphaned locked metadata.
        check();
        const staged =
          unlockOk && lst !== null
            ? await stageWorktreeToTrash(commonDir, matched.path, basename(matched.path))
            : false;
        if (!staged) {
          const removeArgs =
            input.force === true
              ? ["--git-dir", commonDir, "worktree", "remove", "--force", "--force", "--", matched.path]
              : ["--git-dir", commonDir, "worktree", "remove", "--", matched.path];
          check();
          const remRes = await runGit(removeArgs, { cwd: commonDir, timeoutMs: 60_000 });
          if (remRes.code !== 0) {
            throw new SokamiError(GitErrorCode.commandFailed, cleanGitErr(remRes.stderr, "git worktree remove failed"));
          }
        }
        markRemoved();
        await runGit(["--git-dir", commonDir, "worktree", "prune"], { cwd: commonDir }).catch(() => {});

        let branchDeleted = false;
        let integrationReason: string | undefined;
        if (input.deleteBranch === true && matched.branch !== null && matched.branch.startsWith("sokami/")) {
          if (input.force === true || input.forceDeleteBranch === true) {
            branchDeleted = await deleteBranchCas(commonDir, matched.branch);
            if (!branchDeleted) {
              const brRes = await runGit(["--git-dir", commonDir, "branch", "-D", "--", matched.branch], {
                cwd: commonDir,
              });
              branchDeleted = brRes.code === 0;
            }
          } else {
            // Worktrunk 6-step squash-aware integration cascade -> atomic CAS branch delete!
            const mainStatus = await this.status(projectId);
            const targetRef =
              input.baseBranch !== undefined && input.baseBranch.trim() !== ""
                ? assertValidGitRef(input.baseBranch, "base branch")
                : mainStatus.branch !== "" && !mainStatus.detached
                  ? mainStatus.branch
                  : (mainStatus.headSha ?? "HEAD");
            const check = await checkBranchIntegrated(commonDir, matched.branch, targetRef);
            if (check.integrated) {
              integrationReason = check.reason;
              branchDeleted = await deleteBranchCas(commonDir, matched.branch, check.branchSha);
            } else {
              const brRes = await runGit(["--git-dir", commonDir, "branch", "-d", "--", matched.branch], {
                cwd: commonDir,
              });
              branchDeleted = brRes.code === 0;
            }
          }
        }
        return {
          ok: true,
          branchDeleted,
          ...(backupRef !== undefined ? { backupRef } : {}),
          ...(integrationReason !== undefined ? { integrationReason } : {}),
        };
      });
    });
  }
}
