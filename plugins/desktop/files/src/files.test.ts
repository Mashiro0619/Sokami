// Unit tests for `@sokami/desktop-files`: diagnostic badge aggregation, code selection quoting, and store behavior.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type ProjectId, type SessionId } from "@sokami/contracts";
import { fenceLanguageForPath, getCachedLanguageExtension, loadLanguageExtension } from "./cm-languages.ts";
import { enUS } from "./locales/en-US.ts";
import { aggregateDiagnosticBadges, createFilesStore, diagnosticMatchesPath, fileChangeKey } from "./store.ts";
import { buildCodeSelectionQuote, editorTabKey, editorWorktree, workspaceScopeKey } from "./types.ts";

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
    t: (key, params) => String(enUS[key as keyof typeof enUS]).replace("{location}", String(params?.location)),
    id: "q1",
    absPath: "D:/repo/src/app.ts",
    relPath: "src/app.ts",
    startLine: 5,
    endLine: 7,
    code: "const md = ```code```;\nconsole.log(md);",
    lang: "ts",
  });
  assert.equal(quote.kind, "code");
  assert.match(quote.markdown, /Code selection .*src\/app\.ts:5-7/);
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

test("files store queues dirty-close prompts FIFO, normalizes Windows keys, and drops project prefix", () => {
  const store = createFilesStore();
  const projectId: ProjectId = newId("prj");
  const otherId: ProjectId = newId("prj");
  const sessionId: SessionId = newId("ses");
  const keyA = editorTabKey(projectId, "src/A.ts");
  const keyB = editorTabKey(projectId, "src/B.ts");
  const keyOther = editorTabKey(otherId, "src/C.ts");

  assert.equal(workspaceScopeKey(projectId), projectId);
  assert.equal(workspaceScopeKey(projectId, sessionId), `ses:${sessionId}`);
  assert.equal(editorTabKey(projectId, "src/A.ts", sessionId), `ses:${sessionId}\0src/A.ts`);
  assert.equal(fileChangeKey(projectId, "src\\Foo.TS", true), fileChangeKey(projectId, "src/foo.ts", true));

  store.actions.setDirty(keyA, true);

  store.actions.enqueuePendingClose({ tabKey: keyA, projectId, relPath: "src/A.ts" });
  store.actions.enqueuePendingClose({ tabKey: keyB, projectId, relPath: "src/B.ts" });
  assert.equal(store.getSnapshot().pendingClose?.tabKey, keyA);
  assert.equal(store.getSnapshot().pendingCloseQueue.length, 2);

  store.actions.removePendingClose(keyA);
  assert.equal(store.getSnapshot().pendingClose?.tabKey, keyB);

  store.actions.setDirty(keyOther, true);
  store.actions.dropProject(projectId);
  assert.equal(store.getSnapshot().dirtyKeys[keyA], undefined);
  assert.equal(store.getSnapshot().pendingClose, null);
  assert.equal(store.getSnapshot().dirtyKeys[keyOther], true);
});

test("editor diagnostics and badges reject suffix collisions, other roots and unscoped worktree results", () => {
  const project = {
    filePath: "D:\\main\\src\\index.ts",
    relPath: "src/index.ts",
    line: 1,
    severity: "error",
    message: "project",
  } as const;
  const worktree = {
    ...project,
    filePath: "D:/branch/src/index.ts",
    message: "worktree",
    severity: "warning",
  } as const;
  const relative = { ...project, filePath: "src/index.ts" };
  assert.equal(diagnosticMatchesPath(project, "index.ts", "D:/main/index.ts", false), false);
  assert.equal(diagnosticMatchesPath(project, "src/index.ts", "D:/main/src/index.ts", false), true);
  assert.equal(diagnosticMatchesPath(project, "src/index.ts", "D:/branch/src/index.ts", true), false);
  assert.equal(diagnosticMatchesPath(relative, "src/index.ts", "D:/branch/src/index.ts", true), false);
  assert.equal(diagnosticMatchesPath(relative, "src/index.ts", "D:/main/src/index.ts", false), true);
  assert.equal(diagnosticMatchesPath(relative, "index.ts", "D:/main/index.ts", false), false);
  const items = [project, worktree, relative];
  const branch = aggregateDiagnosticBadges(items, { root: "D:/branch/", isolated: true });
  assert.deepEqual(branch.get("src/index.ts"), { errors: 0, warnings: 1 });
  const main = aggregateDiagnosticBadges(items, { root: "D:/main", isolated: false });
  assert.deepEqual(main.get("src"), { errors: 2, warnings: 0 });
});

test("editor keys identify a worktree file independently of the borrowing session", () => {
  const project = newId("prj");
  const tree = newId("wkt");
  const first = newId("ses");
  const second = newId("ses");
  const scope = `${project}:${tree}`;
  assert.equal(editorWorktree(project, scope), tree);
  assert.equal(editorWorktree(newId("prj"), scope), undefined);
  assert.equal(editorWorktree(project, project), undefined);
  assert.equal(editorWorktree(null, first), undefined);
  const key = editorTabKey(project, "src\\sample.ts", first, tree);
  assert.equal(key, editorTabKey(project, "src/sample.ts", second, tree));
  assert.notEqual(key, editorTabKey(project, "src/sample.ts", first, newId("wkt")));
  assert.notEqual(key, editorTabKey(project, "src/sample.ts"));
});

test("language extension loader caches resolved grammars synchronously and deduplicates concurrent loads", async () => {
  assert.deepEqual(getCachedLanguageExtension("README.unknown"), []);
  const [first, second] = await Promise.all([loadLanguageExtension("src/a.ts"), loadLanguageExtension("src/b.mts")]);
  assert.equal(first, second);
  assert.equal(getCachedLanguageExtension("src/c.cts"), first);
  assert.equal(await loadLanguageExtension("src/d.ts"), first);
});
