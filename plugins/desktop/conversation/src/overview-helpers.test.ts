import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { type ModelId, newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type { PanesState } from "@sokami/desktop-sessions";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import {
  activeRootSessions,
  collectSubagentStats,
  compactOverviewAge,
  deriveOverviewCardStatus,
  filterAndSortOverviewSessions,
  groupOverviewByProject,
  isAttentionStatus,
  type OverviewCardStatus,
  panePlacementOf,
  projectIdFromFilter,
  resolveOverviewModelName,
  startPageTasks,
} from "./overview-helpers.ts";

const DEFAULT_MODEL_ID: ModelId = newId("mdl", 1);

function makeSession(id: SessionId, title: string, patch: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: null,
    removedProject: null,
    title,
    modelId: DEFAULT_MODEL_ID,
    protocol: null,
    reasoning: "off",
    createdAt: 1000,
    lastActivityAt: 1000,
    lastTurn: null,
    ...patch,
  };
}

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

describe("overview-helpers", () => {
  it("keeps project tasks separate and excludes archived work, pinned order and user stops from failures", () => {
    const projectId = newId("prj", 1);
    const older = makeSession(newId("ses", 1), "older", { projectId, pinned: true });
    const recent = makeSession(newId("ses", 2), "recent", {
      projectId,
      lastActivityAt: 2000,
      lastTurn: { id: newId("trn", 2), status: "interrupted", interruptReason: "user" },
    });
    const failed = makeSession(newId("ses", 3), "failed", {
      projectId,
      lastTurn: { id: newId("trn", 3), status: "failed" },
    });
    const running = makeSession(newId("ses", 4), "running", { lastTurn: { id: newId("trn", 4), status: "running" } });
    const archived = makeSession(newId("ses", 5), "archived", { projectId, archivedAt: 9000, lastActivityAt: 8500 });
    const sessions = [older, archived, running, failed, recent];
    assert.deepEqual(startPageTasks(sessions, projectId), { recent, failed, running: null });
    assert.deepEqual(startPageTasks(sessions, null), { recent, failed, running });
  });
  it("distinguishes user-stopped vs unexpectedly interrupted, failed, running, and independent unread state", () => {
    const sRun = makeSession(newId("ses", 1), "running", {
      lastTurn: { id: newId("trn", 1), status: "running" },
    });
    const sFail = makeSession(newId("ses", 2), "failed", {
      lastTurn: { id: newId("trn", 2), status: "failed" },
    });
    const sStop = makeSession(newId("ses", 3), "stopped", {
      lastTurn: { id: newId("trn", 3), status: "interrupted", interruptReason: "user" },
    });
    const sCut = makeSession(newId("ses", 4), "cut", {
      lastTurn: { id: newId("trn", 4), status: "interrupted", interruptReason: "host_shutdown" },
    });
    const sIdle = makeSession(newId("ses", 5), "idle", {
      lastTurn: { id: newId("trn", 5), status: "completed" },
    });

    const unread = new Set<SessionId>([sFail.id, sIdle.id]);

    assert.deepEqual(deriveOverviewCardStatus(sRun, unread), {
      kind: "running",
      unread: false,
      runningViaSubagent: false,
    });
    // Failed + unread keeps BOTH failed status and unread indicator.
    const failStatus = deriveOverviewCardStatus(sFail, unread);
    assert.deepEqual(failStatus, { kind: "failed", unread: true, runningViaSubagent: false });
    assert.equal(isAttentionStatus(failStatus), true);

    // User-stopped is neutral "stopped", not attention-worthy "interrupted".
    const stopStatus = deriveOverviewCardStatus(sStop, unread);
    assert.deepEqual(stopStatus, { kind: "stopped", unread: false, runningViaSubagent: false });
    assert.equal(isAttentionStatus(stopStatus), false);

    // Host shutdown is warning "interrupted".
    const cutStatus = deriveOverviewCardStatus(sCut, unread);
    assert.deepEqual(cutStatus, { kind: "interrupted", unread: false, runningViaSubagent: false });
    assert.equal(isAttentionStatus(cutStatus), true);

    // Completed + unread stays idle with unread = true.
    assert.deepEqual(deriveOverviewCardStatus(sIdle, unread), {
      kind: "idle",
      unread: true,
      runningViaSubagent: false,
    });
  });

  it("aggregates nested descendant subagents with cycle protection and elevates running subagents", () => {
    const root = makeSession(newId("ses", 10), "Root");
    const childIdle = makeSession(newId("ses", 11), "Child Idle", {
      kind: "subagent",
      parentSessionId: root.id,
      lastTurn: { id: newId("trn", 11), status: "completed" },
    });
    const grandChildRunning = makeSession(newId("ses", 12), "Grandchild Running", {
      kind: "subagent",
      parentSessionId: childIdle.id,
      lastTurn: { id: newId("trn", 12), status: "running" },
    });
    const archivedChild = makeSession(newId("ses", 13), "Archived Child", {
      kind: "subagent",
      parentSessionId: root.id,
      archivedAt: 5000,
      lastTurn: { id: newId("trn", 13), status: "running" },
    });
    const cycAId = newId("ses", 14);
    const cycBId = newId("ses", 15);
    const cycA = makeSession(cycAId, "Cycle A", {
      kind: "subagent",
      parentSessionId: cycBId,
      lastTurn: { id: newId("trn", 14), status: "running" },
    });
    const cycB = makeSession(cycBId, "Cycle B", {
      kind: "subagent",
      parentSessionId: cycAId,
    });

    const all = [root, childIdle, grandChildRunning, archivedChild, cycA, cycB];
    assert.deepEqual(
      activeRootSessions(all).map((s) => s.id),
      [root.id],
    );

    const stats = collectSubagentStats(all);
    assert.deepEqual(stats.get(root.id), { total: 2, running: 1 });
    assert.equal(stats.size, 1);

    // Idle root with a running grandchild subagent reports runningViaSubagent = true.
    assert.deepEqual(deriveOverviewCardStatus(root, new Set(), stats.get(root.id)), {
      kind: "running",
      unread: false,
      runningViaSubagent: true,
    });
  });

  it("filters by status, project, removedProject, tag, multi-term search, and sorts without mutating input", () => {
    const prjA = makeProject(newId("prj", 1), "Sokami");
    const prjB = makeProject(newId("prj", 2), "Docs");
    const mdlFast = newId("mdl", 2);

    const sIdleNew = makeSession(newId("ses", 21), "Refactor sidebar", {
      projectId: prjA.id,
      createdAt: 3000,
      lastActivityAt: 5000,
      tags: ["ui", "sidebar"],
      modelId: mdlFast,
    });
    const sPinned = makeSession(newId("ses", 22), "Pinned design", {
      projectId: prjB.id,
      pinned: true,
      createdAt: 1000,
      lastActivityAt: 2000,
      tags: ["ui"],
      worktree: {
        id: newId("wkt", 1),
        path: "D:\\wt\\feat-grid",
        branch: "feat/overview-grid",
        baseBranch: "main",
      },
    });
    const sRemovedFailed = makeSession(newId("ses", 23), "Old repo crash", {
      projectId: null,
      removedProject: { id: newId("prj", 9), name: "LegacyApp", path: "D:\\Old\\LegacyApp" },
      createdAt: 4000,
      lastActivityAt: 3000,
      lastTurn: { id: newId("trn", 23), status: "failed" },
    });
    const sRunning = makeSession(newId("ses", 24), "Long agent run", {
      projectId: null,
      createdAt: 2000,
      lastActivityAt: 1000,
      lastTurn: { id: newId("trn", 24), status: "running" },
    });

    const input = [sIdleNew, sPinned, sRemovedFailed, sRunning];
    const snapshotOrder = input.map((s) => s.id);
    const unread = new Set<SessionId>();
    const statuses = new Map<SessionId, OverviewCardStatus>(
      input.map((s) => [s.id, deriveOverviewCardStatus(s, unread)]),
    );
    const projectNames = new Map<ProjectId, string>([
      [prjA.id, prjA.name],
      [prjB.id, prjB.name],
    ]);
    const modelNames = new Map<ModelId, string>([[mdlFast, "GPT-5.4"]]);

    // Smart sort: running > attention (failed) > pinned > recent idle.
    const smart = filterAndSortOverviewSessions(input, {
      filter: "all",
      projectFilter: "all",
      activeTag: null,
      query: "",
      sort: "smart",
      statuses,
      projectNames,
      modelNames,
      untitledLabel: "新会话",
    });
    assert.deepEqual(
      smart.map((s) => s.id),
      [sRunning.id, sRemovedFailed.id, sPinned.id, sIdleNew.id],
    );
    // Input array was not mutated.
    assert.deepEqual(
      input.map((s) => s.id),
      snapshotOrder,
    );

    // Recent sort & created sort.
    assert.deepEqual(
      filterAndSortOverviewSessions(input, {
        filter: "all",
        projectFilter: "all",
        activeTag: null,
        query: "",
        sort: "recent",
        statuses,
        projectNames,
        modelNames,
        untitledLabel: "新会话",
      }).map((s) => s.id),
      [sIdleNew.id, sRemovedFailed.id, sPinned.id, sRunning.id],
    );
    assert.deepEqual(
      filterAndSortOverviewSessions(input, {
        filter: "all",
        projectFilter: "all",
        activeTag: null,
        query: "",
        sort: "created",
        statuses,
        projectNames,
        modelNames,
        untitledLabel: "新会话",
      }).map((s) => s.id),
      [sRemovedFailed.id, sIdleNew.id, sRunning.id, sPinned.id],
    );

    // Filter by removed project, standalone none, specific project, tag, and multi-term search (model + project / branch).
    assert.deepEqual(
      filterAndSortOverviewSessions(input, {
        filter: "all",
        projectFilter: "removed",
        activeTag: null,
        query: "legacyapp",
        sort: "smart",
        statuses,
        projectNames,
        modelNames,
        untitledLabel: "新会话",
      }).map((s) => s.id),
      [sRemovedFailed.id],
    );
    assert.deepEqual(
      filterAndSortOverviewSessions(input, {
        filter: "all",
        projectFilter: "none",
        activeTag: null,
        query: "",
        sort: "smart",
        statuses,
        projectNames,
        modelNames,
        untitledLabel: "新会话",
      }).map((s) => s.id),
      [sRunning.id],
    );
    assert.deepEqual(
      filterAndSortOverviewSessions(input, {
        filter: "all",
        projectFilter: "all",
        activeTag: "ui",
        query: "overview-grid",
        sort: "smart",
        statuses,
        projectNames,
        modelNames,
        untitledLabel: "新会话",
      }).map((s) => s.id),
      [sPinned.id],
    );
    assert.deepEqual(
      filterAndSortOverviewSessions(input, {
        filter: "all",
        projectFilter: `project:${prjA.id}`,
        activeTag: null,
        query: "gpt-5.4 sokami",
        sort: "smart",
        statuses,
        projectNames,
        modelNames,
        untitledLabel: "新会话",
      }).map((s) => s.id),
      [sIdleNew.id],
    );

    // Grouping follows sidebar project order -> removed -> none.
    const groups = groupOverviewByProject(smart, [prjA, prjB]);
    assert.deepEqual(
      groups.map((g) => g.key),
      [`project:${prjA.id}`, `project:${prjB.id}`, "removed", "none"],
    );

    // New-session project inheritance from filter.
    assert.equal(projectIdFromFilter(`project:${prjA.id}`, [prjA, prjB]), prjA.id);
    assert.equal(projectIdFromFilter("none", [prjA, prjB]), null);
    assert.equal(projectIdFromFilter("all", [prjA, prjB]), undefined);
    assert.equal(projectIdFromFilter("removed", [prjA, prjB]), undefined);
  });

  it("detects pane placement, resolves model display names, and formats compact relative ages", () => {
    const sesA = newId("ses", 31);
    const sesB = newId("ses", 32);
    const sesC = newId("ses", 33);
    const panes: PanesState = {
      primary: { target: { kind: "session", sessionId: sesA }, view: null },
      secondary: { target: { kind: "session", sessionId: sesB }, view: null },
      activePane: "primary",
      aside: null,
    };
    assert.equal(panePlacementOf(sesA, panes), "primary");
    assert.equal(panePlacementOf(sesB, panes), "secondary");
    assert.equal(panePlacementOf(sesC, panes), null);

    const mdlA = newId("mdl", 31);
    const mdlB = newId("mdl", 32);
    const providers = [
      {
        models: [
          {
            id: mdlA,
            modelId: "gpt-5.4",
            name: "GPT-5.4",
          },
        ],
      },
    ];
    assert.equal(resolveOverviewModelName(mdlA, providers), "GPT-5.4");
    assert.equal(resolveOverviewModelName(mdlB, providers), "");

    const now = 20_000_000_000;
    assert.deepEqual(compactOverviewAge(now + 1000, now), { unit: "now" });
    assert.deepEqual(compactOverviewAge(now - 5 * 60_000, now), { unit: "m", value: 5 });
    assert.deepEqual(compactOverviewAge(now - 3 * 3_600_000, now), { unit: "h", value: 3 });
    assert.deepEqual(compactOverviewAge(now - 4 * 86_400_000, now), { unit: "d", value: 4 });
  });
});
