// Hardened private Git worktree snapshot engine (DSH dual-track + OpenCode splitIndex/no-renames + T3Code LFS/quarantine).
// Zero writes to the user's real `.git/index`, `.git/objects`, or `sharedindex.*`.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import type { ChangedFileStatus } from "./protocol.ts";

const execFileAsync = promisify(execFile);

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const NULL_HOOKS = process.platform === "win32" ? "NUL" : "/dev/null";

export interface GitRepoContext {
  readonly topLevel: string;
  readonly gitDir: string;
  readonly objectsDir: string;
}

export interface GitTurnScratch {
  readonly repo: GitRepoContext;
  readonly scratchDir: string;
  readonly indexFile: string;
  readonly objectsDir: string;
  readonly lfsDir: string;
  readonly startTree: string;
}

export interface GitDiffEntry {
  /** Repo-relative POSIX path. */
  readonly relPath: string;
  readonly absPath: string;
  readonly status: ChangedFileStatus;
  readonly beforeOid: string | null;
  readonly afterOid: string | null;
}

const ZERO_OID = "0000000000000000000000000000000000000000";

function hardenedConfigArgs(lfsDir: string): string[] {
  return [
    "-c",
    `core.hooksPath=${NULL_HOOKS}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.longpaths=true",
    "-c",
    "core.splitIndex=false",
    "-c",
    "splitIndex.sharedIndexExpire=never",
    "-c",
    "core.autocrlf=false",
    "-c",
    "core.safecrlf=false",
    "-c",
    "core.quotepath=false",
    "-c",
    `lfs.storage=${lfsDir}`,
  ];
}

function hardenedEnv(scratch: Pick<GitTurnScratch, "repo" | "indexFile" | "objectsDir">): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_TERMINAL_PROMPT: "0",
    GIT_OPTIONAL_LOCKS: "0",
    GIT_INDEX_FILE: scratch.indexFile,
    GIT_OBJECT_DIRECTORY: scratch.objectsDir,
    GIT_ALTERNATE_OBJECT_DIRECTORIES: scratch.repo.objectsDir,
    GIT_QUARANTINE_PATH: scratch.objectsDir,
  };
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
): Promise<{ stdout: string; stderr: string } | null> {
  try {
    const res = await execFileAsync("git", args, {
      cwd,
      env,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return { stdout: res.stdout, stderr: res.stderr };
  } catch {
    return null;
  }
}

async function runGitBuffer(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Buffer | null> {
  try {
    const res = await execFileAsync("git", args, {
      cwd,
      env,
      encoding: "buffer",
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: GIT_MAX_BUFFER,
      windowsHide: true,
    });
    return Buffer.isBuffer(res.stdout) ? res.stdout : Buffer.from(res.stdout);
  } catch {
    return null;
  }
}

/** Detects whether `cwd` belongs to a Git worktree and resolves its canonical `topLevel`, `gitDir`, and `objectsDir`. */
export async function detectGitRepo(cwd: string): Promise<GitRepoContext | null> {
  if (!existsSync(cwd)) return null;
  const res = await runGit(cwd, [
    "-c",
    "core.fsmonitor=false",
    "rev-parse",
    "--show-toplevel",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  if (res === null) return null;
  const lines = res.stdout
    .trim()
    .split(/\r?\n/)
    .map((line) => line.trim());
  const topLevel = lines[0];
  const gitDir = lines[1];
  const commonDir = lines[2];
  if (!topLevel || !gitDir || !commonDir) return null;
  const resolvedCommon = resolve(cwd, commonDir);
  return {
    topLevel: resolve(topLevel),
    gitDir: resolve(gitDir),
    objectsDir: join(resolvedCommon, "objects"),
  };
}

/** Copies `.git/index` and any `sharedindex.*` files into scratch and flattens split-index without touching real `.git/`. */
async function prepareScratchIndex(scratch: Omit<GitTurnScratch, "startTree">): Promise<void> {
  const realIndex = join(scratch.repo.gitDir, "index");
  if (!existsSync(realIndex)) return;
  await copyFile(realIndex, scratch.indexFile);
  // Copy sharedindex.* alongside the copied index so `update-index --no-split-index` can flatten split-index repos!
  try {
    const entries = await readdir(scratch.repo.gitDir);
    for (const name of entries) {
      if (name.startsWith("sharedindex.")) {
        await copyFile(join(scratch.repo.gitDir, name), join(scratch.scratchDir, name)).catch(() => {});
      }
    }
  } catch {
    // Best-effort copy; standard non-split repos have no sharedindex.* files.
  }
  await runGit(
    scratch.repo.topLevel,
    [...hardenedConfigArgs(scratch.lfsDir), "update-index", "--no-split-index"],
    hardenedEnv(scratch),
  );
}

/** Captures the full worktree (tracked + untracked non-ignored files) into a private tree OID. */
async function captureWorktreeTree(scratch: Omit<GitTurnScratch, "startTree">): Promise<string | null> {
  const env = hardenedEnv(scratch);
  const cfg = hardenedConfigArgs(scratch.lfsDir);
  const addRes = await runGit(scratch.repo.topLevel, [...cfg, "add", "--all"], env);
  if (addRes === null) return null;
  const treeRes = await runGit(scratch.repo.topLevel, [...cfg, "write-tree"], env);
  if (treeRes === null) return null;
  const oid = treeRes.stdout.trim();
  return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : null;
}

/** Creates an isolated scratch space and captures the baseline tree before any mutating tool runs. */
export async function startGitTurnSnapshot(cwd: string, scratchBaseDir?: string): Promise<GitTurnScratch | null> {
  const repo = await detectGitRepo(cwd);
  if (repo === null) return null;

  const base = scratchBaseDir ?? join(tmpdir(), "sokami-git-snapshots");
  await mkdir(base, { recursive: true });
  const scratchDir = await mkdtemp(join(base, "snap-"));
  const objectsDir = join(scratchDir, "objects");
  const lfsDir = join(scratchDir, "lfs");
  const indexFile = join(scratchDir, "index");

  try {
    await mkdir(objectsDir, { recursive: true });
    await mkdir(lfsDir, { recursive: true });
    const partial = { repo, scratchDir, indexFile, objectsDir, lfsDir };
    await prepareScratchIndex(partial);
    const startTree = await captureWorktreeTree(partial);
    if (startTree === null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      return null;
    }
    return { ...partial, startTree };
  } catch {
    await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
    return null;
  }
}

/** Parses `git diff-tree -r -z --no-renames --raw <startTree> <endTree>` output into structured changed entries. */
export function parseRawDiffTreeZ(stdout: string, topLevel: string): GitDiffEntry[] {
  const tokens = stdout.split("\0");
  const entries: GitDiffEntry[] = [];
  let i = 0;
  while (i < tokens.length) {
    const header = tokens[i];
    if (!header?.startsWith(":")) {
      i += 1;
      continue;
    }
    const relPath = tokens[i + 1];
    i += 2;
    if (!relPath) continue;
    // Format: `:<oldMode> <newMode> <oldOid> <newOid> <status>`
    const parts = header.slice(1).trim().split(/\s+/);
    const oldOid = parts[2] ?? ZERO_OID;
    const newOid = parts[3] ?? ZERO_OID;
    const statusCode = (parts[4] ?? "M").charAt(0).toUpperCase();
    // Skip submodules (mode 160000) — they are gitlinks, not regular files.
    if (parts[0] === "160000" || parts[1] === "160000") continue;

    let status: ChangedFileStatus;
    if (statusCode === "A") status = "added";
    else if (statusCode === "D") status = "deleted";
    else status = "modified";

    entries.push({
      relPath,
      absPath: resolve(topLevel, relPath),
      status,
      beforeOid: oldOid === ZERO_OID ? null : oldOid,
      afterOid: newOid === ZERO_OID ? null : newOid,
    });
  }
  return entries;
}

/** Captures the end-of-turn worktree tree and diffs it against `scratch.startTree` with `--no-renames`. */
export async function finishGitTurnSnapshot(scratch: GitTurnScratch): Promise<{
  readonly entries: readonly GitDiffEntry[];
  readBlob(oid: string): Promise<Buffer | null>;
  cleanup(): Promise<void>;
}> {
  const env = hardenedEnv(scratch);
  const cfg = hardenedConfigArgs(scratch.lfsDir);
  const cleanup = async (): Promise<void> => {
    await rm(scratch.scratchDir, { recursive: true, force: true }).catch(() => {});
  };

  const endTree = await captureWorktreeTree(scratch);
  if (endTree === null || endTree === scratch.startTree) {
    return { entries: [], readBlob: async () => null, cleanup };
  }

  const diffRes = await runGit(
    scratch.repo.topLevel,
    [...cfg, "diff-tree", "-r", "-z", "--no-renames", "--raw", scratch.startTree, endTree],
    env,
  );
  if (diffRes === null) {
    return { entries: [], readBlob: async () => null, cleanup };
  }

  const entries = parseRawDiffTreeZ(diffRes.stdout, scratch.repo.topLevel);
  return {
    entries,
    readBlob: (oid: string) => runGitBuffer(scratch.repo.topLevel, [...cfg, "cat-file", "blob", oid], env),
    cleanup,
  };
}
