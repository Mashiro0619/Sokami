// Pure helpers for the Multi-Session Overview: subagent aggregation, status derivation, filtering, sorting, and grouping.

import type { ModelId, ProjectId, SessionId } from "@sokami/contracts";
import type { PanesState } from "@sokami/desktop-sessions";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";

export type OverviewFilter = "all" | "running" | "attention" | "pinned" | "unread";
export type OverviewSort = "smart" | "recent" | "created";
export type OverviewProjectFilter = "all" | "none" | "removed" | `project:${ProjectId}`;
export type OverviewStatusKind = "running" | "failed" | "interrupted" | "stopped" | "idle";
export type PanePlacement = "primary" | "secondary" | null;

export interface SubagentStats {
  readonly total: number;
  readonly running: number;
}

export interface OverviewCardStatus {
  readonly kind: OverviewStatusKind;
  readonly unread: boolean;
  /** True when the root session itself is not running, but at least one descendant subagent is running. */
  readonly runningViaSubagent: boolean;
}

export type CompactAge = { readonly unit: "now" } | { readonly unit: "m" | "h" | "d"; readonly value: number };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Computes a compact relative age matching the sidebar (`now`, `m`, `h`, `d`). Future timestamps clamp to `now`. */
export function compactOverviewAge(timestamp: number, now: number): CompactAge {
  const diff = Math.max(0, now - timestamp);
  if (diff < MINUTE_MS) return { unit: "now" };
  if (diff < HOUR_MS) return { unit: "m", value: Math.floor(diff / MINUTE_MS) };
  if (diff < DAY_MS) return { unit: "h", value: Math.floor(diff / HOUR_MS) };
  return { unit: "d", value: Math.floor(diff / DAY_MS) };
}

/** The start page shows one direct return per task state, independent of sidebar pin order. */
export function startPageTasks(sessions: readonly SessionSummary[], projectId: ProjectId | null) {
  let failed: SessionSummary | null = null;
  let running: SessionSummary | null = null;
  let recent: SessionSummary | null = null;
  for (const session of sessions) {
    if (session.archivedAt !== undefined || (projectId !== null && session.projectId !== projectId)) continue;
    const turn = session.lastTurn;
    if (turn?.status === "running") {
      if (!running || running.lastActivityAt < session.lastActivityAt) running = session;
    } else if (turn?.status === "failed" || (turn?.status === "interrupted" && turn.interruptReason !== "user")) {
      if (!failed || failed.lastActivityAt < session.lastActivityAt) failed = session;
    } else if (session.kind !== "subagent" && (!recent || recent.lastActivityAt < session.lastActivityAt))
      recent = session;
  }
  return { failed, running, recent };
}

/** Returns active (non-archived) root sessions eligible for Multi-Session Overview cards. */
export function activeRootSessions(sessions: readonly SessionSummary[]): SessionSummary[] {
  return sessions.filter((session) => session.archivedAt === undefined && session.kind !== "subagent");
}

/**
 * Aggregates descendant subagent counts (`total`, `running`) per active root session,
 * walking `parentSessionId` links with cycle protection.
 */
export function collectSubagentStats(sessions: readonly SessionSummary[]): Map<SessionId, SubagentStats> {
  const byId = new Map<SessionId, SessionSummary>();
  for (const session of sessions) byId.set(session.id, session);

  const counts = new Map<SessionId, { total: number; running: number }>();
  for (const session of sessions) {
    if (session.archivedAt !== undefined || session.kind !== "subagent" || session.parentSessionId === undefined) {
      continue;
    }
    const visited = new Set<SessionId>([session.id]);
    let cursor: SessionSummary | undefined = session;
    while (cursor?.parentSessionId !== undefined && !visited.has(cursor.parentSessionId)) {
      const parent = byId.get(cursor.parentSessionId);
      if (parent === undefined) break;
      visited.add(parent.id);
      cursor = parent;
    }
    if (cursor === undefined || cursor.kind === "subagent" || cursor.archivedAt !== undefined) continue;
    const entry = counts.get(cursor.id) ?? { total: 0, running: 0 };
    entry.total += 1;
    if (session.lastTurn?.status === "running") entry.running += 1;
    counts.set(cursor.id, entry);
  }
  return counts;
}

/**
 * Derives a card's primary status and independent unread indicator.
 * Distinguishes user-initiated stop (`stopped`) from unexpected host shutdown/restart (`interrupted`),
 * and elevates active child subagents so a root session never falsely reads as idle.
 */
export function deriveOverviewCardStatus(
  session: SessionSummary,
  unreadIds: ReadonlySet<SessionId>,
  subagentStats?: SubagentStats,
): OverviewCardStatus {
  const unread = unreadIds.has(session.id);
  const turn = session.lastTurn;
  if (turn?.status === "running") {
    return { kind: "running", unread, runningViaSubagent: false };
  }
  if ((subagentStats?.running ?? 0) > 0) {
    return { kind: "running", unread, runningViaSubagent: true };
  }
  if (turn?.status === "failed") {
    return { kind: "failed", unread, runningViaSubagent: false };
  }
  if (turn?.status === "interrupted") {
    return {
      kind: turn.interruptReason === "user" ? "stopped" : "interrupted",
      unread,
      runningViaSubagent: false,
    };
  }
  return { kind: "idle", unread, runningViaSubagent: false };
}

/** True when a session needs troubleshooting attention (failed or unexpectedly interrupted). */
export function isAttentionStatus(status: OverviewCardStatus): boolean {
  return status.kind === "failed" || status.kind === "interrupted";
}

/** Reports whether `sessionId` is currently mounted in the background primary or secondary split pane. */
export function panePlacementOf(sessionId: SessionId, panes: PanesState): PanePlacement {
  if (panes.primary.target?.kind === "session" && panes.primary.target.sessionId === sessionId) {
    return "primary";
  }
  if (panes.secondary?.target?.kind === "session" && panes.secondary.target.sessionId === sessionId) {
    return "secondary";
  }
  return null;
}

/** Resolves a human-readable model name from loaded providers; returns empty string when unknown (never raw internal IDs). */
export function resolveOverviewModelName(
  modelId: ModelId,
  providers: readonly {
    readonly models: readonly { readonly id: ModelId; readonly modelId: string; readonly name: string }[];
  }[],
): string {
  for (const provider of providers) {
    const found = provider.models.find((model) => model.id === modelId);
    if (found !== undefined) {
      return found.name || found.modelId;
    }
  }
  return "";
}

/** Extracts the project ID for "New Session" when a specific project filter is active. */
export function projectIdFromFilter(
  projectFilter: OverviewProjectFilter,
  projects: readonly Project[],
): ProjectId | null | undefined {
  if (projectFilter === "none") return null;
  if (projectFilter.startsWith("project:")) {
    const id = projectFilter.slice("project:".length) as ProjectId;
    return projects.some((project) => project.id === id) ? id : undefined;
  }
  return undefined;
}

export interface OverviewFilterOptions {
  readonly filter: OverviewFilter;
  readonly projectFilter: OverviewProjectFilter;
  readonly activeTag: string | null;
  readonly query: string;
  readonly sort: OverviewSort;
  readonly statuses: ReadonlyMap<SessionId, OverviewCardStatus>;
  readonly projectNames: ReadonlyMap<ProjectId, string>;
  readonly modelNames: ReadonlyMap<ModelId, string>;
  readonly untitledLabel: string;
}

function matchesProjectFilter(session: SessionSummary, projectFilter: OverviewProjectFilter): boolean {
  if (projectFilter === "all") return true;
  if (projectFilter === "none") return session.projectId === null && session.removedProject === null;
  if (projectFilter === "removed") return session.projectId === null && session.removedProject !== null;
  const targetId = projectFilter.slice("project:".length);
  return session.projectId === targetId;
}

function matchesStatusFilter(
  session: SessionSummary,
  filter: OverviewFilter,
  status: OverviewCardStatus | undefined,
): boolean {
  switch (filter) {
    case "all":
      return true;
    case "running":
      return status?.kind === "running";
    case "attention":
      return status !== undefined && isAttentionStatus(status);
    case "pinned":
      return session.pinned === true;
    case "unread":
      return status?.unread === true;
  }
}

/** Filters and sorts active root sessions without mutating the input array. */
export function filterAndSortOverviewSessions(
  roots: readonly SessionSummary[],
  options: OverviewFilterOptions,
): SessionSummary[] {
  const { filter, projectFilter, activeTag, query, sort, statuses, projectNames, modelNames, untitledLabel } = options;
  const normalized = query.trim().toLowerCase();
  const terms = normalized === "" ? [] : normalized.split(/\s+/);

  const filtered = roots.filter((session) => {
    const status = statuses.get(session.id);
    if (!matchesStatusFilter(session, filter, status)) return false;
    if (!matchesProjectFilter(session, projectFilter)) return false;
    if (activeTag !== null && !(session.tags ?? []).includes(activeTag)) return false;
    if (terms.length === 0) return true;

    const title = session.title === "" ? untitledLabel : session.title;
    const project =
      session.projectId !== null
        ? (projectNames.get(session.projectId) ?? "")
        : (session.removedProject?.name ?? session.removedProject?.path ?? "");
    const branch = session.worktree?.branch ?? "";
    const tags = (session.tags ?? []).join(" ");
    const model = modelNames.get(session.modelId) ?? "";
    const haystack = `${title} ${project} ${branch} ${tags} ${model}`.toLowerCase();
    return terms.every((term) => haystack.includes(term));
  });

  const tieBreak = (a: SessionSummary, b: SessionSummary): number =>
    b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);

  return filtered.sort((a, b) => {
    if (sort === "recent") return tieBreak(a, b);
    if (sort === "created") return b.createdAt - a.createdAt || tieBreak(a, b);

    // "smart": running > attention (failed/interrupted) > unread > pinned > most recent activity
    const statusA = statuses.get(a.id);
    const statusB = statuses.get(b.id);
    const runDiff = Number(statusB?.kind === "running") - Number(statusA?.kind === "running");
    if (runDiff !== 0) return runDiff;
    const attnDiff =
      Number(statusB !== undefined && isAttentionStatus(statusB)) -
      Number(statusA !== undefined && isAttentionStatus(statusA));
    if (attnDiff !== 0) return attnDiff;
    const unreadDiff = Number(statusB?.unread === true) - Number(statusA?.unread === true);
    if (unreadDiff !== 0) return unreadDiff;
    const pinDiff = Number(b.pinned === true) - Number(a.pinned === true);
    if (pinDiff !== 0) return pinDiff;
    return tieBreak(a, b);
  });
}

export type OverviewProjectGroup =
  | {
      readonly key: `project:${ProjectId}`;
      readonly kind: "project";
      readonly project: Project;
      readonly sessions: SessionSummary[];
    }
  | { readonly key: "removed"; readonly kind: "removed"; readonly sessions: SessionSummary[] }
  | { readonly key: "none"; readonly kind: "none"; readonly sessions: SessionSummary[] };

/** Groups filtered/sorted sessions by project in sidebar project order, followed by removed and standalone sessions. */
export function groupOverviewByProject(
  sessions: readonly SessionSummary[],
  projects: readonly Project[],
): OverviewProjectGroup[] {
  const byProject = new Map<ProjectId, SessionSummary[]>();
  const removed: SessionSummary[] = [];
  const none: SessionSummary[] = [];

  for (const session of sessions) {
    if (session.projectId !== null) {
      const bucket = byProject.get(session.projectId);
      if (bucket === undefined) byProject.set(session.projectId, [session]);
      else bucket.push(session);
    } else if (session.removedProject !== null) {
      removed.push(session);
    } else {
      none.push(session);
    }
  }

  const groups: OverviewProjectGroup[] = [];
  for (const project of projects) {
    const list = byProject.get(project.id);
    if (list !== undefined && list.length > 0) {
      groups.push({ key: `project:${project.id}`, kind: "project", project, sessions: list });
      byProject.delete(project.id);
    }
  }
  // Sessions referencing a project not yet present in the project mirror fall back to the standalone bucket.
  for (const orphanList of byProject.values()) {
    none.push(...orphanList);
  }
  if (removed.length > 0) {
    groups.push({ key: "removed", kind: "removed", sessions: removed });
  }
  if (none.length > 0) {
    groups.push({ key: "none", kind: "none", sessions: none });
  }
  return groups;
}
