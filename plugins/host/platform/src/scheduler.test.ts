// Unit tests for HostScheduler (#284): foreground-priority yielding, cross-service concurrency bounds,
// per-lane serialization, fairness anti-starvation ceiling, cancellation, and shutdown disposal.

import assert from "node:assert/strict";
import { test } from "node:test";
import { createHostScheduler } from "./scheduler.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("yieldForForeground pauses background work during active foreground calls and resumes after grace window", async () => {
  const scheduler = createHostScheduler({ foregroundGraceMs: 25, maxYieldMs: 500 });
  const order: string[] = [];

  const releaseFg = scheduler.beginForeground("session/readPage");
  assert.equal(scheduler.stats().activeForeground, 1);

  const bgTask = (async () => {
    order.push("bg-before-yield");
    await scheduler.yieldForForeground();
    order.push("bg-after-yield");
  })();

  await sleep(15);
  assert.deepEqual(order, ["bg-before-yield"]);

  order.push("fg-done");
  releaseFg();
  assert.equal(scheduler.stats().activeForeground, 0);

  await bgTask;
  assert.deepEqual(order, ["bg-before-yield", "fg-done", "bg-after-yield"]);
  assert.equal(scheduler.stats().yieldCount, 1);
  assert.ok(scheduler.stats().totalYieldMs >= 10);
  scheduler.dispose();
});

test("yieldForForeground enforces maxYieldMs fairness ceiling so sustained foreground never starves background work", async () => {
  const scheduler = createHostScheduler({ foregroundGraceMs: 50, maxYieldMs: 35 });
  const releaseFg = scheduler.beginForeground("long/call");
  const t0 = performance.now();
  await scheduler.yieldForForeground();
  const elapsed = performance.now() - t0;
  releaseFg();

  assert.ok(elapsed >= 25 && elapsed < 250, `expected fairness wake near 35ms, got ${elapsed}ms`);
  assert.equal(scheduler.stats().yieldCount, 1);
  scheduler.dispose();
});

test("runBackground enforces global cross-service concurrency cap and per-lane serialization", async () => {
  const scheduler = createHostScheduler({ maxConcurrentBackground: 2, maxPerLane: 1, foregroundGraceMs: 0 });
  let activeTotal = 0;
  let maxActiveTotal = 0;
  const activeByLane = new Map<string, number>();
  const maxByLane = new Map<string, number>();

  const makeJob = (lane: string, durationMs: number) =>
    scheduler.runBackground(lane, async () => {
      activeTotal += 1;
      maxActiveTotal = Math.max(maxActiveTotal, activeTotal);
      const laneNow = (activeByLane.get(lane) ?? 0) + 1;
      activeByLane.set(lane, laneNow);
      maxByLane.set(lane, Math.max(maxByLane.get(lane) ?? 0, laneNow));
      await sleep(durationMs);
      activeByLane.set(lane, (activeByLane.get(lane) ?? 1) - 1);
      activeTotal -= 1;
      return lane;
    });

  const results = await Promise.all([
    makeJob("search-backfill", 30),
    makeJob("search-backfill", 20),
    makeJob("memory-sync", 30),
    makeJob("resource-gc", 25),
    makeJob("memory-distill", 20),
  ]);

  assert.equal(results.length, 5);
  assert.ok(maxActiveTotal <= 2, `global concurrency exceeded 2: ${maxActiveTotal}`);
  for (const [lane, max] of maxByLane) {
    assert.equal(max, 1, `lane ${lane} concurrency exceeded 1: ${max}`);
  }
  assert.equal(scheduler.stats().activeBackground, 0);
  assert.equal(scheduler.stats().queuedBackground, 0);
  scheduler.dispose();
});

test("queued and yielding background tasks abort cleanly on caller signal and dispose", async () => {
  const scheduler = createHostScheduler({ maxConcurrentBackground: 1, foregroundGraceMs: 0, maxYieldMs: 500 });
  const blocker = Promise.withResolvers<void>();
  const running = scheduler.runBackground("search-backfill", async () => {
    await blocker.promise;
    return "done";
  });
  await sleep(5);

  const ac = new AbortController();
  const queued = scheduler.runBackground("memory-sync", async () => "never", { signal: ac.signal });
  ac.abort(new Error("caller cancelled"));
  await assert.rejects(queued, /caller cancelled/);

  const queuedOnDispose = scheduler.runBackground("resource-gc", async () => "never");
  scheduler.dispose();
  await assert.rejects(queuedOnDispose, /Host scheduler disposed/);
  blocker.resolve();
  assert.equal(await running, "done");
});

test("F-P2-01: pumpQueue defers starting queued background jobs while foreground is busy", async () => {
  const scheduler = createHostScheduler({ maxConcurrentBackground: 1, foregroundGraceMs: 0, maxYieldMs: 500 });
  const blocker = Promise.withResolvers<void>();
  let secondStarted = false;

  const first = scheduler.runBackground("lane-a", async () => {
    await blocker.promise;
  });
  await sleep(5);
  const second = scheduler.runBackground("lane-b", async () => {
    secondStarted = true;
  });
  await sleep(5);

  const endFg = scheduler.beginForeground();
  blocker.resolve();
  await first;
  await sleep(15);
  assert.equal(secondStarted, false, "queued background job must not start while foreground is active");

  endFg();
  await second;
  assert.equal(secondStarted, true);
  scheduler.dispose();
});
