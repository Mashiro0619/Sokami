// Unit tests for the floating Overview Card aggregation helpers.

import assert from "node:assert/strict";
import test from "node:test";
import type { SessionId, TurnId } from "@sokami/contracts";
import type { TurnChanges } from "@sokami/host-changes/protocol";
import type { GitStatusResult } from "@sokami/host-git/protocol";
import type { SkillSummary } from "@sokami/host-skills/protocol";
import {
  aggregateSessionChanges,
  summarizeDiagnostics,
  summarizeGitStatus,
  summarizeMcp,
  summarizeSkills,
} from "./overview-data.ts";

const S1 = "ses_01j00000000000000000000001" as SessionId;
const T1 = "trn_01j00000000000000000000001" as TurnId;
const T2 = "trn_01j00000000000000000000002" as TurnId;

test("aggregateSessionChanges deduplicates paths, skips reverted turns without dropping still-applied earlier turns, and returns newest-first", () => {
  const turns: TurnChanges[] = [
    {
      sessionId: S1,
      turnId: T1,
      trackedByGit: true,
      additions: 12,
      deletions: 2,
      shellCalls: 0,
      canUndo: true,
      canRedo: false,
      files: [
        {
          path: "D:/repo/a.ts",
          display: "a.ts",
          status: "modified",
          additions: 7,
          deletions: 2,
          stored: true,
          state: "applied",
          source: "tool",
        },
        {
          path: "D:/repo/b.ts",
          display: "b.ts",
          status: "added",
          additions: 3,
          deletions: 0,
          stored: true,
          state: "applied",
          source: "tool",
        },
        {
          path: "D:/repo/c.ts",
          display: "c.ts",
          status: "added",
          additions: 2,
          deletions: 0,
          stored: true,
          state: "reverted",
          source: "tool",
        },
      ],
    },
    {
      sessionId: S1,
      turnId: T2,
      trackedByGit: true,
      additions: 4,
      deletions: 1,
      shellCalls: 0,
      canUndo: true,
      canRedo: false,
      files: [
        {
          path: "D:/repo/b.ts",
          display: "b.ts",
          status: "modified",
          additions: 5,
          deletions: 1,
          stored: true,
          state: "reverted",
          source: "tool",
        },
        {
          path: "D:/repo/a.ts",
          display: "a.ts",
          status: "modified",
          additions: 4,
          deletions: 1,
          stored: true,
          state: "applied",
          source: "tool",
        },
      ],
    },
  ];

  const summary = aggregateSessionChanges(turns);
  assert.equal(summary.additions, 7);
  assert.equal(summary.deletions, 1);
  assert.deepEqual(
    summary.files.map((f) => `${f.display}@${f.turnId}`),
    [`a.ts@${T2}`, `b.ts@${T1}`],
  );
});

test("summarizeGitStatus counts unique dirty paths across staged, unstaged, and untracked", () => {
  const status: GitStatusResult = {
    isRepo: true,
    branch: "main",
    detached: false,
    ahead: 0,
    behind: 0,
    staged: [{ path: "a.ts", status: "modified", indexStatus: "M", worktreeStatus: " " }],
    unstaged: [{ path: "a.ts", status: "modified", indexStatus: " ", worktreeStatus: "M" }],
    untracked: [{ path: "c.ts", status: "untracked", indexStatus: "?", worktreeStatus: "?" }],
    conflicted: [],
  };
  assert.deepEqual(summarizeGitStatus(status), { isRepo: true, branch: "main", dirtyCount: 2 });
  assert.equal(summarizeGitStatus({ ...status, isRepo: false }), null);
});

test("summarizeSkills ignores shadowed skills and untrusted project skills", () => {
  const skills: SkillSummary[] = [
    {
      key: "user:a",
      name: "alpha",
      description: "A",
      source: "user",
      sourceLabel: "Sokami",
      rootDir: "/a",
      baseDir: "/a/alpha",
      filePath: "/a/alpha/SKILL.md",
      enabled: true,
      disableModelInvocation: false,
      userInvocable: true,
    },
    {
      key: "bundled:a",
      name: "alpha",
      description: "A",
      source: "bundled",
      sourceLabel: "Built-in",
      rootDir: "/b",
      baseDir: "/b/alpha",
      filePath: "/b/alpha/SKILL.md",
      enabled: true,
      disableModelInvocation: false,
      userInvocable: true,
      shadowedBy: "Sokami",
    },
    {
      key: "project:c",
      name: "charlie",
      description: "C",
      source: "project",
      sourceLabel: ".sokami/skills",
      rootDir: "/p",
      baseDir: "/p/charlie",
      filePath: "/p/charlie/SKILL.md",
      enabled: true,
      trusted: false,
      disableModelInvocation: false,
      userInvocable: true,
    },
  ];
  assert.deepEqual(summarizeSkills(skills), { total: 2, enabled: 1 });
  assert.equal(summarizeDiagnostics(null), null);
  assert.equal(summarizeMcp(null), null);
});
