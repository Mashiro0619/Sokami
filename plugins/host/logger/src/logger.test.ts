// Tests for the Host plugin `logger`: real files in a temporary directory, fake ctx.platform and ctx.rpc, fake clocks.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { REDACTED, SokamiError } from "@sokami/contracts";
import { type LoggerConfig, startLogger } from "./exporter.ts";
import { formatLine, localDate, localIso, MAX_LINE_LENGTH } from "./line.ts";
import { expiredLogFiles, MAX_FILE_BYTES, openLogFile, REOPEN_DELAY_MS } from "./log-file.ts";
import { createRateLimiter, logWriteSchema, RATE_LIMIT, RATE_WINDOW_MS } from "./rpc.ts";

const START = new Date(2026, 10, 18, 14, 3, 21, 123).getTime();
const DAY_MS = 24 * 60 * 60 * 1000;

type Line = Record<string, unknown>;

function scratch(t: TestContext): string {
  const directory = mkdtempSync(join(tmpdir(), "sokami-host-logger-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function lines(directory: string, date: string): Line[] {
  return readFileSync(join(directory, `host-${date}.log`), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Line);
}

interface Method {
  params: { safeParse(raw: unknown): { success: boolean; data?: unknown } };
  handler(params: unknown, call: { connection: string; signal: AbortSignal }): unknown;
}

class FakePlatform extends Service {
  private readonly logs: string;
  constructor(ctx: Context, logs: string) {
    super(ctx, "platform");
    this.logs = logs;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: join(this.logs, "..", "data"), credentials: join(this.logs, "..", "credentials"), logs: this.logs };
  }
}

class FakeRpc extends Service {
  readonly methods = new Map<string, Method>();
  constructor(ctx: Context) {
    super(ctx, "rpc");
  }
  method(name: string, definition: Method): () => void {
    this.methods.set(name, definition);
    return () => void this.methods.delete(name);
  }
}

interface Harness {
  ctx: Context;
  logs: string;
  /** The fake wall clock; tests move it. */
  time: { now: number; clock: number };
  today(): Line[];
  /** Calls `log/write` the way the Host `rpc` does: validate, then run the handler. */
  logWrite(params: unknown, connection?: string): "written" | "invalid";
  /** What `apply` threw, if it did. */
  failure: unknown;
  unload(): Promise<void>;
}

async function mount(
  t: TestContext,
  config: Partial<LoggerConfig> = {},
  before?: (ctx: Context) => void,
): Promise<Harness> {
  const root = mkdtempSync(join(tmpdir(), "sokami-host-logger-"));
  const logs = join(root, "logs");
  const ctx = new Context();
  const time = { now: START, clock: 0 };
  let rpc: FakeRpc | undefined;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, logs);
      rpc = new FakeRpc(inner);
    },
  });
  before?.(ctx);
  const harness: Harness = {
    ctx,
    logs,
    time,
    today: () => lines(logs, localDate(time.now)),
    logWrite(params, connection = "con_1") {
      const method = rpc?.methods.get("log/write");
      assert.ok(method !== undefined, "log/write is not registered");
      const parsed = method.params.safeParse(params);
      if (!parsed.success) return "invalid";
      assert.deepEqual(method.handler(parsed.data, { connection, signal: new AbortController().signal }), {});
      return "written";
    },
    failure: undefined,
    unload: async () => {
      await fiber.dispose();
    },
  };
  const fiber = ctx.plugin({
    name: "logger",
    inject: ["platform", "rpc"],
    apply(inner: Context) {
      try {
        startLogger(
          inner,
          { level: "info", retentionDays: 14, ...config },
          { now: () => time.now, clock: () => time.clock },
        );
      } catch (error) {
        harness.failure = error;
      }
    },
  });
  await fiber;
  // One hook, so that the file is closed before its directory is removed: hooks run in the order they were
  // registered, and on Windows a directory with an open file in it cannot be removed.
  t.after(async () => {
    await harness.unload();
    rmSync(root, { recursive: true, force: true });
  });
  return harness;
}

function entry(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { ts: START, level: "error", name: "conversation", msg: "render failed", ...overrides };
}

test("the local ISO time carries milliseconds and the zone offset", () => {
  assert.match(localIso(START), /^2026-11-18T14:03:21\.123[+-]\d{2}:\d{2}$/);
  assert.equal(localDate(START), "2026-11-18");
});

test("a record becomes one JSON line with the fixed field order", () => {
  const line = formatLine({
    ts: START,
    level: "info",
    src: "host",
    name: "sessions",
    msg: "turn completed",
    fields: { n: 1 },
  });
  assert.equal(line.includes("\n"), false);
  assert.deepEqual(Object.keys(JSON.parse(line) as object), ["time", "level", "src", "name", "msg", "fields"]);
  const forwarded = formatLine({ ts: START, level: "error", src: "desktop", conn: "con_1", name: "x", msg: "y" });
  assert.deepEqual(JSON.parse(forwarded), {
    time: localIso(START),
    level: "error",
    src: "desktop",
    conn: "con_1",
    name: "x",
    msg: "y",
  });
  // Non-finite or out-of-range timestamps fall back cleanly instead of producing NaN-NaN-NaN (F-P3-06).
  assert.equal(localIso(Number.NaN).includes("NaN"), false);
  assert.equal(localIso(1e18).includes("NaN"), false);
});

test("the four argument shapes each become the documented msg and fields", async (t) => {
  const h = await mount(t);
  const logger = h.ctx.logger("shapes");
  logger.info("only a message");
  logger.info("message and fields", { sessionId: "ses_1", durationMs: 12 });
  logger.error(new Error("lone error", { cause: new Error("its cause") }));
  logger.warn("format %s", "value", 2);
  const written = h.today().filter((line) => line.name === "shapes");
  assert.deepEqual(
    written.map((line) => [line.level, line.msg]),
    [
      ["info", "only a message"],
      ["info", "message and fields"],
      // Cordis hands over the cause first, as a record of its own.
      ["error", "its cause"],
      ["error", "lone error"],
      ["warn", "format %s"],
    ],
  );
  assert.equal("fields" in (written[0] ?? {}), false);
  assert.deepEqual(written[1]?.fields, { sessionId: "ses_1", durationMs: 12 });
  const lone = written[3]?.fields as { error: Record<string, unknown> };
  assert.equal(lone.error.message, "lone error");
  assert.equal("cause" in lone.error, false);
  assert.deepEqual(written[4]?.fields, { args: ["value", 2] });
  for (const line of written) {
    assert.equal(line.src, "host");
    assert.match(String(line.time), /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/);
  }
});

test("credentials in fields and in the message are replaced before the line is written", async (t) => {
  const h = await mount(t);
  h.ctx.logger("secrets").error("request failed with Bearer abcdefghijklmnopqrstuvwxyz012345", {
    headers: { Authorization: "Bearer abcdefghijklmnopqrstuvwxyz012345", accept: "text/plain" },
    list: [{ apiKey: "sk-not-a-real-key-000000000000" }],
    error: new Error("bad key sk-abcdefghijklmnopqrstuvwxyz"),
    count: 3,
  });
  const text = readFileSync(join(h.logs, `host-${localDate(START)}.log`), "utf8");
  assert.equal(text.includes("abcdefghijklmnopqrstuvwxyz"), false);
  assert.equal(text.includes("sk-not-a-real-key"), false);
  const line = h.today().find((item) => item.name === "secrets");
  const fields = line?.fields as {
    headers: Record<string, unknown>;
    list: Record<string, unknown>[];
    error: Record<string, unknown>;
    count: number;
  };
  assert.equal(line?.msg, `request failed with Bearer ${REDACTED}`);
  assert.deepEqual(fields.headers, { Authorization: REDACTED, accept: "text/plain" });
  assert.deepEqual(fields.list, [{ apiKey: REDACTED }]);
  assert.equal(fields.error.name, "Error");
  assert.equal(fields.error.message, `bad key ${REDACTED}`);
  assert.equal(fields.count, 3);
});

test("a line that is too long, or fields that cannot be serialized, keep the record without its fields", async (t) => {
  const h = await mount(t);
  const logger = h.ctx.logger("big");
  logger.info("too long", { parts: Array.from({ length: 8 }, () => "x".repeat(10_000)) });
  logger.info("not json", {
    toJSON() {
      throw new Error("no");
    },
  });
  const written = h.today().filter((line) => line.name === "big");
  assert.deepEqual(
    written.map((line) => [line.msg, line.fields]),
    [
      ["too long", { truncated: true }],
      ["not json", { unserializable: true }],
    ],
  );
  assert.ok(
    formatLine({ ts: START, level: "info", src: "host", name: "n", msg: "m", fields: { a: "x".repeat(16_000) } })
      .length < MAX_LINE_LENGTH,
  );
});

test("level info leaves debug out; level debug writes it", async (t) => {
  const info = await mount(t);
  info.ctx.logger("levels").debug("detail");
  info.ctx.logger("levels").info("milestone");
  assert.deepEqual(
    info
      .today()
      .filter((line) => line.name === "levels")
      .map((line) => line.msg),
    ["milestone"],
  );

  const debug = await mount(t, { level: "debug" });
  debug.ctx.logger("levels").debug("detail");
  assert.deepEqual(
    debug
      .today()
      .filter((line) => line.name === "levels")
      .map((line) => [line.level, line.msg]),
    [["debug", "detail"]],
  );

  const warn = await mount(t, { level: "warn" });
  warn.ctx.logger("levels").info("milestone");
  warn.ctx.logger("levels").warn("odd");
  assert.deepEqual(
    warn.today().map((line) => line.msg),
    ["odd"],
  );
});

test("records made before the plugin started are written first, in order, with their own time", async (t) => {
  const h = await mount(t, {}, (ctx) => {
    ctx.logger("entry").info("host starting", { appVersion: "0.1.0" });
    ctx.logger("early").warn("second");
  });
  h.ctx.logger("late").info("third");
  const written = h.today();
  assert.deepEqual(
    written.map((line) => [line.name, line.msg]),
    [
      ["entry", "host starting"],
      ["early", "second"],
      ["late", "third"],
    ],
  );
  const buffered = h.ctx.logger.buffer.find((message) => message.name === "entry");
  assert.ok(buffered !== undefined);
  assert.equal(written[0]?.time, localIso(buffered.ts));
  assert.deepEqual(written[0]?.fields, { appVersion: "0.1.0" });
});

test("after the date changes records go to the new file, and expired Host log files are deleted", async (t) => {
  const h = await mount(t, { retentionDays: 2 });
  for (const name of [
    "host-2026-11-15.log",
    "host-2026-11-16.log",
    "host-2026-11-17.log",
    "main-2026-11-01.log",
    "notes.txt",
  ]) {
    writeFileSync(join(h.logs, name), "kept?\n");
  }
  h.ctx.logger("days").info("before midnight");
  h.time.now = START + DAY_MS;
  h.ctx.logger("days").info("after midnight");
  assert.deepEqual(
    lines(h.logs, "2026-11-18").map((line) => line.msg),
    ["before midnight"],
  );
  assert.deepEqual(
    lines(h.logs, "2026-11-19").map((line) => line.msg),
    ["after midnight"],
  );
  // Today is the 19th and two days are kept: the 17th stays, the 15th and 16th go; other files are not touched.
  assert.deepEqual(readdirSync(h.logs).sort(), [
    "host-2026-11-17.log",
    "host-2026-11-18.log",
    "host-2026-11-19.log",
    "main-2026-11-01.log",
    "notes.txt",
  ]);
});

test("expired files are also deleted when the plugin starts", (t) => {
  const directory = scratch(t);
  writeFileSync(join(directory, "host-2026-11-03.log"), "old\n");
  writeFileSync(join(directory, "host-2026-11-04.log"), "kept\n");
  openLogFile({ directory, retentionDays: 14, now: () => START }).close();
  assert.deepEqual(readdirSync(directory).sort(), ["host-2026-11-04.log", "host-2026-11-18.log"]);
});

test("expiredLogFiles only names Host log files older than the retention period", () => {
  const files = [
    "host-2026-11-03.log",
    "host-2026-11-04.log",
    "host-2026-11-18.log",
    "main-2026-01-01.log",
    "host-x.log",
    "host-2026-11-03.log.bak",
  ];
  assert.deepEqual(expiredLogFiles(files, START, 14), ["host-2026-11-03.log"]);
  assert.deepEqual(expiredLogFiles(files, START, 1), ["host-2026-11-03.log", "host-2026-11-04.log"]);
});

test("once the size limit is reached one warning is written and nothing after it", (t) => {
  const directory = scratch(t);
  const path = join(directory, `host-${localDate(START)}.log`);
  writeFileSync(path, Buffer.alloc(MAX_FILE_BYTES - 40, 0x20));
  const file = openLogFile({ directory, retentionDays: 14, now: () => START });
  file.write(formatLine({ ts: START, level: "info", src: "host", name: "n", msg: "does not fit any more" }));
  file.write(formatLine({ ts: START, level: "info", src: "host", name: "n", msg: "dropped" }));
  file.write("x");
  file.close();
  const tail = readFileSync(path, "utf8")
    .slice(MAX_FILE_BYTES - 40)
    .split("\n")
    .filter((line) => line !== "");
  assert.equal(tail.length, 1);
  assert.deepEqual(JSON.parse(tail[0] ?? "{}"), {
    time: localIso(START),
    level: "warn",
    src: "host",
    name: "logger",
    msg: "log file size limit reached",
  });
});

test("a failed write drops records without throwing, and the recovery says how many were lost", (t) => {
  const directory = scratch(t);
  let now = START;
  let failing = false;
  let attempts = 0;
  const file = openLogFile({
    directory,
    retentionDays: 14,
    now: () => now,
    writeSync(fd, text) {
      attempts += 1;
      if (failing) throw Object.assign(new Error("no space left on device"), { code: "ENOSPC" });
      return writeSync(fd, text);
    },
  });
  file.write("first");
  failing = true;
  file.write("lost 1");
  file.write("lost 2");
  now += REOPEN_DELAY_MS - 1;
  file.write("lost 3");
  // Only the first failure reached the disk; the file was left alone afterwards.
  assert.equal(attempts, 2);
  now += 1;
  file.write("lost 4");
  assert.equal(attempts, 3);
  failing = false;
  now += REOPEN_DELAY_MS;
  file.write("back");
  file.close();
  const text = readFileSync(join(directory, `host-${localDate(START)}.log`), "utf8")
    .split("\n")
    .filter((line) => line !== "");
  assert.equal(text[0], "first");
  assert.deepEqual(JSON.parse(text[1] ?? "{}"), {
    time: localIso(now),
    level: "warn",
    src: "host",
    name: "logger",
    msg: "log records were dropped",
    fields: { dropped: 4, code: "ENOSPC" },
  });
  assert.deepEqual(text.slice(2), ["back"]);
});

test("ctx.logger does not throw when the next day's file cannot be opened, and writing resumes later", async (t) => {
  const h = await mount(t);
  const blocker = join(h.logs, "host-2026-11-19.log");
  mkdirSync(blocker);
  h.time.now = START + DAY_MS;
  assert.doesNotThrow(() => h.ctx.logger("gone").info("lost"));
  rmSync(blocker, { recursive: true });
  h.time.now += REOPEN_DELAY_MS;
  h.ctx.logger("gone").info("back");
  const written = lines(h.logs, "2026-11-19");
  assert.deepEqual(
    written.map((line) => [line.name, line.msg]),
    [
      ["logger", "log records were dropped"],
      ["gone", "back"],
    ],
  );
  // The folder in place of the file is refused as EISDIR, whatever the platform reports for it.
  assert.deepEqual(written[0]?.fields, { dropped: 1, code: "EISDIR" });
});

test("when today's file cannot be opened the plugin fails with logger.open_failed", async (t) => {
  const blocked = scratch(t);
  mkdirSync(join(blocked, `host-${localDate(START)}.log`));
  assert.throws(() => openLogFile({ directory: blocked, retentionDays: 14, now: () => START }));

  // The same through the plugin: a folder sits where the file should be.
  const logs = join(scratch(t), "logs");
  mkdirSync(join(logs, `host-${localDate(START)}.log`), { recursive: true });
  const ctx = new Context();
  let failure: unknown;
  await ctx.plugin({
    name: "fakes",
    apply(inner: Context) {
      new FakePlatform(inner, logs);
      new FakeRpc(inner);
    },
  });
  await ctx.plugin({
    name: "logger",
    inject: ["platform", "rpc"],
    apply(inner: Context) {
      try {
        startLogger(inner, { level: "info", retentionDays: 14 }, { now: () => START, clock: () => 0 });
      } catch (error) {
        failure = error;
      }
    },
  });
  assert.ok(failure instanceof SokamiError);
  assert.equal(failure.code, "logger.open_failed");
  assert.deepEqual(failure.details, { path: logs });
});

test("the logs directory is created when it does not exist", async (t) => {
  const h = await mount(t);
  assert.equal(existsSync(join(h.logs, `host-${localDate(START)}.log`)), true);
});

test("after unloading nothing more is written and the file is closed", async (t) => {
  const h = await mount(t);
  h.ctx.logger("life").info("while loaded");
  await h.unload();
  h.ctx.logger("life").info("after unload");
  assert.deepEqual(
    h.today().map((line) => line.msg),
    ["while loaded"],
  );
  // On Windows a directory with an open file in it cannot be removed, so this proves the file is closed.
  rmSync(h.logs, { recursive: true });
  assert.equal(existsSync(h.logs), false);
});

test("log/write writes the page's entries with src, conn and the entry's own time", async (t) => {
  const h = await mount(t);
  const result = h.logWrite({
    entries: [
      entry({ ts: START - 5000, fields: { error: { name: "TypeError", message: "x" }, token: "abcdefghijkl" } }),
      entry({ level: "warn", name: "window", msg: "odd" }),
    ],
  });
  assert.equal(result, "written");
  assert.deepEqual(h.today(), [
    {
      time: localIso(START - 5000),
      level: "error",
      src: "desktop",
      conn: "con_1",
      name: "conversation",
      msg: "render failed",
      fields: { error: { name: "TypeError", message: "x" }, token: REDACTED },
    },
    { time: localIso(START), level: "warn", src: "desktop", conn: "con_1", name: "window", msg: "odd" },
  ]);
});

test("log/write leaves out entries below the configured level", async (t) => {
  const h = await mount(t, { level: "error" });
  h.logWrite({ entries: [entry({ level: "warn", msg: "odd" }), entry({ msg: "broken" })] });
  assert.deepEqual(
    h.today().map((line) => line.msg),
    ["broken"],
  );
});

test("log/write rejects params beyond the schema's limits, and then writes nothing of the batch", async (t) => {
  const h = await mount(t);
  const bad: unknown[] = [
    {},
    { entries: [] },
    { entries: Array.from({ length: 51 }, () => entry()) },
    { entries: [entry()], extra: 1 },
    { entries: [entry({ extra: 1 })] },
    { entries: [entry({ ts: 0 })] },
    { entries: [entry({ ts: 1.5 })] },
    { entries: [entry({ level: "info" })] },
    { entries: [entry({ name: "" })] },
    { entries: [entry({ name: "n".repeat(65) })] },
    { entries: [entry({ msg: "" })] },
    { entries: [entry({ msg: "m".repeat(2001) })] },
    { entries: [entry({ fields: [] })] },
    { entries: [entry({ fields: { text: "f".repeat(8192) } })] },
    { entries: [entry(), entry({ msg: "" })] },
  ];
  for (const params of bad) assert.equal(h.logWrite(params), "invalid", JSON.stringify(params).slice(0, 80));
  assert.equal(readFileSync(join(h.logs, `host-${localDate(START)}.log`), "utf8"), "");

  assert.equal(logWriteSchema.safeParse({ entries: Array.from({ length: 50 }, () => entry()) }).success, true);
  const longest = {
    entries: [entry({ name: "n".repeat(64), msg: "m".repeat(2000), fields: { text: "f".repeat(8192 - 11) } })],
  };
  assert.equal(JSON.stringify(longest.entries[0]?.fields).length, 8192);
  assert.equal(logWriteSchema.safeParse(longest).success, true);
});

test("entries beyond the rate limit are dropped, and the next accepted entry is preceded by a warning", async (t) => {
  const h = await mount(t);
  const batch = (count: number, msg: string) => ({ entries: Array.from({ length: count }, () => entry({ msg })) });
  for (let i = 0; i < 4; i += 1) h.logWrite(batch(50, "within"));
  h.time.clock = RATE_WINDOW_MS - 1;
  assert.equal(h.logWrite(batch(30, "over")), "written");
  assert.equal(h.today().length, RATE_LIMIT);
  // Another connection has its own window.
  h.logWrite(batch(1, "other connection"), "con_2");
  assert.equal(h.today().length, RATE_LIMIT + 1);

  h.time.clock = RATE_WINDOW_MS;
  h.time.now = START + RATE_WINDOW_MS;
  h.logWrite(batch(1, "next window"));
  const tail = h.today().slice(RATE_LIMIT + 1);
  assert.deepEqual(tail, [
    {
      time: localIso(START + RATE_WINDOW_MS),
      level: "warn",
      src: "host",
      name: "logger",
      msg: "desktop log entries dropped",
      fields: { connection: "con_1", dropped: 30 },
    },
    { time: localIso(START), level: "error", src: "desktop", conn: "con_1", name: "conversation", msg: "next window" },
  ]);
});

test("the rate limiter reports a connection that never came back when another one opens a window", () => {
  let clock = 0;
  const reports: [string, number][] = [];
  const limiter = createRateLimiter(
    () => clock,
    (connection, dropped) => void reports.push([connection, dropped]),
  );
  for (let i = 0; i < RATE_LIMIT; i += 1) assert.equal(limiter.take("con_1"), true);
  assert.equal(limiter.take("con_1"), false);
  assert.equal(limiter.take("con_1"), false);
  clock = RATE_WINDOW_MS - 1;
  assert.equal(limiter.take("con_2"), true);
  assert.deepEqual(reports, []);
  clock = RATE_WINDOW_MS;
  assert.equal(limiter.take("con_3"), true);
  assert.deepEqual(reports, [["con_1", 2]]);
  // The window is fixed: it began with the first accepted entry, not with the last one.
  clock = RATE_WINDOW_MS + 5;
  assert.equal(limiter.take("con_1"), true);
  assert.deepEqual(reports, [["con_1", 2]]);
});
