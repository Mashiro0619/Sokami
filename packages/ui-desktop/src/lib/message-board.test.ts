import assert from "node:assert/strict";
import { test } from "node:test";
import { boardWorkspaces, createBoardDrafts, mergeBoard } from "./message-board.ts";

test("an earlier page keeps fresh roster metadata and a new tail without joining across a gap", () => {
  const snapshot = (rows: number[], revision = 1, team = "A") => ({
    team: { id: team },
    revision,
    messages: rows.map((seq) => ({ seq })),
    hasMoreMessages: rows[0] !== 1,
  });
  const now = snapshot([4, 5, 7, 8], 2);
  const loaded = mergeBoard(now, snapshot([1, 2]), 4);
  assert.deepEqual(loaded, snapshot([1, 2, 4, 5, 7, 8], 2));
  assert.equal(mergeBoard(loaded, snapshot([1, 2]), 4), loaded);
  assert.equal(mergeBoard(loaded, snapshot([1, 2], 2, "B"), 1), loaded);
  const refreshed = mergeBoard(loaded, snapshot([7, 8, 9], 3));
  assert.deepEqual(refreshed, snapshot([1, 2, 4, 5, 7, 8, 9], 3));
  assert.deepEqual(mergeBoard(refreshed, snapshot([11, 12])), snapshot([11, 12]));
});

test("board drafts survive re-entry and ambiguous delivery; receipts only clear the submitted revision", async () => {
  const data = new Map<string, string>();
  const storage = () => ({
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  });
  const open = (origin = "local") => createBoardDrafts(origin, storage, (error) => assert.fail(String(error)));
  const first = open();
  first.edit("a", "draft");
  first.edit("b", "other");
  const request = first.read("a").requestId;
  assert.equal(await first.send("a", async () => false), false);
  const next = open();
  assert.equal(next.read("a").requestId, request);
  assert.equal(open("different").read("a").text, "");
  const confirm = Promise.withResolvers<boolean>();
  const sending = next.send("a", async (body, id) => {
    assert.equal(id, request);
    assert.equal(body, "draft");
    return confirm.promise;
  });
  assert.equal(await next.send("a", async () => assert.fail()), false);
  next.edit("a", "new");
  confirm.resolve(true);
  assert.equal(await sending, true);
  assert.equal(open().read("a").text, "new");
  assert.equal(await next.send("a", async () => true), true);
  assert.equal(open().read("a").text, "");
  assert.equal(open().read("b").text, "other");
});

test("board workspace users reflect current bindings, excluding removed members and isolating unknown locations", () => {
  const members = ["owner", "borrower", "main", "missing", "removed"].map((name) => ({
    name,
    sessionId: name,
    state: name === "removed" ? "killed" : "waiting",
  }));
  const shared = { id: "wt", path: "F:/w", branch: "topic" };
  const sessions = ["owner", "borrower", "main"].map((id) => ({
    id,
    projectId: "p",
    ...(id === "main" ? {} : { worktree: shared }),
  }));
  const groups = boardWorkspaces(members, sessions, "p", "F:/p");
  assert.deepEqual(
    groups.map((g) => [g.kind, g.path, g.names]),
    [
      ["worktree", "F:/w", ["owner", "borrower"]],
      ["project", "F:/p", ["main"]],
      ["unknown", null, ["missing"]],
    ],
  );
});
