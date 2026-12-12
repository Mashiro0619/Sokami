// Unit tests for the floating Overview Card aggregation helpers.

import assert from "node:assert/strict";
import test from "node:test";
import type { SessionId, TurnId } from "@sokami/contracts";
import type { TurnChanges } from "@sokami/host-changes/protocol";
import type { GitStatusResult } from "@sokami/host-git/protocol";
import type { SkillSummary } from "@sokami/host-skills/protocol";
import {
  collectDescendantSessionIds,
  findLatestFamilyChangeTarget,
  resolveRootSessionId,
  summarizeDiagnostics,
  summarizeGitStatus,
  summarizeMcp,
  summarizeSkills,
  summarizeSubagents,
} from "./overview-data.ts";

const S1 = "ses_01j00000000000000000000001" as SessionId;
const T1 = "trn_01j00000000000000000000001" as TurnId;
const T2 = "trn_01j00000000000000000000002" as TurnId;

test("findLatestFamilyChangeTarget prefers newest turn with applied files and falls back when all turns are reverted", () => {
  assert.equal(findLatestFamilyChangeTarget([]), null);
  assert.equal(
    findLatestFamilyChangeTarget([
      {
        turns: [
          {
            sessionId: S1,
            turnId: T1,
            trackedByGit: true,
            additions: 0,
            deletions: 0,
            shellCalls: 1,
            canUndo: false,
            canRedo: false,
            files: [],
          },
        ],
      },
    ]),
    null,
  );

  const turnsWithLatestReverted: TurnChanges[] = [
    {
      sessionId: S1,
      turnId: T1,
      trackedByGit: true,
      additions: 10,
      deletions: 2,
      shellCalls: 0,
      canUndo: true,
      canRedo: false,
      files: [
        {
          path: "D:/repo/a.ts",
          display: "a.ts",
          status: "modified",
          additions: 10,
          deletions: 2,
          stored: true,
          state: "applied",
          source: "tool",
        },
      ],
    },
    {
      sessionId: S1,
      turnId: T2,
      trackedByGit: true,
      additions: 5,
      deletions: 1,
      shellCalls: 0,
      canUndo: false,
      canRedo: true,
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
      ],
    },
  ];
  assert.deepEqual(findLatestFamilyChangeTarget([{ turns: turnsWithLatestReverted }]), {
    sessionId: S1,
    turnId: T1,
  });

  // When every turn is reverted, fall back to the newest turn with files so history remains inspectable.
  const allReverted: TurnChanges[] = turnsWithLatestReverted.map((turn) => ({
    ...turn,
    files: turn.files.map((file) => ({ ...file, state: "reverted" as const })),
  }));
  assert.deepEqual(findLatestFamilyChangeTarget([{ turns: allReverted }]), {
    sessionId: S1,
    turnId: T2,
  });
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

test("resolveRootSessionId & collectDescendantSessionIds walk nested subagents safely", () => {
  const root = "ses_01j00000000000000000000100" as SessionId;
  const childA = "ses_01j00000000000000000000101" as SessionId;
  const childB = "ses_01j00000000000000000000102" as SessionId;
  const grandChild = "ses_01j00000000000000000000103" as SessionId;
  const list = [
    { id: root },
    { id: childA, parentSessionId: root },
    { id: childB, parentSessionId: root },
    { id: grandChild, parentSessionId: childA },
  ];

  assert.equal(resolveRootSessionId(root, list), root);
  assert.equal(resolveRootSessionId(childA, list), root);
  assert.equal(resolveRootSessionId(grandChild, list), root);
  assert.equal(resolveRootSessionId(null, list), null);
  assert.deepEqual(collectDescendantSessionIds(root, list), [childA, childB, grandChild]);
});

test("findLatestFamilyChangeTarget picks the newest change turn across root and subagent sessions", () => {
  const root = "ses_01j00000000000000000000200" as SessionId;
  const child = "ses_01j00000000000000000000201" as SessionId;
  const tRoot = "trn_01j00000000000000000000201" as TurnId;
  const tChild = "trn_01j00000000000000000000202" as TurnId;

  const target = findLatestFamilyChangeTarget([
    {
      turns: [
        {
          sessionId: root,
          turnId: tRoot,
          trackedByGit: true,
          additions: 10,
          deletions: 2,
          shellCalls: 0,
          canUndo: true,
          canRedo: false,
          files: [
            {
              path: "D:/repo/src/index.ts",
              display: "src/index.ts",
              status: "modified",
              additions: 10,
              deletions: 2,
              stored: true,
              state: "applied",
              source: "tool",
            },
          ],
        },
      ],
    },
    {
      turns: [
        {
          sessionId: child,
          turnId: tChild,
          trackedByGit: true,
          additions: 48,
          deletions: 14,
          shellCalls: 0,
          canUndo: true,
          canRedo: false,
          files: [
            {
              path: "D:/repo/.worktrees/coder/src/cli.js",
              display: "src/cli.js",
              status: "modified",
              additions: 48,
              deletions: 14,
              stored: true,
              state: "applied",
              source: "git",
            },
          ],
        },
      ],
    },
  ]);

  assert.deepEqual(target, { sessionId: child, turnId: tChild });
});

test("the subagent preview surfaces approvals first and only counts executing agents as running", () => {
  const done = { status: "completed" } as const;
  const waiting = { status: "awaiting_approval" } as const;
  const first = { status: "running", id: 1 } as const;
  const second = { status: "running", id: 2 } as const;
  assert.deepEqual(summarizeSubagents([done, done, done, first, done, second, waiting]), {
    waiting: 1,
    running: 2,
    visible: [waiting, first, second, done],
    hidden: 3,
  });
  assert.equal(summarizeSubagents([waiting]).running, 0);
  assert.equal(summarizeSubagents([]).hidden, 0);
});
