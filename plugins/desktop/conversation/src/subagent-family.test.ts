import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId, type SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import {
  cleanPreviewText,
  collectDescendantSubagents,
  resolveRootSessionId,
  resolveSelectedSubagentId,
  resolveSubagentPreview,
  stripLeadingRolePrefix,
} from "./subagent-family.ts";

function makeSummary(id: SessionId, overrides: Partial<SessionSummary> = {}): SessionSummary {
  return {
    id,
    projectId: null,
    removedProject: null,
    title: "Session",
    modelId: newId("mdl", 1),
    protocol: null,
    reasoning: "medium",
    createdAt: 1000,
    lastActivityAt: 1000,
    lastTurn: null,
    ...overrides,
  };
}

describe("subagent-family helpers", () => {
  it("resolves root ancestors across multi-level delegation chains and protects against cycles", () => {
    const root = newId("ses", 1);
    const child = newId("ses", 2);
    const grand = newId("ses", 3);
    const cycA = newId("ses", 4);
    const cycB = newId("ses", 5);

    const sessions = [
      makeSummary(root, { title: "Main" }),
      makeSummary(child, { kind: "subagent", parentSessionId: root, agentRole: "coder" }),
      makeSummary(grand, { kind: "subagent", parentSessionId: child, agentRole: "tester" }),
      makeSummary(cycA, { kind: "subagent", parentSessionId: cycB }),
      makeSummary(cycB, { kind: "subagent", parentSessionId: cycA }),
    ];

    assert.equal(resolveRootSessionId(null, sessions), null);
    assert.equal(resolveRootSessionId(root, sessions), root);
    assert.equal(resolveRootSessionId(child, sessions), root);
    assert.equal(resolveRootSessionId(grand, sessions), root);
    // Cycle terminates cleanly without hanging.
    assert.ok(resolveRootSessionId(cycA, sessions) !== null);
  });

  it("collects and sorts descendants merging sessions and subagents/list, and rejects foreign selections", () => {
    const rootA = newId("ses", 10);
    const rootB = newId("ses", 11);
    const childDone = newId("ses", 12);
    const childRunning = newId("ses", 13);
    const grandApproval = newId("ses", 14);
    const childOfB = newId("ses", 15);

    const sessions: SessionSummary[] = [
      makeSummary(rootA, { title: "Root A" }),
      makeSummary(rootB, { title: "Root B" }),
      makeSummary(childDone, {
        kind: "subagent",
        parentSessionId: rootA,
        agentRole: "coder",
        title: "[coder] Done task",
        lastActivityAt: 5000,
        lastTurn: { id: newId("trn", 1), status: "completed" },
      }),
      makeSummary(childRunning, {
        kind: "subagent",
        parentSessionId: rootA,
        agentRole: "tester",
        title: "[tester] Running tests",
        lastActivityAt: 4000,
        lastTurn: { id: newId("trn", 2), status: "running" },
      }),
      makeSummary(grandApproval, {
        kind: "subagent",
        parentSessionId: childRunning,
        agentRole: "reviewer",
        title: "[reviewer] Review diff",
        lastActivityAt: 3000,
        lastTurn: { id: newId("trn", 3), status: "running" },
      }),
      makeSummary(childOfB, {
        kind: "subagent",
        parentSessionId: rootB,
        agentRole: "helper",
        title: "[helper] Foreign",
      }),
    ];

    const info: SubagentInfo[] = [
      {
        sessionId: grandApproval,
        parentSessionId: childRunning,
        role: "reviewer",
        title: "[reviewer] Review diff",
        modelId: newId("mdl", 1),
        modelName: "GPT-5.1",
        reasoning: "high",
        delegationDepth: 2,
        status: "awaiting_approval",
        pendingApprovalCount: 1,
        startedAt: 3000,
        lastActivityAt: 3000,
      },
      {
        sessionId: childRunning,
        parentSessionId: rootA,
        role: "tester",
        title: "[tester] Running tests",
        modelId: newId("mdl", 1),
        modelName: "GPT-5.1",
        reasoning: "medium",
        delegationDepth: 1,
        status: "running",
        pendingApprovalCount: 0,
        startedAt: 4000,
        lastActivityAt: 4000,
        worktree: {
          id: newId("wkt", 1),
          path: "/repo/.worktree",
          branch: "sokami/tester-1",
          baseBranch: "main",
        },
      },
    ];

    const listA = collectDescendantSubagents(rootA, sessions, info);
    // Sorted: awaiting_approval first, then running, then completed; foreign child excluded.
    assert.deepEqual(
      listA.map((x) => x.sessionId),
      [grandApproval, childRunning, childDone],
    );
    assert.equal(listA[0]?.parentRole, "tester");
    assert.equal(listA[1]?.branch, "sokami/tester-1");
    assert.equal(listA[2]?.status, "completed");

    // Selected validation rejects subagents belonging to a different root session!
    assert.equal(resolveSelectedSubagentId(childRunning, listA), childRunning);
    assert.equal(resolveSelectedSubagentId(childOfB, listA), null);
    assert.equal(resolveSelectedSubagentId("", listA), null);
    assert.equal(resolveSelectedSubagentId(undefined, listA), null);
  });

  it("cleans redundant [role] prefixes and prefers cleaned reply previews over raw task titles", () => {
    assert.equal(stripLeadingRolePrefix("[coder] Add --json flag", "coder"), "Add --json flag");
    assert.equal(stripLeadingRolePrefix("[CODER] coder", "coder"), "");
    assert.equal(
      cleanPreviewText("## Summary\n- Updated `src/cli.ts` with **--json** output and [tests](https://example.com)."),
      "Summary Updated src/cli.ts with --json output and tests.",
    );
    assert.equal(
      resolveSubagentPreview({
        role: "coder",
        title: "[coder] You are working in the Node.js project",
        lastReplyPreview: "**Done**: Added `--json` flag, 18/18 tests green.",
      }),
      "Done: Added --json flag, 18/18 tests green.",
    );
    assert.equal(
      resolveSubagentPreview({
        role: "tester",
        title: "[tester] Write CLI integration tests",
      }),
      "Write CLI integration tests",
    );
  });
});
