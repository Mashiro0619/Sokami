// Unit tests for pure DiffView row pairing (unified + split) and language detection.

import assert from "node:assert/strict";
import { test } from "node:test";
import {
  buildSplitRows,
  buildUnifiedRows,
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
