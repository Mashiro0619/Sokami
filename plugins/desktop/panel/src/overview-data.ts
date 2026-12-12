// Pure data shapes and aggregation helpers for the floating session Overview Card.

import type { ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { TurnChanges } from "@sokami/host-changes/protocol";
import type { ProjectDiagnosticsSnapshot } from "@sokami/host-diagnostics/protocol";
import type { GitStatusResult } from "@sokami/host-git/protocol";
import type { McpServerState } from "@sokami/host-mcp/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import type { SkillSummary } from "@sokami/host-skills/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";
import { resolveRootSessionId } from "@sokami/ui-desktop/lib/format";

export { resolveRootSessionId };

export interface LatestChangeTarget {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
}

export interface OverviewGitSummary {
  readonly isRepo: boolean;
  readonly branch: string;
  readonly dirtyCount: number;
}

export interface OverviewDiagnosticsSummary {
  readonly errorCount: number;
  readonly warningCount: number;
}

export interface OverviewSkillsSummary {
  readonly total: number;
  readonly enabled: number;
}

export interface OverviewMcpSummary {
  readonly totalServers: number;
  readonly connectedServers: number;
  readonly enabledTools: number;
}

export interface OverviewSnapshot {
  readonly loading: boolean;
  readonly sessionId: SessionId | null;
  readonly projectId: ProjectId | null;
  readonly git: OverviewGitSummary | null;
  readonly diagnostics: OverviewDiagnosticsSummary | null;
  readonly subagents: readonly SubagentInfo[];
  readonly skills: OverviewSkillsSummary | null;
  readonly mcp: OverviewMcpSummary | null;
}

export const EMPTY_OVERVIEW: OverviewSnapshot = {
  loading: false,
  sessionId: null,
  projectId: null,
  git: null,
  diagnostics: null,
  subagents: [],
  skills: null,
  mcp: null,
};

/** Give limited preview space to work that needs attention, preserving Host order within each state. */
export function summarizeSubagents<T extends Pick<SubagentInfo, "status">>(subagents: readonly T[]) {
  const limit = 4;
  const waiting: T[] = [];
  const running: T[] = [];
  const done: T[] = [];
  for (const agent of subagents) {
    if (agent.status === "awaiting_approval") waiting.push(agent);
    else if (agent.status === "running") running.push(agent);
    else if (done.length < limit) done.push(agent);
  }
  const visible = [...waiting.slice(0, limit), ...running.slice(0, limit), ...done].slice(0, limit);
  return {
    waiting: waiting.length,
    running: running.length,
    visible,
    hidden: subagents.length - visible.length,
  };
}

/** Collects all descendant subagent session IDs belonging to `rootSessionId` (breadth-first, cycle-safe). */
export function collectDescendantSessionIds(
  rootSessionId: SessionId,
  sessions: readonly Pick<SessionSummary, "id" | "parentSessionId">[],
): SessionId[] {
  const childrenByParent = new Map<SessionId, SessionId[]>();
  for (const s of sessions) {
    if (s.parentSessionId === undefined) continue;
    const list = childrenByParent.get(s.parentSessionId);
    if (list !== undefined) list.push(s.id);
    else childrenByParent.set(s.parentSessionId, [s.id]);
  }
  const visited = new Set<SessionId>([rootSessionId]);
  const descendants: SessionId[] = [];
  const queue: SessionId[] = [rootSessionId];
  while (queue.length > 0) {
    const cur = queue.shift();
    if (cur === undefined) break;
    for (const childId of childrenByParent.get(cur) ?? []) {
      if (visited.has(childId)) continue;
      visited.add(childId);
      descendants.push(childId);
      queue.push(childId);
    }
  }
  return descendants;
}

/**
 * Finds the most recent turn with recorded file changes across a root session and its subagents.
 * Prefers the newest turn that still has at least one `state === "applied"` file, falling back to the
 * newest turn with any recorded file when every turn has been reverted.
 */
export function findLatestFamilyChangeTarget(
  entries: readonly { readonly turns: readonly TurnChanges[] }[],
): LatestChangeTarget | null {
  const turnsWithFiles: Array<{ readonly turn: TurnChanges; readonly seq: number }> = [];
  let seq = 0;
  for (const entry of entries) {
    for (const turn of entry.turns) {
      if (turn.files.length === 0) continue;
      turnsWithFiles.push({ turn, seq: seq++ });
    }
  }
  if (turnsWithFiles.length === 0) return null;
  turnsWithFiles.sort((a, b) => {
    const cmp = b.turn.turnId.localeCompare(a.turn.turnId);
    return cmp !== 0 ? cmp : b.seq - a.seq;
  });
  const latestApplied = turnsWithFiles.find(({ turn }) => turn.files.some((file) => file.state === "applied"));
  const chosen = (latestApplied ?? turnsWithFiles[0])?.turn;
  return chosen === undefined ? null : { sessionId: chosen.sessionId, turnId: chosen.turnId };
}

/** Summarizes a `git/status` payload into branch name and unique dirty file count. */
export function summarizeGitStatus(status: GitStatusResult | null): OverviewGitSummary | null {
  if (status === null || !status.isRepo) return null;
  const dirtyPaths = new Set<string>();
  for (const entry of status.staged) dirtyPaths.add(entry.path);
  for (const entry of status.unstaged) dirtyPaths.add(entry.path);
  for (const entry of status.untracked) dirtyPaths.add(entry.path);
  for (const entry of status.conflicted) dirtyPaths.add(entry.path);
  return {
    isRepo: true,
    branch: status.branch,
    dirtyCount: dirtyPaths.size,
  };
}

/** Summarizes diagnostics errors and warnings for the active project. */
export function summarizeDiagnostics(snapshot: ProjectDiagnosticsSnapshot | null): OverviewDiagnosticsSummary | null {
  if (
    snapshot === null ||
    !snapshot.updatedAt ||
    snapshot.running ||
    snapshot.stale ||
    snapshot.runnerErrors?.length ||
    !snapshot.runnersUsed.length ||
    snapshot.coverage?.skipped
  )
    return null;
  return {
    errorCount: snapshot.errorCount,
    warningCount: snapshot.warningCount,
  };
}

/** Counts visible non-shadowed skills and how many are enabled. */
export function summarizeSkills(skills: readonly SkillSummary[] | null): OverviewSkillsSummary | null {
  if (skills === null) return null;
  const active = skills.filter((skill) => skill.shadowedBy === undefined);
  return {
    total: active.length,
    enabled: active.filter((skill) => skill.enabled && skill.trusted !== false).length,
  };
}

/** Summarizes MCP servers (connected vs total) and total enabled tools. */
export function summarizeMcp(
  result: { readonly servers: readonly McpServerState[]; readonly totalEnabledTools: number } | null,
): OverviewMcpSummary | null {
  if (result === null) return null;
  return {
    totalServers: result.servers.length,
    connectedServers: result.servers.filter((server) => server.status === "connected").length,
    enabledTools: result.totalEnabledTools,
  };
}
