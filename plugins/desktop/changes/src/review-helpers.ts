// Pure state helpers for the continuous all-files Changes Review stream. No React or DOM.

import type { TurnId } from "@sokami/contracts";
import type { ChangedFile, TurnChanges } from "@sokami/host-changes/protocol";

export const ALL_TURNS_VALUE = "__all__" as const;
export type ReviewTurnSelection = TurnId | typeof ALL_TURNS_VALUE;

export const FILE_LIST_WIDTH = {
  initial: 220,
  min: 140,
  max: 440,
  step: 16,
  minStreamWidth: 300,
} as const;

/** Maximum file-list sidebar width that still reserves room for the diff stream. */
export function maxFileListWidthForContainer(containerWidth: number): number {
  if (!Number.isFinite(containerWidth) || containerWidth <= 0) return FILE_LIST_WIDTH.max;
  return Math.min(
    FILE_LIST_WIDTH.max,
    Math.max(FILE_LIST_WIDTH.min, Math.floor(containerWidth - FILE_LIST_WIDTH.minStreamWidth)),
  );
}

/** Clamps a candidate file-list width into the valid integer pixel range for the current container width. */
export function clampFileListWidth(width: number, containerWidth = 0): number {
  if (!Number.isFinite(width)) return FILE_LIST_WIDTH.initial;
  const upper = maxFileListWidthForContainer(containerWidth);
  return Math.min(upper, Math.max(FILE_LIST_WIDTH.min, Math.round(width)));
}

/** Computes the next clamped file-list width from a horizontal pointer delta (`+deltaX` widens on left, narrows on right). */
export function computeResizedFileListWidth(
  from: number,
  deltaX: number,
  side: "left" | "right",
  containerWidth = 0,
): number {
  const signedDelta = side === "right" ? -deltaX : deltaX;
  return clampFileListWidth(from + signedDelta, containerWidth);
}

export interface ReviewFileEntry {
  readonly key: string;
  readonly turn: TurnChanges;
  /** 1-based display index of this turn within the session's non-empty change turns. */
  readonly turnIndex: number;
  readonly file: ChangedFile;
}

export interface ReviewScopeResolution {
  readonly scope: "all" | "single";
  readonly activeTurns: readonly TurnChanges[];
  readonly singleTurn: TurnChanges | null;
  readonly entries: readonly ReviewFileEntry[];
  readonly totalAdditions: number;
  readonly totalDeletions: number;
}

/** Stable composite key identifying a single changed file within a turn. */
export function fileItemKey(turnId: TurnId, path: string): string {
  return `${turnId}\0${path}`;
}

/** Splits a display path into its directory prefix (including separator) and basename, preserving separators and trailing slashes. */
export function splitFilePath(display: string): { readonly dir: string; readonly base: string } {
  const trimmed = display.replace(/[\\/]+$/, "");
  if (trimmed === "") return { dir: "", base: display };
  const idx = Math.max(trimmed.lastIndexOf("/"), trimmed.lastIndexOf("\\"));
  if (idx === -1) return { dir: "", base: display };
  return { dir: display.slice(0, idx + 1), base: display.slice(idx + 1) };
}

/**
 * Resolves which turns and flattened file entries are shown in the continuous review stream.
 * Defaults to the latest turn when `selectedTurnId` is null or stale, and supports `"__all__"`
 * when a session has multiple turns with file changes.
 */
export function buildReviewEntries(
  sessionTurns: readonly TurnChanges[],
  selectedTurnId: ReviewTurnSelection | null,
): ReviewScopeResolution {
  if (sessionTurns.length === 0) {
    return {
      scope: "single",
      activeTurns: [],
      singleTurn: null,
      entries: [],
      totalAdditions: 0,
      totalDeletions: 0,
    };
  }

  const showAll = selectedTurnId === ALL_TURNS_VALUE && sessionTurns.length > 1;
  let activeTurns: readonly TurnChanges[];
  let singleTurn: TurnChanges | null = null;

  if (showAll) {
    activeTurns = sessionTurns;
  } else {
    const matched =
      selectedTurnId !== null && selectedTurnId !== ALL_TURNS_VALUE
        ? sessionTurns.find((item) => item.turnId === selectedTurnId)
        : undefined;
    singleTurn = matched ?? sessionTurns.at(-1) ?? null;
    activeTurns = singleTurn === null ? [] : [singleTurn];
  }

  const indexByTurnId = new Map<TurnId, number>();
  sessionTurns.forEach((item, idx) => {
    indexByTurnId.set(item.turnId, idx + 1);
  });

  const entries: ReviewFileEntry[] = [];
  let totalAdditions = 0;
  let totalDeletions = 0;

  for (const turn of activeTurns) {
    const turnIndex = indexByTurnId.get(turn.turnId) ?? 1;
    totalAdditions += turn.additions;
    totalDeletions += turn.deletions;
    for (const file of turn.files) {
      entries.push({
        key: fileItemKey(turn.turnId, file.path),
        turn,
        turnIndex,
        file,
      });
    }
  }

  return {
    scope: showAll ? "all" : "single",
    activeTurns,
    singleTurn,
    entries,
    totalAdditions,
    totalDeletions,
  };
}

/** Picks up to `limit` initial file keys to load eagerly, prioritizing `focusKey` first. */
export function computeInitialEagerKeys(
  entries: readonly ReviewFileEntry[],
  focusKey: string | null,
  limit = 12,
): readonly string[] {
  if (entries.length === 0 || limit <= 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();

  if (focusKey !== null && entries.some((entry) => entry.key === focusKey)) {
    out.push(focusKey);
    seen.add(focusKey);
  }

  for (const entry of entries) {
    if (out.length >= limit) break;
    if (seen.has(entry.key)) continue;
    out.push(entry.key);
    seen.add(entry.key);
  }

  return out;
}

/** True when every visible file entry is currently collapsed. */
export function areAllFilesCollapsed(entries: readonly ReviewFileEntry[], collapsed: ReadonlySet<string>): boolean {
  return entries.length > 0 && entries.every((entry) => collapsed.has(entry.key));
}

/** Toggles between collapsing all entries and expanding all entries. */
export function toggleCollapseAll(entries: readonly ReviewFileEntry[], collapsed: ReadonlySet<string>): Set<string> {
  if (areAllFilesCollapsed(entries, collapsed)) return new Set<string>();
  return new Set(entries.map((entry) => entry.key));
}

export interface FileSectionMeasurement {
  readonly key: string;
  /** Top edge relative to the scroll viewport top. */
  readonly top: number;
  /** Bottom edge relative to the scroll viewport top. */
  readonly bottom: number;
}

/**
 * Picks which file section should be highlighted in the sidebar outline for the current scroll position.
 * Prefers the deepest section whose top has crossed the sticky header band while still intersecting the viewport.
 */
export function pickVisibleFileKey(measurements: readonly FileSectionMeasurement[], anchorOffset = 40): string | null {
  if (measurements.length === 0) return null;

  let active: FileSectionMeasurement | null = null;
  for (const item of measurements) {
    if (item.top <= anchorOffset && item.bottom > 0) {
      active = item;
    }
  }
  if (active !== null) return active.key;

  const firstVisible = measurements.find((item) => item.bottom > 0);
  return firstVisible?.key ?? measurements.at(-1)?.key ?? null;
}

/** Places `priorityKey` first in loading order so deep-linked / clicked files never starve behind earlier cards. */
export function orderEntriesForLoading(
  entries: readonly ReviewFileEntry[],
  priorityKey: string | null,
): readonly ReviewFileEntry[] {
  if (priorityKey === null) return entries;
  const idx = entries.findIndex((entry) => entry.key === priorityKey);
  if (idx <= 0) return entries;
  const target = entries[idx];
  if (target === undefined) return entries;
  return [target, ...entries.slice(0, idx), ...entries.slice(idx + 1)];
}

/** Builds a non-colliding busy key distinguishing single-file undo/redo from whole-turn undo/redo. */
export function formatBusyActionKey(turnId: TurnId, mode: "undo" | "redo", paths?: readonly string[]): string {
  return paths !== undefined && paths.length === 1 ? `${turnId}:${mode}:${paths[0]}` : `${turnId}:${mode}`;
}

/** True when at least one expanded card positioned above `targetKey` has not settled its diff yet. */
export function hasPrecedingPendingDiff(
  entries: readonly ReviewFileEntry[],
  targetKey: string,
  collapsedKeys: ReadonlySet<string>,
  settledStatus: (key: string) => boolean,
): boolean {
  for (const entry of entries) {
    if (entry.key === targetKey) return false;
    if (collapsedKeys.has(entry.key)) continue;
    if (!settledStatus(entry.key)) return true;
  }
  return false;
}
