// Unit tests for `@sokami/desktop-git` helpers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { GitBranchInfo, GitStatusResult } from "@sokami/host-git/protocol";
import {
  combineUnstagedEntries,
  countGitChanges,
  resolveSelectedGitFile,
  sortBranches,
  statusLetter,
} from "./helpers.ts";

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
