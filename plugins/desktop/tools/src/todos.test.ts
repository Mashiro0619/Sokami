import assert from "node:assert/strict";
import test from "node:test";
import { diffTodoLists, summarizeTodoSnapshot } from "./todos.ts";

test("summarizeTodoSnapshot computes DSH-style primary headline and parallel activeExtra suffix", () => {
  const s = summarizeTodoSnapshot([
    { content: "Read files", status: "completed" },
    { content: "Patch parser", status: "in_progress" },
    { content: "Patch UI", status: "in_progress" },
    { content: "Patch docs", status: "in_progress" },
    { content: "Run tests", status: "pending" },
  ]);
  assert.deepEqual(s, {
    total: 5,
    completed: 1,
    inProgress: 3,
    pending: 1,
    primaryText: "Patch parser",
    activeExtra: 2,
    allCompleted: false,
  });

  const done = summarizeTodoSnapshot([{ content: "Only step", status: "completed" }]);
  assert.equal(done.allCompleted, true);
  assert.equal(done.primaryText, "Only step");
  assert.equal(done.activeExtra, 0);
});

test("diffTodoLists marks added, updated, unchanged, and removed items deterministically", () => {
  const first = diffTodoLists(null, [{ content: "A", status: "pending" }]);
  assert.deepEqual(first, [{ kind: "added", content: "A", status: "pending" }]);

  const next = diffTodoLists(
    [
      { content: "A", status: "in_progress" },
      { content: "B", status: "pending" },
      { content: "Drop me", status: "pending" },
    ],
    [
      { content: "A", status: "completed" },
      { content: "B", status: "pending" },
      { content: "C", status: "in_progress" },
    ],
  );
  assert.deepEqual(next, [
    { kind: "updated", content: "A", status: "completed", previousStatus: "in_progress" },
    { kind: "unchanged", content: "B", status: "pending" },
    { kind: "added", content: "C", status: "in_progress" },
    { kind: "removed", content: "Drop me", status: "pending" },
  ]);
});
