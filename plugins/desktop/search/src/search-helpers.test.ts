import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ModelId, newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type { Project } from "@sokami/host-projects/protocol";
import type { SearchHit } from "@sokami/host-search/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import {
  compactSearchAge,
  filterAndEnrichHits,
  filterSelectableSessions,
  groupHitsBySession,
  HIGHLIGHT_CLOSE,
  HIGHLIGHT_OPEN,
  nextNavIndex,
  parseHighlightedSegments,
  pushRecentQuery,
  removeRecentQuery,
  resolveSearchQueryParams,
  stripHighlightSentinels,
} from "./search-helpers.ts";

const MDL: ModelId = newId("mdl", 1);

function makeProject(id: ProjectId, name: string): Project {
  return {
    id,
    name,
    path: `D:\\Repos\\${name}`,
    folderStatus: "available",
    createdAt: 1000,
    updatedAt: 1000,
  };
}

function makeSummary(id: SessionId, title: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: null,
    removedProject: null,
    title,
    modelId: MDL,
    protocol: null,
    reasoning: "off",
    createdAt: 1000,
    lastActivityAt: 1000,
    lastTurn: null,
    ...patch,
  };
}

function makeHit(sessionId: SessionId, seq: number, patch: Partial<SearchHit> = {}): SearchHit {
  return {
    sessionId,
    projectId: null,
    sessionTitle: "Chat",
    seq,
    turnId: newId("trn", seq),
    kind: "assistant",
    snippet: "matched text",
    preview: "line 1\nmatched text\nline 3",
    score: -1,
    createdAt: 1000 + seq,
    ...patch,
  };
}

describe("search-helpers", () => {
  it("parses and strips highlight sentinel spans safely", () => {
    const raw = `before ${HIGHLIGHT_OPEN}hit1${HIGHLIGHT_CLOSE} mid ${HIGHLIGHT_OPEN}hit2${HIGHLIGHT_CLOSE} after`;
    assert.deepEqual(
      parseHighlightedSegments(raw).map(({ text, highlighted }) => ({ text, highlighted })),
      [
        { text: "before ", highlighted: false },
        { text: "hit1", highlighted: true },
        { text: " mid ", highlighted: false },
        { text: "hit2", highlighted: true },
        { text: " after", highlighted: false },
      ],
    );
    assert.equal(stripHighlightSentinels(raw), "before hit1 mid hit2 after");

    // Unclosed sentinel degrades to plain text cleanly.
    assert.deepEqual(
      parseHighlightedSegments(`abc ${HIGHLIGHT_OPEN}dangling`).map(({ text, highlighted }) => ({ text, highlighted })),
      [
        { text: "abc ", highlighted: false },
        { text: "dangling", highlighted: false },
      ],
    );
  });

  it("maps UI project, session, subagent, and kind filters to exact search/query RPC parameters", () => {
    const prjB = newId("prj", 2);
    const sesStandalone = newId("ses", 60);

    // Default `对话` (`kindFilter: "all"`) searches title/user/assistant (excluding noisy tool outputs, archived, and subagents).
    assert.deepEqual(
      resolveSearchQueryParams({
        query: "  worktree ",
        projectFilter: "all",
        kindFilter: "all",
        limit: 40,
      }),
      { query: "worktree", includeToolOutputs: false, includeArchived: false, includeSubagents: false, limit: 40 },
    );

    // Explicit `工具` tab (`kindFilter: "tool_output"`) searches tool outputs cleanly.
    assert.deepEqual(
      resolveSearchQueryParams({
        query: "test",
        projectFilter: `project:${prjB}`,
        kindFilter: "tool_output",
        includeArchived: true,
        includeSubagents: true,
        limit: 40,
      }),
      {
        query: "test",
        projectId: prjB,
        includeToolOutputs: true,
        includeArchived: true,
        includeSubagents: true,
        kinds: ["tool_output"],
        limit: 40,
      },
    );

    // Unscoped ("无项目") selected, no session -> searches all active unscoped sessions (`projectId: null`).
    assert.deepEqual(
      resolveSearchQueryParams({
        query: "plan",
        projectFilter: "none",
        kindFilter: "user",
        limit: 80,
      }),
      {
        query: "plan",
        projectId: null,
        includeToolOutputs: false,
        includeArchived: false,
        includeSubagents: false,
        kinds: ["user"],
        limit: 80,
      },
    );

    // Specific session selected (whether under a project or "无项目") -> sends `sessionId`, omits `projectId`, and allows searching that session even if archived.
    assert.deepEqual(
      resolveSearchQueryParams({
        query: "notes",
        projectFilter: "none",
        sessionId: sesStandalone,
        kindFilter: "all",
        limit: 40,
      }),
      {
        query: "notes",
        sessionId: sesStandalone,
        includeToolOutputs: false,
        includeArchived: true,
        includeSubagents: false,
        limit: 40,
      },
    );
  });

  it("enriches hits with parent-session ownership, filters archived, and groups subagents under their parent session", () => {
    const prjA = makeProject(newId("prj", 10), "Sokami");
    const sesActive = newId("ses", 10);
    const sesArchived = newId("ses", 11);
    const sesSub = newId("ses", 12);

    const sessionsById = new Map<SessionId, SessionSummary>([
      [
        sesActive,
        makeSummary(sesActive, "测试harness", {
          projectId: prjA.id,
          worktree: { id: newId("wkt", 1), path: "D:\\wt", branch: "feat/search", baseBranch: "main" },
        }),
      ],
      [
        sesArchived,
        makeSummary(sesArchived, "Old Chat", {
          archivedAt: 9000,
          removedProject: { id: newId("prj", 99), name: "Legacy", path: "D:\\Legacy" },
        }),
      ],
      [
        sesSub,
        makeSummary(sesSub, "[coder] You are working in the Node.js project...", {
          kind: "subagent",
          agentRole: "coder",
          parentSessionId: sesActive,
        }),
      ],
    ]);
    const projectsById = new Map<ProjectId, Project>([[prjA.id, prjA]]);

    const rawHits = [
      makeHit(sesActive, 1, { projectId: prjA.id }),
      makeHit(sesArchived, 2),
      makeHit(sesActive, 3, { projectId: prjA.id }),
      makeHit(sesSub, 4),
    ];

    const withoutArchived = filterAndEnrichHits(rawHits, sessionsById, projectsById, { includeArchived: false });
    assert.deepEqual(
      withoutArchived.map((h) => h.seq),
      [1, 3, 4],
    );
    assert.equal(withoutArchived[0]?.projectLabel, "Sokami");
    assert.equal(withoutArchived[0]?.worktreeBranch, "feat/search");
    assert.equal(withoutArchived[2]?.isSubagent, true);
    assert.equal(withoutArchived[2]?.agentRole, "coder");
    assert.equal(withoutArchived[2]?.groupSessionId, sesActive);
    assert.equal(withoutArchived[2]?.groupSessionTitle, "测试harness");
    assert.equal(withoutArchived[2]?.projectLabel, "Sokami");

    const withArchived = filterAndEnrichHits(rawHits, sessionsById, projectsById, { includeArchived: true });
    assert.equal(withArchived.length, 4);
    assert.equal(withArchived[1]?.archived, true);
    assert.equal(withArchived[1]?.projectRemoved, true);
    assert.equal(withArchived[1]?.projectLabel, "Legacy");

    // Subagent hits group cleanly under their parent session (`测试harness`) instead of forming orphan groups!
    const grouped = groupHitsBySession(withoutArchived);
    assert.deepEqual(
      grouped.map((g) => ({ sessionId: g.sessionId, title: g.sessionTitle, count: g.hits.length })),
      [{ sessionId: sesActive, title: "测试harness", count: 3 }],
    );
  });

  it("manages LRU recent queries, keyboard navigation, compact age, and strict project-scoped selectable sessions", () => {
    let history: string[] = [];
    history = pushRecentQuery(history, "  worktree ", 3);
    history = pushRecentQuery(history, "FTS5", 3);
    history = pushRecentQuery(history, "WORKTREE", 3);
    assert.deepEqual(history, ["WORKTREE", "FTS5"]);
    history = pushRecentQuery(history, "sidebar", 3);
    history = pushRecentQuery(history, "overview", 3);
    assert.deepEqual(history, ["overview", "sidebar", "WORKTREE"]);
    assert.deepEqual(removeRecentQuery(history, "sidebar"), ["overview", "WORKTREE"]);

    assert.equal(nextNavIndex(0, 3, "ArrowDown"), 1);
    assert.equal(nextNavIndex(2, 3, "ArrowDown"), 0);
    assert.equal(nextNavIndex(0, 3, "ArrowUp"), 2);
    assert.equal(nextNavIndex(1, 3, "Home"), 0);
    assert.equal(nextNavIndex(1, 3, "End"), 2);
    assert.equal(nextNavIndex(0, 0, "ArrowDown"), 0);

    const now = 50_000_000;
    assert.deepEqual(compactSearchAge(now - 30_000, now), { unit: "now" });
    assert.deepEqual(compactSearchAge(now - 5 * 60_000, now), { unit: "m", value: 5 });
    assert.deepEqual(compactSearchAge(now - 2 * 3_600_000, now), { unit: "h", value: 2 });
    assert.deepEqual(compactSearchAge(now - 3 * 86_400_000, now), { unit: "d", value: 3 });

    const prjX = newId("prj", 60);
    const sesStandalone = makeSummary(newId("ses", 60), "6666", { projectId: null, lastActivityAt: 200 });
    const sesStandalonePinned = makeSummary(newId("ses", 61), "666", {
      projectId: null,
      pinned: true,
      lastActivityAt: 100,
    });
    const sesProjectX = makeSummary(newId("ses", 62), "测试harness", { projectId: prjX, lastActivityAt: 300 });
    const sesSub = makeSummary(newId("ses", 63), "[coder]", {
      projectId: prjX,
      kind: "subagent",
      parentSessionId: sesProjectX.id,
      lastActivityAt: 400,
    });
    const all = [sesStandalone, sesStandalonePinned, sesProjectX, sesSub];

    assert.deepEqual(
      filterSelectableSessions(all, { projectFilter: "none", includeArchived: true }).map((s) => s.id),
      [sesStandalonePinned.id, sesStandalone.id],
    );
    assert.deepEqual(
      filterSelectableSessions(all, { projectFilter: `project:${prjX}`, includeArchived: true }).map((s) => s.id),
      [sesProjectX.id],
    );
    assert.deepEqual(
      filterSelectableSessions(all, { projectFilter: "all", includeArchived: true }).map((s) => s.id),
      [sesStandalonePinned.id, sesProjectX.id, sesStandalone.id],
    );
  });
});
