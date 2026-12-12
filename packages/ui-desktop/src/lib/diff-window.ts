import {
  type DiffViewHunk,
  formatHunkHeader,
  type HunkRowIndex,
  indexedLine,
  indexHunkRows,
  type SplitDiffRow,
  splitRowAt,
  type UnifiedDiffRow,
  unifiedRowAt,
} from "./diff-rows.ts";
import type { DiffContextGap } from "./diff-word.ts";

// Blocks include gap lines, hunk titles and annotations. Only mounted blocks need DOM measurements.
export const DIFF_BLOCK_ROWS = 12;
export interface DiffSection {
  hunk: DiffViewHunk;
  hunkIndex: number;
  start: number;
  header: number;
  end: number;
  expanded: readonly string[];
  rows: HunkRowIndex;
}

export interface VisibleDiffGroup {
  hunk: DiffViewHunk;
  hunkIndex: number;
  header: string;
  showHeader: boolean;
  endsHunk: boolean;
  gapOffset: number;
  expanded: readonly string[];
  unified: readonly UnifiedDiffRow[];
  split: readonly SplitDiffRow[];
  pairs: readonly UnifiedDiffRow[];
}

export function indexDiff(
  hunks: readonly DiffViewHunk[],
  splitView: boolean,
  gaps: ReadonlyMap<number, DiffContextGap>,
  expandedGaps: Readonly<Record<string, readonly string[]>>,
) {
  let count = 0;
  const sections = hunks.map((hunk, hunkIndex): DiffSection => {
    const start = count;
    const gap = gaps.get(hunkIndex);
    const expanded = gap ? (expandedGaps[gap.gapKey] ?? []) : [];
    const header = start + expanded.length;
    const rows = indexHunkRows(hunk, splitView);
    count = header + 1 + rows.count;
    return {
      hunk,
      hunkIndex,
      start,
      header,
      end: count,
      expanded,
      rows,
    };
  });
  return { sections, count };
}

export function visibleDiffGroups(sections: readonly DiffSection[], start: number, end: number): VisibleDiffGroup[] {
  let low = 0,
    high = sections.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if ((sections[middle]?.end ?? 0) <= start) low = middle + 1;
    else high = middle;
  }
  const groups: VisibleDiffGroup[] = [];
  for (let i = low; i < sections.length; i++) {
    const section = sections[i];
    if (!section || section.start >= end) break;
    const { hunk, hunkIndex, header, expanded, rows } = section;
    const from = Math.max(0, start - header - 1),
      to = Math.max(0, end - header - 1);
    const gapOffset = Math.max(0, start - section.start);
    const pairs: UnifiedDiffRow[] = [];
    const unified: UnifiedDiffRow[] = [],
      split: SplitDiffRow[] = [];
    for (let k = from; k < Math.min(to, rows.count); k++) {
      if (!rows.mates) {
        split.push(splitRowAt(rows, k));
        continue;
      }
      const row = unifiedRowAt(rows, k);
      unified.push(row);
      const mate = (rows.mates[k] ?? 0) - 1;
      if (mate < 0 || (mate >= from && mate < k)) continue;
      const opposite = unifiedRowAt(rows, mate);
      if (mate < k) pairs.push(opposite, row);
      else pairs.push(row, opposite);
    }
    groups.push({
      hunk,
      hunkIndex,
      header: formatHunkHeader(hunk),
      showHeader: header >= start && header < end,
      endsHunk: end >= section.end,
      gapOffset,
      expanded: expanded.slice(gapOffset, end - section.start),
      unified,
      split,
      pairs,
    });
  }
  return groups;
}

export function findDiffRow(sections: readonly DiffSection[], side: "old" | "new", line: number) {
  for (const { hunk, rows, header } of sections) {
    const start = side === "old" ? hunk.oldStart : hunk.newStart;
    const count = side === "old" ? hunk.oldLines : hunk.newLines;
    if (line < start || line >= start + count) continue;
    const index = (side === "old" ? rows.left : rows.right).indexOf(line - start + 1);
    if (index >= 0) return header + 1 + index;
  }
  return -1;
}

// Build a quotation only on Shift+Click. Retaining two maps for every line would duplicate the entire file.
export function diffSelectionLines(sections: readonly DiffSection[], side: "old" | "new", from: number, to: number) {
  for (const { hunk, rows } of sections) {
    const start = side === "old" ? hunk.oldStart : hunk.newStart;
    if (start > from || to >= start + (side === "old" ? hunk.oldLines : hunk.newLines)) continue;
    return Array.from({ length: to - from + 1 }, (_, k) => indexedLine(rows, side, from - start + k + 1));
  }
  return null;
}
