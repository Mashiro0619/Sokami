// Diff, non-overlapping fuzzy matching, and BOM / per-line CRLF-LF preserving atomic edit logic for the `edit` tool.

import { detectTextFormat } from "@sokami/text-io";

export interface EditHunk {
  oldText: string;
  newText: string;
  replaceAll?: boolean | undefined;
}

export interface AppliedEditResult {
  ok: true;
  updated: string;
  replacements: number;
  fuzzyUsed: boolean;
  diff: string;
  addedLines: number;
  removedLines: number;
}

export interface FailedEditResult {
  ok: false;
  error: string;
}

function normalizeFuzzyLine(line: string): string {
  return line
    .replace(/\r$/, "")
    .replace(/[ \t]+$/, "")
    .replaceAll("\u2018", "'")
    .replaceAll("\u2019", "'")
    .replaceAll("\u201c", '"')
    .replaceAll("\u201d", '"')
    .replaceAll("\u2013", "-")
    .replaceAll("\u2014", "-");
}

/** Extracts each line's exact original line ending (`"\r\n"`, `"\n"`, or `""` for the final unterminated line). */
function extractLineEndings(body: string): string[] {
  const endings: string[] = [];
  let i = 0;
  while (i < body.length) {
    const nl = body.indexOf("\n", i);
    if (nl === -1) {
      endings.push("");
      return endings;
    }
    if (nl > 0 && body[nl - 1] === "\r") {
      endings.push("\r\n");
    } else {
      endings.push("\n");
    }
    i = nl + 1;
  }
  endings.push("");
  return endings;
}

function findExactIndices(haystack: string, needle: string): number[] {
  if (needle === "") return [];
  const indices: number[] = [];
  let from = 0;
  while (true) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) break;
    indices.push(idx);
    from = idx + needle.length;
  }
  return indices;
}

function lineNumberAt(text: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i++) {
    if (text[i] === "\n") line += 1;
  }
  return line;
}

/**
 * Finds non-overlapping line-range spans where `needle` matches `haystack` after line-level
 * whitespace/smart-quote normalization (advancing past each matched span so `replaceAll` never overlaps).
 */
function findFuzzyLineSpans(haystack: string, needle: string): { startLine: number; endLine: number }[] {
  const hLines = haystack.split("\n");
  const nLines = needle.split("\n");
  if (nLines.length === 0) return [];
  const normNeedle = nLines.map(normalizeFuzzyLine);
  const normHay = hLines.map(normalizeFuzzyLine);
  const spans: { startLine: number; endLine: number }[] = [];
  for (let i = 0; i <= normHay.length - normNeedle.length; i++) {
    let matched = true;
    for (let j = 0; j < normNeedle.length; j++) {
      if (normHay[i + j] !== normNeedle[j]) {
        matched = false;
        break;
      }
    }
    if (matched) {
      spans.push({ startLine: i, endLine: i + normNeedle.length });
      // Advance past matched span so overlapping spans cannot corrupt `replaceAll` splices!
      i += normNeedle.length - 1;
    }
  }
  return spans;
}

type DiffOp = { kind: "eq" | "del" | "add"; line: string; oldNum: number; newNum: number };

function computeMyersLineOps(
  aMid: readonly string[],
  bMid: readonly string[],
  prefix: number,
  maxD: number,
): DiffOp[] | null {
  const m = aMid.length;
  const n = bMid.length;
  const limit = Math.min(maxD, m + n);
  const offset = limit;
  const v = new Int32Array(2 * limit + 1);
  const trace: Int32Array[] = [];

  for (let d = 0; d <= limit; d++) {
    trace.push(v.slice(offset - d, offset + d + 1));
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && (v[offset + k - 1] ?? 0) < (v[offset + k + 1] ?? 0))) {
        x = v[offset + k + 1] ?? 0;
      } else {
        x = (v[offset + k - 1] ?? 0) + 1;
      }
      let y = x - k;
      while (x < m && y < n && aMid[x] === bMid[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      if (x >= m && y >= n) {
        const rev: DiffOp[] = [];
        let bx = m;
        let by = n;
        for (let step = d; step > 0; step--) {
          const prevV = trace[step];
          if (prevV === undefined) return null;
          const curK = bx - by;
          const prevK =
            curK === -step || (curK !== step && (prevV[curK - 1 + step] ?? 0) < (prevV[curK + 1 + step] ?? 0))
              ? curK + 1
              : curK - 1;
          const prevX = prevV[prevK + step] ?? 0;
          const prevY = prevX - prevK;
          while (bx > prevX && by > prevY) {
            bx -= 1;
            by -= 1;
            rev.push({ kind: "eq", line: aMid[bx] ?? "", oldNum: prefix + bx + 1, newNum: prefix + by + 1 });
          }
          if (bx === prevX) {
            by -= 1;
            rev.push({ kind: "add", line: bMid[by] ?? "", oldNum: prefix + bx + 1, newNum: prefix + by + 1 });
          } else {
            bx -= 1;
            rev.push({ kind: "del", line: aMid[bx] ?? "", oldNum: prefix + bx + 1, newNum: prefix + by + 1 });
          }
        }
        while (bx > 0 && by > 0) {
          bx -= 1;
          by -= 1;
          rev.push({ kind: "eq", line: aMid[bx] ?? "", oldNum: prefix + bx + 1, newNum: prefix + by + 1 });
        }
        rev.reverse();
        return rev;
      }
    }
  }
  return null;
}

function computeLineOps(beforeText: string, afterText: string): DiffOp[] {
  const a = beforeText.split("\n");
  const b = afterText.split("\n");

  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix += 1;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix += 1;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);
  const ops: DiffOp[] = [];

  for (let i = 0; i < prefix; i++) {
    ops.push({ kind: "eq", line: a[i] ?? "", oldNum: i + 1, newNum: i + 1 });
  }

  if (aMid.length * bMid.length <= 250_000) {
    const m = aMid.length;
    const n = bMid.length;
    const dp = new Int32Array((m + 1) * (n + 1));
    const stride = n + 1;
    for (let i = m - 1; i >= 0; i--) {
      for (let j = n - 1; j >= 0; j--) {
        if (aMid[i] === bMid[j]) {
          dp[i * stride + j] = (dp[(i + 1) * stride + (j + 1)] ?? 0) + 1;
        } else {
          dp[i * stride + j] = Math.max(dp[(i + 1) * stride + j] ?? 0, dp[i * stride + (j + 1)] ?? 0);
        }
      }
    }
    let i = 0;
    let j = 0;
    while (i < m || j < n) {
      if (i < m && j < n && aMid[i] === bMid[j]) {
        ops.push({ kind: "eq", line: aMid[i] ?? "", oldNum: prefix + i + 1, newNum: prefix + j + 1 });
        i += 1;
        j += 1;
      } else if (i < m && (j === n || (dp[(i + 1) * stride + j] ?? 0) >= (dp[i * stride + (j + 1)] ?? 0))) {
        ops.push({ kind: "del", line: aMid[i] ?? "", oldNum: prefix + i + 1, newNum: prefix + j + 1 });
        i += 1;
      } else {
        ops.push({ kind: "add", line: bMid[j] ?? "", oldNum: prefix + i + 1, newNum: prefix + j + 1 });
        j += 1;
      }
    }
  } else {
    // Use bounded Myers O(ND) diff so >500-line mixed-EOL files with localized edits still preserve every untouched
    // line's exact original CRLF/LF ending instead of collapsing the entire middle span into del+add.
    const myersOps = computeMyersLineOps(aMid, bMid, prefix, 1500);
    if (myersOps !== null) {
      for (const op of myersOps) ops.push(op);
    } else {
      for (let i = 0; i < aMid.length; i++) {
        ops.push({ kind: "del", line: aMid[i] ?? "", oldNum: prefix + i + 1, newNum: prefix + 1 });
      }
      for (let j = 0; j < bMid.length; j++) {
        ops.push({ kind: "add", line: bMid[j] ?? "", oldNum: prefix + aMid.length + 1, newNum: prefix + j + 1 });
      }
    }
  }

  for (let s = 0; s < suffix; s++) {
    const ai = a.length - suffix + s;
    const bi = b.length - suffix + s;
    ops.push({ kind: "eq", line: a[ai] ?? "", oldNum: ai + 1, newNum: bi + 1 });
  }
  return ops;
}

function formatUnifiedDiffFromOps(
  displayPath: string,
  ops: readonly DiffOp[],
  contextLines = 3,
): { diff: string; addedLines: number; removedLines: number } {
  let addedLines = 0;
  let removedLines = 0;
  const changedIndexes: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    const op = ops[idx];
    if (op?.kind === "add") {
      addedLines += 1;
      changedIndexes.push(idx);
    } else if (op?.kind === "del") {
      removedLines += 1;
      changedIndexes.push(idx);
    }
  }

  if (changedIndexes.length === 0) {
    return { diff: "", addedLines: 0, removedLines: 0 };
  }

  const hunks: [number, number][] = [];
  for (const idx of changedIndexes) {
    const start = Math.max(0, idx - contextLines);
    const end = Math.min(ops.length - 1, idx + contextLines);
    const prev = hunks.at(-1);
    if (prev !== undefined && start <= prev[1] + 1) {
      prev[1] = Math.max(prev[1], end);
    } else {
      hunks.push([start, end]);
    }
  }

  const lines = [`--- a/${displayPath}`, `+++ b/${displayPath}`];
  for (const [start, end] of hunks) {
    const slice = ops.slice(start, end + 1);
    const oldStart = slice[0]?.oldNum ?? 1;
    const newStart = slice[0]?.newNum ?? 1;
    const oldCount = slice.filter((op) => op.kind !== "add").length;
    const newCount = slice.filter((op) => op.kind !== "del").length;
    lines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      const prefixChar = op.kind === "add" ? "+" : op.kind === "del" ? "-" : " ";
      lines.push(`${prefixChar}${op.line}`);
    }
  }
  return { diff: lines.join("\n"), addedLines, removedLines };
}

/** Rebuilds output preserving each untouched line's exact original CRLF/LF ending in mixed-EOL files. */
function restoreMixedLineEndings(
  ops: readonly DiffOp[],
  originalEndings: readonly string[],
  dominantEol: "\r\n" | "\n",
): string {
  const newLines = ops.filter((op) => op.kind !== "del");
  const out: string[] = [];
  for (let i = 0; i < newLines.length; i++) {
    const op = newLines[i];
    if (op === undefined) continue;
    const isLast = i === newLines.length - 1;
    if (isLast) {
      out.push(op.line);
      continue;
    }
    const origEnding = op.kind === "eq" ? originalEndings[op.oldNum - 1] : undefined;
    const eol = origEnding === "\r\n" || origEnding === "\n" ? origEnding : dominantEol;
    out.push(op.line, eol);
  }
  return out.join("");
}

/** Applies one or more hunks atomically, preserving BOM and exact per-line CRLF/LF line endings. */
export function applyEditsToText(
  originalRaw: string,
  hunks: readonly EditHunk[],
  displayPath: string,
): AppliedEditResult | FailedEditResult {
  if (hunks.length === 0) {
    return { ok: false, error: "At least one edit hunk is required." };
  }
  const { hasBom, eol, mixedEol, body } = detectTextFormat(originalRaw);
  const originalEndings = mixedEol ? extractLineEndings(body) : [];
  const initialLf = body.replaceAll("\r\n", "\n");
  let working = initialLf;
  let totalReplacements = 0;
  let fuzzyUsed = false;

  for (let idx = 0; idx < hunks.length; idx++) {
    const hunk = hunks[idx];
    if (hunk === undefined) continue;
    const oldLf = hunk.oldText.replaceAll("\r\n", "\n");
    const newLf = hunk.newText.replaceAll("\r\n", "\n");
    if (oldLf === "") {
      return { ok: false, error: `Edit #${idx + 1}: oldText must not be empty.` };
    }
    if (oldLf === newLf) {
      return { ok: false, error: `Edit #${idx + 1}: oldText and newText are identical.` };
    }

    const exact = findExactIndices(working, oldLf);
    if (exact.length > 0) {
      if (exact.length > 1 && hunk.replaceAll !== true) {
        const matchLines = exact.slice(0, 8).map((pos) => lineNumberAt(working, pos));
        return {
          ok: false,
          error: `Edit #${idx + 1}: oldText matched ${exact.length} locations (lines ${matchLines.join(", ")}). Provide more surrounding context or set replaceAll: true.`,
        };
      }
      if (hunk.replaceAll === true) {
        working = working.split(oldLf).join(newLf);
        totalReplacements += exact.length;
      } else {
        const pos = exact[0];
        if (pos !== undefined) {
          working = working.slice(0, pos) + newLf + working.slice(pos + oldLf.length);
          totalReplacements += 1;
        }
      }
      continue;
    }

    const fuzzySpans = findFuzzyLineSpans(working, oldLf);
    if (fuzzySpans.length === 0) {
      return {
        ok: false,
        error: `Edit #${idx + 1}: could not find oldText in "${displayPath}". Re-read the file to verify exact lines.`,
      };
    }
    if (fuzzySpans.length > 1 && hunk.replaceAll !== true) {
      const matchLines = fuzzySpans.slice(0, 8).map((span) => span.startLine + 1);
      return {
        ok: false,
        error: `Edit #${idx + 1}: fuzzy match found ${fuzzySpans.length} candidate locations (lines ${matchLines.join(", ")}). Provide more surrounding context or set replaceAll: true.`,
      };
    }
    fuzzyUsed = true;
    const lines = working.split("\n");
    const replacementLines = newLf.split("\n");
    const firstSpan = fuzzySpans[0];
    const targets = hunk.replaceAll === true ? [...fuzzySpans].reverse() : firstSpan === undefined ? [] : [firstSpan];
    for (const span of targets) {
      lines.splice(span.startLine, span.endLine - span.startLine, ...replacementLines);
      totalReplacements += 1;
    }
    working = lines.join("\n");
  }

  const ops = computeLineOps(initialLf, working);
  const { diff, addedLines, removedLines } = formatUnifiedDiffFromOps(displayPath, ops);
  const restoredBody = mixedEol
    ? restoreMixedLineEndings(ops, originalEndings, eol)
    : eol === "\r\n"
      ? working.replaceAll("\n", "\r\n")
      : working;
  const updated = hasBom ? `\uFEFF${restoredBody}` : restoredBody;

  return {
    ok: true,
    updated,
    replacements: totalReplacements,
    fuzzyUsed,
    diff,
    addedLines,
    removedLines,
  };
}
