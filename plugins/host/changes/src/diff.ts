// Structured text diff generation using `diff@9.0.0` with 100ms timeout fallback to coarse whole-file replacement.

import { isLikelyBinary } from "@sokami/text-io";
import { structuredPatch } from "diff";
import { ChangesLimits, type DiffHunk } from "./protocol.ts";

export interface ComputedTextDiff {
  readonly hunks: readonly DiffHunk[];
  readonly additions: number;
  readonly deletions: number;
  readonly coarse: boolean;
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  const normalized = text.replaceAll("\r\n", "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines.at(-1) === "") lines.pop();
  return lines;
}

/** Builds a coarse whole-file replacement hunk when fine-grained Myers diff exceeds `timeoutMs`. */
function buildCoarseDiff(beforeText: string, afterText: string): ComputedTextDiff {
  const beforeLines = splitLines(beforeText);
  const afterLines = splitLines(afterText);
  const lines: string[] = [];
  for (const line of beforeLines) lines.push(`-${line}`);
  for (const line of afterLines) lines.push(`+${line}`);
  const hunks: DiffHunk[] =
    lines.length === 0
      ? []
      : [
          {
            oldStart: beforeLines.length === 0 ? 0 : 1,
            oldLines: beforeLines.length,
            newStart: afterLines.length === 0 ? 0 : 1,
            newLines: afterLines.length,
            lines,
          },
        ];
  return {
    hunks,
    additions: afterLines.length,
    deletions: beforeLines.length,
    coarse: true,
  };
}

/** Computes structured hunks + line counts for UTF-8 buffers, falling back cleanly on binary or timeout. */
export function computeBufferDiff(
  displayPath: string,
  beforeBuf: Uint8Array | null,
  afterBuf: Uint8Array | null,
  timeoutMs: number = ChangesLimits.diffTimeoutMs,
): { readonly binary: true } | ({ readonly binary: false } & ComputedTextDiff) {
  if ((beforeBuf !== null && isLikelyBinary(beforeBuf)) || (afterBuf !== null && isLikelyBinary(afterBuf))) {
    return { binary: true };
  }
  const beforeText = beforeBuf === null ? "" : Buffer.from(beforeBuf).toString("utf8").replaceAll("\r\n", "\n");
  const afterText = afterBuf === null ? "" : Buffer.from(afterBuf).toString("utf8").replaceAll("\r\n", "\n");
  if (beforeText === afterText) {
    return { binary: false, hunks: [], additions: 0, deletions: 0, coarse: false };
  }

  const patch = structuredPatch(displayPath, displayPath, beforeText, afterText, "", "", {
    context: 3,
    timeout: timeoutMs,
  });

  if (patch === undefined) {
    return { binary: false, ...buildCoarseDiff(beforeText, afterText) };
  }

  let additions = 0;
  let deletions = 0;
  const hunks: DiffHunk[] = [];
  for (const hunk of patch.hunks) {
    const cleanLines: string[] = [];
    for (const line of hunk.lines) {
      // Omit `\ No newline at end of file` markers from line counts while keeping code lines intact.
      if (line.startsWith("\\")) continue;
      if (line.startsWith("+")) additions += 1;
      else if (line.startsWith("-")) deletions += 1;
      cleanLines.push(line);
    }
    hunks.push({
      oldStart: hunk.oldStart,
      oldLines: hunk.oldLines,
      newStart: hunk.newStart,
      newLines: hunk.newLines,
      lines: cleanLines,
    });
  }
  return { binary: false, hunks, additions, deletions, coarse: false };
}
