import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import type { Item, SessionContent, ToolCallItem, Turn } from "@sokami/host-sessions/protocol";
import { RPC_CODE, RpcError } from "@sokami/rpc";
import type { SokamiRemoteClient } from "./rpc-client.ts";
import { prependPage, SessionTimeline } from "./session-timeline.ts";

const id = newId("ses");
const turn: Turn = { id: newId("trn"), startedAt: 0, status: "running" };
const tool: ToolCallItem = {
  type: "toolCall",
  id: newId("itm"),
  stepId: newId("stp"),
  toolName: "read",
  callId: "test",
  startedAt: 1,
  cwd: ".",
  arguments: {},
  status: "running",
  outputPreview: "one",
};
const live: SessionContent = { seq: 20, subscriptionCursor: 1, turns: [{ turn, items: [tool] }] };
const cursor = { generation: 2, beforeSeq: 10 };
const peer = (request: (method: string, params: unknown) => Promise<unknown>) =>
  ({ request }) as Pick<SokamiRemoteClient, "request">;
const stale = () => new RpcError(RPC_CODE.application, "stale", { code: "session.history_stale" });
const delta = (subscriptionCursor: number, text: string) => ({
  method: "item/delta" as const,
  data: {
    sessionId: id,
    turnId: turn.id,
    itemId: tool.id,
    delta: { type: "tool.delta" as const, text },
    subscriptionCursor,
  },
});

test("older timeline-only pages keep the newest version of an overlapping checkpoint", () => {
  const c = {
    id: newId("itm"),
    afterTurnId: turn.id,
    afterSeq: 20,
    firstKeptSeq: 1,
    status: "completed" as const,
    trigger: "manual" as const,
    mode: "prefix_replay" as const,
    summary: "latest",
    readFiles: [],
    modifiedFiles: [],
    createdAt: 20,
  };
  const older = { ...c, id: newId("itm"), afterSeq: 10 };
  const merged = prependPage(
    { ...live, compactions: [c], olderCursor: cursor },
    { seq: 20, turns: [], compactions: [older, { ...c, summary: "obsolete" }] },
  );
  assert.deepEqual(merged.compactions, [older, c]);
  assert.deepEqual(merged.turns, live.turns);
});

test("same-turn paging deduplicates overlap without rolling back newer state or sequence", () => {
  const first: Item = { id: newId("itm"), type: "userMessage", startedAt: 1, completedAt: 1, text: "hello" };
  const page: SessionContent = {
    seq: 31,
    turns: [{ turn, items: [first, { ...tool, outputPreview: "old" }], partialEnd: true }],
  };
  const tail: SessionContent = { ...live, turns: [{ turn, items: [tool], partialStart: true }], olderCursor: cursor };
  const joined = prependPage(tail, page);
  const middle = prependPage(tail, {
    ...page,
    turns: [{ turn, items: [first], partialStart: true, partialEnd: true }],
  });
  assert.equal(middle.turns[0]?.partialStart, true);
  assert.equal(middle.turns[0]?.partialEnd, undefined);
  assert.deepEqual(joined, { ...live, turns: [{ turn, items: [first, tool] }] });
});
test("subscription replays only unseen changes; 1000 deltas notify the live item once and skip shell renders", async () => {
  const pending = Promise.withResolvers<SessionContent>();
  const frames = new Set<() => void>();
  const store = new SessionTimeline((fn) => {
    frames.add(fn);
    return () => frames.delete(fn);
  });
  const opened = store.open(
    peer(async () => pending.promise),
    id,
  );
  store.notify(delta(1, "one"));
  store.notify(delta(2, "two"));
  pending.resolve(live);
  await opened;
  let itemRenders = 0;
  let shellRenders = 0;
  store.observe(tool.id, () => itemRenders++);
  store.subscribe(() => shellRenders++);
  const before = store.getSnapshot();
  for (let i = 3; i < 1003; i++) store.notify(delta(i, "!"));
  assert.equal(frames.size, 1);
  for (const frame of [...frames]) frame();
  assert.equal((store.live(tool) as ToolCallItem).outputPreview, `onetwo${"!".repeat(1000)}`);
  assert.equal(itemRenders, 1);
  assert.equal(shellRenders, 0);
  assert.equal(store.getSnapshot(), before);
  store.notify(delta(1003, "old"));
  const final: Item = { ...tool, status: "completed", completedAt: 8, outputPreview: "done" };
  store.notify({
    method: "item/completed",
    data: { sessionId: id, turnId: turn.id, item: final, seq: 34, subscriptionCursor: 1004 },
  });
  for (const frame of [...frames]) frame();
  assert.equal(store.live(final), final);
  assert.equal(store.getSnapshot().content?.seq, 34);
});
test("a complete changed turn replaces a split suffix in chronological order", async () => {
  const store = new SessionTimeline();
  const done = { ...turn, status: "completed" as const };
  const user: Item = { id: newId("itm"), type: "userMessage", startedAt: 0, completedAt: 0, text: "request" };
  const client = peer(async (_, params) =>
    "afterSeq" in (params as object)
      ? { seq: 22, turns: [{ turn: done, items: [user, tool] }] }
      : { seq: 20, olderCursor: cursor, turns: [{ turn: done, items: [tool], partialStart: true }] },
  );
  await store.open(client, id);
  store.disconnect();
  await store.open(client, id);
  assert.deepEqual(store.getSnapshot().content?.turns, [{ turn: done, items: [user, tool] }]);
});
test("incremental reconnect preserves paging; stale cursors and a missed structural event reload only this session", async () => {
  const history: SessionContent = {
    seq: 20,
    subscriptionCursor: 1,
    turns: [{ turn: { ...turn, status: "completed" }, items: [] }],
    olderCursor: cursor,
  };
  let requests = 0;
  const store = new SessionTimeline();
  const client = peer(async (method, params) => {
    if (method === "session/readPage") throw stale();
    if (++requests === 2) {
      assert.deepEqual(params, { sessionId: id, afterSeq: 20 });
      return { seq: 21, turns: [], subscriptionCursor: 0 };
    }
    assert.deepEqual(params, { sessionId: id });
    return history;
  });
  await store.open(client, id);
  store.disconnect();
  await store.open(client, id);
  assert.equal(store.getSnapshot().content?.olderCursor, cursor);
  await store.older(() => assert.fail());
  assert.equal(requests, 3);
  store.notify(delta(4, "missed"));
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 4);
  store.rewound(id);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(requests, 5);
});
test("switching back restores a completed page immediately and discards it on removal or Host change", async () => {
  const store = new SessionTimeline();
  const first = {
    ...live,
    turns: [{ turn: { ...turn, status: "completed" as const }, items: [] }],
    olderCursor: cursor,
  };
  const client = peer(async () => first);
  await store.open(client, id);
  await store.open(client, newId("ses"));
  const delta = Promise.withResolvers<SessionContent>();
  const returning = store.open(
    peer(async (_, params) => {
      assert.deepEqual(params, { sessionId: id, afterSeq: first.seq });
      return delta.promise;
    }),
    id,
  );
  assert.equal(store.getSnapshot().content, first);
  delta.resolve({ seq: first.seq, turns: [] });
  await returning;
  assert.equal(store.getSnapshot().content?.olderCursor, cursor);
  store.reset();
  store.remove(id);
  await store.open(
    peer(async (_, params) => {
      assert.deepEqual(params, { sessionId: id });
      return first;
    }),
    id,
  );
  store.clear();
  assert.equal(store.getSnapshot().content, null);
});

test("late subscriptions, older pages and deferred contents cannot replace another session", async () => {
  const pending = Promise.withResolvers<SessionContent>();
  const store = new SessionTimeline();
  const slow = store.open(
    peer(async () => pending.promise),
    id,
  );
  const second = newId("ses");
  const client = peer(async (method) =>
    method === "session/subscribe" ? { ...live, olderCursor: cursor } : pending.promise,
  );
  await store.open(client, second);
  const page = store.older(() => assert.fail());
  const full = store.readItem(turn.id, { ...tool, deferred: { version: 3, bytes: 100 } }, new AbortController().signal);
  await store.open(
    peer(async () => ({ seq: 70, turns: [] })),
    newId("ses"),
  );
  pending.resolve({ seq: 5, turns: [] });
  assert.equal(await slow, false);
  await page;
  assert.equal(await full, null);
  assert.equal(store.getSnapshot().content?.seq, 70);
});
test("deferred content uses Host offsets and invalidates the subscription on history change", async () => {
  const store = new SessionTimeline();
  const item = { ...tool, deferred: { version: 2, bytes: 100 } };
  const payload = JSON.stringify(tool);
  const seen: number[] = [];
  let loads = 0;
  await store.open(
    peer(async (method, params) => {
      if (method === "session/subscribe") {
        loads++;
        return live;
      }
      if (seen.length === 2) throw stale();
      seen.push((params as { offset: number }).offset);
      return seen.length === 1
        ? { chunk: payload.slice(0, 9), nextOffset: 9 }
        : { chunk: payload.slice(9), nextOffset: null };
    }),
    id,
  );
  const signal = new AbortController().signal;
  assert.deepEqual(await store.readItem(turn.id, item, signal), tool);
  assert.deepEqual(seen, [0, 9]);
  assert.equal(await store.readItem(turn.id, item, signal), null);
  assert.equal(loads, 2);
});
