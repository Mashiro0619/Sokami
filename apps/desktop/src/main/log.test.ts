// Tests for the main process log: the line format, the date change, the size limit, retention, failed writes.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  expiredLogFiles,
  formatConsoleLine,
  formatLine,
  localDate,
  localIso,
  MAX_FILE_BYTES,
  openMainLog,
} from "./log.ts";

function scratch(): string {
  return mkdtempSync(join(tmpdir(), "sokami-log-"));
}

function lines(directory: string, file: string): Record<string, unknown>[] {
  return readFileSync(join(directory, file), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const NOON = new Date(2026, 10, 18, 14, 3, 20, 412);

test("the local ISO time carries milliseconds and the zone offset", () => {
  assert.match(localIso(NOON), /^2026-11-18T14:03:20\.412[+-]\d{2}:\d{2}$/);
  assert.equal(localDate(NOON), "2026-11-18");
});

test("a record becomes one JSON line with the fixed field order", () => {
  const line = formatLine(NOON, "info", "host", "host running", { pid: 18244 });
  assert.deepEqual(Object.keys(JSON.parse(line) as object), ["time", "level", "src", "name", "msg", "fields"]);
  assert.deepEqual(JSON.parse(line), {
    time: localIso(NOON),
    level: "info",
    src: "main",
    name: "host",
    msg: "host running",
    fields: { pid: 18244 },
  });
  assert.equal("fields" in (JSON.parse(formatLine(NOON, "info", "main", "main exiting")) as object), false);
});

test("fields are redacted before they are written", () => {
  const line = formatLine(NOON, "warn", "host", "host stderr", { apiKey: "sk-abcdefghijklmnopqrstuvwxyz012345" });
  assert.equal(line.includes("sk-abcdefghijklmnopqrstuvwxyz012345"), false);
});

test("fields that cannot be serialized do not lose the record", () => {
  const fields = {
    broken: {
      toJSON() {
        throw new Error("no");
      },
    },
  };
  const parsed = JSON.parse(formatLine(NOON, "error", "main", "x", fields)) as { fields: unknown };
  assert.deepEqual(parsed.fields, { unserializable: true });
});

test("the console line is readable and marks the main process", () => {
  assert.equal(
    formatConsoleLine(NOON, "info", "host", "host running", { pid: 1 }),
    '14:03:20.412 INFO  main:host host running {"pid":1}',
  );
  assert.equal(formatConsoleLine(NOON, "error", "main", "boom"), "14:03:20.412 ERROR main:main boom");
});

test("records go to the file of the day they are written on", () => {
  const directory = scratch();
  let now = new Date(2026, 10, 18, 23, 59, 59);
  const log = openMainLog({ directory, now: () => now });
  log.info("main", "before midnight");
  now = new Date(2026, 10, 19, 0, 0, 1);
  log.info("main", "after midnight");
  log.close();
  assert.deepEqual(
    lines(directory, "main-2026-11-18.log").map((record) => record.msg),
    ["before midnight"],
  );
  assert.deepEqual(
    lines(directory, "main-2026-11-19.log").map((record) => record.msg),
    ["after midnight"],
  );
});

test("every record is also handed to the console writer when one is given", () => {
  const written: string[] = [];
  const log = openMainLog({ directory: scratch(), now: () => NOON, writeConsole: (line) => void written.push(line) });
  log.warn("ipc", "ipc rejected", { channel: "c" });
  log.close();
  assert.deepEqual(written, ['14:03:20.412 WARN  main:ipc ipc rejected {"channel":"c"}\n']);
});

test("files older than the retention period are deleted at start and on a date change, and only main logs", () => {
  const directory = scratch();
  for (const name of [
    "main-2026-11-03.log",
    "main-2026-11-04.log",
    "main-2026-11-05.log",
    "host-2026-01-01.log",
    "main-notes.txt",
  ]) {
    writeFileSync(join(directory, name), "");
  }
  let now = new Date(2026, 10, 18, 12);
  const log = openMainLog({ directory, now: () => now });
  assert.deepEqual(readdirSync(directory).sort(), [
    "host-2026-01-01.log",
    "main-2026-11-04.log",
    "main-2026-11-05.log",
    "main-2026-11-18.log",
    "main-notes.txt",
  ]);
  now = new Date(2026, 10, 19, 12);
  log.info("main", "next day");
  log.close();
  assert.equal(readdirSync(directory).includes("main-2026-11-04.log"), false);
  assert.equal(readdirSync(directory).includes("main-2026-11-05.log"), true);
});

test("retention keeps exactly the last fourteen days", () => {
  const today = new Date(2026, 10, 18);
  assert.deepEqual(expiredLogFiles(["main-2026-11-03.log", "main-2026-11-04.log", "main-2026-13-99.log.bak"], today), [
    "main-2026-11-03.log",
  ]);
});

test("at the size limit one last warning is written and the rest of the day is dropped", () => {
  const directory = scratch();
  const file = join(directory, "main-2026-11-18.log");
  writeFileSync(file, "x".repeat(MAX_FILE_BYTES - 200));
  let now = NOON;
  const log = openMainLog({ directory, now: () => now });
  log.info("main", "does not fit", { text: "y".repeat(300) });
  log.info("main", "dropped");
  const tail = readFileSync(file, "utf8").slice(MAX_FILE_BYTES - 200);
  assert.deepEqual(
    tail
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => (JSON.parse(line) as { msg: string }).msg),
    ["log file size limit reached"],
  );
  now = new Date(2026, 10, 19, 9);
  log.info("main", "next day is written");
  log.close();
  assert.deepEqual(
    lines(directory, "main-2026-11-19.log").map((record) => record.msg),
    ["next day is written"],
  );
  rmSync(file);
});

test("opening fails when the directory does not exist", () => {
  assert.throws(() => openMainLog({ directory: join(scratch(), "missing") }));
});

test("opening fails when a folder sits where today's file should be", () => {
  const directory = scratch();
  mkdirSync(join(directory, `main-${localDate(NOON)}.log`));
  assert.throws(() => openMainLog({ directory, now: () => NOON }));
  rmSync(directory, { recursive: true });
});
