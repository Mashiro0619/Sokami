// Pure intra-line word-level diff & hunk context-gap helpers for `DiffView`. No React or DOM.

import type { DiffViewHunk, SplitDiffRow, UnifiedDiffRow } from "./diff-rows.ts";

export interface IntraLineRange {
  readonly start: number;
  readonly end: number;
}

export interface IntraLineDiffResult {
  readonly oldHighlights: readonly IntraLineRange[];
  readonly newHighlights: readonly IntraLineRange[];
}

export interface DiffContextGap {
  readonly gapKey: string;
  readonly beforeHunkIndex: number;
  readonly oldStart: number;
  readonly oldEnd: number;
  readonly newStart: number;
  readonly newEnd: number;
  readonly lineCount: number;
}

const MAX_TOKENS_PER_LINE = 240;
const WORD_TOKEN_RE = /[A-Za-z0-9_$]+|\s+|[^\sA-Za-z0-9_$]/gu;

function tokenizeLine(line: string): Array<{ readonly text: string; readonly start: number; readonly end: number }> {
  const tokens: Array<{ readonly text: string; readonly start: number; readonly end: number }> = [];
  WORD_TOKEN_RE.lastIndex = 0;
  let match = WORD_TOKEN_RE.exec(line);
  while (match !== null) {
    const text = match[0];
    tokens.push({ text, start: match.index, end: match.index + text.length });
    if (tokens.length > MAX_TOKENS_PER_LINE) return [];
    match = WORD_TOKEN_RE.exec(line);
  }
  return tokens;
}

function mergeAdjacentRanges(ranges: readonly IntraLineRange[]): IntraLineRange[] {
  if (ranges.length <= 1) return [...ranges];
  const merged: IntraLineRange[] = [];
  for (const r of ranges) {
    const prev = merged.at(-1);
    if (prev !== undefined && prev.end === r.start) {
      merged[merged.length - 1] = { start: prev.start, end: r.end };
    } else {
      merged.push(r);
    }
  }
  return merged;
}

/**
 * Computes exact changed character ranges between a paired deleted line and added line using word-token LCS.
 * Returns empty arrays when lines are identical, wildly dissimilar (>85% changed), or minified (>240 tokens).
 */
export function computeIntraLineDiff(oldLine: string, newLine: string): IntraLineDiffResult {
  if (oldLine === newLine || oldLine === "" || newLine === "") {
    return { oldHighlights: [], newHighlights: [] };
  }
  const a = tokenizeLine(oldLine);
  const b = tokenizeLine(newLine);
  if (a.length === 0 || b.length === 0) {
    return { oldHighlights: [], newHighlights: [] };
  }

  // Trim common prefix and suffix tokens first to shrink the DP table to the changed core.
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix]?.text === b[prefix]?.text) {
    prefix += 1;
  }
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix]?.text === b[b.length - 1 - suffix]?.text) {
    suffix += 1;
  }

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const m = aMid.length;
  const n = bMid.length;
  if (m === 0 && n === 0) {
    return { oldHighlights: [], newHighlights: [] };
  }

  const dp = new Uint16Array((m + 1) * (n + 1));
  const stride = n + 1;
  for (let i = m - 1; i >= 0; i -= 1) {
    const aText = aMid[i]?.text;
    for (let j = n - 1; j >= 0; j -= 1) {
      if (aText === bMid[j]?.text) {
        dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
      } else {
        const down = dp[(i + 1) * stride + j] ?? 0;
        const right = dp[i * stride + (j + 1)] ?? 0;
        dp[i * stride + j] = Math.max(down, right);
      }
    }
  }

  const oldRaw: IntraLineRange[] = [];
  const newRaw: IntraLineRange[] = [];
  let matchedChars = 0;
  for (let k = 0; k < prefix; k += 1) matchedChars += a[k]?.text.length ?? 0;
  for (let k = 0; k < suffix; k += 1) matchedChars += a[a.length - 1 - k]?.text.length ?? 0;

  let i = 0;
  let j = 0;
  while (i < m && j < n) {
    const at = aMid[i];
    const bt = bMid[j];
    if (at !== undefined && bt !== undefined && at.text === bt.text) {
      matchedChars += at.text.length;
      i += 1;
      j += 1;
    } else if ((dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0)) {
      if (at !== undefined) oldRaw.push({ start: at.start, end: at.end });
      i += 1;
    } else {
      if (bt !== undefined) newRaw.push({ start: bt.start, end: bt.end });
      j += 1;
    }
  }
  while (i < m) {
    const at = aMid[i++];
    if (at !== undefined) oldRaw.push({ start: at.start, end: at.end });
  }
  while (j < n) {
    const bt = bMid[j++];
    if (bt !== undefined) newRaw.push({ start: bt.start, end: bt.end });
  }

  // Suppress noisy intra-line highlights when lines are almost completely unrelated.
  const totalChars = Math.max(oldLine.length, newLine.length);
  if (totalChars > 0 && matchedChars / totalChars < 0.2) {
    return { oldHighlights: [], newHighlights: [] };
  }

  return {
    oldHighlights: mergeAdjacentRanges(oldRaw),
    newHighlights: mergeAdjacentRanges(newRaw),
  };
}

/**
 * Pairs adjacent deletion and addition runs in a unified hunk to compute per-row intra-line highlight ranges
 * keyed by `${kind}:${oldLine ?? 'x'}:${newLine ?? 'x'}`.
 */
export function buildUnifiedIntraLineMap(
  rows: readonly UnifiedDiffRow[],
): ReadonlyMap<string, readonly IntraLineRange[]> {
  const map = new Map<string, readonly IntraLineRange[]>();
  let i = 0;
  while (i < rows.length) {
    if (rows[i]?.kind !== "del") {
      i += 1;
      continue;
    }
    const dels: UnifiedDiffRow[] = [];
    while (i < rows.length && rows[i]?.kind === "del") {
      const r = rows[i++];
      if (r !== undefined) dels.push(r);
    }
    const adds: UnifiedDiffRow[] = [];
    while (i < rows.length && rows[i]?.kind === "add") {
      const r = rows[i++];
      if (r !== undefined) adds.push(r);
    }
    const pairs = Math.min(dels.length, adds.length);
    for (let k = 0; k < pairs; k += 1) {
      const d = dels[k];
      const a = adds[k];
      if (d === undefined || a === undefined) continue;
      const diff = computeIntraLineDiff(d.content, a.content);
      if (diff.oldHighlights.length > 0) {
        map.set(`del:${d.oldLine ?? "x"}:${d.newLine ?? "x"}`, diff.oldHighlights);
      }
      if (diff.newHighlights.length > 0) {
        map.set(`add:${a.oldLine ?? "x"}:${a.newLine ?? "x"}`, diff.newHighlights);
      }
    }
  }
  return map;
}

/** Precomputes intra-line word diffs for every paired `del`+`add` row in a split hunk, keyed by split row key. */
export function buildSplitIntraLineMap(rows: readonly SplitDiffRow[]): ReadonlyMap<string, IntraLineDiffResult> {
  const map = new Map<string, IntraLineDiffResult>();
  for (const row of rows) {
    if (row.left?.kind === "del" && row.right?.kind === "add") {
      const diff = computeIntraLineDiff(row.left.content, row.right.content);
      if (diff.oldHighlights.length > 0 || diff.newHighlights.length > 0) {
        map.set(`${row.left.line}:del|${row.right.line}:add`, diff);
      }
    }
  }
  return map;
}

/** Computes hidden line gaps preceding hunk 0 and between consecutive hunks for on-demand context expansion. */
export function computeDiffContextGaps(hunks: readonly DiffViewHunk[]): ReadonlyMap<number, DiffContextGap> {
  const gaps = new Map<number, DiffContextGap>();
  for (let i = 0; i < hunks.length; i += 1) {
    const cur = hunks[i];
    if (cur === undefined) continue;
    if (i === 0) {
      if (cur.oldStart > 1 && cur.newStart > 1) {
        const lineCount = Math.min(cur.oldStart - 1, cur.newStart - 1);
        if (lineCount > 0) {
          gaps.set(0, {
            gapKey: `gap:0:${cur.oldStart}:${cur.newStart}`,
            beforeHunkIndex: 0,
            oldStart: 1,
            oldEnd: cur.oldStart - 1,
            newStart: 1,
            newEnd: cur.newStart - 1,
            lineCount,
          });
        }
      }
      continue;
    }
    const prev = hunks[i - 1];
    if (prev === undefined) continue;
    // In `-U0` pure insertion/deletion hunks, `lines === 0` anchors AFTER `start`, so the next line is `start + 1`.
    const prevOldEnd = prev.oldLines === 0 ? prev.oldStart + 1 : prev.oldStart + prev.oldLines;
    const prevNewEnd = prev.newLines === 0 ? prev.newStart + 1 : prev.newStart + prev.newLines;
    const oldGap = cur.oldStart - prevOldEnd;
    const newGap = cur.newStart - prevNewEnd;
    const lineCount = Math.min(oldGap, newGap);
    if (lineCount > 0) {
      gaps.set(i, {
        gapKey: `gap:${i}:${prevOldEnd}-${cur.oldStart - 1}`,
        beforeHunkIndex: i,
        oldStart: prevOldEnd,
        oldEnd: cur.oldStart - 1,
        newStart: prevNewEnd,
        newEnd: cur.newStart - 1,
        lineCount,
      });
    }
  }
  return gaps;
}
