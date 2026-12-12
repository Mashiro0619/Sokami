import assert from "node:assert/strict";
import { test } from "node:test";
import { ChangesDiffQueue } from "./diff-queue.ts";

test("interactive diffs overtake counts, cancelled requests skip blob reads, only text view gets hunks", async () => {
  const queue = new ChangesDiffQueue(100);
  const reads: string[] = [];
  const gate = Promise.withResolvers<void>();
  const before = Buffer.from("prefix旧\r\nend\r\n").subarray(6);
  const after = Buffer.from("新\nend\n");
  const read = (path: string) => async () => {
    reads.push(path);
    return { before, after };
  };
  const abort = new AbortController();
  try {
    const head = queue.compute(
      "a",
      async () => {
        await gate.promise;
        return null;
      },
      true,
    );
    const counts = queue.compute("b", read("b"), true);
    const cancelled = queue.compute("c", read("c"), false, abort.signal);
    const diff = queue.compute("d", read("d"), false);
    abort.abort();
    await assert.rejects(cancelled, { name: "AbortError" });
    gate.resolve();
    assert.equal(await head, null);
    const result = await diff;
    assert.ok(result && !result.binary);
    assert.deepEqual(result.hunks[0]?.lines, ["-旧", "+新", " end"]);
    assert.deepEqual(await counts, { binary: false, hunks: [], coarse: false, additions: 1, deletions: 1 });
    assert.deepEqual(reads, ["d", "b"]);
    assert.equal(before.toString(), "旧\r\nend\r\n");
    assert.deepEqual(await queue.compute("n", async () => ({ before: null, after: Buffer.from([1, 0]) }), false), {
      binary: true,
    });
  } finally {
    await queue.close();
  }
});

test("late cancelled work cannot complete another diff and close rejects outstanding requests", async () => {
  const queue = new ChangesDiffQueue(100);
  const abort = new AbortController();
  const pair = { before: null, after: Buffer.from("new\n") };
  const read = async () => pair;
  try {
    const old = queue.compute(
      "old",
      async () => ({ before: Buffer.from("other\n"), after: null }),
      false,
      abort.signal,
    );
    const next = queue.compute("next", read, false);
    await Promise.resolve(); // Start the Worker and post the first request.
    abort.abort();
    await assert.rejects(old, { name: "AbortError" });
    const result = await next;
    assert.ok(result && !result.binary);
    assert.deepEqual(result.hunks[0]?.lines, ["+new"]);
    const gate = Promise.withResolvers<void>();
    const a = queue.compute(
      "closed",
      async () => {
        await gate.promise;
        return pair;
      },
      true,
    );
    const b = queue.compute("pending", read, false);
    const checked = Promise.all([assert.rejects(a, /closed/), assert.rejects(b, /closed/)]);
    await queue.close();
    gate.resolve();
    await checked;
    await assert.rejects(queue.compute("after", read, false), /closed/);
  } finally {
    await queue.close();
  }
});
