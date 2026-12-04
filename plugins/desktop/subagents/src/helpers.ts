// Pure helpers for `@sokami/desktop-subagents` (kept free of React/JSX so Node unit tests import them directly).

import type { SessionId } from "@sokami/contracts";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";

export interface WaitingSubagentApproval {
  readonly child: SubagentInfo;
  readonly rolePath: string;
}

/** Collects all descendant subagents (BFS, cycle-safe) blocked on `awaiting_approval` so depth >= 2 bubbles up. */
export function collectDescendantWaitingApprovals(
  rootSessionId: SessionId,
  allSubagents: readonly SubagentInfo[],
): WaitingSubagentApproval[] {
  const byParent = new Map<SessionId, SubagentInfo[]>();
  for (const item of allSubagents) {
    let list = byParent.get(item.parentSessionId);
    if (list === undefined) {
      list = [];
      byParent.set(item.parentSessionId, list);
    }
    list.push(item);
  }
  const visited = new Set<SessionId>([rootSessionId]);
  const queue: Array<{ sessionId: SessionId; trail: string[] }> = [{ sessionId: rootSessionId, trail: [] }];
  const waiting: WaitingSubagentApproval[] = [];
  while (queue.length > 0) {
    const current = queue.shift();
    if (current === undefined) break;
    const children = byParent.get(current.sessionId);
    if (children === undefined) continue;
    for (const child of children) {
      if (visited.has(child.sessionId)) continue;
      visited.add(child.sessionId);
      const nextTrail = [...current.trail, child.role];
      if (child.status === "awaiting_approval") {
        waiting.push({ child, rolePath: nextTrail.join(" › ") });
      }
      queue.push({ sessionId: child.sessionId, trail: nextTrail });
    }
  }
  return waiting;
}
