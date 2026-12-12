// Unit tests for `@sokami/desktop-git` helpers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GitBranchInfo, GitStatusResult } from "@sokami/host-git/protocol";
import { createCommitDrafts } from "./commit-drafts.ts";
import {
  combineUnstagedEntries,
  countGitChanges,
  resolveSelectedGitFile,
  sortBranches,
  statusLetter,
} from "./helpers.ts";
import { affectsSelection, coalesceRefresh, createGitRefreshQueue, workspaceKey } from "./refresh.ts";

it("worktrees keep independent commit drafts; delayed suggestions and commit replies preserve newer edits", () => {
  const drafts = createCommitDrafts();
  const first = drafts("F:/project", "F:/worktree-a");
  const second = drafts("F:/project", "F:/worktree-b");
  const generated = { message: "generated", snapshot: "identity", files: 2, listedFiles: 2, excerptedFiles: 1 };
  first.edit("handwritten");
  assert.equal(first.receive(0, generated), false);
  assert.equal(first.source.getSnapshot().message, "handwritten");
  assert.equal(first.source.getSnapshot().suggestion?.message, "generated");
  first.resolveSuggestion(false);
  assert.equal(first.source.getSnapshot().suggestion, undefined);
  first.receive(first.source.getSnapshot().revision, generated);
  first.resolveSuggestion(true);
  assert.equal(first.source.getSnapshot().generated?.snapshot, "identity");
  const submitted = first.source.getSnapshot();
  first.edit("next commit");
  first.committed(submitted.revision);
  assert.equal(drafts("F:/project", "F:/worktree-a").source.getSnapshot().message, "next commit");
  assert.equal(second.source.getSnapshot().message, "");
  assert.equal(second.receive(0, generated), true);
  second.committed(second.source.getSnapshot().revision);
  assert.equal(second.source.getSnapshot().message, "");
});

it("continuous file events refresh within a second and invalidate only the owning workspace and changed paths", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const queue = createGitRefreshQueue();
  const key = workspaceKey("project", "F:/tree");
  for (let i = 0; i < 10; i++) {
    queue.request(key, ["src/a.ts"]);
    t.mock.timers.tick(100);
  }
  const first = queue.store.getSnapshot()[key];
  assert.ok(first);
  assert.equal(first.revision, 1);
  assert.equal(first.branches, 0);
  assert.equal(first.worktrees, 0);
  assert.ok(affectsSelection(first.paths, "src/a.ts"));
  assert.equal(affectsSelection(first.paths, "src/b.ts"), false);
  assert.equal(queue.store.getSnapshot().project, undefined);
  queue.request(key, [".git/refs/heads/main"]);
  t.mock.timers.tick(250);
  assert.equal(queue.store.getSnapshot()[key]?.branches, 1);
  assert.equal(queue.store.getSnapshot()[key]?.worktrees, 0);
  queue.dispose();
});

it("slow status refresh coalesces overlapping requests into one trailing call", async () => {
  let calls = 0;
  const gate = Promise.withResolvers<void>();
  const request = coalesceRefresh(async () => {
    calls++;
    await gate.promise;
  });
  const pending = Array.from({ length: 20 }, () => request());
  assert.equal(calls, 1);
  gate.resolve();
  await Promise.all(pending);
  assert.equal(calls, 2);
});

it("a pending watcher refresh does not hold the completed action open", async () => {
  const first = Promise.withResolvers<void>(),
    next = Promise.withResolvers<void>();
  let calls = 0;
  const request = coalesceRefresh(() => (++calls === 1 ? first.promise : next.promise));
  const action = request();
  const watcher = request();
  first.resolve();
  await action;
  assert.equal(calls, 2);
  next.resolve();
  await watcher;
});

const sampleStatus: GitStatusResult = {
  isRepo: true,
  repoRoot: "D:/repo",
  branch: "main",
  detached: false,
  ahead: 1,
  behind: 0,
  staged: [{ path: "src/a.ts", status: "modified", indexStatus: "M", worktreeStatus: "." }],
  unstaged: [{ path: "src/a.ts", status: "modified", indexStatus: "M", worktreeStatus: "M" }],
  untracked: [{ path: "src/b.ts", status: "untracked", indexStatus: "?", worktreeStatus: "?" }],
  conflicted: [],
};

describe("@sokami/desktop-git helpers", () => {
  it("deduplicates staged and unstaged entries in change counts", () => {
    assert.equal(countGitChanges(sampleStatus), 2);
    assert.equal(countGitChanges({ ...sampleStatus, isRepo: false }), 0);
    assert.equal(countGitChanges(null), 0);
  });

  it("merges and sorts unstaged and untracked entries deterministically", () => {
    const merged = combineUnstagedEntries(sampleStatus);
    assert.deepEqual(
      merged.map((entry) => entry.path),
      ["src/a.ts", "src/b.ts"],
    );
    assert.equal(statusLetter("untracked"), "U");
    assert.equal(statusLetter("conflicted"), "!");
  });

  it("keeps a still-valid selection and falls back cleanly when a file disappears", () => {
    const kept = resolveSelectedGitFile({ path: "src/a.ts", staged: true, untracked: false }, sampleStatus);
    assert.deepEqual(kept, { path: "src/a.ts", staged: true, untracked: false });

    const fallback = resolveSelectedGitFile({ path: "gone.ts", staged: false, untracked: false }, sampleStatus);
    assert.deepEqual(fallback, { path: "src/a.ts", staged: false, untracked: false });
  });

  it("places current branch first when sorting branches", () => {
    const branches: GitBranchInfo[] = [
      { name: "feat/z", current: false, sha: "111", ahead: 0, behind: 0 },
      { name: "main", current: true, sha: "222", ahead: 0, behind: 0 },
      { name: "feat/a", current: false, sha: "333", ahead: 0, behind: 0 },
    ];
    assert.deepEqual(
      sortBranches(branches).map((b) => b.name),
      ["main", "feat/a", "feat/z"],
    );
  });
});
