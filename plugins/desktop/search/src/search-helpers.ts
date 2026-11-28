// Pure helpers for `@sokami/desktop-search`: sentinel parsing, query params, hit enrichment, grouping, and keyboard nav.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { Project } from "@sokami/host-projects/protocol";
import type { SearchDocKind, SearchHit } from "@sokami/host-search/protocol";
import type { SessionSummary } from "@sokami/host-sessions/protocol";

export const HIGHLIGHT_OPEN = "\uFDD0";
export const HIGHLIGHT_CLOSE = "\uFDD1";

export type SearchKindFilter = "all" | SearchDocKind;
export type SearchProjectFilter = "all" | "none" | `project:${ProjectId}`;

export interface HighlightSegment {
  readonly offset: number;
  readonly text: string;
  readonly highlighted: boolean;
}

/** Parses `\uFDD0`/`\uFDD1` highlight sentinel spans into plain & highlighted text segments safely. */
export function parseHighlightedSegments(text: string): HighlightSegment[] {
  const segments: HighlightSegment[] = [];
  let cursor = 0;
  while (cursor < text.length) {
    const start = text.indexOf(HIGHLIGHT_OPEN, cursor);
    if (start === -1) {
      const tail = text.slice(cursor);
      if (tail !== "") segments.push({ offset: cursor, text: tail, highlighted: false });
      break;
    }
    if (start > cursor) {
      segments.push({ offset: cursor, text: text.slice(cursor, start), highlighted: false });
    }
    const end = text.indexOf(HIGHLIGHT_CLOSE, start + 1);
    if (end === -1) {
      const tail = text.slice(start + 1);
      if (tail !== "") segments.push({ offset: start + 1, text: tail, highlighted: false });
      break;
    }
    const matched = text.slice(start + 1, end);
    if (matched !== "") {
      segments.push({ offset: start + 1, text: matched, highlighted: true });
    }
    cursor = end + 1;
  }
  return segments;
}

/** Strips highlight sentinels before copying a search excerpt to the clipboard. */
export function stripHighlightSentinels(text: string): string {
  return text.replaceAll(HIGHLIGHT_OPEN, "").replaceAll(HIGHLIGHT_CLOSE, "");
}

export interface ResolveQueryParamsInput {
  readonly query: string;
  readonly projectFilter: SearchProjectFilter;
  readonly sessionId?: SessionId | null;
  readonly kindFilter: SearchKindFilter;
  readonly includeArchived?: boolean;
  readonly includeSubagents?: boolean;
  readonly limit: number;
}

/** Builds clean `search/query` RPC parameters from UI filter state (`kindFilter: "all"` searches conversation: title + user + assistant, excluding noisy tool outputs). */
export function resolveSearchQueryParams(input: ResolveQueryParamsInput): {
  query: string;
  projectId?: ProjectId | null;
  sessionId?: SessionId;
  includeToolOutputs?: boolean;
  includeArchived?: boolean;
  includeSubagents?: boolean;
  kinds?: SearchDocKind[];
  limit: number;
} {
  const sessionId = input.sessionId ?? undefined;
  let projectId: ProjectId | null | undefined;
  if (sessionId === undefined) {
    if (input.projectFilter === "none") {
      projectId = null;
    } else if (input.projectFilter.startsWith("project:")) {
      projectId = input.projectFilter.slice("project:".length) as ProjectId;
    }
  }

  const kinds: SearchDocKind[] | undefined = input.kindFilter === "all" ? undefined : [input.kindFilter];
  const includeToolOutputs = input.kindFilter === "tool_output";
  const includeArchived = sessionId !== undefined ? true : (input.includeArchived ?? false);
  const includeSubagents = input.includeSubagents ?? false;

  return {
    query: input.query.trim(),
    ...(projectId !== undefined ? { projectId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    includeToolOutputs,
    includeArchived,
    includeSubagents,
    ...(kinds !== undefined ? { kinds } : {}),
    limit: input.limit,
  };
}

/** Filters root sessions eligible for the Session Scope Picker strictly within the active project & archive filters. */
export function filterSelectableSessions(
  sessions: readonly SessionSummary[],
  options: {
    readonly projectFilter: SearchProjectFilter;
    readonly includeArchived: boolean;
  },
): SessionSummary[] {
  const { projectFilter, includeArchived } = options;
  return sessions
    .filter((session) => {
      if (session.kind === "subagent") return false;
      if (!includeArchived && session.archivedAt !== undefined) return false;
      if (projectFilter === "all") return true;
      if (projectFilter === "none") return session.projectId === null;
      const targetId = projectFilter.slice("project:".length);
      return session.projectId === targetId;
    })
    .sort((a, b) => {
      const pinDiff = Number(b.pinned === true) - Number(a.pinned === true);
      if (pinDiff !== 0) return pinDiff;
      return b.lastActivityAt - a.lastActivityAt || (a.id < b.id ? 1 : a.id > b.id ? -1 : 0);
    });
}

export interface EnrichedSearchHit extends SearchHit {
  /** Owning root session ID (for subagent hits, points to the top-level user conversation). */
  readonly groupSessionId: SessionId;
  /** Human-readable owning session title (for subagent hits, uses the parent session title instead of raw task prompt). */
  readonly groupSessionTitle: string;
  readonly projectLabel: string | null;
  readonly projectRemoved: boolean;
  readonly archived: boolean;
  readonly isSubagent: boolean;
  readonly agentRole?: string;
  readonly worktreeBranch?: string;
}

function resolveRootSession(
  summary: SessionSummary | undefined,
  sessionsById: ReadonlyMap<SessionId, SessionSummary>,
): SessionSummary | undefined {
  if (summary === undefined || summary.kind !== "subagent" || summary.parentSessionId === undefined) {
    return summary;
  }
  const visited = new Set<SessionId>([summary.id]);
  let current: SessionSummary | undefined = summary;
  for (let depth = 0; depth < 16; depth += 1) {
    if (current?.parentSessionId === undefined) break;
    if (visited.has(current.parentSessionId)) break;
    visited.add(current.parentSessionId);
    const parent = sessionsById.get(current.parentSessionId);
    if (parent === undefined) break;
    current = parent;
    if (parent.kind !== "subagent") break;
  }
  return current;
}

/** Enriches raw search hits with live session/parent/project metadata and applies client-side archive visibility. */
export function filterAndEnrichHits(
  hits: readonly SearchHit[],
  sessionsById: ReadonlyMap<SessionId, SessionSummary>,
  projectsById: ReadonlyMap<ProjectId, Project>,
  options: { readonly includeArchived: boolean },
): EnrichedSearchHit[] {
  const result: EnrichedSearchHit[] = [];
  for (const hit of hits) {
    const summary = sessionsById.get(hit.sessionId);
    const rootSummary = resolveRootSession(summary, sessionsById);
    const archived = summary?.archivedAt !== undefined || rootSummary?.archivedAt !== undefined;
    if (archived && !options.includeArchived) continue;

    const ownerSummary = rootSummary ?? summary;
    const effectiveProjectId = ownerSummary !== undefined ? ownerSummary.projectId : hit.projectId;
    let projectLabel: string | null = null;
    let projectRemoved = false;
    if (effectiveProjectId !== null) {
      projectLabel = projectsById.get(effectiveProjectId)?.name ?? null;
    } else if (ownerSummary?.removedProject !== null && ownerSummary?.removedProject !== undefined) {
      projectLabel = ownerSummary.removedProject.name || ownerSummary.removedProject.path;
      projectRemoved = true;
    }

    const groupSessionId = rootSummary?.id ?? hit.sessionId;
    const groupSessionTitle = rootSummary?.title || summary?.title || hit.sessionTitle;

    result.push({
      ...hit,
      sessionTitle: summary?.title || hit.sessionTitle,
      groupSessionId,
      groupSessionTitle,
      projectLabel,
      projectRemoved,
      archived,
      isSubagent: summary?.kind === "subagent",
      ...(summary?.agentRole !== undefined ? { agentRole: summary.agentRole } : {}),
      ...(summary?.worktree !== undefined ? { worktreeBranch: summary.worktree.branch } : {}),
    });
  }
  return result;
}

export interface GroupedSearchHits {
  readonly sessionId: SessionId;
  readonly sessionTitle: string;
  readonly projectLabel: string | null;
  readonly projectRemoved: boolean;
  readonly archived: boolean;
  readonly hits: readonly EnrichedSearchHit[];
}

/** Groups enriched hits by owning root session preserving the first-seen top-relevance session order. */
export function groupHitsBySession(hits: readonly EnrichedSearchHit[]): GroupedSearchHits[] {
  const groups: GroupedSearchHits[] = [];
  const bySession = new Map<SessionId, EnrichedSearchHit[]>();
  for (const hit of hits) {
    const bucket = bySession.get(hit.groupSessionId);
    if (bucket !== undefined) {
      bucket.push(hit);
    } else {
      const list = [hit];
      bySession.set(hit.groupSessionId, list);
      groups.push({
        sessionId: hit.groupSessionId,
        sessionTitle: hit.groupSessionTitle,
        projectLabel: hit.projectLabel,
        projectRemoved: hit.projectRemoved,
        archived: hit.archived,
        hits: list,
      });
    }
  }
  return groups;
}

/** Pushes a query onto the LRU recent-search list (case-insensitive dedupe, capped to `max`). */
export function pushRecentQuery(history: readonly string[], query: string, max = 6): string[] {
  const trimmed = query.trim();
  if (trimmed === "") return [...history];
  const lower = trimmed.toLowerCase();
  const deduped = history.filter((item) => item.toLowerCase() !== lower);
  return [trimmed, ...deduped].slice(0, max);
}

/** Removes one entry from the recent-search list. */
export function removeRecentQuery(history: readonly string[], query: string): string[] {
  return history.filter((item) => item !== query);
}

/** Computes the next highlighted list index for keyboard navigation. */
export function nextNavIndex(current: number, length: number, key: "ArrowDown" | "ArrowUp" | "Home" | "End"): number {
  if (length <= 0) return 0;
  switch (key) {
    case "ArrowDown":
      return (current + 1) % length;
    case "ArrowUp":
      return (current - 1 + length) % length;
    case "Home":
      return 0;
    case "End":
      return length - 1;
  }
}

export type CompactAge = { readonly unit: "now" } | { readonly unit: "m" | "h" | "d"; readonly value: number };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Compact relative age (`now`, `m`, `h`, `d`). Future timestamps clamp to `now`. */
export function compactSearchAge(timestamp: number, now: number): CompactAge {
  const diff = Math.max(0, now - timestamp);
  if (diff < MINUTE_MS) return { unit: "now" };
  if (diff < HOUR_MS) return { unit: "m", value: Math.floor(diff / MINUTE_MS) };
  if (diff < DAY_MS) return { unit: "h", value: Math.floor(diff / HOUR_MS) };
  return { unit: "d", value: Math.floor(diff / DAY_MS) };
}
