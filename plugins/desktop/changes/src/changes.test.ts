// Unit tests for `@sokami/desktop-changes` store, undo target resolution, and inline review comment quoting.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type SessionId, type TurnId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { FileDiff, TurnChanges } from "@sokami/host-changes/protocol";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { type DiffRequest, ReviewDiffs } from "./review-diffs.ts";
import { draftKey } from "./review-drafts.ts";
import {
  ALL_TURNS_VALUE,
  areAllFilesCollapsed,
  buildReviewEntries,
  clampFileListWidth,
  computeResizedFileListWidth,
  FILE_LIST_WIDTH,
  formatBusyActionKey,
  maxFileListWidthForContainer,
  orderEntriesForLoading,
  splitFilePath,
  toggleCollapseAll,
} from "./review-helpers.ts";
import {
  buildReviewCommentQuote,
  commentFromQuote,
  createChangesStore,
  findLatestUndoableTurn,
  findTurnChanges,
  formatLineRangeLabel,
  turnRevisionKey,
} from "./store.ts";

function makeTurn(sessionId: SessionId, turnId: TurnId, canUndo: boolean): TurnChanges {
  return {
    sessionId,
    turnId,
    trackedByGit: true,
    files: [
      {
        path: "D:/repo/src/a.ts",
        display: "src/a.ts",
        status: "modified",
        additions: 3,
        deletions: 1,
        stored: true,
        state: canUndo ? "applied" : "reverted",
        source: "git",
      },
    ],
    additions: 3,
    deletions: 1,
    shellCalls: 0,
    canUndo,
    canRedo: !canUndo,
  };
}

test("changes store upserts turns, increments revisions, and resolves latest undoable turn", () => {
  const store = createChangesStore();
  const sessionId: SessionId = newId("ses");
  const t1: TurnId = newId("trn");
  const t2: TurnId = newId("trn");

  store.actions.setSessionTurns(sessionId, [makeTurn(sessionId, t1, true)]);
  assert.equal(findTurnChanges(store.getSnapshot(), sessionId, t1)?.canUndo, true);
  const rev1 = store.getSnapshot().revisions[turnRevisionKey(sessionId, t1)];
  assert.equal(rev1, 1);

  store.actions.upsertTurn(makeTurn(sessionId, t2, false));
  assert.equal(findLatestUndoableTurn(store.getSnapshot(), sessionId)?.turnId, t1);

  store.actions.upsertTurn(makeTurn(sessionId, t1, false));
  assert.equal(store.getSnapshot().revisions[turnRevisionKey(sessionId, t1)], 2);
  assert.equal(findLatestUndoableTurn(store.getSnapshot(), sessionId), undefined);

  store.actions.dropSession(sessionId);
  assert.equal(store.getSnapshot().bySession[sessionId], undefined);
});

const translate: Translate = (key, params = {}) =>
  Object.entries(params).reduce(
    (s, [name, value]) => s.replaceAll(`{${name}}`, String(value)),
    String(zhCN[key as keyof typeof zhCN]),
  );
test("review drafts distinguish sessions, turns, paths, sides and ranges", () => {
  const input = {
    sessionId: newId("ses"),
    turnId: newId("trn"),
    path: "a",
    side: "old" as const,
    startLine: 1,
    endLine: 2,
  };
  const keys = [
    draftKey(input),
    draftKey({ ...input, sessionId: newId("ses") }),
    draftKey({ ...input, turnId: newId("trn") }),
    draftKey({ ...input, path: "b" }),
    draftKey({ ...input, side: "new" }),
    draftKey({ ...input, startLine: 2 }),
    draftKey({ ...input, endLine: 3 }),
  ];
  assert.equal(new Set(keys).size, keys.length);
});
test("review quote includes more than twenty lines and names the precise limit for oversized selections", () => {
  const input = {
    id: "quote",
    path: "F:/repo/long name",
    display: "long name",
    side: "old" as const,
    startLine: 4,
    endLine: 33,
    lines: Array.from({ length: 30 }, (_, i) => `line ${i + 4}`),
    comment: "fix",
    t: translate,
  };
  const english = buildReviewCommentQuote({
    ...input,
    t: (key, params = {}) =>
      Object.entries(params).reduce(
        (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
        String(enUS[key as keyof typeof enUS]),
      ),
  });
  assert.match(english.markdown, /Review comment on .*\(Old\)/);
  const quote = buildReviewCommentQuote(input);
  assert.match(quote.markdown, /改动审查批注.*旧版/);
  assert.match(quote.markdown, /line 33/);
  const large = buildReviewCommentQuote({ ...input, lines: ["first", "x".repeat(32768), ...input.lines.slice(2)] });
  assert.match(large.markdown, /仅附第 4 至 4 行/);
  assert.match(large.markdown, /@"long name"/);
  assert.ok(!large.markdown.includes("x".repeat(32768)));
});
test("buildReviewCommentQuote formats single and multi-line quotes with safe code fence", () => {
  assert.equal(formatLineRangeLabel("src/app.ts", 12, 12), "src/app.ts:12");
  assert.equal(formatLineRangeLabel("src/app.ts", 12, 18), "src/app.ts:12-18");

  const quote = buildReviewCommentQuote({
    id: "cmt-1",
    path: "D:/repo/src/app.ts",
    display: "src/app.ts",
    side: "new",
    startLine: 10,
    endLine: 11,
    lines: ["const x = ```raw```;", "return x;"],
    comment: "避免直接拼接模板字符串\n请拆成 helper",
    t: translate,
  });
  assert.equal(quote.kind, "diff-comment");
  assert.equal(quote.label, "src/app.ts:10-11");
  assert.equal(quote.detail, "避免直接拼接模板字符串");
  const parent = newId("ses"),
    child = newId("ses"),
    turnId = newId("trn");
  const restored = commentFromQuote(
    {
      ...quote,
      review: {
        sessionId: child,
        turnId,
        side: "new",
        display: "src/app.ts",
        commentOffset: quote.markdown.indexOf("避免"),
      },
    },
    parent,
  );
  assert.equal(restored?.comment, "避免直接拼接模板字符串\n请拆成 helper");
  assert.equal(restored?.sessionId, child);
  assert.equal(restored?.composerSessionId, parent);
  assert.match(quote.markdown, /~~~~/);
  assert.match(quote.markdown, /请拆成 helper/);
});

test("syncSessionCommentIds prunes inline review comments removed from composer", () => {
  const store = createChangesStore();
  const s1: SessionId = newId("ses");
  const s2: SessionId = newId("ses");
  const t1: TurnId = newId("trn");

  store.actions.addComment({
    id: "c1",
    sessionId: s1,
    turnId: t1,
    path: "D:/repo/a.ts",
    display: "a.ts",
    side: "new",
    startLine: 1,
    endLine: 1,
    comment: "fix a",
  });
  store.actions.addComment({
    id: "c2",
    sessionId: s1,
    turnId: t1,
    path: "D:/repo/b.ts",
    display: "b.ts",
    side: "new",
    startLine: 2,
    endLine: 2,
    comment: "fix b",
  });
  store.actions.addComment({
    id: "c3",
    sessionId: s2,
    turnId: t1,
    path: "D:/repo/c.ts",
    display: "c.ts",
    side: "new",
    startLine: 3,
    endLine: 3,
    comment: "other session",
  });

  store.actions.syncSessionCommentIds(s1, new Set(["c2"]));
  assert.deepEqual(
    store.getSnapshot().comments.map((c) => c.id),
    ["c2", "c3"],
  );
});

test("buildReviewEntries resolves single-turn all-files and multi-turn all-turns scopes", () => {
  const sessionId: SessionId = newId("ses");
  const t1: TurnId = newId("trn");
  const t2: TurnId = newId("trn");
  const turn1: TurnChanges = {
    ...makeTurn(sessionId, t1, true),
    files: [
      {
        path: "D:/repo/src/greet.js",
        display: "src/greet.js",
        status: "added",
        additions: 14,
        deletions: 0,
        stored: true,
        state: "applied",
        source: "tool",
      },
      {
        path: "D:/repo/test/greet.test.js",
        display: "test/greet.test.js",
        status: "added",
        additions: 24,
        deletions: 0,
        stored: true,
        state: "applied",
        source: "tool",
      },
    ],
    additions: 38,
    deletions: 0,
  };
  const turn2 = makeTurn(sessionId, t2, true);

  // Default null selection picks the latest turn and exposes all of its files.
  const latest = buildReviewEntries([turn1, turn2], null);
  assert.equal(latest.scope, "single");
  assert.equal(latest.singleTurn?.turnId, t2);
  assert.equal(latest.entries.length, 1);

  // Explicit single turn exposes every changed file in that turn together.
  const first = buildReviewEntries([turn1, turn2], t1);
  assert.equal(first.scope, "single");
  assert.deepEqual(
    first.entries.map((entry) => entry.file.display),
    ["src/greet.js", "test/greet.test.js"],
  );
  assert.equal(first.totalAdditions, 38);

  // ALL_TURNS_VALUE flattens every turn's files in chronological order.
  const all = buildReviewEntries([turn1, turn2], ALL_TURNS_VALUE);
  assert.equal(all.scope, "all");
  assert.equal(all.singleTurn, null);
  assert.equal(all.entries.length, 3);
  assert.equal(all.totalAdditions, 41);
  assert.equal(all.totalDeletions, 1);
  assert.deepEqual(
    all.entries.map((entry) => `${entry.turnIndex}:${entry.file.display}`),
    ["1:src/greet.js", "1:test/greet.test.js", "2:src/a.ts"],
  );
});

test("collapse-all toggles every file in the current scope", () => {
  const sessionId: SessionId = newId("ses");
  const t1: TurnId = newId("trn");
  const files = Array.from({ length: 15 }, (_, idx) => ({
    path: `D:/repo/file-${idx}.ts`,
    display: `file-${idx}.ts`,
    status: "added" as const,
    additions: 5,
    deletions: 0,
    stored: true,
    state: "applied" as const,
    source: "tool" as const,
  }));
  const turn: TurnChanges = {
    ...makeTurn(sessionId, t1, true),
    files,
    additions: 75,
    deletions: 0,
  };
  const { entries } = buildReviewEntries([turn], t1);
  const collapsedAll = toggleCollapseAll(entries, new Set());
  assert.equal(areAllFilesCollapsed(entries, collapsedAll), true);
  assert.equal(collapsedAll.size, 15);
  const expandedAll = toggleCollapseAll(entries, collapsedAll);
  assert.equal(areAllFilesCollapsed(entries, expandedAll), false);
  assert.equal(expandedAll.size, 0);
});

test("collapsing a loading diff cancels it, and an old reply cannot win after reopening", async () => {
  const requests: Array<{ signal: AbortSignal; resolve: (result: FileDiff) => void }> = [];
  const cache = new ReviewDiffs(
    (_sid, _tid, _path, signal) => new Promise((resolve) => requests.push({ resolve, signal })),
  );
  const file: DiffRequest = { key: "one", sessionId: newId("ses"), turnId: newId("trn"), revision: 1, path: "one" };
  cache.update([file]);
  assert.equal(cache.source.getSnapshot().get("one")?.status, "loading");
  cache.update([]);
  assert.equal(requests[0]?.signal.aborted, true);
  assert.equal(cache.source.getSnapshot().size, 0);
  cache.update([file]);
  requests[0]?.resolve({ kind: "binary", path: "one", display: "old", status: "modified" });
  await Promise.resolve();
  assert.equal(cache.source.getSnapshot().get("one")?.status, "loading");
  requests[1]?.resolve({ kind: "binary", path: "one", display: "new", status: "modified" });
  await Promise.resolve();
  const result = cache.source.getSnapshot().get("one");
  assert.equal(result?.status, "ready");
  assert.equal(result.diff.display, "new");
});

test("file diff loading limits parallelism and evicts oversized offscreen content", async () => {
  const requests = new Map<string, number>();
  let running = 0,
    peak = 0;
  const cache = new ReviewDiffs(async (_sid, _tid, path) => {
    running++;
    peak = Math.max(peak, running);
    requests.set(path, (requests.get(path) ?? 0) + 1);
    await Promise.resolve();
    running--;
    return { kind: "binary", path, display: path, status: "modified" };
  }, 512);
  const sessionId = newId("ses"),
    turnId = newId("trn");
  const items = Array.from({ length: 12 }, (_, index) => ({
    key: String(index),
    path: String(index),
    sessionId,
    turnId,
    revision: 1,
  }));
  cache.update(items);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(peak, 4);
  assert.equal(requests.size, 12);
  cache.update([]);
  cache.update(items.slice(0, 1));
  assert.equal(requests.get("0"), 2);
  cache.reset();
});

test("review helpers cover turn fallback, priority loading order and busy keys", () => {
  const sessionId: SessionId = newId("ses");
  const t1: TurnId = newId("trn");
  const staleTurn: TurnId = newId("trn");
  const turn1 = makeTurn(sessionId, t1, true);

  assert.equal(buildReviewEntries([], null).entries.length, 0);
  // ALL_TURNS_VALUE downgrades to single when only one turn exists.
  const downgraded = buildReviewEntries([turn1], ALL_TURNS_VALUE);
  assert.equal(downgraded.scope, "single");
  assert.equal(downgraded.singleTurn?.turnId, t1);
  // Stale turn id falls back to latest turn.
  assert.equal(buildReviewEntries([turn1], staleTurn).singleTurn?.turnId, t1);

  const files = Array.from({ length: 4 }, (_, i) => ({
    path: `D:/repo/f${i}.ts`,
    display: `f${i}.ts`,
    status: "added" as const,
    additions: 1,
    deletions: 0,
    stored: true,
    state: "applied" as const,
    source: "tool" as const,
  }));
  const { entries } = buildReviewEntries([{ ...turn1, files }], t1);
  const [e0, e1, e2, e3] = entries;
  assert.ok(e0 && e1 && e2 && e3);
  const ordered = orderEntriesForLoading(entries, e3.key);
  assert.deepEqual(
    ordered.map((e) => e.file.display),
    ["f3.ts", "f0.ts", "f1.ts", "f2.ts"],
  );

  assert.notEqual(formatBusyActionKey(t1, "undo"), formatBusyActionKey(t1, "undo", ["D:/repo/f0.ts"]));
});

test("clampFileListWidth & maxFileListWidthForContainer bound sidebar width safely across panel widths", () => {
  assert.equal(maxFileListWidthForContainer(0), FILE_LIST_WIDTH.max);
  assert.equal(maxFileListWidthForContainer(900), FILE_LIST_WIDTH.max);
  assert.equal(maxFileListWidthForContainer(672), 372);
  assert.equal(maxFileListWidthForContainer(360), FILE_LIST_WIDTH.min);

  assert.equal(clampFileListWidth(Number.NaN, 800), FILE_LIST_WIDTH.initial);
  assert.equal(clampFileListWidth(80, 800), FILE_LIST_WIDTH.min);
  assert.equal(clampFileListWidth(500, 900), FILE_LIST_WIDTH.max);
  assert.equal(clampFileListWidth(420, 672), 372);
  assert.equal(clampFileListWidth(263.6, 800), 264);

  // Drag direction mirrors cleanly between left-docked and right-docked file list.
  assert.equal(computeResizedFileListWidth(220, 40, "left", 800), 260);
  assert.equal(computeResizedFileListWidth(220, 40, "right", 800), 180);
  assert.equal(computeResizedFileListWidth(220, -40, "right", 800), 260);
});

test("splitFilePath preserves separators and handles trailing slashes and root paths", () => {
  assert.deepEqual(splitFilePath("src/foo/bar.ts"), { dir: "src/foo/", base: "bar.ts" });
  assert.deepEqual(splitFilePath("src\\foo\\bar.ts"), { dir: "src\\foo\\", base: "bar.ts" });
  assert.deepEqual(splitFilePath("src/foo/"), { dir: "src/", base: "foo/" });
  assert.deepEqual(splitFilePath("/"), { dir: "", base: "/" });
  assert.deepEqual(splitFilePath("README.md"), { dir: "", base: "README.md" });
});
