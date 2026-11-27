// Integration & parser tests for `@sokami/host-git`: porcelain v2, hunk stage/unstage, commit, branches, and worktrees.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId } from "@sokami/contracts";
import { GitErrorCode } from "./protocol.ts";
import { GitService } from "./service.ts";

function makeRepoHarness() {
  const root = mkdtempSync(join(tmpdir(), "sokami-git-test-"));
  const repoDir = join(root, "repo");
  mkdirSync(repoDir, { recursive: true });
  execFileSync("git", ["init", "-q"], { cwd: repoDir });
  execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
  execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });

  const initialLines = `${Array.from({ length: 24 }, (_, idx) => `line ${idx + 1}`).join("\n")}\n`;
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
        yield { type: "text.delta", index: 0, text: "feat(sample): update first hunk" };
        yield { type: "end", output: { blocks: [], outcome: "completed" } };
      },
    },
    getDefaultModelId: () => newId("mdl"),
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

test("host-git supports hunk-level stage/unstage, AI commit generation, commit, branch switch, and Windows-safe worktree removal", async () => {
  const h = makeRepoHarness();
  try {
    // Modify line 2 AND line 22 so git produces 2 distinct hunks!
    const lines = Array.from({ length: 24 }, (_, idx) => `line ${idx + 1}`);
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

    // Stage ONLY hunk #0!
    await h.service.stageHunk(h.projectId, "sample.txt", 0);
    const stagedDiff = await h.service.diff(h.projectId, "sample.txt", true);
    const unstagedDiff = await h.service.diff(h.projectId, "sample.txt", false);
    assert.equal(stagedDiff.hunks.length, 1);
    assert.equal(unstagedDiff.hunks.length, 1);
    assert.ok(stagedDiff.hunks[0]?.lines.includes("+line 2 edited"));
    assert.ok(unstagedDiff.hunks[0]?.lines.includes("+line 22 edited"));

    // Generate AI commit message from staged diff and commit!
    const generated = await h.service.generateCommitMessage(h.projectId);
    assert.equal(generated, "feat(sample): update first hunk");
    const committed = await h.service.commit(h.projectId, generated);
    assert.ok(committed.sha.length >= 6);

    // Stage hunk #0 of remaining change, then unstage it via unstageHunk!
    await h.service.stageHunk(h.projectId, "sample.txt", 0);
    assert.equal((await h.service.diff(h.projectId, "sample.txt", true)).hunks.length, 1);
    await h.service.unstageHunk(h.projectId, "sample.txt", 0);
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
