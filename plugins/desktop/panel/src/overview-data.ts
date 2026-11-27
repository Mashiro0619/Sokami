// Pure data shapes and aggregation helpers for the floating session Overview Card.

import type { ProjectId, SessionId, TurnId } from "@sokami/contracts";
import type { ChangedFile, TurnChanges } from "@sokami/host-changes/protocol";
import type { ProjectDiagnosticsSnapshot } from "@sokami/host-diagnostics/protocol";
import type { GitStatusResult } from "@sokami/host-git/protocol";
import type { McpServerState } from "@sokami/host-mcp/protocol";
import type { SkillSummary } from "@sokami/host-skills/protocol";
import type { SubagentInfo } from "@sokami/host-subagents/protocol";

export interface OverviewChangedFile {
  readonly sessionId: SessionId;
  readonly turnId: TurnId;
  readonly path: string;
  readonly display: string;
  readonly status: ChangedFile["status"];
  readonly additions: number | null;
  readonly deletions: number | null;
}

export interface OverviewChangesSummary {
  readonly additions: number;
  readonly deletions: number;
  readonly files: readonly OverviewChangedFile[];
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
  readonly changes: OverviewChangesSummary;
  readonly git: OverviewGitSummary | null;
  readonly diagnostics: OverviewDiagnosticsSummary | null;
  readonly subagents: readonly SubagentInfo[];
  readonly skills: OverviewSkillsSummary | null;
  readonly mcp: OverviewMcpSummary | null;
}

export const EMPTY_CHANGES: OverviewChangesSummary = {
  additions: 0,
  deletions: 0,
  files: [],
};

export const EMPTY_OVERVIEW: OverviewSnapshot = {
  loading: false,
  sessionId: null,
  projectId: null,
  changes: EMPTY_CHANGES,
  git: null,
  diagnostics: null,
  subagents: [],
  skills: null,
  mcp: null,
};

/**
 * Aggregates active (`state === "applied"`) file changes across a session's turns.
 * Reverted entries in a later turn are skipped so earlier still-applied turns remain visible;
 * later applied turns override earlier entries for the same canonical path, returned newest-first.
 */
export function aggregateSessionChanges(turns: readonly TurnChanges[]): OverviewChangesSummary {
  const byPath = new Map<string, OverviewChangedFile>();
  for (const turn of turns) {
    for (const file of turn.files) {
      if (file.state === "reverted") continue;
      // Re-insert so the most recently touched file moves to the end (reversed below for newest-first).
      byPath.delete(file.path);
      byPath.set(file.path, {
        sessionId: turn.sessionId,
        turnId: turn.turnId,
        path: file.path,
        display: file.display,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
      });
    }
  }
  const files = Array.from(byPath.values()).reverse();
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions ?? 0;
    deletions += file.deletions ?? 0;
  }
  return { additions, deletions, files };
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
  if (snapshot === null) return null;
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
