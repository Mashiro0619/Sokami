import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId, type SessionId } from "@sokami/contracts";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import { collectDescendantWaitingApprovals } from "./helpers.ts";

function makeSubagent(
  sessionId: SessionId,
  parentSessionId: SessionId,
  role: string,
  status: SubagentInfo["status"],
  depth: number,
): SubagentInfo {
  return {
    sessionId,
    parentSessionId,
    role,
    title: role,
    status,
    modelId: newId("mdl", 1),
    modelName: "Mock",
    reasoning: "off",
    delegationDepth: depth,
    pendingApprovalCount: status === "awaiting_approval" ? 1 : 0,
    startedAt: 1,
    lastActivityAt: 1,
  };
}

describe("collectDescendantWaitingApprovals", () => {
  it("bubbles depth >= 2 descendant approvals with role path and handles cycles safely", () => {
    const root = newId("ses", 1);
    const child = newId("ses", 2);
    const grandchild = newId("ses", 3);
    const unrelatedRoot = newId("ses", 4);
    const unrelatedChild = newId("ses", 5);

    const list: SubagentInfo[] = [
      makeSubagent(child, root, "planner", "running", 1),
      makeSubagent(grandchild, child, "researcher", "awaiting_approval", 2),
      // Synthetic cycle back to child to verify BFS guard never loops.
      makeSubagent(child, grandchild, "loop", "awaiting_approval", 3),
      makeSubagent(unrelatedChild, unrelatedRoot, "other", "awaiting_approval", 1),
    ];

    const waiting = collectDescendantWaitingApprovals(root, list);
    assert.equal(waiting.length, 1);
    assert.equal(waiting[0]?.child.sessionId, grandchild);
    assert.equal(waiting[0]?.rolePath, "planner › researcher");
  });
});
