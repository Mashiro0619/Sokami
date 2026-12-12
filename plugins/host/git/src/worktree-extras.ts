// Worktrunk-grade Git worktree helpers: deterministic hash ports, `.worktreeinclude` COW copy with mtime preservation,
// fsmonitor daemon shutdown, same-volume atomic trash staging + async drain, `--force` safety ref backups,
// 6-step squash-aware integration detection, atomic CAS branch deletion, and SHA-256 approved worktree hooks.

import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, realpath, rename, rm, utimes } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { runGit } from "./runner.ts";

const WORKTREE_PORT_MIN = 10_000;
const WORKTREE_PORT_RANGE = 10_000;
const MAX_PATCH_ID_COMMITS = 500;
const MAX_COPY_IGNORED_FILES = 20_000;
const TRASH_DIR_NAME = "sokami-trash";
const VCS_EXCLUDED_SEGMENTS = new Set([".git", ".hg", ".svn", ".sokami-worktrees"]);

/**
 * Deterministic worktree port allocator in `10000..=19999` (mirrors Worktrunk's `hash_port` range).
 * Same key (e.g. `<projectId>:<branch>`) always yields the same port so parallel dev servers never collide.
 */
export function computeWorktreeHashPort(key: string): number {
  const digest = createHash("sha256").update(key, "utf8").digest();
  const value = digest.readBigUInt64BE(0);
  return WORKTREE_PORT_MIN + Number(value % BigInt(WORKTREE_PORT_RANGE));
}

function normalizePosixRel(raw: string): string {
  return raw
    .replaceAll("\\", "/")
    .replace(/^\.\/+/, "")
    .replace(/\/+$/, "");
}

function isInsideRoot(rootReal: string, candidateReal: string): boolean {
  const cmpRoot = process.platform === "win32" ? rootReal.toLowerCase() : rootReal;
  const cmpCand = process.platform === "win32" ? candidateReal.toLowerCase() : candidateReal;
  return cmpCand === cmpRoot || cmpCand.startsWith(`${cmpRoot}${sep}`);
}

function containsExcludedSegment(relPosix: string): boolean {
  const parts = relPosix.split("/").filter(Boolean);
  return parts.some((seg) => VCS_EXCLUDED_SEGMENTS.has(seg));
}

export interface CopyWorktreeIgnoredResult {
  readonly copiedFiles: number;
  readonly skippedEntries: number;
  readonly truncated: boolean;
}

/**
 * Copies gitignored files matched by `<mainRoot>/.worktreeinclude` into `targetPath` using copy-on-write
 * (`COPYFILE_FICLONE`) while preserving file `atime`/`mtime`, blocking symlink escapes, skipping VCS metadata
 * and nested worktree boundaries, and pruning overlapping paths.
 */
export async function copyWorktreeIgnoredFiles(
  mainRoot: string,
  targetPath: string,
): Promise<CopyWorktreeIgnoredResult> {
  const includeFile = join(mainRoot, ".worktreeinclude");
  const incStat = await lstat(includeFile).catch(() => null);
  if (incStat === null || incStat.isSymbolicLink() || !incStat.isFile()) {
    return { copiedFiles: 0, skippedEntries: 0, truncated: false };
  }

  const [ignoredRes, includedRes] = await Promise.all([
    runGit(["ls-files", "-z", "--ignored", "--exclude-standard", "-o", "--directory"], {
      cwd: mainRoot,
      readOnly: true,
      timeoutMs: 30_000,
    }),
    runGit(["ls-files", "-z", "--ignored", `--exclude-from=${includeFile}`, "-o", "--directory"], {
      cwd: mainRoot,
      readOnly: true,
      timeoutMs: 30_000,
    }),
  ]);
  if (ignoredRes.code !== 0 || includedRes.code !== 0) {
    return { copiedFiles: 0, skippedEntries: 0, truncated: false };
  }

  const ignoredEntries = ignoredRes.stdout.split("\0").filter((s) => s !== "");
  const includedEntries = includedRes.stdout.split("\0").filter((s) => s !== "");
  if (ignoredEntries.length === 0 || includedEntries.length === 0) {
    return { copiedFiles: 0, skippedEntries: 0, truncated: false };
  }

  const ignoredDirs: string[] = [];
  const ignoredFiles = new Set<string>();
  for (const raw of ignoredEntries) {
    if (raw.endsWith("/")) ignoredDirs.push(normalizePosixRel(raw));
    else ignoredFiles.add(normalizePosixRel(raw));
  }

  const includedDirs: string[] = [];
  const includedFiles = new Set<string>();
  for (const raw of includedEntries) {
    if (raw.endsWith("/")) includedDirs.push(normalizePosixRel(raw));
    else includedFiles.add(normalizePosixRel(raw));
  }

  const isUnderDir = (entry: string, dirList: readonly string[]): boolean =>
    dirList.some((d) => entry === d || entry.startsWith(`${d}/`));

  const matched = new Set<string>();
  for (const entry of includedEntries) {
    const clean = normalizePosixRel(entry);
    if (clean === "" || containsExcludedSegment(clean)) continue;
    if (ignoredFiles.has(clean) || isUnderDir(clean, ignoredDirs)) {
      matched.add(clean);
    }
  }
  for (const entry of ignoredEntries) {
    const clean = normalizePosixRel(entry);
    if (clean === "" || containsExcludedSegment(clean)) continue;
    if (includedFiles.has(clean) || isUnderDir(clean, includedDirs)) {
      matched.add(clean);
    }
  }
  if (matched.size === 0) {
    return { copiedFiles: 0, skippedEntries: 0, truncated: false };
  }

  // Deduplicate overlapping prefixes (parent directory subsumes child entries).
  const sortedCandidates = [...matched].sort((a, b) => a.length - b.length || a.localeCompare(b));
  const pruned: string[] = [];
  for (const candidate of sortedCandidates) {
    if (pruned.some((parent) => candidate === parent || candidate.startsWith(`${parent}/`))) continue;
    pruned.push(candidate);
  }

  const [realMainRoot, realTargetRoot] = await Promise.all([realpath(mainRoot), realpath(targetPath)]);
  let copiedFiles = 0;
  let skippedEntries = 0;
  let truncated = false;

  const copyEntryRecursive = async (relPosix: string, isRootCandidate: boolean): Promise<void> => {
    if (copiedFiles >= MAX_COPY_IGNORED_FILES) {
      truncated = true;
      skippedEntries += 1;
      return;
    }
    if (containsExcludedSegment(relPosix)) {
      skippedEntries += 1;
      return;
    }
    const srcAbs = resolve(mainRoot, relPosix);
    const dstAbs = resolve(targetPath, relPosix);
    const st = await lstat(srcAbs).catch(() => null);
    if (st === null || st.isSymbolicLink()) {
      skippedEntries += 1;
      return;
    }
    const realSrc = await realpath(srcAbs).catch(() => null);
    if (realSrc === null || !isInsideRoot(realMainRoot, realSrc)) {
      skippedEntries += 1;
      return;
    }
    if (st.isDirectory()) {
      // Drop nested Git repositories / nested worktree boundaries.
      if (!isRootCandidate || relPosix !== "") {
        const nestedGit = await lstat(join(srcAbs, ".git")).catch(() => null);
        if (nestedGit !== null) {
          skippedEntries += 1;
          return;
        }
      }
      await mkdir(dstAbs, { recursive: true });
      const children = await readdir(srcAbs).catch(() => [] as string[]);
      for (const child of children) {
        await copyEntryRecursive(`${relPosix}/${child}`, false);
      }
      await utimes(dstAbs, st.atime, st.mtime).catch(() => {});
      return;
    }
    if (!st.isFile()) {
      skippedEntries += 1;
      return;
    }

    const dstParent = dirname(dstAbs);
    await mkdir(dstParent, { recursive: true });
    const realDstParent = await realpath(dstParent).catch(() => null);
    if (realDstParent === null || !isInsideRoot(realTargetRoot, realDstParent)) {
      skippedEntries += 1;
      return;
    }
    try {
      await copyFile(srcAbs, dstAbs, fsConstants.COPYFILE_FICLONE);
      await utimes(dstAbs, st.atime, st.mtime).catch(() => {});
      copiedFiles += 1;
    } catch {
      skippedEntries += 1;
    }
  };

  for (const rel of pruned) {
    await copyEntryRecursive(rel, true);
  }
  return { copiedFiles, skippedEntries, truncated };
}

/**
 * Best-effort shutdown of Git's built-in fsmonitor daemon inside a worktree BEFORE removal/rename
 * so Windows does not hold open directory handles (`EPERM` / `EBUSY`).
 */
export async function stopFsmonitorDaemon(worktreePath: string): Promise<void> {
  await runGit(["fsmonitor--daemon", "stop"], {
    cwd: worktreePath,
    timeoutMs: 2_000,
    env: {
      GIT_DIR: undefined,
      GIT_WORK_TREE: undefined,
      GIT_INDEX_FILE: undefined,
    },
  }).catch(() => {});
}

/**
 * Atomically moves `worktreePath` into `<commonDir>/sokami-trash/<label>-<ts>-<rand>` (instant on same volume)
 * and kicks off an unref'd background drain so worktree cleanup never blocks on giant `node_modules/` deletion.
 * Returns `false` if rename fails (e.g. cross-volume legacy pool or open file lock) so caller falls back to `git worktree remove`.
 */
export async function stageWorktreeToTrash(commonDir: string, worktreePath: string, label: string): Promise<boolean> {
  const trashRoot = join(commonDir, TRASH_DIR_NAME);
  await mkdir(trashRoot, { recursive: true });
  const safeLabel =
    label
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 32) || "wt";
  const stagedPath = join(trashRoot, `${safeLabel}-${Date.now()}-${randomBytes(4).toString("hex")}`);
  try {
    await rename(worktreePath, stagedPath);
  } catch {
    return false;
  }

  // Drain staged directory (and any lingering trash entries) asynchronously without keeping the event loop alive.
  const timer = setTimeout(() => {
    void drainWorktreeTrash(commonDir);
  }, 0);
  timer.unref?.();
  return true;
}

export async function drainWorktreeTrash(commonDir: string, attempt = 0): Promise<void> {
  const trashRoot = join(commonDir, TRASH_DIR_NAME);
  const entries = await readdir(trashRoot).catch(() => [] as string[]);
  let retryableFailure = false;
  for (const entry of entries) {
    const abs = join(trashRoot, entry);
    try {
      await rm(abs, { recursive: true, force: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "EBUSY" || code === "EPERM" || code === "ENOTEMPTY") {
        retryableFailure = true;
      }
    }
  }
  if (retryableFailure && attempt < 3) {
    const timer = setTimeout(
      () => {
        void drainWorktreeTrash(commonDir, attempt + 1);
      },
      500 * (attempt + 1),
    );
    timer.unref?.();
  }
}

/**
 * Records a recoverable ref under `refs/sokami-backup/<branch>` before `--force` removal/discard of a managed worktree.
 */
export async function backupWorktreeRef(commonDir: string, branch: string): Promise<string | null> {
  const shaRes = await runGit(["--git-dir", commonDir, "rev-parse", "--verify", `refs/heads/${branch}`], {
    cwd: commonDir,
    readOnly: true,
  });
  if (shaRes.code !== 0) return null;
  const sha = shaRes.stdout.trim();
  if (!/^[0-9a-f]{40,64}$/i.test(sha)) return null;
  const backupRef = `refs/sokami-backup/${branch}`;
  const upd = await runGit(["--git-dir", commonDir, "update-ref", backupRef, sha], { cwd: commonDir });
  return upd.code === 0 ? backupRef : null;
}

export type BranchIntegrationReason =
  | "same_commit"
  | "ancestor"
  | "no_added_changes"
  | "trees_match"
  | "merge_adds_nothing"
  | "patch_id_match";

export interface BranchIntegrationCheck {
  readonly integrated: boolean;
  readonly reason?: BranchIntegrationReason;
  readonly branchSha?: string;
}

function parsePatchIdLine(stdout: string): string | null {
  const firstLine = stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
  if (firstLine === "") return null;
  const patchId = firstLine.split(/\s+/)[0] ?? "";
  return /^[0-9a-f]{40,64}$/i.test(patchId) ? patchId : null;
}

/**
 * Worktrunk 6-step squash-aware branch integration cascade:
 * 1. `same_commit`        — branch tip equals target tip
 * 2. `ancestor`           — branch tip is an ancestor of target
 * 3. `no_added_changes`   — `merge-base..branch` has empty diff
 * 4. `trees_match`        — `branch^{tree} == target^{tree}`
 * 5. `merge_adds_nothing` — `git merge-tree --write-tree target branch` == `target^{tree}`
 * 6. `patch_id_match`     — combined branch patch-id matches any commit patch-id in `merge-base..target` (cap 500)
 */
export async function checkBranchIntegrated(
  commonDir: string,
  branch: string,
  targetRef: string,
): Promise<BranchIntegrationCheck> {
  const [branchShaRes, targetShaRes] = await Promise.all([
    runGit(["--git-dir", commonDir, "rev-parse", "--verify", `refs/heads/${branch}`], {
      cwd: commonDir,
      readOnly: true,
    }),
    runGit(["--git-dir", commonDir, "rev-parse", "--verify", targetRef], {
      cwd: commonDir,
      readOnly: true,
    }),
  ]);
  if (branchShaRes.code !== 0 || targetShaRes.code !== 0) {
    return { integrated: false };
  }
  const branchSha = branchShaRes.stdout.trim();
  const targetSha = targetShaRes.stdout.trim();

  // Step 1: SameCommit
  if (branchSha === targetSha) {
    return { integrated: true, reason: "same_commit", branchSha };
  }

  // Step 2: Ancestor
  const ancRes = await runGit(["--git-dir", commonDir, "merge-base", "--is-ancestor", branchSha, targetSha], {
    cwd: commonDir,
    readOnly: true,
  });
  if (ancRes.code === 0) {
    return { integrated: true, reason: "ancestor", branchSha };
  }

  const mbRes = await runGit(["--git-dir", commonDir, "merge-base", targetSha, branchSha], {
    cwd: commonDir,
    readOnly: true,
  });
  const mergeBase = mbRes.code === 0 ? mbRes.stdout.trim() : "";

  // Step 3: NoAddedChanges (`diff-tree --quiet <mergeBase> <branch>`)
  if (mergeBase !== "") {
    const noAddedRes = await runGit(["--git-dir", commonDir, "diff-tree", "--quiet", mergeBase, branchSha], {
      cwd: commonDir,
      readOnly: true,
    });
    if (noAddedRes.code === 0) {
      return { integrated: true, reason: "no_added_changes", branchSha };
    }
  }

  // Step 4: TreesMatch (`branch^{tree} == target^{tree}`)
  const [branchTreeRes, targetTreeRes] = await Promise.all([
    runGit(["--git-dir", commonDir, "rev-parse", `${branchSha}^{tree}`], { cwd: commonDir, readOnly: true }),
    runGit(["--git-dir", commonDir, "rev-parse", `${targetSha}^{tree}`], { cwd: commonDir, readOnly: true }),
  ]);
  const branchTree = branchTreeRes.code === 0 ? branchTreeRes.stdout.trim() : "";
  const targetTree = targetTreeRes.code === 0 ? targetTreeRes.stdout.trim() : "";
  if (branchTree !== "" && targetTree !== "" && branchTree === targetTree) {
    return { integrated: true, reason: "trees_match", branchSha };
  }

  // Step 5: MergeAddsNothing (`git merge-tree --write-tree target branch` == `target^{tree}`)
  if (targetTree !== "") {
    const mtRes = await runGit(["--git-dir", commonDir, "merge-tree", "--write-tree", targetSha, branchSha], {
      cwd: commonDir,
      readOnly: true,
    });
    if (mtRes.code === 0) {
      const mergedTree = mtRes.stdout.trim().split(/\r?\n/)[0]?.trim() ?? "";
      if (mergedTree === targetTree) {
        return { integrated: true, reason: "merge_adds_nothing", branchSha };
      }
    }
  }

  // Step 6: PatchIdMatch (combined branch diff patch-id matches a commit in `mergeBase..target`, capped at 500)
  if (mergeBase !== "") {
    const branchPatchRes = await runGit(
      ["--git-dir", commonDir, "diff-tree", "--ignore-submodules=none", "--patch", mergeBase, branchSha],
      { cwd: commonDir, readOnly: true },
    );
    if (branchPatchRes.code === 0 && branchPatchRes.stdout.trim() !== "") {
      const pidRes = await runGit(["patch-id", "--verbatim"], {
        cwd: commonDir,
        readOnly: true,
        stdin: branchPatchRes.stdout,
      });
      const branchPatchId = pidRes.code === 0 ? parsePatchIdLine(pidRes.stdout) : null;
      if (branchPatchId !== null) {
        const logRes = await runGit(
          [
            "--git-dir",
            commonDir,
            "log",
            "-n",
            String(MAX_PATCH_ID_COMMITS),
            "--patch",
            "--ignore-submodules=none",
            `${mergeBase}..${targetSha}`,
          ],
          { cwd: commonDir, readOnly: true },
        );
        if (logRes.code === 0 && logRes.stdout.trim() !== "") {
          const targetPidsRes = await runGit(["patch-id", "--verbatim"], {
            cwd: commonDir,
            readOnly: true,
            stdin: logRes.stdout,
          });
          if (targetPidsRes.code === 0) {
            for (const line of targetPidsRes.stdout.split(/\r?\n/)) {
              const pid = line.trim().split(/\s+/)[0] ?? "";
              if (pid === branchPatchId) {
                return { integrated: true, reason: "patch_id_match", branchSha };
              }
            }
          }
        }
      }
    }
  }

  return { integrated: false, branchSha };
}

/**
 * Atomic Compare-And-Swap branch ref deletion: deletes `refs/heads/<branch>` ONLY if it still points to `expectedSha`.
 */
export async function deleteBranchCas(commonDir: string, branch: string, expectedSha?: string): Promise<boolean> {
  let sha = expectedSha;
  if (sha === undefined || !/^[0-9a-f]{40,64}$/i.test(sha)) {
    const rev = await runGit(["--git-dir", commonDir, "rev-parse", "--verify", `refs/heads/${branch}`], {
      cwd: commonDir,
      readOnly: true,
    });
    if (rev.code !== 0) return false;
    sha = rev.stdout.trim();
  }
  const del = await runGit(["--git-dir", commonDir, "update-ref", "-d", `refs/heads/${branch}`, sha], {
    cwd: commonDir,
  });
  return del.code === 0;
}

export interface WorktreeHookPlan {
  readonly postCreate: readonly string[];
  readonly preRemove: readonly string[];
  readonly digest: string;
}

/** Computes a stable SHA-256 approval digest over a frozen worktree hook plan so untrusted edits cannot execute silently. */
export function computeWorktreeHookDigest(postCreate: readonly string[], preRemove: readonly string[]): string {
  return createHash("sha256").update(JSON.stringify({ postCreate, preRemove }), "utf8").digest("hex");
}

/** Reads optional `<mainRoot>/.sokami/worktree-hooks.json` without executing anything; returns `null` if absent/invalid. */
export async function loadWorktreeHookPlan(mainRoot: string): Promise<WorktreeHookPlan | null> {
  const hookPath = join(mainRoot, ".sokami", "worktree-hooks.json");
  const st = await lstat(hookPath).catch(() => null);
  if (st === null || st.isSymbolicLink() || !st.isFile()) return null;
  try {
    const raw = JSON.parse(await readFile(hookPath, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null) return null;
    const obj = raw as Record<string, unknown>;
    const toStrings = (v: unknown): string[] =>
      Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.trim() !== "") : [];
    const postCreate = toStrings(obj.postCreate);
    const preRemove = toStrings(obj.preRemove);
    if (postCreate.length === 0 && preRemove.length === 0) return null;
    return {
      postCreate,
      preRemove,
      digest: computeWorktreeHookDigest(postCreate, preRemove),
    };
  } catch {
    return null;
  }
}

export function isPathInsideDir(parent: string, child: string): boolean {
  const absP = resolve(parent);
  const absC = resolve(child);
  const rel = relative(absP, absC);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel) && basename(absC) !== "";
}
