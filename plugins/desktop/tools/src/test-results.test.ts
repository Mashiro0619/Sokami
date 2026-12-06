import assert from "node:assert/strict";
import test from "node:test";
import { parseTestResults } from "./test-results.ts";

test("parseTestResults parses node --test spec output with suites, Chinese names, skip, and failure stack", () => {
  const raw = [
    "Exit code 1",
    "▶ 权限守卫",
    "  ✔ 允许工作区只读命令 (2.1ms)",
    "  ✖ 拒绝越界删除 (4.5ms)",
    "  ﹣ 暂未启用测试 (0.2ms) # SKIP",
    "✖ 权限守卫 (7.0ms)",
    "✔ 独立用例 (1.0ms)",
    "ℹ tests 4",
    "ℹ suites 1",
    "ℹ pass 2",
    "ℹ fail 1",
    "ℹ cancelled 0",
    "ℹ skipped 1",
    "ℹ todo 0",
    "ℹ duration_ms 148.5",
    "",
    "✖ failing tests:",
    "",
    "test at plugins/host/permissions/src/permissions.test.ts:42:1",
    "✖ 拒绝越界删除 (4.5ms)",
    "  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:",
    "      at TestContext.<anonymous> (file:///D:/Project/Sokami/plugins/host/permissions/src/permissions.test.ts:45:10)",
  ].join("\n");

  const parsed = parseTestResults(raw);
  assert.ok(parsed !== null);
  assert.equal(parsed.runner, "node");
  assert.equal(parsed.summaryOnly, false);
  assert.deepEqual(parsed.summary, { total: 4, passed: 2, failed: 1, skipped: 1, durationMs: 148.5 });
  assert.equal(parsed.suites.length, 2);
  assert.equal(parsed.suites[0]?.name, "权限守卫");
  assert.equal(parsed.suites[0]?.failed, 1);
  assert.equal(parsed.suites[0]?.skipped, 1);
  const failed = parsed.suites[0]?.tests.find((t) => t.status === "failed");
  assert.ok(failed?.error?.includes("AssertionError"));
  assert.ok(failed?.error?.includes("permissions.test.ts:45:10"));
});

test("parseTestResults parses node --test TAP output", () => {
  const raw = [
    "TAP version 13",
    "ok 1 - passes quickly",
    "  ---",
    "  duration_ms: 1.5",
    "  ...",
    "not ok 2 - fails check",
    "  ---",
    "  duration_ms: 3.2",
    "  error: 'boom'",
    "  ...",
    "ok 3 - pending case # SKIP",
    "1..3",
    "# tests 3",
    "# pass 1",
    "# fail 1",
    "# skipped 1",
    "# duration_ms 12.0",
  ].join("\n");

  const parsed = parseTestResults(raw);
  assert.ok(parsed !== null);
  assert.equal(parsed.runner, "node");
  assert.deepEqual(parsed.summary, { total: 3, passed: 1, failed: 1, skipped: 1, durationMs: 12 });
  assert.equal(parsed.suites[0]?.tests[1]?.error?.includes("boom"), true);
});

test("parseTestResults parses Vitest output and links failure block", () => {
  const raw = [
    " \x1b[32m✓\x1b[0m src/math.test.ts (2 tests) 14ms",
    "   ✓ adds numbers 2ms",
    "   × divides by zero 5ms",
    "",
    "⎯⎯⎯⎯ Failed Tests 1 ⎯⎯⎯⎯",
    " FAIL  src/math.test.ts > divides by zero",
    "AssertionError: expected Infinity to be 0",
    "    at src/math.test.ts:19:5",
    "⎯⎯⎯⎯⎯⎯⎯⎯",
    " Test Files  1 failed (1)",
    "      Tests  1 failed | 1 passed (2)",
    "   Duration  412ms",
  ].join("\n");

  const parsed = parseTestResults(raw);
  assert.ok(parsed !== null);
  assert.equal(parsed.runner, "vitest");
  assert.deepEqual(parsed.summary, { total: 2, passed: 1, failed: 1, skipped: 0, durationMs: 412 });
  assert.equal(parsed.suites[0]?.name, "src/math.test.ts");
  assert.equal(parsed.suites[0]?.tests[1]?.error?.includes("src/math.test.ts:19:5"), true);
});

test("parseTestResults parses Jest output", () => {
  const raw = [
    "PASS src/ok.test.ts (0.4 s)",
    "  ✓ works (2 ms)",
    "FAIL src/bad.test.ts",
    "  ● suite › rejects invalid",
    "    Error: bad input",
    "      at Object.<anonymous> (src/bad.test.ts:12:9)",
    "Test Suites: 1 failed, 1 passed, 2 total",
    "Tests:       1 failed, 1 passed, 2 total",
    "Time:        1.25 s",
  ].join("\n");

  const parsed = parseTestResults(raw);
  assert.ok(parsed !== null);
  assert.equal(parsed.runner, "jest");
  assert.deepEqual(parsed.summary, { total: 2, passed: 1, failed: 1, skipped: 0, durationMs: 1250 });
  assert.equal(parsed.suites.length, 2);
  assert.equal(parsed.suites[1]?.tests[0]?.status, "failed");
});

test("parseTestResults parses Pytest verbose and quiet summaries", () => {
  const verbose = [
    "==== test session starts ====",
    "tests/test_api.py::test_ok PASSED [ 50%]",
    "tests/test_api.py::test_fail FAILED [100%]",
    "==== FAILURES ====",
    "____ test_fail ____",
    "    assert 1 == 2",
    "E   AssertionError: assert 1 == 2",
    "==== 1 failed, 1 passed in 0.84s ====",
  ].join("\n");

  const p1 = parseTestResults(verbose);
  assert.ok(p1 !== null);
  assert.equal(p1.runner, "pytest");
  assert.equal(p1.summary.failed, 1);
  assert.equal(p1.summary.passed, 1);
  assert.equal(p1.summary.durationMs, 840);
  assert.ok(p1.suites[0]?.tests[1]?.error?.includes("AssertionError"));

  const quiet = "....\n==== 4 passed in 0.12s ====";
  const p2 = parseTestResults(quiet);
  assert.ok(p2 !== null);
  assert.equal(p2.runner, "pytest");
  assert.equal(p2.summaryOnly, true);
  assert.equal(p2.summary.passed, 4);
});

test("parseTestResults parses Go, Cargo, and Gradle outputs", () => {
  const goOut = [
    "=== RUN   TestAdd",
    "--- PASS: TestAdd (0.00s)",
    "=== RUN   TestSub",
    "    math_test.go:18: want 2, got 3",
    "--- FAIL: TestSub (0.01s)",
    "FAIL",
    "FAIL\texample.com/app/math\t0.15s",
  ].join("\n");
  const go = parseTestResults(goOut);
  assert.ok(go !== null);
  assert.equal(go.runner, "go");
  assert.equal(go.summary.failed, 1);
  assert.equal(go.summary.passed, 1);
  assert.ok(go.suites[0]?.tests[1]?.error?.includes("math_test.go:18"));

  const cargoOut = [
    "running 3 tests",
    "test core::a ... ok",
    "test core::b ... ignored",
    "test core::c ... FAILED",
    "---- core::c stdout ----",
    "thread 'core::c' panicked at src/lib.rs:9:5:",
    "boom",
    "failures:",
    "    core::c",
    "test result: FAILED. 1 passed; 1 failed; 1 ignored; 0 measured; 0 filtered out; finished in 0.25s",
  ].join("\n");
  const cargo = parseTestResults(cargoOut);
  assert.ok(cargo !== null);
  assert.equal(cargo.runner, "cargo");
  assert.deepEqual(cargo.summary, { total: 3, passed: 1, failed: 1, skipped: 1, durationMs: 250 });
  assert.ok(cargo.suites[0]?.tests[2]?.error?.includes("src/lib.rs:9:5"));

  const gradleOut = [
    "com.mashiro.sokami.core.EngineTest > runsLoop() PASSED",
    "com.mashiro.sokami.core.EngineTest > rejectsBadUrl() FAILED",
    "    java.lang.AssertionError: expected false",
    "        at com.mashiro.sokami.core.EngineTest.rejectsBadUrl(EngineTest.kt:30)",
    "2 tests completed, 1 failed",
  ].join("\n");
  const gradle = parseTestResults(gradleOut);
  assert.ok(gradle !== null);
  assert.equal(gradle.runner, "gradle");
  assert.deepEqual(gradle.summary, { total: 2, passed: 1, failed: 1, skipped: 0 });
  assert.ok(gradle.suites[0]?.tests[1]?.error?.includes("EngineTest.kt:30"));
});

test("parseTestResults returns null on ordinary non-test command outputs", () => {
  assert.equal(parseTestResults("On branch main\nnothing to commit, working tree clean"), null);
  assert.equal(parseTestResults("Packages: +12\nDone in 1.2s using pnpm v12.21.0"), null);
  assert.equal(parseTestResults("TypeError: boom\n    at foo (src/a.ts:1:1)\n    at bar (src/b.ts:2:2)"), null);
});
