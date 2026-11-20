// Tests for the desktop plugin `logger`: entry.ts and forwarder.ts against a fake ctx.host and a fake clock.

import assert from "node:assert/strict";
import { test } from "node:test";
import { REDACTED } from "@sokami/contracts";
import type { LogEntry } from "@sokami/host-logger/protocol";
import { RPC_CODE, RpcError } from "@sokami/rpc";
import { readRecord, redactParts, toLogEntry } from "./entry.ts";
import { BATCH_INTERVAL_MS, BATCH_SIZE, createForwarder, type Forwarder, QUEUE_CAPACITY } from "./forwarder.ts";

const TS = 1_795_000_000_000;

function entryOf(args: readonly unknown[], level: "warn" | "error" = "error", name = "conversation"): LogEntry {
  return toLogEntry({ ts: TS, level, name, ...readRecord(args) });
}

test("the four argument shapes give the same msg and fields as on the Host", () => {
  assert.deepEqual(entryOf(["only a message"]), {
    ts: TS,
    level: "error",
    name: "conversation",
    msg: "only a message",
  });
  assert.deepEqual(entryOf(["with fields", { sessionId: "ses_1", n: 2 }], "warn").fields, { sessionId: "ses_1", n: 2 });
  const lone = entryOf([new Error("lone error", { cause: new Error("its cause") })]);
  assert.equal(lone.msg, "lone error");
  const error = lone.fields?.error as Record<string, unknown>;
  assert.equal(error.name, "Error");
  assert.equal(error.message, "lone error");
  assert.equal("cause" in error, false);
  assert.deepEqual(entryOf(["format %s", "value", 2]), {
    ts: TS,
    level: "error",
    name: "conversation",
    msg: "format %s",
    fields: { args: ["value", 2] },
  });
  assert.deepEqual(entryOf([42]).fields, { args: [42] });
});

test("credentials are replaced in the message and in the fields", () => {
  const parts = readRecord([
    "request failed with Bearer abcdefghijklmnopqrstuvwxyz012345",
    {
      headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz012345" },
      error: new Error("key sk-abcdefghijklmnopqrstuvwxyz"),
    },
  ]);
  assert.equal(parts.msg, `request failed with Bearer ${REDACTED}`);
  const fields = parts.fields as { headers: Record<string, unknown>; error: Record<string, unknown> };
  assert.deepEqual(fields.headers, { Authorization: REDACTED });
  assert.equal(fields.error.message, `key ${REDACTED}`);
  // What the console gets is already a plain object, not the Error.
  assert.equal(fields.error instanceof Error, false);
});

test("name and msg are cut to the Host's limits, and empty ones are replaced", () => {
  const long = toLogEntry({ ts: TS, level: "warn", name: "n".repeat(65), msg: "m".repeat(2001), fields: undefined });
  assert.equal(long.name.length, 64);
  assert.equal(long.msg.length, 2000);
  const exact = toLogEntry({ ts: TS, level: "warn", name: "n".repeat(64), msg: "m".repeat(2000), fields: undefined });
  assert.equal(exact.name.length, 64);
  assert.equal(exact.msg.length, 2000);
  const empty = toLogEntry({ ts: TS, level: "warn", name: "", msg: "", fields: undefined });
  assert.equal(empty.name, "unknown");
  assert.equal(empty.msg, "(empty)");
  assert.equal("fields" in empty, false);
});

test("fields whose JSON text is longer than 8192 characters are replaced", () => {
  // {"text":"…"} is 11 characters around the value.
  const fits = toLogEntry({ ts: TS, level: "error", name: "n", msg: "m", fields: { text: "f".repeat(8192 - 11) } });
  assert.equal(JSON.stringify(fits.fields).length, 8192);
  const over = toLogEntry({ ts: TS, level: "error", name: "n", msg: "m", fields: { text: "f".repeat(8193 - 11) } });
  assert.deepEqual(over.fields, { truncated: true });
});

test("what is sent is always expressible as JSON", () => {
  const cyclic: Record<string, unknown> = { a: 1 };
  cyclic.self = cyclic;
  const entry = entryOf([
    "odd fields",
    {
      fn: () => 1,
      big: 12345678901234567890n,
      error: new TypeError("broken"),
      missing: undefined,
      nan: Number.NaN,
      cyclic,
    },
  ]);
  const fields = entry.fields as Record<string, unknown>;
  assert.deepEqual(structuredClone(fields), fields);
  assert.equal("fn" in fields, false);
  assert.equal("missing" in fields, false);
  assert.equal(fields.big, "12345678901234567890");
  assert.equal(fields.nan, null);
  assert.equal((fields.error as Record<string, unknown>).name, "TypeError");
  // redact() cuts a cycle off at its depth limit, so the fields stay serializable.
  assert.equal(JSON.stringify(fields).includes("[Truncated]"), true);

  const throwing = toLogEntry({
    ts: TS,
    level: "error",
    name: "n",
    msg: "m",
    fields: {
      toJSON() {
        throw new Error("no");
      },
    },
  });
  assert.deepEqual(throwing.fields, { unserializable: true });
});

test("an uncaught value that is not an Error is forwarded as it is", () => {
  const entry = toLogEntry({
    ts: TS,
    level: "error",
    name: "window",
    ...redactParts("unhandled rejection", { error: "just text" }),
  });
  assert.deepEqual(entry, {
    ts: TS,
    level: "error",
    name: "window",
    msg: "unhandled rejection",
    fields: { error: "just text" },
  });
});

interface Call {
  entries: LogEntry[];
  resolve(): void;
  reject(error: unknown): void;
}

interface Harness {
  forwarder: Forwarder;
  calls: Call[];
  /** Moves the fake clock forward and runs the timers that came due. */
  advance(ms: number): void;
  timers(): number;
  failures: unknown[];
  host: { state: string; plugins: string[] };
}

function harness(): Harness {
  const calls: Call[] = [];
  const failures: unknown[] = [];
  const host = { state: "connected", plugins: ["platform", "rpc", "logger"] };
  let now = 0;
  let pending: { at: number; run: () => void }[] = [];
  const forwarder = createForwarder({
    host: {
      request(_method, params) {
        const { promise, resolve, reject } = Promise.withResolvers<unknown>();
        calls.push({ entries: params.entries, resolve: () => resolve({}), reject });
        return promise;
      },
      connection: { getSnapshot: () => ({ state: host.state }) },
      get plugins() {
        return host.plugins;
      },
    },
    setTimer(run, ms) {
      const timer = { at: now + ms, run };
      pending.push(timer);
      return () => {
        pending = pending.filter((item) => item !== timer);
      };
    },
    printFailure: (error) => void failures.push(error),
  });
  return {
    forwarder,
    calls,
    advance(ms) {
      now += ms;
      const due = pending.filter((item) => item.at <= now);
      pending = pending.filter((item) => item.at > now);
      for (const item of due) item.run();
    },
    timers: () => pending.length,
    failures,
    host,
  };
}

function numbered(n: number): LogEntry {
  return { ts: TS + n, level: "error", name: "test", msg: `entry ${n}` };
}

/** Lets the promise reactions of a settled request run. */
async function settle(): Promise<void> {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function closed(): RpcError {
  return new RpcError(RPC_CODE.application, "Connection closed", { code: "protocol.connection_closed" });
}

test("entries pushed within the interval go out as one request, in order", async () => {
  const h = harness();
  h.forwarder.connected();
  h.forwarder.push(numbered(1));
  h.forwarder.push(numbered(2));
  h.advance(BATCH_INTERVAL_MS - 1);
  h.forwarder.push(numbered(3));
  assert.equal(h.calls.length, 0);
  assert.equal(h.timers(), 1);
  h.advance(1);
  assert.equal(h.calls.length, 1);
  assert.deepEqual(
    h.calls[0]?.entries.map((entry) => entry.msg),
    ["entry 1", "entry 2", "entry 3"],
  );
  h.calls[0]?.resolve();
  await settle();
  // Nothing is left, so no timer is started.
  assert.equal(h.timers(), 0);
});

test("a batch carries at most 50 entries, and only one request is in flight", async () => {
  const h = harness();
  h.forwarder.connected();
  for (let i = 1; i <= 120; i += 1) h.forwarder.push(numbered(i));
  h.advance(BATCH_INTERVAL_MS);
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.entries.length, BATCH_SIZE);
  // The first request has not been answered: time alone does not send a second one.
  h.advance(BATCH_INTERVAL_MS * 3);
  assert.equal(h.calls.length, 1);
  h.calls[0]?.resolve();
  await settle();
  assert.equal(h.calls.length, 1);
  h.advance(BATCH_INTERVAL_MS);
  assert.equal(h.calls.length, 2);
  assert.equal(h.calls[1]?.entries[0]?.msg, "entry 51");
  h.calls[1]?.resolve();
  await settle();
  h.advance(BATCH_INTERVAL_MS);
  assert.deepEqual(
    h.calls[2]?.entries.map((entry) => entry.msg),
    Array.from({ length: 20 }, (_unused, i) => `entry ${101 + i}`),
  );
});

test("the 201st entry is dropped, and the count is reported once there is room again", async () => {
  const h = harness();
  h.forwarder.connected();
  for (let i = 1; i <= QUEUE_CAPACITY + 3; i += 1) h.forwarder.push(numbered(i));
  h.advance(BATCH_INTERVAL_MS);
  // The batch in flight still counts against the capacity.
  h.forwarder.push(numbered(204));
  h.calls[0]?.resolve();
  await settle();
  h.forwarder.push(numbered(205));
  for (let round = 1; round < 5; round += 1) {
    h.advance(BATCH_INTERVAL_MS);
    h.calls[round]?.resolve();
    await settle();
  }
  const sent = h.calls.flatMap((call) => call.entries);
  assert.equal(sent.length, QUEUE_CAPACITY + 2);
  assert.equal(sent[QUEUE_CAPACITY - 1]?.msg, "entry 200");
  assert.deepEqual(sent[QUEUE_CAPACITY], {
    ts: TS + 205,
    level: "warn",
    name: "logger",
    msg: "log queue overflowed",
    fields: { dropped: 4 },
  });
  assert.equal(sent[QUEUE_CAPACITY + 1]?.msg, "entry 205");
});

test("while disconnected nothing is sent; the next handshake sends at once", () => {
  const h = harness();
  h.forwarder.connected();
  h.host.state = "disconnected";
  h.forwarder.push(numbered(1));
  h.forwarder.push(numbered(2));
  assert.equal(h.timers(), 0);
  h.advance(BATCH_INTERVAL_MS * 5);
  assert.equal(h.calls.length, 0);
  h.host.state = "connected";
  h.forwarder.connected();
  // No waiting for the interval.
  assert.equal(h.calls.length, 1);
  assert.equal(h.calls[0]?.entries.length, 2);
});

test("a batch that failed with a closed connection is sent again after the next handshake", async () => {
  const h = harness();
  h.forwarder.connected();
  h.forwarder.push(numbered(1));
  h.advance(BATCH_INTERVAL_MS);
  h.host.state = "disconnected";
  h.calls[0]?.reject(closed());
  await settle();
  h.forwarder.push(numbered(2));
  assert.equal(h.timers(), 0);
  assert.deepEqual(h.failures, []);
  h.host.state = "connected";
  h.forwarder.connected();
  assert.deepEqual(
    h.calls[1]?.entries.map((entry) => entry.msg),
    ["entry 1", "entry 2"],
  );
});

test("a batch that failed for another reason is dropped and printed once", async () => {
  const h = harness();
  h.forwarder.connected();
  h.forwarder.push(numbered(1));
  h.advance(BATCH_INTERVAL_MS);
  h.forwarder.push(numbered(2));
  const failure = new RpcError(RPC_CODE.invalidParams, "Invalid params");
  h.calls[0]?.reject(failure);
  await settle();
  assert.deepEqual(h.failures, [failure]);
  // The rest of the queue still goes out.
  h.advance(BATCH_INTERVAL_MS);
  assert.deepEqual(
    h.calls[1]?.entries.map((entry) => entry.msg),
    ["entry 2"],
  );
});

test("without a Host logger nothing is requested; forwarding resumes when a later handshake has one", async () => {
  const h = harness();
  h.forwarder.push(numbered(1));
  h.host.plugins = ["platform", "rpc"];
  h.forwarder.connected();
  h.forwarder.push(numbered(2));
  h.advance(BATCH_INTERVAL_MS * 3);
  assert.equal(h.calls.length, 0);
  assert.equal(h.timers(), 0);
  h.host.plugins = ["platform", "rpc", "logger"];
  h.forwarder.connected();
  assert.equal(h.calls.length, 0);
  h.forwarder.push(numbered(3));
  h.advance(BATCH_INTERVAL_MS);
  assert.deepEqual(
    h.calls[0]?.entries.map((entry) => entry.msg),
    ["entry 3"],
  );
  h.calls[0]?.resolve();
  await settle();
});

test("entries pushed before the first handshake is looked at go out with it", () => {
  const h = harness();
  h.forwarder.push(numbered(1));
  h.forwarder.push(numbered(2));
  h.forwarder.connected();
  assert.deepEqual(
    h.calls[0]?.entries.map((entry) => entry.msg),
    ["entry 1", "entry 2"],
  );
});

test("flush cancels the timer and sends what is left, batch by batch", async () => {
  const h = harness();
  h.forwarder.connected();
  for (let i = 1; i <= 70; i += 1) h.forwarder.push(numbered(i));
  assert.equal(h.timers(), 1);
  const flushed = h.forwarder.flush();
  assert.equal(h.timers(), 0);
  await settle();
  assert.equal(h.calls[0]?.entries.length, BATCH_SIZE);
  h.calls[0]?.resolve();
  await settle();
  assert.equal(h.calls[1]?.entries.length, 20);
  h.calls[1]?.resolve();
  await flushed;
  // Nothing is accepted afterwards.
  h.forwarder.push(numbered(71));
  h.forwarder.connected();
  h.advance(BATCH_INTERVAL_MS);
  assert.equal(h.calls.length, 2);
});

test("flush gives up the rest when a batch fails, and sends nothing while disconnected", async () => {
  const h = harness();
  h.forwarder.connected();
  for (let i = 1; i <= 70; i += 1) h.forwarder.push(numbered(i));
  const flushed = h.forwarder.flush();
  await settle();
  h.calls[0]?.reject(new RpcError(RPC_CODE.internalError, "Internal error"));
  await flushed;
  assert.equal(h.calls.length, 1);
  assert.equal(h.failures.length, 1);

  const offline = harness();
  offline.forwarder.connected();
  offline.host.state = "disconnected";
  offline.forwarder.push(numbered(1));
  await offline.forwarder.flush();
  assert.equal(offline.calls.length, 0);
});

test("flush waits for the request that is already in flight", async () => {
  const h = harness();
  h.forwarder.connected();
  for (let i = 1; i <= 60; i += 1) h.forwarder.push(numbered(i));
  h.advance(BATCH_INTERVAL_MS);
  let done = false;
  const flushed = h.forwarder.flush().then(() => {
    done = true;
  });
  await settle();
  assert.equal(done, false);
  assert.equal(h.calls.length, 1);
  h.calls[0]?.resolve();
  await settle();
  assert.equal(h.calls[1]?.entries.length, 10);
  h.calls[1]?.resolve();
  await flushed;
  assert.equal(done, true);
});
