// Tests for the argument parsing and the data directory rule of scripts/run-app.ts.

import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { parseArgs, resolveDataDir } from "./run-app.ts";

test("the mode is required and must be dev or start", () => {
  assert.deepEqual(parseArgs(["dev"]), { mode: "dev", data: undefined });
  assert.deepEqual(parseArgs(["start"]), { mode: "start", data: undefined });
  assert.throws(() => parseArgs([]), /usage:/);
  assert.throws(() => parseArgs(["build"]), /usage:/);
});

test("--data takes a name, in either spelling", () => {
  assert.deepEqual(parseArgs(["dev", "--data", "empty"]), { mode: "dev", data: "empty" });
  assert.deepEqual(parseArgs(["start", "--data=w01-check.a"]), { mode: "start", data: "w01-check.a" });
});

test("--data without a name, given twice, or with a path is rejected", () => {
  assert.throws(() => parseArgs(["dev", "--data"]), /needs a name/);
  assert.throws(() => parseArgs(["dev", "--data="]), /needs a name/);
  assert.throws(() => parseArgs(["dev", "--data", "a", "--data", "b"]), /given twice/);
  for (const path of ["..", "../other", "a/b", "a\\b", "C:\\Users", ".hidden", "a b"]) {
    assert.throws(() => parseArgs(["dev", "--data", path]), /not a path/, path);
  }
});

test("any other argument is rejected", () => {
  assert.throws(() => parseArgs(["dev", "--watch"]), /unknown argument: --watch/);
  assert.throws(() => parseArgs(["dev", "extra"]), /unknown argument: extra/);
});

const ROOT = process.platform === "win32" ? "F:\\work\\sokami\\dev" : "/tmp/sokami-dev";
const ELSEWHERE = process.platform === "win32" ? "F:\\elsewhere" : "/tmp/sokami-elsewhere";
const RELATIVE = process.platform === "win32" ? "relative\\dir" : "relative/dir";

test("without --data the directory is <dev data root>/default", () => {
  assert.equal(resolveDataDir(undefined, { SOKAMI_DEV_DATA_ROOT: ROOT }), join(ROOT, "default"));
});

test("--data picks another directory under the dev data root, also when SOKAMI_HOME is set", () => {
  assert.equal(resolveDataDir("empty", { SOKAMI_DEV_DATA_ROOT: ROOT }), join(ROOT, "empty"));
  assert.equal(resolveDataDir("empty", { SOKAMI_DEV_DATA_ROOT: ROOT, SOKAMI_HOME: ELSEWHERE }), join(ROOT, "empty"));
});

test("a SOKAMI_HOME that is already set is used as it is when no name is given", () => {
  assert.equal(resolveDataDir(undefined, { SOKAMI_HOME: ELSEWHERE }), ELSEWHERE);
  assert.equal(resolveDataDir(undefined, { SOKAMI_HOME: ELSEWHERE, SOKAMI_DEV_DATA_ROOT: ROOT }), ELSEWHERE);
  assert.throws(() => resolveDataDir(undefined, { SOKAMI_HOME: RELATIVE }), /absolute path/);
});

test("with neither variable the script fails instead of using the installed app's data", () => {
  assert.throws(() => resolveDataDir(undefined, {}), /SOKAMI_DEV_DATA_ROOT is not set/);
  assert.throws(() => resolveDataDir("empty", { SOKAMI_HOME: ELSEWHERE }), /SOKAMI_DEV_DATA_ROOT is not set/);
  assert.throws(() => resolveDataDir(undefined, { SOKAMI_DEV_DATA_ROOT: "relative" }), /absolute path/);
});
