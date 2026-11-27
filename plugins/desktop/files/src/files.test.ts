// Unit tests for `@sokami/desktop-files`: diagnostic badge aggregation, code selection quoting, and store behavior.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type ProjectId } from "@sokami/contracts";
import { fenceLanguageForPath } from "./cm-languages.ts";
import { aggregateDiagnosticBadges, createFilesStore, fileChangeKey } from "./store.ts";
import { buildCodeSelectionQuote, editorTabKey } from "./types.ts";

test("aggregateDiagnosticBadges rolls up file errors and warnings onto ancestor directories", () => {
  const badges = aggregateDiagnosticBadges([
    { filePath: "D:/repo/src/a/one.ts", relPath: "src/a/one.ts", line: 1, severity: "error", message: "err 1" },
    { filePath: "D:/repo/src/a/one.ts", relPath: "src/a/one.ts", line: 2, severity: "warning", message: "warn 1" },
    { filePath: "D:/repo/src/b/two.ts", relPath: "src/b/two.ts", line: 3, severity: "error", message: "err 2" },
    { filePath: "D:/repo/src/b/two.ts", relPath: "src/b/two.ts", line: 4, severity: "info", message: "info" },
  ]);

  assert.deepEqual(badges.get("src/a/one.ts"), { errors: 1, warnings: 1 });
  assert.deepEqual(badges.get("src/a"), { errors: 1, warnings: 1 });
  assert.deepEqual(badges.get("src/b"), { errors: 1, warnings: 0 });
  assert.deepEqual(badges.get("src"), { errors: 2, warnings: 1 });
});

test("buildCodeSelectionQuote produces fenced Markdown with safe backtick escaping", () => {
  assert.equal(fenceLanguageForPath("src/app/Main.TSX"), "tsx");
  const quote = buildCodeSelectionQuote({
    id: "q1",
    absPath: "D:/repo/src/app.ts",
    relPath: "src/app.ts",
    startLine: 5,
    endLine: 7,
    code: "const md = ```code```;\nconsole.log(md);",
    lang: "ts",
  });
  assert.equal(quote.kind, "code");
  assert.equal(quote.label, "src/app.ts:5-7");
  assert.match(quote.markdown, /~~~~ts/);
  assert.match(quote.markdown, /console\.log\(md\);/);
});

test("files store tracks expanded directories, dirty keys, jumps, and workspace change revisions", () => {
  const store = createFilesStore();
  const projectId: ProjectId = newId("prj");
  const key = editorTabKey(projectId, "src/demo.ts");

  store.actions.toggleDir(projectId, "src");
  assert.deepEqual(store.getSnapshot().expandedByProject[projectId], ["src"]);
  store.actions.toggleDir(projectId, "src");
  assert.deepEqual(store.getSnapshot().expandedByProject[projectId], []);

  store.actions.setDirty(key, true);
  assert.equal(store.getSnapshot().dirtyKeys[key], true);
  store.actions.setDirty(key, false);
  assert.equal(store.getSnapshot().dirtyKeys[key], undefined);

  store.actions.bumpWorkspaceChanged(projectId, ["src/demo.ts"], ["src"]);
  assert.equal(store.getSnapshot().treeRevisionByProject[projectId], 1);
  assert.equal(store.getSnapshot().dirRevisionByProject[projectId]?.src, 1);
  assert.equal(store.getSnapshot().fileRevision[fileChangeKey(projectId, "src/demo.ts")], 1);

  store.actions.requestJump(key, 42, 7);
  assert.equal(store.getSnapshot().jumpByTabKey[key]?.line, 42);
  assert.equal(store.getSnapshot().jumpByTabKey[key]?.col, 7);
  store.actions.clearJump(key);
  assert.equal(store.getSnapshot().jumpByTabKey[key], undefined);
});
