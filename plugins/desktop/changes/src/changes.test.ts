// Unit tests for `@sokami/desktop-changes` store, undo target resolution, and inline review comment quoting.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type SessionId, type TurnId } from "@sokami/contracts";
import type { TurnChanges } from "@sokami/host-changes/protocol";
import {
  buildReviewCommentQuote,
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
    sideLabel: "新版",
  });
  assert.equal(quote.kind, "diff-comment");
  assert.equal(quote.label, "src/app.ts:10-11");
  assert.equal(quote.detail, "避免直接拼接模板字符串");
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
