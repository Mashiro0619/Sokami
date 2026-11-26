// What a session list shows: which rows, the "show all" row, a row's status, and where the focus goes after a removal.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";

/** How many rows a list shows before "show all". */
export const DEFAULT_ROWS = 5;

/** The list a session is shown in: its project's, or the group of sessions without a project. */
export type ListKey = ProjectId | "none";

/** The key of the list the sessions of `projectId` are shown in. */
export function listKey(projectId: ProjectId | null): ListKey {
  return projectId ?? "none";
}

/** What the end of a session row shows; `null` is nothing. */
export type RowStatus = "running" | "failed" | "interrupted" | "unread" | null;

/** The status of a row: the first that holds, from the last turn and the unread mark. */
export function rowStatus(session: SessionSummary, unread: boolean): RowStatus {
  const turn = session.lastTurn;
  if (turn?.status === "running") return "running";
  if (turn?.status === "failed") return "failed";
  // Stopping is the user's own doing: nothing to point out.
  if (turn?.status === "interrupted" && turn.interruptReason !== "user") return "interrupted";
  return unread ? "unread" : null;
}

/** The last row of a list: "show all (N more)", "collapse", or none. */
export type ListToggle = { readonly kind: "expand"; readonly hidden: number } | { readonly kind: "collapse" } | null;

export interface VisibleRows {
  readonly rows: readonly SessionSummary[];
  readonly toggle: ListToggle;
}

/**
 * The rows of one list. Collapsed, it shows the first `DEFAULT_ROWS`, the running sessions and the `pinned`
 * ones (the current session, the one being renamed) wherever they stand.
 */
export function visibleRows(
  sessions: readonly SessionSummary[],
  expanded: boolean,
  pinned: readonly (SessionId | null)[],
): VisibleRows {
  const collapsed = sessions.filter(
    (session, index) => index < DEFAULT_ROWS || session.lastTurn?.status === "running" || pinned.includes(session.id),
  );
  if (collapsed.length === sessions.length) return { rows: sessions, toggle: null };
  if (expanded) return { rows: sessions, toggle: { kind: "collapse" } };
  return { rows: collapsed, toggle: { kind: "expand", hidden: sessions.length - collapsed.length } };
}

/**
 * Where the keyboard focus goes when the row of `removed` disappears from its list: the next row that will be
 * shown, else the one before, else the "new session" button.
 */
export function focusAfterRemoval(
  sessions: readonly SessionSummary[],
  removed: SessionId,
  expanded: boolean,
  pinned: readonly (SessionId | null)[],
): SessionId | "new" {
  const index = sessions.findIndex((session) => session.id === removed);
  if (index === -1) return "new";
  const rest = sessions.filter((session) => session.id !== removed);
  const shown = new Set(
    visibleRows(
      rest,
      expanded,
      pinned.filter((id) => id !== removed),
    ).rows.map((session) => session.id),
  );
  const next =
    sessions.slice(index + 1).find((session) => shown.has(session.id)) ??
    sessions.slice(0, index).findLast((session) => shown.has(session.id));
  return next?.id ?? "new";
}

/** Compact age shown at the right edge of a sidebar session row (e.g. `7m`, `2h`, `3d`). */
export type CompactAge = { readonly unit: "now" } | { readonly unit: "m" | "h" | "d"; readonly value: number };

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** Computes a compact relative age from `timestamp` to `now`. Future timestamps clamp to `now`. */
export function compactAge(timestamp: number, now: number): CompactAge {
  const diff = Math.max(0, now - timestamp);
  if (diff < MINUTE_MS) return { unit: "now" };
  if (diff < HOUR_MS) return { unit: "m", value: Math.floor(diff / MINUTE_MS) };
  if (diff < DAY_MS) return { unit: "h", value: Math.floor(diff / HOUR_MS) };
  return { unit: "d", value: Math.floor(diff / DAY_MS) };
}
