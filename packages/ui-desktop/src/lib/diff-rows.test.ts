// Unit tests for pure DiffView row pairing (unified + split) and language detection.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSplitRows,
  buildUnifiedRows,
  computeDiffGutterLayout,
  type DiffViewHunk,
  detectDiffLanguage,
  formatHunkHeader,
} from "./diff-rows.ts";

test("detectDiffLanguage resolves common extensions case-insensitively", () => {
  assert.equal(detectDiffLanguage("src/app/Main.TSX"), "tsx");
  assert.equal(detectDiffLanguage("D:\\Project\\Sokami\\scripts\\env.ps1"), "powershell");
  assert.equal(detectDiffLanguage("Cargo.toml"), "toml");
  assert.equal(detectDiffLanguage("README.md"), "markdown");
  assert.equal(detectDiffLanguage("no-extension"), null);
  assert.equal(detectDiffLanguage(undefined), null);
});

test("buildUnifiedRows numbers old and new lines accurately and skips no-newline marker", () => {
  const hunk: DiffViewHunk = {
    oldStart: 10,
    oldLines: 3,
    newStart: 10,
    newLines: 4,
    lines: [" ctx", "-old1", "+new1", "+new2", "\\ No newline at end of file", " tail"],
  };
  assert.equal(formatHunkHeader(hunk), "@@ -10,3 +10,4 @@");
  assert.deepEqual(buildUnifiedRows(hunk), [
    { kind: "context", oldLine: 10, newLine: 10, content: "ctx" },
    { kind: "del", oldLine: 11, newLine: null, content: "old1" },
    { kind: "add", oldLine: null, newLine: 11, content: "new1" },
    { kind: "add", oldLine: null, newLine: 12, content: "new2" },
    { kind: "context", oldLine: 12, newLine: 13, content: "tail" },
  ]);
});

test("buildSplitRows pairs deletions and additions side-by-side with null padding", () => {
  const hunk: DiffViewHunk = {
    oldStart: 1,
    oldLines: 3,
    newStart: 1,
    newLines: 4,
    lines: [" a", "-b", "+B1", "+B2", " c"],
  };
  assert.deepEqual(buildSplitRows(hunk), [
    {
      left: { kind: "context", line: 1, content: "a" },
      right: { kind: "context", line: 1, content: "a" },
    },
    {
      left: { kind: "del", line: 2, content: "b" },
      right: { kind: "add", line: 2, content: "B1" },
    },
    {
      left: null,
      right: { kind: "add", line: 3, content: "B2" },
    },
    {
      left: { kind: "context", line: 3, content: "c" },
      right: { kind: "context", line: 4, content: "c" },
    },
  ]);
});

test("computeDiffGutterLayout hides empty side on added/deleted files and adapts width to line digits", () => {
  const added = computeDiffGutterLayout([
    {
      oldStart: 1,
      oldLines: 0,
      newStart: 1,
      newLines: 14,
      lines: Array.from({ length: 14 }, (_, i) => `+line ${i + 1}`),
    },
  ]);
  assert.equal(added.showOldLine, false);
  assert.equal(added.showNewLine, true);
  assert.equal(added.newColumnWidth, 28);

  const deleted = computeDiffGutterLayout([
    {
      oldStart: 1,
      oldLines: 120,
      newStart: 1,
      newLines: 0,
      lines: Array.from({ length: 120 }, (_, i) => `-old ${i + 1}`),
    },
  ]);
  assert.equal(deleted.showOldLine, true);
  assert.equal(deleted.showNewLine, false);
  assert.equal(deleted.oldColumnWidth, 35);

  const modified = computeDiffGutterLayout([
    {
      oldStart: 998,
      oldLines: 3,
      newStart: 999,
      newLines: 4,
      lines: [" ctx", "-del", "+add1", "+add2", " tail"],
    },
  ]);
  assert.equal(modified.showOldLine, true);
  assert.equal(modified.showNewLine, true);
  assert.equal(modified.oldColumnWidth, 42);
  assert.equal(modified.newColumnWidth, 42);

  // Empty hunks fall back to showing a single compact new-line column.
  const empty = computeDiffGutterLayout([]);
  assert.equal(empty.showOldLine, false);
  assert.equal(empty.showNewLine, true);
  assert.equal(empty.newColumnWidth, 28);

  // Hunk containing only a no-newline marker falls back cleanly.
  const markerOnly = computeDiffGutterLayout([
    { oldStart: 1, oldLines: 0, newStart: 1, newLines: 0, lines: ["\\ No newline at end of file"] },
  ]);
  assert.equal(markerOnly.showOldLine, false);
  assert.equal(markerOnly.showNewLine, true);

  // Multi-hunk file with differing old vs new max digit counts sizes each side independently.
  const multi = computeDiffGutterLayout([
    { oldStart: 5, oldLines: 1, newStart: 5, newLines: 0, lines: ["-removed"] },
    { oldStart: 90, oldLines: 0, newStart: 1200, newLines: 2, lines: ["+a", "+b"] },
  ]);
  assert.equal(multi.showOldLine, true);
  assert.equal(multi.showNewLine, true);
  assert.equal(multi.oldColumnWidth, 28);
  assert.equal(multi.newColumnWidth, 42);
});
