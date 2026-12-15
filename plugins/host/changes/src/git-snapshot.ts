// Hardened private Git worktree snapshot engine (DSH dual-track + OpenCode splitIndex/no-renames + T3Code LFS/quarantine).
// Zero writes to the user's real `.git/index`, `.git/objects`, or `sharedindex.*`.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  attachProcessTreeGuard,
  buildSafePathEnv,
  chunkArgvPaths,
  findExecutableOnPath,
  scrubbedChildEnv,
} from "@sokami/process-tree";
import { createGitObjectReader } from "./git-batch.ts";

function baseGitEnv(extra: Readonly<Record<string, string>> = {}): NodeJS.ProcessEnv {
  return scrubbedChildEnv(
    {
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      ...(process.platform === "win32" ? { NoDefaultCurrentDirectoryInExePath: "1" } : {}),
      ...extra,
    },
    buildSafePathEnv(),
  );
}

function resolveGitBinary(): string {
  return findExecutableOnPath("git") ?? "git";
}

import { type ChangedFileStatus, ChangesLimits } from "./protocol.ts";

const GIT_TIMEOUT_MS = 15_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
const GIT_ARGV_CHUNK_CHARS = 16_000;
const NULL_HOOKS = process.platform === "win32" ? "NUL" : "/dev/null";
const SHA1_EMPTY_TREE_OID = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";

export interface GitConfigOverride {
  readonly key: string;
  readonly value: string;
}

export interface GitRepoContext {
  readonly topLevel: string;
  readonly gitDir: string;
  readonly objectsDir: string;
}

export interface GitTurnScratch {
  readonly repo: GitRepoContext;
  readonly scratchDir: string;
  readonly indexFile: string;
  readonly baseIndexFile: string;
  readonly hasBaseIndex: boolean;
  readonly objectsDir: string;
  readonly lfsDir: string;
  readonly emptyTreeOid: string;
  readonly bypassedStartAttrs: boolean;
  readonly disabledFilterOverrides: readonly GitConfigOverride[];
  readonly startTree: string;
}

export interface GitDiffEntry {
  /** Repo-relative POSIX path. */
  readonly relPath: string;
  readonly absPath: string;
  readonly status: ChangedFileStatus;
  readonly oldMode: string;
  readonly newMode: string;
  readonly beforeOid: string | null;
  readonly afterOid: string | null;
}

const ZERO_OID = "0000000000000000000000000000000000000000";
const LFS_POINTER_RE =
  /^version https:\/\/git-lfs\.github\.com\/spec\/v1\r?\n(?:ext-\d+-[^\r\n]+\r?\n)*oid sha256:[0-9a-f]{64}\r?\nsize \d+\r?\n$/;

export function isGitLfsPointerBytes(buf: Uint8Array): boolean {
  if (buf.byteLength === 0 || buf.byteLength > 1024) return false;
  return LFS_POINTER_RE.test(Buffer.from(buf).toString("utf8"));
}

function inlineFilterArgs(overrides: readonly GitConfigOverride[]): string[] {
  const args: string[] = [];
  for (const entry of overrides) {
    // `-c` splits on the first `=`, so keys containing `=` (e.g. `filter.a=b.clean`) are injected via `GIT_CONFIG_COUNT`.
    if (!entry.key.includes("=")) {
      args.push("-c", `${entry.key}=${entry.value}`);
    }
  }
  return args;
}

function hardenedConfigArgs(lfsDir: string, overrides: readonly GitConfigOverride[] = []): string[] {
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
    "-c",
    "filter.lfs.clean=",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.required=false",
    ...inlineFilterArgs(overrides),
  ];
}

function worktreeFilterConfigArgs(lfsDir: string, overrides: readonly GitConfigOverride[] = []): string[] {
  return [
    "-c",
    `core.hooksPath=${NULL_HOOKS}`,
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.longpaths=true",
    "-c",
    "core.quotepath=false",
    "-c",
    `lfs.storage=${lfsDir}`,
    "-c",
    "filter.lfs.clean=",
    "-c",
    "filter.lfs.smudge=",
    "-c",
    "filter.lfs.process=",
    "-c",
    "filter.lfs.required=false",
    ...inlineFilterArgs(overrides),
  ];
}

function buildConfigEnv(baseEnv: NodeJS.ProcessEnv, overrides: readonly GitConfigOverride[]): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  // Drop `GIT_CONFIG_PARAMETERS` so inherited parent env cannot shadow our disabled filter overrides.
  delete env.GIT_CONFIG_PARAMETERS;
  if (overrides.length === 0) return env;
  const parsedCount = Number.parseInt(env.GIT_CONFIG_COUNT ?? "0", 10);
  let idx = Number.isInteger(parsedCount) && parsedCount > 0 ? parsedCount : 0;
  for (const entry of overrides) {
    env[`GIT_CONFIG_KEY_${idx}`] = entry.key;
    env[`GIT_CONFIG_VALUE_${idx}`] = entry.value;
    idx += 1;
  }
  env.GIT_CONFIG_COUNT = String(idx);
  return env;
}

function hardenedEnv(
  scratch: Pick<GitTurnScratch, "repo" | "indexFile" | "objectsDir">,
  overrides: readonly GitConfigOverride[] = [],
  indexFileOverride?: string,
): NodeJS.ProcessEnv {
  return buildConfigEnv(
    baseGitEnv({
      GIT_INDEX_FILE: indexFileOverride ?? scratch.indexFile,
      GIT_OBJECT_DIRECTORY: scratch.objectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: scratch.repo.objectsDir,
      GIT_QUARANTINE_PATH: scratch.objectsDir,
    }),
    overrides,
  );
}

function runGitProcess(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  options?: { stdin?: string | Buffer; maxBuffer?: number },
): Promise<{ code: number; stdout: Buffer; stderr: string } | null> {
  const maxBuffer = options?.maxBuffer ?? GIT_MAX_BUFFER;
  return new Promise((resolvePromise) => {
    let settled = false;
    let exited = false;
    const child = spawn(resolveGitBinary(), args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      detached: process.platform !== "win32",
    });
    const guard = attachProcessTreeGuard(child.pid, { isExited: () => exited });
    const finish = (val: { code: number; stdout: Buffer; stderr: string } | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      guard.close();
      resolvePromise(val);
    };

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let overflowed = false;

    const timer = setTimeout(() => {
      guard.terminate();
      finish(null);
    }, GIT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      outLen += chunk.byteLength;
      if (outLen > maxBuffer) {
        overflowed = true;
        guard.terminate();
        finish(null);
        return;
      }
      outChunks.push(chunk);
    });

    child.stderr.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      errLen += chunk.byteLength;
      if (errLen > 2 * 1024 * 1024) return;
      errChunks.push(chunk);
    });

    child.on("error", () => {
      exited = true;
      finish(null);
    });
    child.on("close", (code, signal) => {
      exited = true;
      if (overflowed || signal !== null || code === null) {
        finish(null);
        return;
      }
      finish({
        code,
        stdout: Buffer.concat(outChunks, outLen),
        stderr: Buffer.concat(errChunks).toString("utf8"),
      });
    });

    child.stdin.on("error", () => {
      // Child may exit before consuming stdin (e.g. unknown option on older Git).
    });
    if (options?.stdin !== undefined) {
      child.stdin.end(options.stdin);
    } else {
      child.stdin.end();
    }
  });
}

async function runGit(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv = baseGitEnv(),
  stdin?: string | Buffer,
): Promise<{ stdout: string; stderr: string } | null> {
  const res = await runGitProcess(cwd, args, env, stdin === undefined ? undefined : { stdin });
  if (res === null || res.code !== 0) return null;
  return { stdout: res.stdout.toString("utf8"), stderr: res.stderr };
}

const chunkPaths = (paths: readonly string[], maxChars = GIT_ARGV_CHUNK_CHARS): string[][] =>
  chunkArgvPaths(paths, maxChars);

/**
 * Collects exact overrides for every configured `filter.<subsection>.{clean,smudge,process,required}` key.
 * - Preserves case-sensitive subsections (does NOT skip `filter.LFS.*` or `filter.lfs.custom.*`).
 * - Handles subsections containing `=` via `GIT_CONFIG_COUNT` in `buildConfigEnv`.
 * - Fails closed (`null`) on any non-1 Git config error so custom filters never run silently.
 */
async function collectDisabledFilterOverrides(topLevel: string): Promise<GitConfigOverride[] | null> {
  const baseEnv = baseGitEnv();
  const res = await runGitProcess(
    topLevel,
    [
      "-c",
      "core.fsmonitor=false",
      "config",
      "--name-only",
      "--get-regexp",
      "^filter\\..*\\.(clean|smudge|process|required)$",
    ],
    baseEnv,
  );
  if (res === null) return null;
  if (res.code === 1 && res.stderr.trim() === "") return [];
  if (res.code !== 0) return null;
  const keys = new Set<string>();
  for (const rawLine of res.stdout.toString("utf8").split(/\r?\n/)) {
    const key = rawLine.trim();
    if (key !== "") keys.add(key);
  }
  const overrides: GitConfigOverride[] = [];
  for (const key of keys) {
    overrides.push({
      key,
      value: key.toLowerCase().endsWith(".required") ? "false" : "",
    });
  }
  return overrides;
}

/** Resolves the empty tree OID for the repository's object hash algorithm (SHA-1 or SHA-256). */
async function resolveEmptyTreeOid(topLevel: string, env: NodeJS.ProcessEnv): Promise<string> {
  const res = await runGit(topLevel, ["-c", "core.fsmonitor=false", "hash-object", "-t", "tree", "--stdin"], env, "");
  const oid = res?.stdout.trim() ?? "";
  return /^[0-9a-f]{40,64}$/i.test(oid) ? oid : SHA1_EMPTY_TREE_OID;
}

function hasNonEmptyInfoAttributes(gitDir: string): boolean {
  const infoAttrs = join(gitDir, "info", "attributes");
  try {
    return statSync(infoAttrs).size > 0;
  } catch {
    return false;
  }
}

/**
 * Queries stage-0 path -> blob OID pairs ONLY for `relPaths` from the saved pre-turn `base-index`.
 * Avoids 32 MiB stdout overflow in large monorepos and fails closed (`unknownPaths`) on chunk errors.
 */
async function queryBaseIndexOids(
  scratch: Pick<GitTurnScratch, "repo" | "indexFile" | "baseIndexFile" | "hasBaseIndex" | "objectsDir" | "lfsDir">,
  overrides: readonly GitConfigOverride[],
  relPaths: readonly string[],
): Promise<{ oids: Map<string, string>; unknownPaths: Set<string> }> {
  const oids = new Map<string, string>();
  const unknownPaths = new Set<string>();
  if (!scratch.hasBaseIndex || relPaths.length === 0) return { oids, unknownPaths };
  if (!existsSync(scratch.baseIndexFile)) {
    for (const p of relPaths) unknownPaths.add(p);
    return { oids, unknownPaths };
  }
  const env = hardenedEnv(scratch, overrides, scratch.baseIndexFile);
  const cfg = hardenedConfigArgs(scratch.lfsDir, overrides);
  for (const chunk of chunkPaths(relPaths)) {
    const res = await runGit(
      scratch.repo.topLevel,
      [...cfg, "--literal-pathspecs", "ls-files", "--stage", "-z", "--", ...chunk],
      env,
    );
    if (res === null) {
      for (const p of chunk) unknownPaths.add(p);
      continue;
    }
    if (res.stdout === "") continue;
    for (const record of res.stdout.split("\0")) {
      if (record === "") continue;
      const tab = record.indexOf("\t");
      if (tab <= 0) continue;
      const parts = record.slice(0, tab).split(" ");
      if (parts.length !== 3 || parts[2] !== "0") continue;
      const oid = parts[1];
      const relPath = record.slice(tab + 1);
      if (oid && relPath) oids.set(relPath, oid);
    }
  }
  return { oids, unknownPaths };
}

/**
 * Streams NUL-delimited `relPaths` via `git check-attr --stdin -z` (never hitting Windows 32 KiB argv limits).
 * Fails closed (`new Set(relPaths)`) if Git returns an error so filtered/LFS paths are never left unguarded.
 */
async function detectPathsWithAttributes(
  topLevel: string,
  attrTree: string,
  attrs: readonly string[],
  relPaths: readonly string[],
  cfg: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<Set<string>> {
  const matched = new Set<string>();
  if (relPaths.length === 0) return matched;
  const stdinPayload = `${relPaths.join("\0")}\0`;
  const withSource = await runGitProcess(
    topLevel,
    [...cfg, `--attr-source=${attrTree}`, "check-attr", "--stdin", "-z", ...attrs, "--"],
    env,
    { stdin: stdinPayload },
  );
  let finalRes = withSource;
  if (finalRes === null || (finalRes.code !== 0 && /unknown option.*attr-source/i.test(finalRes.stderr))) {
    finalRes = await runGitProcess(topLevel, [...cfg, "check-attr", "--stdin", "-z", ...attrs, "--"], env, {
      stdin: stdinPayload,
    });
  }
  if (finalRes === null || finalRes.code !== 0) {
    // Fail closed on error so callers never overwrite real filtered/LFS files with raw blobs/pointers.
    return new Set(relPaths);
  }
  const stdout = finalRes.stdout.toString("utf8");
  if (stdout === "") return matched;
  const tokens = stdout.split("\0");
  for (let i = 0; i + 2 < tokens.length; i += 3) {
    const relPath = tokens[i];
    const value = tokens[i + 2];
    if (!relPath || value === undefined) continue;
    if (value !== "unspecified" && value !== "unset" && value !== "") {
      matched.add(relPath);
    }
  }
  return matched;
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

/** Copies `.git/index` and any `sharedindex.*` files into scratch, flattens split-index, and freezes `base-index`. */
async function prepareScratchIndex(
  scratch: Pick<GitTurnScratch, "repo" | "scratchDir" | "indexFile" | "baseIndexFile" | "objectsDir" | "lfsDir">,
  overrides: readonly GitConfigOverride[],
): Promise<boolean> {
  const realIndex = join(scratch.repo.gitDir, "index");
  if (!existsSync(realIndex)) return false;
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
  const flattenRes = await runGit(
    scratch.repo.topLevel,
    [...hardenedConfigArgs(scratch.lfsDir, overrides), "update-index", "--no-split-index"],
    hardenedEnv(scratch, overrides),
  );
  if (flattenRes === null) {
    throw new Error("Failed to flatten copied scratch index");
  }
  await copyFile(scratch.indexFile, scratch.baseIndexFile);
  return true;
}

/**
 * Captures the full worktree (tracked + untracked non-ignored files) into a private tree OID.
 * Uses `--attr-source=<emptyTree> -c core.attributesFile=<NUL> -c core.autocrlf=false` so newly hashed untracked
 * or pre-turn dirty files preserve exact raw on-disk bytes (CRLF, LF, `working-tree-encoding`, etc.).
 */
async function captureWorktreeTree(
  scratch: Pick<GitTurnScratch, "repo" | "indexFile" | "objectsDir" | "lfsDir" | "emptyTreeOid">,
  overrides: readonly GitConfigOverride[],
): Promise<{ tree: string; bypassedAttrs: boolean } | null> {
  const env = hardenedEnv(scratch, overrides);
  const cfg = hardenedConfigArgs(scratch.lfsDir, overrides);
  let bypassedAttrs = false;
  // F-P1-45: Use `--ignore-errors` so a single Windows-locked log/SQLite file in the worktree degrades only that
  // path instead of torpedoing the entire turn snapshot and downstream checkpoint restores.
  let addRes = await runGitProcess(
    scratch.repo.topLevel,
    [
      ...cfg,
      "-c",
      `core.attributesFile=${NULL_HOOKS}`,
      `--attr-source=${scratch.emptyTreeOid}`,
      "add",
      "--all",
      "--ignore-errors",
    ],
    env,
  );
  const isRecoverablePartialAdd = (res: { code: number; stderr: string }): boolean =>
    res.code !== 0 &&
    /(?:error:\s+open|unable to index file|permission denied|cannot stat|failed to insert into database)/i.test(
      res.stderr,
    ) &&
    !/(?:not a git repository|index\.lock|corrupt|bad object)/i.test(res.stderr);

  if (addRes !== null && (addRes.code === 0 || isRecoverablePartialAdd(addRes))) {
    bypassedAttrs = !hasNonEmptyInfoAttributes(scratch.repo.gitDir);
  } else if (addRes !== null && /unknown option.*attr-source/i.test(addRes.stderr)) {
    addRes = await runGitProcess(scratch.repo.topLevel, [...cfg, "add", "--all", "--ignore-errors"], env);
  }
  if (addRes === null || (addRes.code !== 0 && !isRecoverablePartialAdd(addRes))) return null;
  const treeRes = await runGit(scratch.repo.topLevel, [...cfg, "write-tree"], env);
  if (treeRes === null) return null;
  const oid = treeRes.stdout.trim();
  return /^[0-9a-f]{40,64}$/i.test(oid) ? { tree: oid, bypassedAttrs } : null;
}

/** Creates an isolated scratch space and captures the baseline tree before any mutating tool runs. */
export async function startGitTurnSnapshot(
  cwd: string,
  scratchBaseDir?: string,
  onFailure?: () => void,
): Promise<GitTurnScratch | null> {
  const repo = await detectGitRepo(cwd);
  if (repo === null) {
    // No Git metadata is normal for a plain folder. If a repository exists, a failed rev-parse is a tracking error.
    let path = resolve(cwd);
    while (true) {
      if (existsSync(join(path, ".git"))) {
        onFailure?.();
        break;
      }
      const parent = dirname(path);
      if (parent === path) break;
      path = parent;
    }
    return null;
  }

  const base = scratchBaseDir ?? join(tmpdir(), "sokami-git-snapshots");
  await mkdir(base, { recursive: true });
  const scratchDir = await mkdtemp(join(base, "snap-"));
  const objectsDir = join(scratchDir, "objects");
  const lfsDir = join(scratchDir, "lfs");
  const indexFile = join(scratchDir, "index");
  const baseIndexFile = join(scratchDir, "base-index");

  try {
    await mkdir(objectsDir, { recursive: true });
    await mkdir(lfsDir, { recursive: true });
    const disabledFilterOverrides = await collectDisabledFilterOverrides(repo.topLevel);
    if (disabledFilterOverrides === null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      onFailure?.();
      return null;
    }
    const basePart = { repo, scratchDir, indexFile, baseIndexFile, objectsDir, lfsDir };
    const emptyTreeOid = await resolveEmptyTreeOid(repo.topLevel, hardenedEnv(basePart, disabledFilterOverrides));
    const hasBaseIndex = await prepareScratchIndex(basePart, disabledFilterOverrides);
    const captured = await captureWorktreeTree({ ...basePart, emptyTreeOid }, disabledFilterOverrides);
    if (captured === null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      onFailure?.();
      return null;
    }
    return {
      ...basePart,
      hasBaseIndex,
      emptyTreeOid,
      bypassedStartAttrs: captured.bypassedAttrs,
      disabledFilterOverrides,
      startTree: captured.tree,
    };
  } catch {
    onFailure?.();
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
    const oldMode = parts[0] ?? "000000";
    const newMode = parts[1] ?? "000000";
    const oldOid = parts[2] ?? ZERO_OID;
    const newOid = parts[3] ?? ZERO_OID;
    const statusCode = (parts[4] ?? "M").charAt(0).toUpperCase();
    // Skip submodules (mode 160000) — they are gitlinks, not regular files.
    if (oldMode === "160000" || newMode === "160000") continue;

    let status: ChangedFileStatus;
    if (statusCode === "A") status = "added";
    else if (statusCode === "D") status = "deleted";
    else status = "modified";

    entries.push({
      relPath,
      absPath: resolve(topLevel, relPath),
      status,
      oldMode,
      newMode,
      beforeOid: /^0+$/.test(oldOid) ? null : oldOid,
      afterOid: /^0+$/.test(newOid) ? null : newOid,
    });
  }
  return entries;
}

/** Captures the end-of-turn worktree tree and diffs it against `scratch.startTree` with `--no-renames`. */
export async function finishGitTurnSnapshot(
  scratch: GitTurnScratch,
  options?: { maxFileBytes: number; remainingBytes: () => number },
): Promise<{
  readonly comparisonFailed: boolean;
  readonly repoTopLevel: string;
  readonly entries: readonly GitDiffEntry[];
  readonly filteredBeforePaths: ReadonlySet<string>;
  readonly filteredAfterPaths: ReadonlySet<string>;
  isFromBaseIndex(relPath: string, oid: string): boolean;
  readBlobSize(oid: string): Promise<number | null>;
  readWorktreeBlob(oid: string, relPath: string, side?: "before" | "after"): Promise<Buffer | null>;
  cleanup(): Promise<void>;
}> {
  const emptySet = new Set<string>();
  const cleanup = async (): Promise<void> => {
    await rm(scratch.scratchDir, { recursive: true, force: true }).catch(() => {});
  };
  const emptyResult = {
    comparisonFailed: true,
    repoTopLevel: scratch.repo.topLevel,
    entries: [] as readonly GitDiffEntry[],
    filteredBeforePaths: emptySet,
    filteredAfterPaths: emptySet,
    isFromBaseIndex: () => false,
    readBlobSize: async () => null,
    readWorktreeBlob: async () => null,
    cleanup,
  };

  // Re-collect configured filters at turn finish so any filter registered mid-turn (e.g. via `shell`) is also disabled!
  const latestOverrides = await collectDisabledFilterOverrides(scratch.repo.topLevel);
  if (latestOverrides === null) {
    return emptyResult;
  }
  const mergedOverrideMap = new Map<string, string>();
  for (const item of scratch.disabledFilterOverrides) mergedOverrideMap.set(item.key, item.value);
  for (const item of latestOverrides) mergedOverrideMap.set(item.key, item.value);
  const overrides: GitConfigOverride[] = [...mergedOverrideMap.entries()].map(([key, value]) => ({ key, value }));

  const env = hardenedEnv(scratch, overrides);
  const cfg = hardenedConfigArgs(scratch.lfsDir, overrides);
  const filterCfg = worktreeFilterConfigArgs(scratch.lfsDir, overrides);

  const endCaptured = await captureWorktreeTree(scratch, overrides);
  if (endCaptured === null) return emptyResult;
  if (endCaptured.tree === scratch.startTree) return { ...emptyResult, comparisonFailed: false };
  const endTree = endCaptured.tree;

  const diffRes = await runGit(
    scratch.repo.topLevel,
    [...cfg, "diff-tree", "-r", "-z", "--no-renames", "--raw", scratch.startTree, endTree],
    env,
  );
  if (diffRes === null) {
    return emptyResult;
  }

  const entries = parseRawDiffTreeZ(diffRes.stdout, scratch.repo.topLevel);
  const changedRelPaths = entries.map((e) => e.relPath);
  const { oids: baseIndexOids, unknownPaths: baseIndexUnknown } = await queryBaseIndexOids(
    scratch,
    overrides,
    changedRelPaths,
  );
  const isFromBaseIndex = (relPath: string, oid: string): boolean =>
    baseIndexUnknown.has(relPath) || baseIndexOids.get(relPath) === oid;

  const baseBeforePaths = entries
    .filter((e) => e.beforeOid !== null && isFromBaseIndex(e.relPath, e.beforeOid))
    .map((e) => e.relPath);
  const baseAfterPaths = entries
    .filter((e) => e.afterOid !== null && isFromBaseIndex(e.relPath, e.afterOid))
    .map((e) => e.relPath);
  const nonBaseBeforePaths = scratch.bypassedStartAttrs
    ? []
    : entries.filter((e) => e.beforeOid !== null && !isFromBaseIndex(e.relPath, e.beforeOid)).map((e) => e.relPath);
  const nonBaseAfterPaths = endCaptured.bypassedAttrs
    ? []
    : entries.filter((e) => e.afterOid !== null && !isFromBaseIndex(e.relPath, e.afterOid)).map((e) => e.relPath);

  const normAttrs = ["text", "eol", "working-tree-encoding", "ident"] as const;
  const [filteredBeforePaths, filteredAfterPaths, normalizedBefore, normalizedAfter, autoCrlf] = await Promise.all([
    detectPathsWithAttributes(scratch.repo.topLevel, scratch.startTree, ["filter"], baseBeforePaths, cfg, env),
    detectPathsWithAttributes(scratch.repo.topLevel, endTree, ["filter"], baseAfterPaths, cfg, env),
    detectPathsWithAttributes(
      scratch.repo.topLevel,
      scratch.startTree,
      normAttrs,
      [...baseBeforePaths, ...nonBaseBeforePaths],
      cfg,
      env,
    ),
    detectPathsWithAttributes(
      scratch.repo.topLevel,
      endTree,
      normAttrs,
      [...baseAfterPaths, ...nonBaseAfterPaths],
      cfg,
      env,
    ),
    runGit(scratch.repo.topLevel, [...filterCfg, "config", "--default=false", "--get", "core.autocrlf"], env),
  ]);
  for (const p of baseIndexUnknown) {
    filteredBeforePaths.add(p);
    filteredAfterPaths.add(p);
  }

  const read = async (args: string[], stdin: string) => {
    const result = await runGitProcess(scratch.repo.topLevel, [...cfg, ...args], env, { stdin });
    return result?.code === 0 ? result.stdout : null;
  };
  const reader = await createGitObjectReader({
    entries,
    limit: options?.maxFileBytes ?? ChangesLimits.maxFileBytes,
    budget: options?.remainingBytes ?? (() => ChangesLimits.maxSessionBytes),
    run: read,
    filtered: async (side, args, stdin) => {
      const attrTree = side === "before" ? scratch.startTree : endTree;
      const result = await runGitProcess(
        scratch.repo.topLevel,
        [...filterCfg, `--attr-source=${attrTree}`, ...args],
        env,
        { stdin },
      );
      if (result?.code === 0) return result.stdout;
      if (result && /unknown option.*attr-source/i.test(result.stderr)) {
        const fallback = await runGitProcess(scratch.repo.topLevel, [...filterCfg, ...args], env, { stdin });
        if (fallback?.code === 0) return fallback.stdout;
      }
      return null;
    },
    needsCheckout: (side, path, oid) =>
      (isFromBaseIndex(path, oid) && autoCrlf?.stdout.trim().toLowerCase() !== "false") ||
      (side === "before" ? normalizedBefore : normalizedAfter).has(path),
    unavailable: (side, path) => (side === "before" ? filteredBeforePaths : filteredAfterPaths).has(path),
  });
  return {
    comparisonFailed: false,
    repoTopLevel: scratch.repo.topLevel,
    entries,
    filteredBeforePaths,
    filteredAfterPaths,
    isFromBaseIndex,
    ...reader,
    cleanup,
  };
}
