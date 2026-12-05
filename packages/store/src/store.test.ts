// Tests for createStore, defineStore and shallowEqual.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore } from "./create-store.ts";
import { defineStore } from "./define-store.ts";
import { watchRemoved } from "./index.ts";
import { shallowEqual } from "./shallow-equal.ts";

function counter(): { count: number; listener: () => void } {
  const state = { count: 0, listener: () => {} };
  state.listener = () => {
    state.count += 1;
  };
  return state;
}

test("sync: a change notifies before set returns; an equal value does not notify", () => {
  const store = createStore(1);
  const calls = counter();
  store.subscribe(calls.listener);
  store.set(1);
  assert.equal(calls.count, 0);
  store.set(2);
  assert.equal(calls.count, 1);
  store.update((value) => value);
  assert.equal(calls.count, 1);
  store.update((value) => value + 1);
  assert.equal(calls.count, 2);
  assert.equal(store.getSnapshot(), 3);
});

test("a custom equal suppresses notifications for equal content", () => {
  const first = { a: 1 };
  const store = createStore(first, { equal: shallowEqual });
  const calls = counter();
  store.subscribe(calls.listener);
  store.set({ a: 1 });
  assert.equal(calls.count, 0);
  assert.equal(store.getSnapshot(), first);
  store.set({ a: 2 });
  assert.equal(calls.count, 1);
});

test("microtask: the snapshot is current at once and several changes become one notification", async () => {
  const store = createStore({ a: 1 }, { notify: "microtask" });
  const calls = counter();
  store.subscribe(calls.listener);
  store.set({ a: 2 });
  store.set({ a: 3 });
  assert.equal(store.getSnapshot().a, 3);
  assert.equal(calls.count, 0);
  await Promise.resolve();
  assert.equal(calls.count, 1);
});

test("microtask: returning to the last notified value means no notification", async () => {
  const first = { a: 1 };
  const store = createStore(first, { notify: "microtask" });
  const calls = counter();
  store.subscribe(calls.listener);
  store.set({ a: 2 });
  store.set(first);
  await Promise.resolve();
  assert.equal(calls.count, 0);
});

test("function notify: the scheduler is called once per round and flush notifies once", () => {
  let pending: (() => void) | undefined;
  let scheduled = 0;
  const store = createStore(0, {
    notify: (flush) => {
      scheduled += 1;
      pending = flush;
    },
  });
  const calls = counter();
  store.subscribe(calls.listener);
  store.set(1);
  store.set(2);
  assert.equal(scheduled, 1);
  assert.equal(calls.count, 0);
  pending?.();
  assert.equal(calls.count, 1);
  store.set(3);
  assert.equal(scheduled, 2);
});

test("frame: creating a store without requestAnimationFrame throws", () => {
  assert.throws(() => createStore(0, { notify: "frame" }), /requestAnimationFrame/);
});

test("unsubscribing inside a listener does not disturb the current round; unsubscribe can be repeated", () => {
  const store = createStore(0);
  const seen: string[] = [];
  const offA = store.subscribe(() => {
    seen.push("A");
    offA();
  });
  store.subscribe(() => {
    seen.push("B");
  });
  store.set(1);
  store.set(2);
  assert.deepEqual(seen, ["A", "B", "B"]);
  assert.doesNotThrow(offA);
});

test("a throwing listener does not starve the others and its error is rethrown from a microtask", () => {
  const store = createStore(0);
  const calls = counter();
  store.subscribe(() => {
    throw new Error("listener boom");
  });
  store.subscribe(calls.listener);

  // The test runner turns a real uncaught exception into a failure, so capture the microtask instead.
  const queued: (() => void)[] = [];
  const original = globalThis.queueMicrotask;
  globalThis.queueMicrotask = (callback) => void queued.push(callback);
  try {
    store.set(1);
  } finally {
    globalThis.queueMicrotask = original;
  }

  assert.equal(calls.count, 1);
  assert.equal(queued.length, 1);
  assert.throws(() => queued[0]?.(), /listener boom/);
});

test("defineStore binds actions, starts from a fresh init and skips notification when state is returned as is", () => {
  const create = () =>
    defineStore({
      init: (): { renamingId: string | null; count: number } => ({ renamingId: null, count: 0 }),
      actions: {
        startRename: (state, id: string) => ({ ...state, renamingId: id }),
        endRename: (state) => (state.renamingId === null ? state : { ...state, renamingId: null }),
        add: (state, by: number, times: number) => ({ ...state, count: state.count + by * times }),
      },
    });
  const store = create();
  const calls = counter();
  store.subscribe(calls.listener);
  store.actions.endRename();
  assert.equal(calls.count, 0);
  store.actions.startRename("prj_1");
  store.actions.add(2, 3);
  assert.equal(calls.count, 2);
  assert.deepEqual(store.getSnapshot(), { renamingId: "prj_1", count: 6 });
  assert.deepEqual(create().getSnapshot(), { renamingId: null, count: 0 });
});

test("shallowEqual compares one level of plain objects and arrays", () => {
  const shared = { deep: true };
  assert.equal(shallowEqual(1, 1), true);
  assert.equal(shallowEqual(Number.NaN, Number.NaN), true);
  assert.equal(shallowEqual({ a: 1, b: shared }, { a: 1, b: shared }), true);
  assert.equal(shallowEqual([1, shared], [1, shared]), true);
  assert.equal(shallowEqual({ a: 1 }, { a: 2 }), false);
  assert.equal(shallowEqual({ a: 1 }, { a: 1, b: 2 }), false);
  assert.equal(shallowEqual({ a: undefined }, { b: undefined }), false);
  assert.equal(shallowEqual({ a: { deep: true } }, { a: { deep: true } }), false);
  assert.equal(shallowEqual([1, 2], [1, 2, 3]), false);
  assert.equal(shallowEqual([1], { 0: 1 }), false);
  assert.equal(shallowEqual(null, {}), false);
  assert.equal(shallowEqual(new Map(), new Map()), false);
  assert.equal(shallowEqual(new Date(0), new Date(0)), false);
});

test("watchRemoved reports removed keys once even under re-entrant updates and stops after unsubscribe", () => {
  const store = createStore<readonly string[]>(["a", "b", "c"]);
  const removed: string[] = [];
  const stop = watchRemoved(
    store,
    () => store.getSnapshot(),
    (id) => {
      removed.push(id);
      if (id === "b") store.set(["a"]);
    },
  );
  store.set(["a", "c"]);
  assert.deepEqual(removed, ["b", "c"]);
  stop();
  store.set([]);
  assert.deepEqual(removed, ["b", "c"]);
});
