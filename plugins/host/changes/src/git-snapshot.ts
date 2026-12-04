// Hardened private Git worktree snapshot engine (DSH dual-track + OpenCode splitIndex/no-renames + T3Code LFS/quarantine).
// Zero writes to the user's real `.git/index`, `.git/objects`, or `sharedindex.*`.

import { spawn } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { ChangedFileStatus } from "./protocol.ts";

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
    {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      GIT_INDEX_FILE: indexFileOverride ?? scratch.indexFile,
      GIT_OBJECT_DIRECTORY: scratch.objectsDir,
      GIT_ALTERNATE_OBJECT_DIRECTORIES: scratch.repo.objectsDir,
      GIT_QUARANTINE_PATH: scratch.objectsDir,
    },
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
    const finish = (val: { code: number; stdout: Buffer; stderr: string } | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(val);
    };

    const child = spawn("git", args, {
      cwd,
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });

    const outChunks: Buffer[] = [];
    const errChunks: Buffer[] = [];
    let outLen = 0;
    let errLen = 0;
    let overflowed = false;

    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Ignore kill failures.
      }
      finish(null);
    }, GIT_TIMEOUT_MS);
    timer.unref?.();

    child.stdout.on("data", (chunk: Buffer) => {
      if (overflowed) return;
      outLen += chunk.byteLength;
      if (outLen > maxBuffer) {
        overflowed = true;
        try {
          child.kill("SIGKILL");
        } catch {
          // Ignore kill failures.
        }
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

    child.on("error", () => finish(null));
    child.on("close", (code, signal) => {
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
  env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
  stdin?: string | Buffer,
): Promise<{ stdout: string; stderr: string } | null> {
  const res = await runGitProcess(cwd, args, env, stdin === undefined ? undefined : { stdin });
  if (res === null || res.code !== 0) return null;
  return { stdout: res.stdout.toString("utf8"), stderr: res.stderr };
}

async function runGitBufferWithStatus(
  cwd: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<{ code: number; stdout: Buffer; stderr: string } | null> {
  return runGitProcess(cwd, args, env);
}

async function runGitBuffer(cwd: string, args: readonly string[], env: NodeJS.ProcessEnv): Promise<Buffer | null> {
  const res = await runGitProcess(cwd, args, env);
  if (res === null || res.code !== 0) return null;
  return res.stdout;
}

function chunkPaths(paths: readonly string[], maxChars = GIT_ARGV_CHUNK_CHARS): string[][] {
  const chunks: string[][] = [];
  let current: string[] = [];
  let chars = 0;
  for (const p of paths) {
    const cost = p.length + 4;
    if (current.length > 0 && chars + cost > maxChars) {
      chunks.push(current);
      current = [];
      chars = 0;
    }
    current.push(p);
    chars += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

/**
 * Collects exact overrides for every configured `filter.<subsection>.{clean,smudge,process,required}` key.
 * - Preserves case-sensitive subsections (does NOT skip `filter.LFS.*` or `filter.lfs.custom.*`).
 * - Handles subsections containing `=` via `GIT_CONFIG_COUNT` in `buildConfigEnv`.
 * - Fails closed (`null`) on any non-1 Git config error so custom filters never run silently.
 */
async function collectDisabledFilterOverrides(topLevel: string): Promise<GitConfigOverride[] | null> {
  const baseEnv: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };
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
  let addRes = await runGitProcess(
    scratch.repo.topLevel,
    [...cfg, "-c", `core.attributesFile=${NULL_HOOKS}`, `--attr-source=${scratch.emptyTreeOid}`, "add", "--all"],
    env,
  );
  if (addRes !== null && addRes.code === 0) {
    bypassedAttrs = !hasNonEmptyInfoAttributes(scratch.repo.gitDir);
  } else if (addRes !== null && /unknown option.*attr-source/i.test(addRes.stderr)) {
    addRes = await runGitProcess(scratch.repo.topLevel, [...cfg, "add", "--all"], env);
  }
  if (addRes === null || addRes.code !== 0) return null;
  const treeRes = await runGit(scratch.repo.topLevel, [...cfg, "write-tree"], env);
  if (treeRes === null) return null;
  const oid = treeRes.stdout.trim();
  return /^[0-9a-f]{40,64}$/i.test(oid) ? { tree: oid, bypassedAttrs } : null;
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
  const baseIndexFile = join(scratchDir, "base-index");

  try {
    await mkdir(objectsDir, { recursive: true });
    await mkdir(lfsDir, { recursive: true });
    const disabledFilterOverrides = await collectDisabledFilterOverrides(repo.topLevel);
    if (disabledFilterOverrides === null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
      return null;
    }
    const basePart = { repo, scratchDir, indexFile, baseIndexFile, objectsDir, lfsDir };
    const emptyTreeOid = await resolveEmptyTreeOid(repo.topLevel, hardenedEnv(basePart, disabledFilterOverrides));
    const hasBaseIndex = await prepareScratchIndex(basePart, disabledFilterOverrides);
    const captured = await captureWorktreeTree({ ...basePart, emptyTreeOid }, disabledFilterOverrides);
    if (captured === null) {
      await rm(scratchDir, { recursive: true, force: true }).catch(() => {});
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
      beforeOid: oldOid === ZERO_OID ? null : oldOid,
      afterOid: newOid === ZERO_OID ? null : newOid,
    });
  }
  return entries;
}

/** Captures the end-of-turn worktree tree and diffs it against `scratch.startTree` with `--no-renames`. */
export async function finishGitTurnSnapshot(scratch: GitTurnScratch): Promise<{
  readonly repoTopLevel: string;
  readonly entries: readonly GitDiffEntry[];
  readonly filteredBeforePaths: ReadonlySet<string>;
  readonly filteredAfterPaths: ReadonlySet<string>;
  isFromBaseIndex(relPath: string, oid: string): boolean;
  readBlobSize(oid: string): Promise<number | null>;
  readBlob(oid: string): Promise<Buffer | null>;
  readWorktreeBlob(oid: string, relPath: string, side?: "before" | "after"): Promise<Buffer | null>;
  cleanup(): Promise<void>;
}> {
  const emptySet = new Set<string>();
  const cleanup = async (): Promise<void> => {
    await rm(scratch.scratchDir, { recursive: true, force: true }).catch(() => {});
  };
  const emptyResult = {
    repoTopLevel: scratch.repo.topLevel,
    entries: [] as readonly GitDiffEntry[],
    filteredBeforePaths: emptySet,
    filteredAfterPaths: emptySet,
    isFromBaseIndex: () => false,
    readBlobSize: async () => null,
    readBlob: async () => null,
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
  if (endCaptured === null || endCaptured.tree === scratch.startTree) {
    return emptyResult;
  }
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
  const [filteredBeforePaths, filteredAfterPaths, normNonBaseBefore, normNonBaseAfter] = await Promise.all([
    detectPathsWithAttributes(scratch.repo.topLevel, scratch.startTree, ["filter"], baseBeforePaths, cfg, env),
    detectPathsWithAttributes(scratch.repo.topLevel, endTree, ["filter"], baseAfterPaths, cfg, env),
    detectPathsWithAttributes(scratch.repo.topLevel, scratch.startTree, normAttrs, nonBaseBeforePaths, cfg, env),
    detectPathsWithAttributes(scratch.repo.topLevel, endTree, normAttrs, nonBaseAfterPaths, cfg, env),
  ]);
  for (const p of baseIndexUnknown) {
    filteredBeforePaths.add(p);
    filteredAfterPaths.add(p);
  }

  const readBlobSize = async (oid: string): Promise<number | null> => {
    const res = await runGit(scratch.repo.topLevel, [...cfg, "cat-file", "-s", oid], env);
    if (res === null) return null;
    const parsed = Number.parseInt(res.stdout.trim(), 10);
    return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
  };

  const readBlob = (oid: string): Promise<Buffer | null> =>
    runGitBuffer(scratch.repo.topLevel, [...cfg, "cat-file", "blob", oid], env);

  const readWorktreeBlob = async (
    oid: string,
    relPath: string,
    side: "before" | "after" = "before",
  ): Promise<Buffer | null> => {
    const fromBase = isFromBaseIndex(relPath, oid);
    const needsAttrCheckout =
      fromBase || (side === "before" ? normNonBaseBefore.has(relPath) : normNonBaseAfter.has(relPath));
    // Blobs freshly hashed with `--attr-source=<emptyTree>` and `core.autocrlf=false` already hold exact raw disk bytes.
    if (!needsAttrCheckout) {
      return readBlob(oid);
    }
    // Evaluate `.gitattributes` from the corresponding snapshot tree (`startTree` for `before`, `endTree` for `after`)
    // so modifying `.gitattributes` in the same turn preserves exact historical EOL/encoding rules.
    const attrTree = side === "before" ? scratch.startTree : endTree;
    const primary = await runGitBufferWithStatus(
      scratch.repo.topLevel,
      [...filterCfg, `--attr-source=${attrTree}`, "cat-file", "--filters", `--path=${relPath}`, oid],
      env,
    );
    if (primary !== null && primary.code === 0) return primary.stdout;
    if (primary !== null && /unknown option.*attr-source/i.test(primary.stderr)) {
      const fallback = await runGitBuffer(
        scratch.repo.topLevel,
        [...filterCfg, "cat-file", "--filters", `--path=${relPath}`, oid],
        env,
      );
      return fallback;
    }
    // Fail closed (never silently fall back to unfiltered LF bytes on timeout / maxBuffer / iconv error).
    return null;
  };

  return {
    repoTopLevel: scratch.repo.topLevel,
    entries,
    filteredBeforePaths,
    filteredAfterPaths,
    isFromBaseIndex,
    readBlobSize,
    readBlob,
    readWorktreeBlob,
    cleanup,
  };
}
