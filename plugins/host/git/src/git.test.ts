// Integration & parser tests for `@sokami/host-git`: porcelain v2, hunk stage/unstage, commit, branches, and worktrees.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId } from "@sokami/contracts";
import type { AssistantOutcome } from "@sokami/host-models/protocol";
import { GitErrorCode } from "./protocol.ts";
import { runGit } from "./runner.ts";
import { GitService } from "./service.ts";
import { stagedMessageContext, stagedSnapshot } from "./staged-message.ts";

function makeRepoHarness(options?: { outcome?: AssistantOutcome | "eof"; onRequest?: () => void }) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-git-test-")));
  const repoDir = join(root, "repo");
  const dataDir = join(root, "data");
  mkdirSync(repoDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });

  const initialLines = `${Array.from({ length: 28 }, (_, idx) => `line ${idx + 1}`).join("\n")}\n`;
  writeFileSync(join(repoDir, "sample.txt"), initialLines, "utf8");
  execFileSync("git", ["add", "."], { cwd: repoDir });
  execFileSync("git", ["commit", "-q", "-m", "chore: init"], { cwd: repoDir });

  const projectId: ProjectId = newId("prj");
  const addedProjects: string[] = [];
  const ctx = new Context();
  const service = new GitService(ctx, {
    projects: {
      get: (id) =>
        id === projectId
          ? { id, name: "repo", path: repoDir, folderStatus: "available", createdAt: 1, updatedAt: 1 }
          : undefined,
      add: async ({ path }) => {
        addedProjects.push(path);
        return {
          project: { id: newId("prj"), name: "wt", path, folderStatus: "available", createdAt: 1, updatedAt: 1 },
          created: true,
        };
      },
    },
    models: {
      listProviders: () => [],
      getModel: () => undefined,
      stream: async function* () {
        options?.onRequest?.();
        yield { type: "text.delta", index: 0, text: "feat(sample): update first hunk" };
        if (options?.outcome !== "eof")
          yield { type: "end", output: { blocks: [], outcome: options?.outcome ?? "completed" } };
      },
    },
    getDefaultModelId: () => newId("mdl"),
    getDataDir: () => dataDir,
  });

  return {
    root,
    repoDir,
    projectId,
    addedProjects,
    service,
    cleanup() {
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("cancelling Git reads stops the active process and leaves later diffs usable", async () => {
  const h = makeRepoHarness();
  try {
    const controller = new AbortController();
    const read = runGit(["status", "--porcelain=v2"], { cwd: h.repoDir, readOnly: true, signal: controller.signal });
    controller.abort();
    await assert.rejects(read, { name: "AbortError" });
    await assert.rejects(h.service.diff(h.projectId, "sample.txt", false, undefined, controller.signal), {
      name: "AbortError",
    });
    assert.equal((await h.service.diff(h.projectId, "sample.txt", false)).kind, "empty");
  } finally {
    h.cleanup();
  }
});

test("generated messages are bound to a staged tree and cover each file even after a large first patch", async () => {
  const h = makeRepoHarness();
  try {
    writeFileSync(join(h.repoDir, "a.txt"), "a".repeat(17 * 1024 * 1024));
    writeFileSync(join(h.repoDir, "z.txt"), "last file matters\n");
    await h.service.stage(h.projectId, { all: true });
    const snapshot = await stagedSnapshot(h.repoDir);
    const context = await stagedMessageContext(h.repoDir, snapshot);
    assert.equal(context.files, 2);
    assert.equal(context.excerptedFiles, 2);
    assert.match(context.text, /last file matters/);
    assert.ok(context.text.length <= 16_000);
    const generated = await h.service.generateCommitMessage(h.projectId);
    writeFileSync(join(h.repoDir, "z.txt"), "changed after generation\n");
    await h.service.stage(h.projectId, { paths: ["z.txt"] });
    await assert.rejects(h.service.commit(h.projectId, generated.message, false, undefined, generated.snapshot), {
      code: GitErrorCode.staleIndex,
    });
    assert.equal((await h.service.status(h.projectId)).staged.length, 2);
  } finally {
    h.cleanup();
  }
});

test("changed index during generation and incomplete model responses never produce an accepted suggestion", async () => {
  let mutate = () => {};
  const h = makeRepoHarness({ onRequest: () => mutate() });
  try {
    const path = join(h.repoDir, "sample.txt");
    writeFileSync(path, "first\n");
    await h.service.stage(h.projectId, { all: true });
    mutate = () => {
      writeFileSync(path, "edited mid-request\n");
      execFileSync("git", ["add", "sample.txt"], { cwd: h.repoDir });
    };
    await assert.rejects(h.service.generateCommitMessage(h.projectId), { code: GitErrorCode.staleIndex });
  } finally {
    h.cleanup();
  }
  for (const outcome of ["interrupted", "truncated", "failed", "eof"] as const) {
    const repo = makeRepoHarness({ outcome });
    try {
      writeFileSync(join(repo.repoDir, "sample.txt"), "staged\n");
      await repo.service.stage(repo.projectId, { all: true });
      await assert.rejects(repo.service.generateCommitMessage(repo.projectId), {
        code: outcome === "failed" ? GitErrorCode.commandFailed : GitErrorCode.incompleteMessage,
      });
    } finally {
      repo.cleanup();
    }
  }
});

test("empty Git patches do not synthesize additions for clean, staged-only or ignored files", async () => {
  const h = makeRepoHarness();
  try {
    const diff = (path: string) => h.service.diff(h.projectId, path, false);
    assert.equal((await diff("sample.txt")).kind, "empty");
    writeFileSync(join(h.repoDir, "sample.txt"), "staged only\n");
    await h.service.stage(h.projectId, { paths: ["sample.txt"] });
    assert.equal((await diff("sample.txt")).kind, "empty");
    writeFileSync(join(h.repoDir, ".gitignore"), "ignored.txt\n");
    writeFileSync(join(h.repoDir, "ignored.txt"), "ignored\n");
    assert.equal((await diff("ignored.txt")).kind, "empty");
    writeFileSync(join(h.repoDir, "new [1].txt"), "new\r\n");
    assert.deepEqual((await diff("new [1].txt")).hunks[0]?.lines, ["+new"]);
    writeFileSync(join(h.repoDir, "binary.bin"), Buffer.from([0, 1]));
    assert.equal((await diff("binary.bin")).kind, "binary");
    const big = join(h.repoDir, "large.txt");
    writeFileSync(big, "a".repeat(2 * 1024 * 1024 + 1));
    const result = await diff("large.txt");
    assert.equal(result.kind, "too_large");
    assert.equal(result.size, result.limit + 1);
    assert.equal(result.absolutePath, big);
  } finally {
    h.cleanup();
  }
});

test("host-git supports hunk-level stage/unstage, AI commit generation, commit, branch switch, and Windows-safe worktree removal", async () => {
  const h = makeRepoHarness();
  try {
    // Modify line 2 AND line 22 so git produces 2 distinct hunks!
    const lines = Array.from({ length: 28 }, (_, idx) => `line ${idx + 1}`);
    lines[1] = "line 2 edited";
    lines[21] = "line 22 edited";
    writeFileSync(join(h.repoDir, "sample.txt"), `${lines.join("\n")}\n`, "utf8");
    writeFileSync(join(h.repoDir, "untracked.txt"), "hello\n", "utf8");

    const st1 = await h.service.status(h.projectId);
    assert.equal(st1.isRepo, true);
    assert.equal(st1.unstaged.length, 1);
    assert.equal(st1.untracked.length, 1);

    const diff1 = await h.service.diff(h.projectId, "sample.txt", false);
    assert.equal(diff1.hunks.length, 2, "expected 2 independent hunks");
    const firstHunkHash = diff1.hunks[0]?.hash;
    assert.ok(firstHunkHash !== undefined && firstHunkHash.length === 64);

    // Stage ONLY hunk #0 using its stable hunkHash!
    await h.service.stageHunk(h.projectId, "sample.txt", 0, firstHunkHash);
    const stagedDiff = await h.service.diff(h.projectId, "sample.txt", true);
    const unstagedDiff = await h.service.diff(h.projectId, "sample.txt", false);
    assert.equal(stagedDiff.hunks.length, 1);
    assert.equal(unstagedDiff.hunks.length, 1);
    assert.ok(stagedDiff.hunks[0]?.lines.includes("+line 2 edited"));
    assert.ok(unstagedDiff.hunks[0]?.lines.includes("+line 22 edited"));

    // Generate AI commit message from staged diff and commit!
    const generated = await h.service.generateCommitMessage(h.projectId);
    assert.equal(generated.message, "feat(sample): update first hunk");
    const committed = await h.service.commit(h.projectId, generated.message, false, undefined, generated.snapshot);
    assert.ok(committed.sha.length >= 6);

    // Stage hunk #0 of remaining change, then unstage it via unstageHunk with exact hash!
    const remDiff = await h.service.diff(h.projectId, "sample.txt", false);
    const remHash = remDiff.hunks[0]?.hash ?? "";
    await h.service.stageHunk(h.projectId, "sample.txt", 0, remHash);
    const stagedRem = await h.service.diff(h.projectId, "sample.txt", true);
    assert.equal(stagedRem.hunks.length, 1);
    await h.service.unstageHunk(h.projectId, "sample.txt", 0, stagedRem.hunks[0]?.hash ?? "");
    assert.equal((await h.service.diff(h.projectId, "sample.txt", true)).hunks.length, 0);

    // Discard tracked + untracked changes cleanly!
    await h.service.discard(h.projectId, ["sample.txt", "untracked.txt"]);
    assert.equal(existsSync(join(h.repoDir, "untracked.txt")), false);

    // Branches + Worktree lifecycle (including Windows safe remove using commonDir!).
    await h.service.createBranch(h.projectId, "feat/wt-test", { checkout: false });
    const branches = await h.service.branches(h.projectId);
    assert.ok(branches.branches.some((b) => b.name === "feat/wt-test"));

    const wtPath = join(h.root, "repo-wt");
    const createdWt = await h.service.createWorktree(h.projectId, {
      path: wtPath,
      branch: "feat/wt-test",
      registerAsProject: true,
    });
    assert.equal(existsSync(createdWt.path), true);
    assert.equal(h.addedProjects.length, 1);

    const wts = await h.service.worktrees(h.projectId);
    assert.equal(wts.length, 2);

    await h.service.removeWorktree(h.projectId, wtPath, true);
    assert.equal((await h.service.worktrees(h.projectId)).length, 1);
  } finally {
    h.cleanup();
  }
});

test("host-git blocks flag injection in refs and prevents removing unregistered or main worktrees", async () => {
  const h = makeRepoHarness();
  try {
    const isInvalidArgs = (err: unknown): boolean =>
      err instanceof Error && "code" in err && err.code === GitErrorCode.invalidArgs;

    await assert.rejects(() => h.service.checkout(h.projectId, "--force"), isInvalidArgs);
    await assert.rejects(() => h.service.createBranch(h.projectId, "-f"), isInvalidArgs);
    await assert.rejects(
      () => h.service.createBranch(h.projectId, "feat/ok", { startPoint: "--orphan" }),
      isInvalidArgs,
    );
    await assert.rejects(
      () => h.service.createWorktree(h.projectId, { path: join(h.root, "wt-bad"), branch: "--detach" }),
      isInvalidArgs,
    );

    // Must refuse removing an arbitrary unrelated directory or the main repo root!
    const unrelatedDir = join(h.root, "unrelated");
    mkdirSync(unrelatedDir, { recursive: true });
    await assert.rejects(() => h.service.removeWorktree(h.projectId, unrelatedDir, true), isInvalidArgs);
    assert.equal(existsSync(unrelatedDir), true);

    await assert.rejects(() => h.service.removeWorktree(h.projectId, h.repoDir, true), isInvalidArgs);
    assert.equal(existsSync(h.repoDir), true);
  } finally {
    h.cleanup();
  }
});

test("stageHunk and unstageHunk reject stale hunkHash when a new change shifts hunks", async () => {
  const h = makeRepoHarness();
  try {
    const lines = Array.from({ length: 28 }, (_, idx) => `line ${idx + 1}`);
    lines[24] = "change selected in UI";
    writeFileSync(join(h.repoDir, "sample.txt"), `${lines.join("\n")}\n`, "utf8");

    const seenDiff = await h.service.diff(h.projectId, "sample.txt", false);
    assert.equal(seenDiff.hunks.length, 1);
    const seenHash = seenDiff.hunks[0]?.hash ?? "";

    // Another edit is inserted earlier in the file BEFORE the user clicks "Stage hunk #0"!
    lines[3] = "new unrelated change";
    writeFileSync(join(h.repoDir, "sample.txt"), `${lines.join("\n")}\n`, "utf8");

    await assert.rejects(
      () => h.service.stageHunk(h.projectId, "sample.txt", 0, seenHash),
      (err: unknown) => err instanceof Error && "code" in err && err.code === GitErrorCode.staleHunk,
    );
    // Index must remain untouched (new unrelated change MUST NOT be staged!).
    assert.equal((await h.service.diff(h.projectId, "sample.txt", true)).hunks.length, 0);

    // Refresh diff, stage both hunks cleanly, then verify unstageHunk also guards against stale hash.
    const refreshed = await h.service.diff(h.projectId, "sample.txt", false);
    assert.equal(refreshed.hunks.length, 2);
    await h.service.stage(h.projectId, { paths: ["sample.txt"] });
    const stagedBefore = await h.service.diff(h.projectId, "sample.txt", true);
    assert.equal(stagedBefore.hunks.length, 2);
    const secondStagedHash = stagedBefore.hunks[1]?.hash ?? "";
    // Unstage hunk #0 so index #0 now points to the second hunk -> calling unstageHunk(1, secondStagedHash) must fail stale!
    await h.service.unstageHunk(h.projectId, "sample.txt", 0, stagedBefore.hunks[0]?.hash ?? "");
    await assert.rejects(
      () => h.service.unstageHunk(h.projectId, "sample.txt", 1, secondStagedHash),
      (err: unknown) => err instanceof Error && "code" in err && err.code === GitErrorCode.staleHunk,
    );
  } finally {
    h.cleanup();
  }
});

test("CRLF stageHunk, unstageHunk, and discardHunk preserve raw \\r bytes even with diff.noprefix=true", async () => {
  const h = makeRepoHarness();
  try {
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: h.repoDir });
    execFileSync("git", ["config", "diff.noprefix", "true"], { cwd: h.repoDir });
    const baseLines = Array.from({ length: 24 }, (_, idx) => `row ${idx + 1}`);
    const crlfPath = join(h.repoDir, "crlf.txt");
    writeFileSync(crlfPath, `${baseLines.join("\r\n")}\r\n`, "utf8");
    execFileSync("git", ["add", "crlf.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "add crlf"], { cwd: h.repoDir });

    const edited = [...baseLines];
    edited[1] = "row 2 changed";
    edited[21] = "row 22 changed";
    writeFileSync(crlfPath, `${edited.join("\r\n")}\r\n`, "utf8");

    const diff = await h.service.diff(h.projectId, "crlf.txt", false);
    assert.equal(diff.hunks.length, 2);
    // Display lines omit trailing `\r`, while raw patch keeps `\r` for git apply.
    assert.equal(
      diff.hunks[0]?.lines.some((line) => line.endsWith("\r")),
      false,
    );

    await h.service.stageHunk(h.projectId, "crlf.txt", 0, diff.hunks[0]?.hash ?? "");
    const staged = await h.service.diff(h.projectId, "crlf.txt", true);
    assert.equal(staged.hunks.length, 1);

    await h.service.unstageHunk(h.projectId, "crlf.txt", 0, staged.hunks[0]?.hash ?? "");
    assert.equal((await h.service.diff(h.projectId, "crlf.txt", true)).hunks.length, 0);

    const beforeDiscard = await h.service.diff(h.projectId, "crlf.txt", false);
    assert.equal(beforeDiscard.hunks.length, 2);
    await h.service.discardHunk(h.projectId, "crlf.txt", 0, beforeDiscard.hunks[0]?.hash ?? "");
    const afterDiscard = readFileSync(crlfPath, "utf8");
    assert.ok(afterDiscard.includes("row 2\r\n"));
    assert.ok(afterDiscard.includes("row 22 changed\r\n"));
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree conflict rollback preserves unrelated untracked files and does not hard-reset outside operation scope", async () => {
  const h = makeRepoHarness();
  try {
    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "conflict-safe" });
    // Commit conflicting edit + a brand-new file inside the worktree.
    const wtLines = readFileSync(join(wt.path, "sample.txt"), "utf8").split("\n");
    wtLines[0] = "worktree line 1";
    writeFileSync(join(wt.path, "sample.txt"), wtLines.join("\n"), "utf8");
    writeFileSync(join(wt.path, "wt-added.txt"), "from worktree\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: worktree change"], { cwd: wt.path });

    // Create a conflicting commit on main branch.
    const mainLines = readFileSync(join(h.repoDir, "sample.txt"), "utf8").split("\n");
    mainLines[0] = "main conflicting line 1";
    writeFileSync(join(h.repoDir, "sample.txt"), mainLines.join("\n"), "utf8");
    execFileSync("git", ["add", "sample.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "feat: main conflict"], { cwd: h.repoDir });

    // Put an unrelated untracked note in mainRoot (simulating user notes).
    const userNote = join(h.repoDir, "user-scratch.txt");
    writeFileSync(userNote, "do not delete me\n", "utf8");

    // 1. Squash conflict caught in-memory via merge-tree -> mainRoot untouched & userNote preserved.
    const sqRes = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(sqRes.ok, false);
    assert.ok(sqRes.conflicts?.includes("sample.txt"));
    assert.equal(existsSync(userNote), true);
    assert.equal(readFileSync(userNote, "utf8"), "do not delete me\n");
    assert.equal(existsSync(join(h.repoDir, "wt-added.txt")), false);

    // 2. Patch conflict triggers operation-scoped rollback -> removes wt-added.txt, restores sample.txt, preserves userNote!
    const patchRes = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "patch" });
    assert.equal(patchRes.ok, false);
    assert.equal(existsSync(userNote), true);
    assert.equal(readFileSync(userNote, "utf8"), "do not delete me\n");
    assert.equal(existsSync(join(h.repoDir, "wt-added.txt")), false);
    const restoredSample = readFileSync(join(h.repoDir, "sample.txt"), "utf8").replaceAll("\r\n", "\n");
    assert.equal(restoredSample.includes("<<<<<<<"), false);
    assert.ok(restoredSample.startsWith("main conflicting line 1\n"));

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash commit rollback preserves unrelated files written concurrently during integration", async () => {
  const h = makeRepoHarness();
  try {
    // Add an unrelated tracked file `other.txt` on main before creating the worktree.
    const otherPath = join(h.repoDir, "other.txt");
    writeFileSync(otherPath, "other-original\n", "utf8");
    execFileSync("git", ["add", "other.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: add other.txt"], { cwd: h.repoDir });

    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "hook-rollback" });
    writeFileSync(join(wt.path, "wt-new.txt"), "created in worktree\n", "utf8");
    const wtSample = readFileSync(join(wt.path, "sample.txt"), "utf8").replace("line 1\n", "line 1 from wt\n");
    writeFileSync(join(wt.path, "sample.txt"), wtSample, "utf8");
    execFileSync("git", ["add", "."], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: clean squash change"], { cwd: wt.path });

    // Install a pre-commit hook that simulates a user saving a new untracked file + editing an unrelated tracked file
    // AFTER `integrateWorktree` started, then fails the commit to force rollback!
    const concurrentUntracked = join(h.repoDir, "concurrent-user-save.txt");
    const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
    mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
    writeFileSync(
      hookPath,
      `#!/bin/sh\nprintf 'saved mid-merge\\n' > "${concurrentUntracked.replaceAll("\\", "/")}"\nprintf 'other-user-edit\\n' > "${otherPath.replaceAll("\\", "/")}"\nexit 1\n`,
      { mode: 0o755 },
    );

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);

    // Operation-scoped changes MUST be rolled back cleanly:
    assert.equal(existsSync(join(h.repoDir, "wt-new.txt")), false);
    assert.ok(readFileSync(join(h.repoDir, "sample.txt"), "utf8").replaceAll("\r\n", "\n").startsWith("line 1\n"));

    // Concurrent unrelated user saves MUST survive untouched!
    assert.equal(existsSync(concurrentUntracked), true);
    assert.equal(readFileSync(concurrentUntracked, "utf8"), "saved mid-merge\n");
    assert.equal(readFileSync(otherPath, "utf8"), "other-user-edit\n");

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash preserves overlapping untracked file saved after initial status check when Git aborts", async () => {
  const h = makeRepoHarness();
  try {
    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "overlap-protect" });
    writeFileSync(join(wt.path, "incoming.txt"), "from worktree\n", "utf8");
    execFileSync("git", ["add", "incoming.txt"], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: add incoming.txt"], { cwd: wt.path });

    // Simulate user saving `incoming.txt` AFTER the initial main `status()` check (exact race window before merge).
    const originalStatus = h.service.status.bind(h.service);
    let injected = false;
    const localIncoming = join(h.repoDir, "incoming.txt");
    h.service.status = async (projectId, worktreePath) => {
      const res = await originalStatus(projectId, worktreePath);
      if (!injected && worktreePath === undefined) {
        injected = true;
        writeFileSync(localIncoming, "user local file saved after status\n", "utf8");
      }
      return res;
    };

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);
    assert.equal(existsSync(localIncoming), true, "overlapping user file Git protected must never be deleted");
    assert.equal(readFileSync(localIncoming, "utf8"), "user local file saved after status\n");

    const st = await originalStatus(h.projectId);
    assert.equal(st.staged.length, 0);
    assert.equal(st.unstaged.length, 0);

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash rollback cleanly reverts target-renamed files when commit fails (e.g. signing error)", async () => {
  const h = makeRepoHarness();
  try {
    writeFileSync(join(h.repoDir, "before.txt"), "alpha\nbeta\ngamma\n", "utf8");
    execFileSync("git", ["add", "before.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: add before.txt"], { cwd: h.repoDir });

    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "rename-rollback" });
    // Source branch edits `before.txt`.
    writeFileSync(join(wt.path, "before.txt"), "alpha edited\nbeta\ngamma\n", "utf8");
    execFileSync("git", ["add", "before.txt"], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: edit before.txt"], { cwd: wt.path });

    // Target branch renames `before.txt` -> `after.txt` (so 3-way squash writes to `after.txt`!).
    execFileSync("git", ["mv", "before.txt", "after.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "refactor: rename before.txt to after.txt"], { cwd: h.repoDir });

    // Force `git commit` to fail with a missing SSH signing key after `git merge --squash` stages `after.txt`.
    execFileSync("git", ["config", "commit.gpgsign", "true"], { cwd: h.repoDir });
    execFileSync("git", ["config", "gpg.format", "ssh"], { cwd: h.repoDir });
    execFileSync("git", ["config", "user.signingkey", join(h.repoDir, "absent-key.pub")], { cwd: h.repoDir });

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);

    // `after.txt` must be completely reverted in both index and working tree (zero staged leftovers!).
    const st = await h.service.status(h.projectId);
    assert.equal(st.staged.length, 0, "renamed target file must not remain staged after squash commit rollback");
    assert.equal(st.unstaged.length, 0, "renamed target file must not remain dirty in working tree");
    assert.equal(readFileSync(join(h.repoDir, "after.txt"), "utf8").replaceAll("\r\n", "\n"), "alpha\nbeta\ngamma\n");

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash rollback preserves pre-existing user file staged by pre-commit hook before declining commit", async () => {
  const h = makeRepoHarness();
  try {
    // User already has an untracked local-notes.txt in mainRoot before integration.
    const localNotes = join(h.repoDir, "local-notes.txt");
    writeFileSync(localNotes, "my local notes\n", "utf8");

    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "hook-stage-notes" });
    writeFileSync(join(wt.path, "wt-feature.txt"), "feature content\n", "utf8");
    const wtSample = readFileSync(join(wt.path, "sample.txt"), "utf8").replace("line 1\n", "line 1 merged\n");
    writeFileSync(join(wt.path, "sample.txt"), wtSample, "utf8");
    execFileSync("git", ["add", "."], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: add wt-feature and edit sample"], { cwd: wt.path });

    // Pre-commit hook stages pre-existing `local-notes.txt` and then declines the commit!
    const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
    mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
    writeFileSync(
      hookPath,
      `#!/bin/sh\ngit add local-notes.txt\necho "review check declined this commit" >&2\nexit 1\n`,
      { mode: 0o755 },
    );

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);

    // Squash's own mutations MUST be rolled back cleanly:
    assert.equal(
      existsSync(join(h.repoDir, "wt-feature.txt")),
      false,
      "worktree-added file must be removed on rollback",
    );
    assert.ok(readFileSync(join(h.repoDir, "sample.txt"), "utf8").replaceAll("\r\n", "\n").startsWith("line 1\n"));

    // User's pre-existing `local-notes.txt` staged by hook MUST NOT be deleted or unstaged by squash rollback!
    assert.equal(existsSync(localNotes), true, "pre-existing user file staged by hook must never be deleted");
    assert.equal(readFileSync(localNotes, "utf8"), "my local notes\n");
    const st = await h.service.status(h.projectId);
    assert.equal(
      st.staged.some((item) => item.path === "local-notes.txt"),
      true,
      "hook-staged unrelated file index entry must remain preserved",
    );
    assert.equal(
      st.staged.some((item) => item.path === "sample.txt" || item.path === "wt-feature.txt"),
      false,
      "merge-attributed paths must not remain staged",
    );

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash rollback preserves post-merge hook edits (staged or unstaged) on tracked files and reports conflict", async () => {
  const h = makeRepoHarness();
  try {
    const reportPath = join(h.repoDir, "report.txt");
    const unstagedReportPath = join(h.repoDir, "unstaged-report.txt");
    writeFileSync(reportPath, "title: original\nstatus: pending\n", "utf8");
    writeFileSync(unstagedReportPath, "title: original2\nstatus: pending\n", "utf8");
    execFileSync("git", ["add", "report.txt", "unstaged-report.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: add reports"], { cwd: h.repoDir });

    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "formatter-hook" });
    writeFileSync(join(wt.path, "report.txt"), "title: feature\nstatus: pending\n", "utf8");
    writeFileSync(join(wt.path, "unstaged-report.txt"), "title: feature2\nstatus: pending\n", "utf8");
    const wtSample = readFileSync(join(wt.path, "sample.txt"), "utf8").replace("line 1\n", "line 1 clean\n");
    writeFileSync(join(wt.path, "sample.txt"), wtSample, "utf8");
    execFileSync("git", ["add", "."], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: update reports and sample"], { cwd: wt.path });

    // Formatter pre-commit hook:
    // 1. Rewrites AND re-stages `report.txt`
    // 2. Rewrites `unstaged-report.txt` on disk ONLY (without `git add`)
    // 3. Leaves `sample.txt` untouched, then declines commit!
    const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
    mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
    writeFileSync(
      hookPath,
      [
        "#!/bin/sh",
        "printf 'title: feature\\nstatus: formatted\\n' > report.txt",
        "git add report.txt",
        "printf 'title: feature2\\nstatus: disk-edited\\n' > unstaged-report.txt",
        'echo "Formatter updated the report and declined the commit; review the result." >&2',
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);
    assert.ok(res.conflicts?.includes("report.txt"), "hook-formatted & re-staged tracked file must report conflict");
    assert.ok(res.conflicts?.includes("unstaged-report.txt"), "hook-edited unstaged tracked file must report conflict");

    // 1. Formatter output on BOTH disk and index for `report.txt` MUST be preserved!
    assert.equal(readFileSync(reportPath, "utf8").replaceAll("\r\n", "\n"), "title: feature\nstatus: formatted\n");
    const stagedReport = execFileSync("git", ["show", ":report.txt"], { cwd: h.repoDir, encoding: "utf8" }).replaceAll(
      "\r\n",
      "\n",
    );
    assert.equal(stagedReport, "title: feature\nstatus: formatted\n");

    // 2. Disk-only edit on `unstaged-report.txt` MUST be preserved!
    assert.equal(
      readFileSync(unstagedReportPath, "utf8").replaceAll("\r\n", "\n"),
      "title: feature2\nstatus: disk-edited\n",
    );

    // 3. Untouched `sample.txt` MUST still be cleanly rolled back to HEAD!
    assert.ok(readFileSync(join(h.repoDir, "sample.txt"), "utf8").replaceAll("\r\n", "\n").startsWith("line 1\n"));
    const st = await h.service.status(h.projectId);
    assert.equal(
      st.staged.some((item) => item.path === "sample.txt"),
      false,
      "unmodified merge path sample.txt must still be rolled back cleanly",
    );

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash rollback uses literal pathspecs so bracketed filenames (draft[1].txt) never clobber sibling files (draft1.txt)", async () => {
  const h = makeRepoHarness();
  try {
    const bracketedPath = join(h.repoDir, "draft[1].txt");
    const neighborPath = join(h.repoDir, "draft1.txt");
    writeFileSync(bracketedPath, "Original bracketed draft\n", "utf8");
    writeFileSync(neighborPath, "Original neighboring draft\n", "utf8");
    execFileSync("git", ["--literal-pathspecs", "add", "--", "draft[1].txt", "draft1.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: add bracketed and neighboring drafts"], { cwd: h.repoDir });

    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "brackets-literal" });
    writeFileSync(join(wt.path, "draft[1].txt"), "Updated bracketed draft from worktree\n", "utf8");
    execFileSync("git", ["--literal-pathspecs", "add", "--", "draft[1].txt"], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: edit draft[1].txt"], { cwd: wt.path });

    // Pre-commit hook updates and stages neighboring `draft1.txt` (which glob `draft[1].txt` would wrongly match!),
    // then declines the commit!
    const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
    mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
    writeFileSync(
      hookPath,
      [
        "#!/bin/sh",
        "printf 'Draft formatted by local hook\\n' > draft1.txt",
        "git add -- draft1.txt",
        'echo "Formatter updated a draft and declined the commit" >&2',
        "exit 1",
      ].join("\n"),
      { mode: 0o755 },
    );

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);

    // 1. `draft[1].txt` (modified ONLY by squash) MUST be rolled back cleanly to HEAD!
    assert.equal(readFileSync(bracketedPath, "utf8").replaceAll("\r\n", "\n"), "Original bracketed draft\n");
    const stagedBracketed = execFileSync("git", ["show", ":draft[1].txt"], {
      cwd: h.repoDir,
      encoding: "utf8",
    }).replaceAll("\r\n", "\n");
    assert.equal(stagedBracketed, "Original bracketed draft\n");

    // 2. `draft1.txt` (formatted & staged by hook) MUST remain untouched on BOTH disk and index!
    assert.equal(readFileSync(neighborPath, "utf8").replaceAll("\r\n", "\n"), "Draft formatted by local hook\n");
    const stagedNeighbor = execFileSync("git", ["show", ":draft1.txt"], {
      cwd: h.repoDir,
      encoding: "utf8",
    }).replaceAll("\r\n", "\n");
    assert.equal(stagedNeighbor, "Draft formatted by local hook\n");

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash rollback handles folder-to-file swaps atomically (clean rollback vs staged/unstaged hook edits)", async () => {
  const runCase = async (hookMode: "decline-only" | "edit-staged" | "edit-unstaged") => {
    const h = makeRepoHarness();
    try {
      mkdirSync(join(h.repoDir, "draft"), { recursive: true });
      writeFileSync(join(h.repoDir, "draft", "notes.txt"), "Original draft\n", "utf8");
      writeFileSync(join(h.repoDir, "unrelated.txt"), "Unrelated original\n", "utf8");
      execFileSync("git", ["add", "draft/notes.txt", "unrelated.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: add draft directory and unrelated file"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: `f2file-${hookMode}` });
      execFileSync("git", ["rm", "-q", "draft/notes.txt"], { cwd: wt.path });
      writeFileSync(join(wt.path, "draft"), "Merged file draft\n", "utf8");
      writeFileSync(join(wt.path, "unrelated.txt"), "Unrelated from worktree\n", "utf8");
      execFileSync("git", ["add", "draft", "unrelated.txt"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "feat: swap draft folder to file"], { cwd: wt.path });

      const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
      mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
      const hookLines =
        hookMode === "decline-only"
          ? ["#!/bin/sh", 'echo "Local validation declined the commit" >&2', "exit 1"]
          : hookMode === "edit-staged"
            ? [
                "#!/bin/sh",
                "printf 'Draft edited by formatter\\n' > draft",
                "git add draft",
                'echo "Formatter staged changes; review the new draft" >&2',
                "exit 1",
              ]
            : [
                "#!/bin/sh",
                "printf 'Draft edited unstaged\\n' > draft",
                'echo "Formatter edited working copy" >&2',
                "exit 1",
              ];
      writeFileSync(hookPath, `${hookLines.join("\n")}\n`, { mode: 0o755 });

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
      assert.equal(res.ok, false);

      // Unrelated path outside the topology group MUST ALWAYS roll back cleanly to HEAD.
      assert.equal(
        readFileSync(join(h.repoDir, "unrelated.txt"), "utf8").replaceAll("\r\n", "\n"),
        "Unrelated original\n",
      );

      const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: h.repoDir, encoding: "utf8" }).trim();
      if (hookMode === "decline-only") {
        assert.equal(res.conflicts, undefined, "clean folder-to-file rollback must not report conflicts");
        assert.equal(porcelain, "", "clean folder-to-file rollback must leave status completely clean");
        assert.equal(lstatSync(join(h.repoDir, "draft")).isDirectory(), true);
        assert.equal(
          readFileSync(join(h.repoDir, "draft", "notes.txt"), "utf8").replaceAll("\r\n", "\n"),
          "Original draft\n",
        );
      } else {
        assert.deepEqual(res.conflicts, ["draft", "draft/notes.txt"]);
        assert.equal(
          lstatSync(join(h.repoDir, "draft")).isFile(),
          true,
          "hook-edited file `draft` must not be clobbered",
        );
        const expectedDisk = hookMode === "edit-staged" ? "Draft edited by formatter\n" : "Draft edited unstaged\n";
        assert.equal(readFileSync(join(h.repoDir, "draft"), "utf8").replaceAll("\r\n", "\n"), expectedDisk);
        const expectedIndex = hookMode === "edit-staged" ? "Draft edited by formatter\n" : "Merged file draft\n";
        assert.equal(
          execFileSync("git", ["show", ":draft"], { cwd: h.repoDir, encoding: "utf8" }).replaceAll("\r\n", "\n"),
          expectedIndex,
        );
        assert.equal(porcelain.includes("D  draft/notes.txt"), true, "deleted old path must remain preserved in index");
        assert.equal(porcelain.includes("unrelated.txt"), false, "unrelated file must not stay dirty");
      }

      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  };

  await runCase("decline-only");
  await runCase("edit-staged");
  await runCase("edit-unstaged");
});

test("integrateWorktree squash rollback handles file-to-folder swaps atomically (clean rollback, hook edits, and untracked files)", async () => {
  const runCase = async (hookMode: "decline-only" | "edit-staged" | "extra-untracked") => {
    const h = makeRepoHarness();
    try {
      writeFileSync(join(h.repoDir, "draft"), "Original file draft\n", "utf8");
      writeFileSync(join(h.repoDir, "unrelated.txt"), "Unrelated original\n", "utf8");
      execFileSync("git", ["add", "draft", "unrelated.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: add draft file and unrelated file"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: `file2f-${hookMode}` });
      execFileSync("git", ["rm", "-q", "draft"], { cwd: wt.path });
      mkdirSync(join(wt.path, "draft", "sub"), { recursive: true });
      writeFileSync(join(wt.path, "draft", "notes.txt"), "Merged folder draft\n", "utf8");
      writeFileSync(join(wt.path, "draft", "sub", "more.txt"), "Sibling nested file\n", "utf8");
      writeFileSync(join(wt.path, "unrelated.txt"), "Unrelated from worktree\n", "utf8");
      execFileSync("git", ["add", "draft/notes.txt", "draft/sub/more.txt", "unrelated.txt"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "feat: swap draft file to folder"], { cwd: wt.path });

      const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
      mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
      const hookLines =
        hookMode === "decline-only"
          ? ["#!/bin/sh", 'echo "Local validation declined the commit" >&2', "exit 1"]
          : hookMode === "edit-staged"
            ? [
                "#!/bin/sh",
                "printf 'Draft edited by formatter\\n' > draft/notes.txt",
                "git add draft/notes.txt",
                'echo "Formatter staged changes; review the new draft" >&2',
                "exit 1",
              ]
            : [
                "#!/bin/sh",
                "printf 'Hook extra untracked\\n' > draft/extra.txt",
                'echo "Hook wrote extra report inside draft/" >&2',
                "exit 1",
              ];
      writeFileSync(hookPath, `${hookLines.join("\n")}\n`, { mode: 0o755 });

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
      assert.equal(res.ok, false);

      // Unrelated path outside the topology group MUST ALWAYS roll back cleanly to HEAD.
      assert.equal(
        readFileSync(join(h.repoDir, "unrelated.txt"), "utf8").replaceAll("\r\n", "\n"),
        "Unrelated original\n",
      );

      const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: h.repoDir, encoding: "utf8" }).trim();
      if (hookMode === "decline-only") {
        assert.equal(res.conflicts, undefined, "clean file-to-folder rollback must not report conflicts");
        assert.equal(porcelain, "", "clean file-to-folder rollback must not leave staged `D  draft`");
        assert.equal(lstatSync(join(h.repoDir, "draft")).isFile(), true);
        assert.equal(readFileSync(join(h.repoDir, "draft"), "utf8").replaceAll("\r\n", "\n"), "Original file draft\n");
      } else {
        assert.deepEqual(res.conflicts, ["draft", "draft/notes.txt", "draft/sub/more.txt"]);
        assert.equal(lstatSync(join(h.repoDir, "draft")).isDirectory(), true);
        assert.equal(
          readFileSync(join(h.repoDir, "draft", "sub", "more.txt"), "utf8").replaceAll("\r\n", "\n"),
          "Sibling nested file\n",
          "entire topology group must be preserved atomically",
        );
        if (hookMode === "edit-staged") {
          assert.equal(
            readFileSync(join(h.repoDir, "draft", "notes.txt"), "utf8").replaceAll("\r\n", "\n"),
            "Draft edited by formatter\n",
          );
          assert.equal(
            execFileSync("git", ["show", ":draft/notes.txt"], { cwd: h.repoDir, encoding: "utf8" }).replaceAll(
              "\r\n",
              "\n",
            ),
            "Draft edited by formatter\n",
          );
        } else {
          assert.equal(
            readFileSync(join(h.repoDir, "draft", "extra.txt"), "utf8").replaceAll("\r\n", "\n"),
            "Hook extra untracked\n",
          );
        }
        assert.equal(porcelain.includes("D  draft"), true);
        assert.equal(porcelain.includes("A  draft/notes.txt"), true);
        assert.equal(porcelain.includes("A  draft/sub/more.txt"), true);
        assert.equal(porcelain.includes("unrelated.txt"), false);
      }

      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  };

  await runCase("decline-only");
  await runCase("edit-staged");
  await runCase("extra-untracked");
});

test("integrateWorktree squash rollback preserves hook-created file obstructing restoration of deleted nested path", async () => {
  const h = makeRepoHarness();
  try {
    mkdirSync(join(h.repoDir, "draft"), { recursive: true });
    writeFileSync(join(h.repoDir, "draft", "notes.txt"), "Original draft\n", "utf8");
    execFileSync("git", ["add", "draft/notes.txt"], { cwd: h.repoDir });
    execFileSync("git", ["commit", "-q", "-m", "chore: add draft/notes.txt"], { cwd: h.repoDir });

    const wt = await h.service.createManagedWorktree(h.projectId, { slug: "delete-obstructed" });
    execFileSync("git", ["rm", "-q", "draft/notes.txt"], { cwd: wt.path });
    execFileSync("git", ["commit", "-q", "-m", "feat: delete draft/notes.txt"], { cwd: wt.path });

    // Hook creates an untracked file `draft` where directory `draft/` used to live, then declines commit!
    const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
    mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
    writeFileSync(
      hookPath,
      ["#!/bin/sh", "printf 'Hook local file at parent path\\n' > draft", 'echo "Declined" >&2', "exit 1"].join("\n"),
      { mode: 0o755 },
    );

    const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
    assert.equal(res.ok, false);
    assert.deepEqual(res.conflicts, ["draft/notes.txt"]);
    assert.equal(lstatSync(join(h.repoDir, "draft")).isFile(), true);
    assert.equal(
      readFileSync(join(h.repoDir, "draft"), "utf8").replaceAll("\r\n", "\n"),
      "Hook local file at parent path\n",
    );

    await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
  } finally {
    h.cleanup();
  }
});

test("integrateWorktree squash rollback cleanly reverts case-only file/directory renames and keeps HEAD on targetBranch when preserving rollback conflicts", async () => {
  // 1. Case-only file rename (`Draft.txt` -> `draft.txt`): clean decline rolls back cleanly; hook edit preserves both.
  for (const hookEdit of [false, true]) {
    const h = makeRepoHarness();
    try {
      writeFileSync(join(h.repoDir, "Draft.txt"), "Original Draft\n", "utf8");
      execFileSync("git", ["add", "Draft.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: add Draft.txt"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: `case-file-${hookEdit}` });
      execFileSync("git", ["mv", "Draft.txt", "draft.txt"], { cwd: wt.path });
      writeFileSync(join(wt.path, "draft.txt"), "Renamed draft\n", "utf8");
      execFileSync("git", ["add", "draft.txt"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "refactor: rename Draft.txt -> draft.txt"], { cwd: wt.path });

      const hookPath = join(h.repoDir, ".git", "hooks", "pre-commit");
      mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
      writeFileSync(
        hookPath,
        hookEdit
          ? "#!/bin/sh\nprintf 'Formatted draft\\n' > draft.txt\ngit add draft.txt\necho formatted >&2\nexit 1\n"
          : "#!/bin/sh\necho declined >&2\nexit 1\n",
        { mode: 0o755 },
      );

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
      assert.equal(res.ok, false);
      const porcelain = execFileSync("git", ["status", "--porcelain"], { cwd: h.repoDir, encoding: "utf8" }).trim();
      if (!hookEdit) {
        assert.equal(res.conflicts, undefined, "clean case-only file rename rollback must not report false conflicts");
        assert.equal(porcelain, "", "clean case-only file rename rollback must leave working tree & index clean");
        assert.equal(readFileSync(join(h.repoDir, "Draft.txt"), "utf8").replaceAll("\r\n", "\n"), "Original Draft\n");
      } else {
        const caseInsensitiveFs = existsSync(join(h.repoDir, "DRAFT.TXT"));
        assert.deepEqual(res.conflicts, caseInsensitiveFs ? ["Draft.txt", "draft.txt"] : ["draft.txt"]);
        assert.equal(readFileSync(join(h.repoDir, "draft.txt"), "utf8").replaceAll("\r\n", "\n"), "Formatted draft\n");
        if (!caseInsensitiveFs) {
          assert.equal(readFileSync(join(h.repoDir, "Draft.txt"), "utf8").replaceAll("\r\n", "\n"), "Original Draft\n");
        }
      }
      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  }

  // 2. Case-only directory rename (`Draft/notes.txt` -> `draft/notes.txt`): clean decline rolls back cleanly.
  {
    const h = makeRepoHarness();
    try {
      mkdirSync(join(h.repoDir, "Draft"), { recursive: true });
      writeFileSync(join(h.repoDir, "Draft", "notes.txt"), "Original nested\n", "utf8");
      execFileSync("git", ["add", "Draft/notes.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: add Draft/notes.txt"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: "case-dir" });
      execFileSync("git", ["mv", "Draft", "draft-tmp"], { cwd: wt.path });
      execFileSync("git", ["mv", "draft-tmp", "draft"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "refactor: rename Draft -> draft"], { cwd: wt.path });

      mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
      writeFileSync(join(h.repoDir, ".git", "hooks", "pre-commit"), "#!/bin/sh\necho declined >&2\nexit 1\n", {
        mode: 0o755,
      });

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "squash" });
      assert.equal(res.ok, false);
      assert.equal(res.conflicts, undefined);
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: h.repoDir, encoding: "utf8" }).trim(), "");
      assert.equal(
        readFileSync(join(h.repoDir, "Draft", "notes.txt"), "utf8").replaceAll("\r\n", "\n"),
        "Original nested\n",
      );
      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  }

  // 3. Explicit targetBranch switch: stay on targetBranch when rollback preserves conflicts, restore previous branch when clean!
  for (const hookEdit of [true, false]) {
    const h = makeRepoHarness();
    try {
      writeFileSync(join(h.repoDir, "report.txt"), "orig\n", "utf8");
      execFileSync("git", ["add", "report.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: add report.txt"], { cwd: h.repoDir });
      const mainBranch = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: h.repoDir,
        encoding: "utf8",
      }).trim();

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: `switch-${hookEdit}` });
      writeFileSync(join(wt.path, "report.txt"), "from wt\n", "utf8");
      execFileSync("git", ["add", "report.txt"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "feat: update report"], { cwd: wt.path });

      execFileSync("git", ["checkout", "-q", "-b", "other"], { cwd: h.repoDir });
      mkdirSync(join(h.repoDir, ".git", "hooks"), { recursive: true });
      writeFileSync(
        join(h.repoDir, ".git", "hooks", "pre-commit"),
        hookEdit
          ? "#!/bin/sh\nprintf 'formatted\\n' > report.txt\ngit add report.txt\necho fmt >&2\nexit 1\n"
          : "#!/bin/sh\necho declined >&2\nexit 1\n",
        { mode: 0o755 },
      );

      const res = await h.service.integrateWorktree(h.projectId, {
        path: wt.path,
        targetBranch: mainBranch,
        strategy: "squash",
      });
      assert.equal(res.ok, false);
      const branchAfter = execFileSync("git", ["rev-parse", "--abbrev-ref", "HEAD"], {
        cwd: h.repoDir,
        encoding: "utf8",
      }).trim();
      if (hookEdit) {
        assert.deepEqual(res.conflicts, ["report.txt"]);
        assert.equal(
          branchAfter,
          mainBranch,
          "must stay on targetBranch instead of dragging preserved staged conflicts back to previous branch",
        );
        assert.ok(
          res.message.includes(`remains on branch "${mainBranch}"`),
          `expected message to report staying on ${mainBranch}, got: ${res.message}`,
        );
        assert.equal(
          existsSync(join(h.repoDir, ".git", "SQUASH_MSG")),
          true,
          "SQUASH_MSG must be kept when rollback preserves staged conflicts",
        );
      } else {
        assert.equal(res.conflicts, undefined);
        assert.equal(branchAfter, "other", "clean rollback must restore previous branch");
        assert.equal(
          existsSync(join(h.repoDir, ".git", "SQUASH_MSG")),
          false,
          "SQUASH_MSG must be cleaned up after clean rollback",
        );
      }
      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  }
});

test("integrateWorktree patch rollback keeps tracked files on case-only file/dir renames and preserves leading-space conflict names", async () => {
  // 1. File case-only rename (`Draft.txt` -> `draft.txt`) with diverging `shared.txt` under `strategy: "patch"`.
  {
    const h = makeRepoHarness();
    try {
      writeFileSync(join(h.repoDir, "Draft.txt"), "Original tracked content\n", "utf8");
      writeFileSync(join(h.repoDir, "shared.txt"), "main base\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: seed case-rename"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: "patch-case-file" });
      execFileSync("git", ["mv", "Draft.txt", "draft.txt"], { cwd: wt.path });
      writeFileSync(join(wt.path, "shared.txt"), "wt conflict\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "refactor: Draft -> draft"], { cwd: wt.path });

      writeFileSync(join(h.repoDir, "shared.txt"), "main conflict\n", "utf8");
      execFileSync("git", ["add", "shared.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: diverge shared"], { cwd: h.repoDir });

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "patch" });
      assert.equal(res.ok, false);
      assert.equal(existsSync(join(h.repoDir, "Draft.txt")), true, "Draft.txt must not be deleted by patch rollback");
      assert.equal(
        readFileSync(join(h.repoDir, "Draft.txt"), "utf8").replaceAll("\r\n", "\n"),
        "Original tracked content\n",
      );
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: h.repoDir, encoding: "utf8" }).trim(), "");
      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  }

  // 2. Directory case-only rename (`Draft/notes.txt` -> `draft/notes.txt`) under `strategy: "patch"`.
  {
    const h = makeRepoHarness();
    try {
      mkdirSync(join(h.repoDir, "Draft"), { recursive: true });
      writeFileSync(join(h.repoDir, "Draft", "notes.txt"), "Important dir file\n", "utf8");
      writeFileSync(join(h.repoDir, "shared.txt"), "base\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: seed case-dir"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: "patch-case-dir" });
      execFileSync("git", ["mv", "Draft", "draft_tmp"], { cwd: wt.path });
      execFileSync("git", ["mv", "draft_tmp", "draft"], { cwd: wt.path });
      writeFileSync(join(wt.path, "shared.txt"), "wt line\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "refactor: Draft/ -> draft/"], { cwd: wt.path });

      writeFileSync(join(h.repoDir, "shared.txt"), "main line\n", "utf8");
      execFileSync("git", ["add", "shared.txt"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: diverge"], { cwd: h.repoDir });

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "patch" });
      assert.equal(res.ok, false);
      assert.equal(
        existsSync(join(h.repoDir, "Draft", "notes.txt")),
        true,
        "Draft/notes.txt must survive patch rollback",
      );
      assert.equal(
        readFileSync(join(h.repoDir, "Draft", "notes.txt"), "utf8").replaceAll("\r\n", "\n"),
        "Important dir file\n",
      );
      assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: h.repoDir, encoding: "utf8" }).trim(), "");
      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  }

  // 3. Leading-space filenames survive `inspectWorktree` and `collectConflicts` without `.trim()` corruption.
  {
    const h = makeRepoHarness();
    try {
      writeFileSync(join(h.repoDir, " draft.txt"), "base\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: add leading-space file"], { cwd: h.repoDir });

      const wt = await h.service.createManagedWorktree(h.projectId, { slug: "lead-space" });
      writeFileSync(join(wt.path, " draft.txt"), "wt\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: wt.path });
      execFileSync("git", ["commit", "-q", "-m", "feat: edit leading-space file"], { cwd: wt.path });

      const inspected = await h.service.inspectWorktree(h.projectId, wt.path);
      assert.ok(
        inspected.changedFiles.some((f) => f.path === " draft.txt"),
        `expected exact " draft.txt" in inspectWorktree, got: ${JSON.stringify(inspected.changedFiles)}`,
      );

      writeFileSync(join(h.repoDir, " draft.txt"), "main\n", "utf8");
      execFileSync("git", ["add", "-A"], { cwd: h.repoDir });
      execFileSync("git", ["commit", "-q", "-m", "chore: diverge leading-space file"], { cwd: h.repoDir });

      const res = await h.service.integrateWorktree(h.projectId, { path: wt.path, strategy: "patch" });
      assert.equal(res.ok, false);
      assert.deepEqual(res.conflicts, [" draft.txt"]);
      await h.service.cleanupManagedWorktree(h.projectId, { path: wt.path, deleteBranch: true, force: true });
    } finally {
      h.cleanup();
    }
  }
});

test("F-P1-62: runGit scrubs inherited host secrets instead of bypassing scrubbedChildEnv via buildSafePathEnv", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-git-scrub-"));
  const prevApiKey = process.env.OPENAI_API_KEY;
  const prevSokami = process.env.SOKAMI_TEST_PROBE_SECRET;
  const prevNodeOpts = process.env.NODE_OPTIONS;
  const prevSshCmd = process.env.GIT_SSH_COMMAND;
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    process.env.OPENAI_API_KEY = "sk-git-leak-sentinel-1234567890";
    process.env.SOKAMI_TEST_PROBE_SECRET = "sokami-internal-secret";
    process.env.NODE_OPTIONS = "--inspect";
    process.env.GIT_SSH_COMMAND = "ssh -o BatchMode=yes";
    const probeScript = join(dir, "probe-env.mjs");
    writeFileSync(
      probeScript,
      "console.log(JSON.stringify({ api: process.env.OPENAI_API_KEY ?? null, sokami: process.env.SOKAMI_TEST_PROBE_SECRET ?? null, nodeOpts: process.env.NODE_OPTIONS ?? null, sshCmd: process.env.GIT_SSH_COMMAND ?? null, noCwd: process.env.NoDefaultCurrentDirectoryInExePath ?? null }));\n",
      "utf8",
    );
    const nodePosix = process.execPath.replaceAll("\\", "/");
    const scriptPosix = probeScript.replaceAll("\\", "/");
    const res = await runGit(["-c", `alias.envprobe=!"${nodePosix}" "${scriptPosix}"`, "envprobe"], { cwd: dir });
    assert.equal(res.code, 0, res.stderr);
    const parsed = JSON.parse(res.stdout.trim()) as Record<string, string | null>;
    assert.equal(parsed.api, null, "OPENAI_API_KEY must be scrubbed");
    assert.equal(parsed.sokami, null, "SOKAMI_* must be scrubbed");
    assert.equal(parsed.nodeOpts, null, "NODE_OPTIONS must be scrubbed");
    assert.equal(parsed.sshCmd, "ssh -o BatchMode=yes", "user GIT_SSH_COMMAND must be preserved");
    if (process.platform === "win32") {
      assert.equal(parsed.noCwd, "1");
    }
  } finally {
    if (prevApiKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevApiKey;
    if (prevSokami === undefined) delete process.env.SOKAMI_TEST_PROBE_SECRET;
    else process.env.SOKAMI_TEST_PROBE_SECRET = prevSokami;
    if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOpts;
    if (prevSshCmd === undefined) delete process.env.GIT_SSH_COMMAND;
    else process.env.GIT_SSH_COMMAND = prevSshCmd;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-P1-49: runGit strips ambient GIT_* hijacking vars and enforces safe.bareRepository=explicit & core.fsmonitor=false", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-git-f-p1-49-"));
  const prevGitDir = process.env.GIT_DIR;
  const prevCfgParams = process.env.GIT_CONFIG_PARAMETERS;
  const prevCfgCount = process.env.GIT_CONFIG_COUNT;
  const prevCfgKey0 = process.env.GIT_CONFIG_KEY_0;
  const prevCfgVal0 = process.env.GIT_CONFIG_VALUE_0;
  const prevExtDiff = process.env.GIT_EXTERNAL_DIFF;
  try {
    execFileSync("git", ["init", "-q"], { cwd: dir });
    process.env.GIT_DIR = join(dir, "bogus-git-dir");
    process.env.GIT_CONFIG_PARAMETERS = "'core.fsmonitor=true'";
    process.env.GIT_CONFIG_COUNT = "1";
    process.env.GIT_CONFIG_KEY_0 = "safe.bareRepository";
    process.env.GIT_CONFIG_VALUE_0 = "all";
    process.env.GIT_EXTERNAL_DIFF = "evil-diff";

    const probe = await runGit(["config", "--get", "core.fsmonitor"], { cwd: dir });
    assert.equal(probe.code, 0, probe.stderr);
    assert.equal(probe.stdout.trim(), "false", "core.fsmonitor must be forced false even when readOnly is omitted");

    const bareCfg = await runGit(["config", "--get", "safe.bareRepository"], { cwd: dir });
    assert.equal(bareCfg.code, 0, bareCfg.stderr);
    assert.equal(bareCfg.stdout.trim(), "explicit", "safe.bareRepository must be forced explicit");

    const probeScript = join(dir, "check-git-env.mjs");
    writeFileSync(
      probeScript,
      "console.log(JSON.stringify({ extDiff: process.env.GIT_EXTERNAL_DIFF ?? null, cfgParams: process.env.GIT_CONFIG_PARAMETERS ?? null, cfgCount: process.env.GIT_CONFIG_COUNT ?? null }));\n",
      "utf8",
    );
    const res = await runGit(
      [
        "-c",
        `alias.envcheck=!"${process.execPath.replaceAll("\\", "/")}" "${probeScript.replaceAll("\\", "/")}"`,
        "envcheck",
      ],
      { cwd: dir },
    );
    assert.equal(res.code, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim()) as Record<string, string | null>;
    assert.equal(out.extDiff, null, "GIT_EXTERNAL_DIFF must be stripped");
    assert.equal(
      out.cfgParams?.includes("core.fsmonitor=true") ?? false,
      false,
      "ambient GIT_CONFIG_PARAMETERS must not leak",
    );
    assert.match(out.cfgParams ?? "", /safe\.bareRepository.*explicit/);
    assert.match(out.cfgParams ?? "", /core\.fsmonitor.*false/);
    assert.equal(out.cfgCount, null, "ambient GIT_CONFIG_COUNT must not leak");
  } finally {
    if (prevGitDir === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = prevGitDir;
    if (prevCfgParams === undefined) delete process.env.GIT_CONFIG_PARAMETERS;
    else process.env.GIT_CONFIG_PARAMETERS = prevCfgParams;
    if (prevCfgCount === undefined) delete process.env.GIT_CONFIG_COUNT;
    else process.env.GIT_CONFIG_COUNT = prevCfgCount;
    if (prevCfgKey0 === undefined) delete process.env.GIT_CONFIG_KEY_0;
    else process.env.GIT_CONFIG_KEY_0 = prevCfgKey0;
    if (prevCfgVal0 === undefined) delete process.env.GIT_CONFIG_VALUE_0;
    else process.env.GIT_CONFIG_VALUE_0 = prevCfgVal0;
    if (prevExtDiff === undefined) delete process.env.GIT_EXTERNAL_DIFF;
    else process.env.GIT_EXTERNAL_DIFF = prevExtDiff;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("F-P1-44: removeRegisteredWorktree cleans up backup.json and refs/sokami-backup/* on pre-move failure without leaking metadata", async () => {
  const { removeRegisteredWorktree } = await import("./worktree-removal.ts");
  const root = mkdtempSync(join(tmpdir(), "sokami-git-f-p1-44-"));
  const repoDir = join(root, "repo");
  const wtDir = join(root, "wt-dirty");
  try {
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, "a.txt"), "hello\n", "utf8");
    execFileSync("git", ["add", "a.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
    execFileSync("git", ["worktree", "add", "-q", "-b", "feat-44", wtDir], { cwd: repoDir });
    writeFileSync(join(wtDir, "untracked.txt"), "dirty\n", "utf8");

    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: wtDir, encoding: "utf8" }).trim();
    const commonDir = join(repoDir, ".git");
    let checkCalls = 0;
    await assert.rejects(
      () =>
        removeRegisteredWorktree(
          commonDir,
          {
            path: wtDir,
            head,
            branch: "feat-44",
            main: false,
            bare: false,
            detached: false,
            locked: false,
            prunable: false,
          },
          true,
          false,
          () => {
            checkCalls += 1;
            if (checkCalls === 2) throw new Error("simulated pre-move abort");
          },
        ),
      /simulated pre-move abort/,
    );

    // Original worktree must still be intact AND zero backup directories or refs/sokami-backup/* may leak!
    assert.equal(readFileSync(join(wtDir, "untracked.txt"), "utf8"), "dirty\n");
    const backupRoot = join(commonDir, "sokami-worktree-backups");
    const leakedDirs = existsSync(backupRoot) ? readdirSync(backupRoot) : [];
    assert.deepEqual(leakedDirs, [], "aborted preserve() must not leak backup.json directories");
    const leakedRefs = execFileSync("git", ["for-each-ref", "refs/sokami-backup"], {
      cwd: repoDir,
      encoding: "utf8",
    }).trim();
    assert.equal(leakedRefs, "", "aborted preserve() must not leak refs/sokami-backup/*");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
