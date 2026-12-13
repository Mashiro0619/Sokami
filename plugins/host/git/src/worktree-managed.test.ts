import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import { GitService } from "./service.ts";

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
}

describe("host-git managed worktrees", () => {
  it("creates, inspects, validates cwd override, integrates (squash), and cleans up managed worktree safely", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-wt-test-"));
    const repo = join(root, "repo");
    const dataDir = join(root, "data");
    const outside = join(root, "outside");
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outside, { recursive: true });

    try {
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.email", "test@sokami.local");
      git(repo, "config", "user.name", "Sokami Test");
      git(repo, "config", "commit.gpgsign", "false");
      writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "init");

      const projectId = newId("prj", Date.now());
      const ctx = new Context();
      const service = new GitService(ctx, {
        projects: {
          get: (id) =>
            id === projectId
              ? { id: projectId, path: repo, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
              : undefined,
          add: async () => {
            throw new Error("unused");
          },
        },
        models: {
          listProviders: () => [],
          getModel: () => undefined,
          stream: async function* () {},
        },
        getDefaultModelId: () => null,
        getDataDir: () => dataDir,
      });

      // 1. Create managed worktree under `<dataDir>/worktrees/<projectId>/<short>`.
      const created = await service.createManagedWorktree(projectId, { slug: "feature-x" });
      assert.equal(created.baseBranch, "main");
      assert.match(created.branch, /^sokami\/feature-x-/);
      assert.ok(existsSync(created.path));

      const stopReporting = ctx.on("git/collectWorktreeUsage", (report) => {
        report(join(created.path, "src"), { kind: "terminal", id: "pty", title: "shell" });
        report(`${created.path}-sibling`, { kind: "editor", id: "hidden", path: "outside" });
        report(repo, { kind: "project", id: projectId, title: "repo" });
      });
      const snapshot = await service.worktrees(projectId, true);
      assert.deepEqual(
        snapshot.find((tree) => tree.main)?.usage?.map((item) => item.id),
        [projectId],
      );
      assert.deepEqual(
        snapshot.find((tree) => !tree.main)?.usage?.map((item) => item.id),
        ["pty"],
      );
      assert.ok((await service.worktrees(projectId)).every((tree) => tree.usage === undefined));
      stopReporting();

      // Forced removal must never release a live workspace holder.
      const released: boolean[] = [];
      const off = ctx.on("git/prepareWorktreeRemoval", ({ contains, block, onRelease }) => {
        if (contains(join(created.path, "nested"))) block("active terminal");
        onRelease((removed) => released.push(removed));
      });
      await assert.rejects(
        () => service.cleanupManagedWorktree(projectId, { path: created.path, force: true }),
        /active terminal/,
      );
      await assert.rejects(() => service.removeWorktree(projectId, created.path, true), /active terminal/);
      assert.deepEqual(released, [false, false]);
      assert.ok(existsSync(created.path));
      off();
      let checks = 0;
      const release = ctx.on("git/prepareWorktreeRemoval", ({ onCheck, block }) => {
        onCheck(() => {
          if (++checks === 2) block("late edit");
        });
      });
      await assert.rejects(
        () => service.cleanupManagedWorktree(projectId, { path: created.path, force: true }),
        /late edit/,
      );
      assert.equal(checks, 2);
      assert.ok(existsSync(created.path));
      release();

      // 2. Rejects arbitrary outside `cwd` override!
      await assert.rejects(() => service.status(projectId, outside), /neither the project root nor a registered/);

      // 3. Make an edit & commit inside the worktree via cwd override.
      writeFileSync(join(created.path, "feature.txt"), "new feature\n", "utf8");
      const wtDirty = await service.status(projectId, created.path);
      assert.equal(wtDirty.untracked.length, 1);

      // Refuses non-forced cleanup while dirty!
      await assert.rejects(() => service.cleanupManagedWorktree(projectId, { path: created.path }), /uncommitted/);

      await service.stage(projectId, { all: true, cwd: created.path });
      await service.commit(projectId, "add feature", false, created.path);

      // 4. Inspect worktree shows 1 commit ahead and feature.txt changed.
      const inspected = await service.inspectWorktree(projectId, created.path, "main");
      assert.equal(inspected.aheadCount, 1);
      assert.equal(inspected.dirtyCount, 0);
      assert.ok(inspected.changedFiles.some((f) => f.path === "feature.txt"));

      // 5. Squash-integrate back into `main`.
      const merged = await service.integrateWorktree(projectId, {
        path: created.path,
        targetBranch: "main",
        strategy: "squash",
      });
      assert.equal(merged.ok, true);
      assert.equal(readFileSync(join(repo, "feature.txt"), "utf8").replace(/\r\n/g, "\n"), "new feature\n");

      // 6. Cleanup removes worktree directory & deletes branch cleanly!
      const cleaned = await service.cleanupManagedWorktree(projectId, {
        path: created.path,
        deleteBranch: true,
        force: true,
      });
      assert.equal(cleaned.ok, true);
      assert.equal(cleaned.branchDeleted, true);
      assert.equal(existsSync(created.path), false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rejects dirty non-managed worktree, auto-commits or diffs dirty managed worktrees, cleanly rolls back conflicts, blocks non-managed cleanup, and handles detached HEAD & renames", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-wt-hard-"));
    const repo = join(root, "repo");
    const dataDir = join(root, "data");
    const manualWt = join(root, "manual-wt");
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    try {
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.email", "test@sokami.local");
      git(repo, "config", "user.name", "Sokami Test");
      git(repo, "config", "commit.gpgsign", "false");
      writeFileSync(join(repo, "shared.txt"), "base line 1\nbase line 2\n", "utf8");
      writeFileSync(join(repo, "old-name.txt"), "rename content\n", "utf8");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "init");

      const projectId = newId("prj", Date.now());
      const ctx = new Context();
      const service = new GitService(ctx, {
        projects: {
          get: (id) =>
            id === projectId
              ? { id: projectId, path: repo, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
              : undefined,
          add: async () => {
            throw new Error("unused");
          },
        },
        models: {
          listProviders: () => [],
          getModel: () => undefined,
          stream: async function* () {},
        },
        getDefaultModelId: () => null,
        getDataDir: () => dataDir,
      });

      // 1. Refuse cleanup of a manually created worktree outside the managed pool, and reject dirty non-managed branch integration.
      await service.createWorktree(projectId, { path: manualWt, branch: "user-feature", createBranch: true });
      writeFileSync(join(manualWt, "uncommitted-manual.txt"), "keep user branch safe\n", "utf8");
      await assert.rejects(
        () => service.integrateWorktree(projectId, { path: manualWt, targetBranch: "main", strategy: "squash" }),
        /uncommitted or untracked/,
      );
      await assert.rejects(
        () => service.cleanupManagedWorktree(projectId, { path: manualWt, deleteBranch: true, force: true }),
        /outside Sokami managed pool/,
      );
      git(repo, "update-ref", "refs/sokami-backup", "HEAD");
      await assert.rejects(() => service.removeWorktree(projectId, manualWt, true), /sokami-backup/);
      assert.equal(readFileSync(join(manualWt, "uncommitted-manual.txt"), "utf8"), "keep user branch safe\n");
      assert.equal(git(manualWt, "branch", "--show-current"), "user-feature");
      git(repo, "update-ref", "-d", "refs/sokami-backup");
      const manual = await service.removeWorktree(projectId, manualWt, true);
      assert.ok(manual.backupPath);
      assert.equal(
        readFileSync(join(manual.backupPath, "files", "uncommitted-manual.txt"), "utf8"),
        "keep user branch safe\n",
      );
      assert.equal(existsSync(manualWt), false);

      // 2. Dirty managed `sokami/*` worktree:
      //    - `patch` extracts committed + uncommitted + untracked edits directly without mutating the worktree.
      //    - `squash` auto-commits uncommitted edits onto `sokami/*` and `forceDeleteBranch: true` deletes it cleanly.
      const wtDirtyPatch = await service.createManagedWorktree(projectId, { slug: "dirty-patch" });
      writeFileSync(join(wtDirtyPatch.path, "dirty-patch-new.txt"), "untracked patch payload\n", "utf8");
      const dirtyPatchRes = await service.integrateWorktree(projectId, {
        path: wtDirtyPatch.path,
        targetBranch: "main",
        strategy: "patch",
      });
      assert.equal(dirtyPatchRes.ok, true);
      assert.equal(
        readFileSync(join(repo, "dirty-patch-new.txt"), "utf8").replaceAll("\r\n", "\n"),
        "untracked patch payload\n",
      );
      // Worktree itself remains untouched (untracked file was not auto-committed by `patch`).
      assert.equal((await service.status(projectId, wtDirtyPatch.path)).untracked.length, 1);
      git(repo, "reset", "--hard", "HEAD");
      rmSync(join(repo, "dirty-patch-new.txt"), { force: true });
      const cleanedPatchWt = await service.cleanupManagedWorktree(projectId, {
        path: wtDirtyPatch.path,
        deleteBranch: true,
        force: true,
        forceDeleteBranch: true,
      });
      assert.equal(cleanedPatchWt.branchDeleted, true);

      const wtDirtySquash = await service.createManagedWorktree(projectId, { slug: "dirty-squash" });
      writeFileSync(join(wtDirtySquash.path, "dirty-squash-new.txt"), "auto commit payload\n", "utf8");
      const dirtySquashRes = await service.integrateWorktree(projectId, {
        path: wtDirtySquash.path,
        targetBranch: "main",
        strategy: "squash",
      });
      assert.equal(dirtySquashRes.ok, true);
      assert.equal(dirtySquashRes.autoCommitted, true);
      assert.equal(
        readFileSync(join(repo, "dirty-squash-new.txt"), "utf8").replaceAll("\r\n", "\n"),
        "auto commit payload\n",
      );
      const cleanedSquashWt = await service.cleanupManagedWorktree(projectId, {
        path: wtDirtySquash.path,
        deleteBranch: true,
        force: false,
        forceDeleteBranch: true,
      });
      assert.equal(cleanedSquashWt.branchDeleted, true);

      // Prepare conflict worktree `wt1`.
      const wt1 = await service.createManagedWorktree(projectId, { slug: "conflict-test" });
      assert.match(wt1.branch, /^sokami\/conflict-test-[a-z0-9]{8}$/);
      writeFileSync(join(wt1.path, "shared.txt"), "worktree edit\nbase line 2\n", "utf8");
      writeFileSync(join(wt1.path, "added-in-wt.txt"), "new file\n", "utf8");

      // Commit worktree changes (including a rename) & verify inspectWorktree parses renames cleanly.
      git(wt1.path, "mv", "old-name.txt", "new-name.txt");
      await service.stage(projectId, { all: true, cwd: wt1.path });
      await service.commit(projectId, "wt changes + rename", false, wt1.path);
      const inspectRename = await service.inspectWorktree(projectId, wt1.path, "main");
      assert.ok(inspectRename.changedFiles.some((f) => f.path === "new-name.txt"));
      assert.equal(
        inspectRename.changedFiles.some((f) => f.path.includes("\t")),
        false,
      );

      // Create conflicting commit on `main`.
      writeFileSync(join(repo, "shared.txt"), "main conflicting edit\nbase line 2\n", "utf8");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "main conflict");

      // 3. `patch` conflict MUST roll back completely (no dirty tracked files, no stranded new untracked files).
      const patchRes = await service.integrateWorktree(projectId, {
        path: wt1.path,
        targetBranch: "main",
        strategy: "patch",
      });
      assert.equal(patchRes.ok, false);
      const afterPatchStatus = await service.status(projectId);
      assert.equal(afterPatchStatus.staged.length, 0);
      assert.equal(afterPatchStatus.unstaged.length, 0);
      assert.equal(afterPatchStatus.conflicted.length, 0);
      assert.equal(existsSync(join(repo, "added-in-wt.txt")), false);

      // 4. `squash` conflict MUST roll back cleanly including removing SQUASH_MSG.
      const sqRes = await service.integrateWorktree(projectId, {
        path: wt1.path,
        targetBranch: "main",
        strategy: "squash",
      });
      assert.equal(sqRes.ok, false);
      const afterSqStatus = await service.status(projectId);
      assert.equal(afterSqStatus.staged.length, 0);
      assert.equal(afterSqStatus.conflicted.length, 0);
      assert.equal(existsSync(join(repo, ".git", "SQUASH_MSG")), false);

      // 5. `merge` happy path on a non-conflicting worktree.
      const wt2 = await service.createManagedWorktree(projectId, { slug: "merge-ok" });
      writeFileSync(join(wt2.path, "merge-ok.txt"), "ok\n", "utf8");
      await service.stage(projectId, { all: true, cwd: wt2.path });
      await service.commit(projectId, "add merge-ok", false, wt2.path);
      const mergeRes = await service.integrateWorktree(projectId, {
        path: wt2.path,
        targetBranch: "main",
        strategy: "merge",
      });
      assert.equal(mergeRes.ok, true);
      assert.ok(existsSync(join(repo, "merge-ok.txt")));

      // 6. Detached HEAD main repo records real commit SHA as baseBranch (not literal "HEAD") so aheadCount works.
      const mainHeadSha = git(repo, "rev-parse", "HEAD");
      git(repo, "checkout", "--detach", mainHeadSha);
      const wtDetached = await service.createManagedWorktree(projectId, { slug: "detached" });
      assert.equal(wtDetached.baseBranch, mainHeadSha);
      writeFileSync(join(wtDetached.path, "det.txt"), "detached work\n", "utf8");
      await service.stage(projectId, { all: true, cwd: wtDetached.path });
      await service.commit(projectId, "detached commit", false, wtDetached.path);
      const detInspect = await service.inspectWorktree(projectId, wtDetached.path, wtDetached.baseBranch);
      assert.equal(detInspect.aheadCount, 1);

      // Refuses integrate when main is detached and targetBranch omitted.
      await assert.rejects(
        () => service.integrateWorktree(projectId, { path: wtDetached.path, strategy: "merge" }),
        /detached HEAD/,
      );

      // Clean up all managed worktrees.
      await service.cleanupManagedWorktree(projectId, { path: wt1.path, deleteBranch: true, force: true });
      await service.cleanupManagedWorktree(projectId, { path: wt2.path, deleteBranch: true, force: true });
      await service.cleanupManagedWorktree(projectId, { path: wtDetached.path, deleteBranch: true, force: true });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("rolls back managed worktree auto-commit on preflight conflict and target checkout failure", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-wt-rollback-"));
    const repo = join(root, "repo");
    const dataDir = join(root, "data");
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    try {
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.email", "test@sokami.local");
      git(repo, "config", "user.name", "Sokami Test");
      git(repo, "config", "commit.gpgsign", "false");
      writeFileSync(join(repo, "shared.txt"), "base\n", "utf8");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "init");

      const projectId = newId("prj", Date.now());
      const service = new GitService(new Context(), {
        projects: {
          get: (id) =>
            id === projectId
              ? { id: projectId, path: repo, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
              : undefined,
          add: async () => {
            throw new Error("unused");
          },
        },
        models: {
          listProviders: () => [],
          getModel: () => undefined,
          stream: async function* () {},
        },
        getDefaultModelId: () => null,
        getDataDir: () => dataDir,
      });

      // A. `!preflight.ok` early return must roll back the auto-commit and preserve staged vs unstaged state.
      const wtConflict = await service.createManagedWorktree(projectId, { slug: "preflight-rb" });
      const wtConflictHead = git(wtConflict.path, "rev-parse", "HEAD");
      writeFileSync(join(wtConflict.path, "staged.txt"), "staged work\n", "utf8");
      git(wtConflict.path, "add", "staged.txt");
      writeFileSync(join(wtConflict.path, "shared.txt"), "worktree edit\n", "utf8");

      writeFileSync(join(repo, "shared.txt"), "main conflicting edit\n", "utf8");
      git(repo, "add", "shared.txt");
      git(repo, "commit", "-m", "main conflict");

      const conflictRes = await service.integrateWorktree(projectId, {
        path: wtConflict.path,
        targetBranch: "main",
        strategy: "squash",
      });
      assert.equal(conflictRes.ok, false);
      assert.equal(git(wtConflict.path, "rev-parse", "HEAD"), wtConflictHead);
      const afterConflict = await service.status(projectId, wtConflict.path);
      assert.ok(afterConflict.staged.some((entry) => entry.path === "staged.txt"));
      assert.ok(afterConflict.unstaged.some((entry) => entry.path === "shared.txt"));
      assert.equal(readFileSync(join(wtConflict.path, "shared.txt"), "utf8"), "worktree edit\n");

      // B. `git checkout targetBranch` failure must also roll back the auto-commit.
      git(repo, "checkout", "-b", "other");
      git(repo, "checkout", "main");
      writeFileSync(join(repo, "blocker.txt"), "tracked on main\n", "utf8");
      git(repo, "add", "blocker.txt");
      git(repo, "commit", "-m", "add blocker on main");

      const wtCheckout = await service.createManagedWorktree(projectId, { slug: "checkout-rb" });
      const wtCheckoutHead = git(wtCheckout.path, "rev-parse", "HEAD");
      writeFileSync(join(wtCheckout.path, "feature.txt"), "uncommitted feature\n", "utf8");

      git(repo, "checkout", "other");
      writeFileSync(join(repo, "blocker.txt"), "untracked blocker in main repo\n", "utf8");

      await assert.rejects(() =>
        service.integrateWorktree(projectId, {
          path: wtCheckout.path,
          targetBranch: "main",
          strategy: "merge",
        }),
      );
      assert.equal(git(wtCheckout.path, "rev-parse", "HEAD"), wtCheckoutHead);
      assert.equal(readFileSync(join(wtCheckout.path, "feature.txt"), "utf8"), "uncommitted feature\n");
      const afterCheckout = await service.status(projectId, wtCheckout.path);
      assert.ok(afterCheckout.untracked.some((entry) => entry.path === "feature.txt"));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("allocates same-volume sibling pool, copies .worktreeinclude with mtime, detects squash integration without force, and saves backup refs on force cleanup", async () => {
    const root = mkdtempSync(join(tmpdir(), "sokami-wt-worktrunk-"));
    const repo = join(root, "repo");
    const dataDir = join(root, "data");
    mkdirSync(repo, { recursive: true });
    mkdirSync(dataDir, { recursive: true });

    try {
      git(repo, "init", "-b", "main");
      git(repo, "config", "user.email", "test@sokami.local");
      git(repo, "config", "user.name", "Sokami Test");
      git(repo, "config", "commit.gpgsign", "false");
      writeFileSync(join(repo, ".gitignore"), ".env.local\ncache/\nsecret.ignored\n", "utf8");
      writeFileSync(join(repo, ".worktreeinclude"), ".env.local\ncache/\n", "utf8");
      writeFileSync(join(repo, "README.md"), "base\n", "utf8");
      git(repo, "add", "-A");
      git(repo, "commit", "-m", "init");

      // Gitignored files: `.env.local` & `cache/state.json` should copy; `secret.ignored` must NOT copy.
      writeFileSync(join(repo, ".env.local"), "API_URL=http://localhost:3000\n", "utf8");
      mkdirSync(join(repo, "cache"), { recursive: true });
      writeFileSync(join(repo, "cache", "state.json"), '{"ok":true}\n', "utf8");
      writeFileSync(join(repo, "secret.ignored"), "do-not-copy\n", "utf8");

      const projectId = newId("prj", Date.now());
      const ctx = new Context();
      const service = new GitService(ctx, {
        projects: {
          get: (id) =>
            id === projectId
              ? { id: projectId, path: repo, name: "repo", folderStatus: "available", createdAt: 0, updatedAt: 0 }
              : undefined,
          add: async () => {
            throw new Error("unused");
          },
        },
        models: {
          listProviders: () => [],
          getModel: () => undefined,
          stream: async function* () {},
        },
        getDefaultModelId: () => null,
        getDataDir: () => dataDir,
      });

      const created = await service.createManagedWorktree(projectId, { slug: "wt-plus" });
      // Same-volume sibling pool under `<root>/.sokami-worktrees/<projectId>/<short>`.
      assert.ok(created.path.includes(".sokami-worktrees"));
      assert.ok(created.hashPort !== undefined && created.hashPort >= 10_000 && created.hashPort <= 19_999);
      assert.equal(created.copiedIgnoredFiles, 2);
      assert.equal(readFileSync(join(created.path, ".env.local"), "utf8"), "API_URL=http://localhost:3000\n");
      assert.equal(readFileSync(join(created.path, "cache", "state.json"), "utf8"), '{"ok":true}\n');
      assert.equal(existsSync(join(created.path, "secret.ignored")), false);

      // Squash-integrate a commit and advance main further, then clean up WITHOUT `force` or `forceDeleteBranch`.
      writeFileSync(join(created.path, "sq.txt"), "squash payload\n", "utf8");
      await service.stage(projectId, { all: true, cwd: created.path });
      await service.commit(projectId, "add sq", false, created.path);
      const sqRes = await service.integrateWorktree(projectId, {
        path: created.path,
        targetBranch: "main",
        strategy: "squash",
      });
      assert.equal(sqRes.ok, true);
      // Advance main with another unrelated commit so `branch^{tree} != main^{tree}`, exercising `merge_adds_nothing`/`patch_id_match`!
      writeFileSync(join(repo, "other.txt"), "main moved forward\n", "utf8");
      git(repo, "add", "other.txt");
      git(repo, "commit", "-m", "advance main");

      const cleaned = await service.cleanupManagedWorktree(projectId, {
        path: created.path,
        deleteBranch: true,
        force: false,
      });
      assert.equal(cleaned.ok, true);
      assert.equal(cleaned.branchDeleted, true);
      assert.ok(
        cleaned.integrationReason === "merge_adds_nothing" || cleaned.integrationReason === "patch_id_match",
        `unexpected integrationReason: ${String(cleaned.integrationReason)}`,
      );

      // Index, ignored and working files remain independently recoverable even when the branch is removed.
      const wtForce = await service.createManagedWorktree(projectId, { slug: "force-backup" });
      writeFileSync(join(wtForce.path, "unmerged.txt"), "discarded work\n", "utf8");
      await service.stage(projectId, { all: true, cwd: wtForce.path });
      await service.commit(projectId, "unmerged commit", false, wtForce.path);
      const expectedSha = git(wtForce.path, "rev-parse", "HEAD");
      writeFileSync(join(wtForce.path, "unmerged.txt"), "staged version\n");
      git(wtForce.path, "add", "--", "unmerged.txt");
      writeFileSync(join(wtForce.path, "unmerged.txt"), "working version\r\n");
      writeFileSync(join(wtForce.path, "secret.ignored"), "never stage me");
      writeFileSync(join(wtForce.path, "untouched.bin"), Buffer.from([0, 255, 1]));
      const indexLock = join(git(wtForce.path, "rev-parse", "--absolute-git-dir"), "index.lock");
      writeFileSync(indexLock, "locked");
      await assert.rejects(
        () => service.cleanupManagedWorktree(projectId, { path: wtForce.path, force: true, deleteBranch: true }),
        /index|lock/i,
      );
      assert.equal(readFileSync(join(wtForce.path, "unmerged.txt"), "utf8"), "working version\r\n");
      rmSync(indexLock);
      const changed = ctx.on("git/prepareWorktreeRemoval", ({ onCheck, block }) => {
        onCheck(() => {
          if (!existsSync(wtForce.path)) block("late occupant");
        });
      });
      await assert.rejects(
        () => service.cleanupManagedWorktree(projectId, { path: wtForce.path, force: true, deleteBranch: true }),
        /late occupant/,
      );
      changed();
      assert.equal(git(wtForce.path, "show", ":unmerged.txt"), "staged version");
      assert.equal(readFileSync(join(wtForce.path, "unmerged.txt"), "utf8"), "working version\r\n");
      const forceCleaned = await service.cleanupManagedWorktree(projectId, {
        path: wtForce.path,
        deleteBranch: true,
        force: true,
      });
      assert.equal(forceCleaned.branchDeleted, true);
      assert.ok(forceCleaned.backupRef && forceCleaned.backupPath);
      const manifest = JSON.parse(readFileSync(join(forceCleaned.backupPath, "backup.json"), "utf8"));
      assert.equal(manifest.backupRef, forceCleaned.backupRef);
      assert.equal(git(repo, "show", `${manifest.indexRef}:unmerged.txt`), "staged version");
      const files = join(forceCleaned.backupPath, "files");
      assert.equal(existsSync(join(files, ".git")), false);
      assert.equal(readFileSync(join(files, "unmerged.txt"), "utf8"), "working version\r\n");
      assert.equal(readFileSync(join(files, "secret.ignored"), "utf8"), "never stage me");
      assert.deepEqual(readFileSync(join(files, "untouched.bin")), Buffer.from([0, 255, 1]));
      assert.equal(existsSync(wtForce.path), false);
      assert.equal(git(repo, "rev-parse", forceCleaned.backupRef), expectedSha);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
