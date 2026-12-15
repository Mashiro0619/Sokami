// Both removal entry points reserve all workspace users before reaching this code.
import { randomUUID } from "node:crypto";
import { cp, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { SokamiError } from "@sokami/contracts";
import { GitErrorCode, type GitWorktreeInfo, type WorktreeRemoval } from "./protocol.ts";
import { runGit } from "./runner.ts";
import { stopFsmonitorDaemon } from "./worktree-extras.ts";

function failed(message: string): never {
  throw new SokamiError(GitErrorCode.commandFailed, message);
}
async function git(cwd: string, args: string[], stdin?: string): Promise<string> {
  const res = await runGit(args, { cwd, timeoutMs: 60000, ...(stdin === undefined ? {} : { stdin }) });
  if (res.code !== 0) failed(res.stderr.trim() || `git ${args[0]} failed`);
  return res.stdout.trimEnd();
}
async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}
function contains(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(`..${sep}`);
}

/** Verify both directions of the registration before operating on the directory. */
async function registration(common: string, wt: GitWorktreeInfo) {
  const path = await realpath(wt.path);
  if ((await lstat(wt.path)).isSymbolicLink() || contains(path, common) || contains(common, path)) {
    failed("Worktree and repository metadata must be separate directories");
  }
  const admin = await realpath(await git(path, ["rev-parse", "--absolute-git-dir"]));
  const link = join(path, ".git");
  if (
    !(await lstat(link)).isFile() ||
    relative(dirname(admin), join(common, "worktrees")) !== "" ||
    relative(await realpath(resolve(admin, (await readFile(join(admin, "gitdir"), "utf8")).trimEnd())), link) !== "" ||
    relative(await realpath(await git(path, ["rev-parse", "--show-toplevel"])), path) !== "" ||
    (await git(path, ["rev-parse", "--verify", "HEAD"])) !== wt.head
  ) {
    failed("Worktree metadata changed. Refresh the worktree list and try again.");
  }
  return admin;
}

/** Keep the live directory byte-for-byte, including ignored files, outside any automatically drained path.
 * Only HEAD and the existing index are pinned in Git. Untracked or ignored secrets never enter Git objects. */
async function preserve(
  common: string,
  wt: GitWorktreeInfo,
  admin: string,
  check: () => void,
  unregister: () => Promise<void>,
): Promise<WorktreeRemoval> {
  const token = randomUUID();
  const backupRef = `refs/sokami-backup/${token}/head`;
  const indexRef = `refs/sokami-backup/${token}/index`;
  const backupRoot = join(common, "sokami-worktree-backups");
  if (!(await exists(backupRoot))) await mkdir(backupRoot, { mode: 0o700 });
  if ((await lstat(backupRoot)).isSymbolicLink() || relative(await realpath(backupRoot), backupRoot) !== "") {
    failed("Worktree backup directory must not be a link");
  }
  const backupPath = join(backupRoot, token);
  const files = join(backupPath, "files");
  const link = join(backupPath, "worktree-link");
  if (await exists(join(admin, "index.lock"))) failed("Worktree index is locked");
  const tree = await git(wt.path, ["write-tree"]);
  if (!/^[0-9a-f]{40,64}$/.test(tree) || !/^[0-9a-f]{40,64}$/.test(wt.head))
    failed("Missing worktree HEAD or index tree");
  await mkdir(backupPath, { mode: 0o700 });
  let refsCreated = false;
  let moved = false;
  let copiedFallback = false;
  let unlinked = false;

  const cleanupBackupArtifacts = async (): Promise<void> => {
    if (refsCreated) {
      const deletes = [`delete ${backupRef}`, `delete ${indexRef}`].join("\n");
      await runGit(["--git-dir", common, "update-ref", "--stdin"], {
        cwd: common,
        timeoutMs: 15_000,
        stdin: `${deletes}\n`,
      }).catch(() => {});
    }
    await rm(backupPath, { recursive: true, force: true }).catch(() => {});
  };

  try {
    const { path, branch, head } = wt;
    const metadata = { path, branch, head, backupRef, indexRef, tree };
    const manifest = join(backupPath, "backup.json");
    const record = JSON.stringify(metadata, null, 2);
    await writeFile(manifest, record, { flag: "wx", flush: true });
    if ((await readFile(manifest, "utf8")) !== record) failed("Could not verify worktree backup metadata");
    const commands = [
      ...(branch === null ? [] : [`verify refs/heads/${branch} ${head}`]),
      `create ${backupRef} ${head}`,
      `create ${indexRef} ${tree}`,
    ];
    await git(common, ["--git-dir", common, "update-ref", "--stdin"], `${commands.join("\n")}\n`);
    refsCreated = true;
    check();
    // F-P1-44: Handle cross-volume EXDEV by copying byte-for-byte (preserving symlinks) and verifying before deleting source.
    try {
      await rename(path, files);
      moved = true;
    } catch (renameErr) {
      if ((renameErr as NodeJS.ErrnoException).code !== "EXDEV") throw renameErr;
      await cp(path, files, {
        recursive: true,
        verbatimSymlinks: true,
        preserveTimestamps: true,
        force: false,
        errorOnExist: true,
      });
      copiedFallback = true;
    }
    await rename(join(files, ".git"), link);
    unlinked = true;
    // Recheck the index and HEAD after the move/copy, before deleting Git's per-worktree metadata.
    const args = ["--git-dir", admin, "--work-tree", files];
    if (
      (await git(common, [...args, "write-tree"])) !== tree ||
      (await git(common, [...args, "rev-parse", "--verify", "HEAD"])) !== head ||
      (!copiedFallback && (await exists(path)))
    )
      failed("Worktree changed while it was being backed up");
    check();
    if ((!copiedFallback && (await exists(path))) || (await exists(join(admin, "index.lock")))) {
      failed("Worktree path or index became busy");
    }
    if (copiedFallback) {
      await rm(path, { recursive: true, force: true });
    }
    await unregister();
  } catch (error) {
    // Never leak backup.json or refs/sokami-backup/* if backup failed before taking ownership of `path` (F-P1-44).
    if (!moved && (!copiedFallback || (await exists(wt.path)))) {
      await cleanupBackupArtifacts();
      throw error;
    }
    // Never overwrite a new occupant of the original location or restore a dangling .git link.
    try {
      if ((await exists(wt.path)) || !(await exists(admin))) failed("The original registration is no longer available");
      if (unlinked) await rename(link, join(files, ".git"));
      try {
        await rename(files, wt.path);
      } catch (restoreRenameErr) {
        if ((restoreRenameErr as NodeJS.ErrnoException).code !== "EXDEV") throw restoreRenameErr;
        await cp(files, wt.path, {
          recursive: true,
          verbatimSymlinks: true,
          preserveTimestamps: true,
          force: false,
          errorOnExist: true,
        });
      }
      await cleanupBackupArtifacts();
    } catch (rollbackError) {
      throw new SokamiError(
        GitErrorCode.commandFailed,
        `Worktree removal interrupted. Files preserved in ${backupPath}`,
        { cause: new AggregateError([error, rollbackError]) },
      );
    }
    throw error;
  }
  return { ok: true, backupRef, backupPath };
}

export async function removeRegisteredWorktree(
  commonDir: string,
  wt: GitWorktreeInfo,
  force: boolean,
  forceDeleteBranch: boolean,
  check: () => void,
): Promise<WorktreeRemoval> {
  const common = await realpath(commonDir);
  const admin = await registration(common, wt);
  if (wt.locked && !force) failed("Worktree is locked");
  const status = await git(wt.path, [
    "status",
    "--porcelain=v1",
    "-z",
    "--ignored=matching",
    "--untracked-files=normal",
    "--ignore-submodules=none",
  ]);
  if (!force && status.split("\0").some((line) => line !== "" && !line.startsWith("!! "))) {
    throw new SokamiError(
      GitErrorCode.dirtyWorktree,
      "Worktree has uncommitted or untracked changes. Commit, integrate or back up before removal.",
    );
  }
  check();
  await stopFsmonitorDaemon(wt.path);
  const unregister = async () => {
    // A force request may unregister a locked, already archived worktree only.
    const flags = wt.locked && force ? ["--force", "--force"] : [];
    await git(common, ["--git-dir", common, "worktree", "remove", ...flags, "--", wt.path]);
  };
  if (force || forceDeleteBranch || wt.detached || status !== "") {
    return preserve(common, wt, admin, check, unregister);
  }
  check();
  await unregister();
  return { ok: true };
}
