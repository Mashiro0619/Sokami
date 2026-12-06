// Pure multi-runner test output parser (zero React / Node imports).
// Supports node --test (spec & TAP), Vitest, Jest, Pytest, Go test, Cargo test, and Gradle/JUnit.

import { stripAnsi } from "./stack-trace.ts";

export type TestRunnerKind = "node" | "vitest" | "jest" | "pytest" | "go" | "cargo" | "gradle";

export type TestCaseStatus = "passed" | "failed" | "skipped";

export interface ParsedTestCase {
  readonly name: string;
  readonly status: TestCaseStatus;
  readonly durationMs?: number;
  readonly error?: string;
}

export interface ParsedTestSuite {
  readonly name: string;
  readonly tests: readonly ParsedTestCase[];
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly durationMs?: number;
}

export interface ParsedTestSummary {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly skipped: number;
  readonly durationMs?: number;
}

export interface ParsedTestResults {
  readonly runner: TestRunnerKind;
  readonly suites: readonly ParsedTestSuite[];
  readonly summary: ParsedTestSummary;
  /** True when only runner summary lines were found (e.g. quiet mode). */
  readonly summaryOnly: boolean;
  readonly truncated: boolean;
}

const MAX_SCAN_LINES = 6000;
const MAX_CASES = 1000;
const MAX_ERROR_CHARS = 8000;

/** Fast pre-filter avoiding line splitting on ordinary non-test shell outputs. */
const QUICK_TEST_HINT_RE =
  /(?:ℹ\s*tests\s+\d+|TAP version 13|#\s*tests\s+\d+|Test Files\s+\d+|Test Suites:\s+|test result:\s+(?:ok|FAILED)\.|--- (?:PASS|FAIL|SKIP):|test session starts|tests completed,\s+\d+\s+failed|\b\d+\s+(?:passed|failed)(?:,\s+\d+\s+(?:passed|failed|skipped|warnings?|errors?|xfailed))*\s+in\s+[\d.]+s|\b>\s+.+\s+(?:PASSED|FAILED|SKIPPED)\b|^(?:ok|FAIL)\s+\S+\s+[\d.]+s)/m;

export function mightContainTestResults(rawText: string): boolean {
  if (rawText.length < 12) return false;
  return QUICK_TEST_HINT_RE.test(rawText);
}

function parseDurationMs(valueStr: string, unitRaw: string): number | undefined {
  const n = Number.parseFloat(valueStr);
  if (!Number.isFinite(n) || n < 0) return undefined;
  const unit = unitRaw.toLowerCase();
  if (unit === "ms") return n;
  if (unit === "s") return n * 1000;
  if (unit === "m") return n * 60_000;
  return undefined;
}

function clipError(text: string): string {
  const trimmed = text.trimEnd();
  if (trimmed.length <= MAX_ERROR_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_ERROR_CHARS)}\n…`;
}

function countSuite(name: string, tests: readonly ParsedTestCase[], durationMs?: number): ParsedTestSuite {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const t of tests) {
    if (t.status === "passed") passed += 1;
    else if (t.status === "failed") failed += 1;
    else skipped += 1;
  }
  return {
    name,
    tests,
    passed,
    failed,
    skipped,
    ...(durationMs === undefined ? {} : { durationMs }),
  };
}

function summarizeSuites(suites: readonly ParsedTestSuite[]): ParsedTestSummary {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  for (const s of suites) {
    passed += s.passed;
    failed += s.failed;
    skipped += s.skipped;
  }
  return { total: passed + failed + skipped, passed, failed, skipped };
}

function nonNegInt(raw: string | undefined): number {
  if (raw === undefined || raw === "") return 0;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n >= 0 ? n : 0;
}

// --- 1. node --test (spec) ---
function tryParseNodeSpec(lines: readonly string[]): ParsedTestResults | null {
  let sumTests: number | null = null;
  let sumPass = 0;
  let sumFail = 0;
  let sumSkipped = 0;
  let sumCancelled = 0;
  let sumTodo = 0;
  let sumDurationMs: number | undefined;

  for (const line of lines) {
    const trimmed = line.trim();
    const m = /^ℹ\s+(tests|suites|pass|fail|cancelled|skipped|todo|duration_ms)\s+([\d.]+)\s*$/.exec(trimmed);
    if (m === null) continue;
    const key = m[1];
    const val = m[2] ?? "0";
    if (key === "tests") sumTests = nonNegInt(val);
    else if (key === "pass") sumPass = nonNegInt(val);
    else if (key === "fail") sumFail = nonNegInt(val);
    else if (key === "cancelled") sumCancelled = nonNegInt(val);
    else if (key === "skipped") sumSkipped = nonNegInt(val);
    else if (key === "todo") sumTodo = nonNegInt(val);
    else if (key === "duration_ms") {
      const d = Number.parseFloat(val);
      if (Number.isFinite(d) && d >= 0) sumDurationMs = d;
    }
  }

  if (sumTests === null) return null;

  // Collect failure details from the trailing `✖ failing tests:` section.
  const failingDetails = new Map<string, string[]>();
  const failSectionIdx = lines.findIndex((line) => line.trim() === "✖ failing tests:");
  if (failSectionIdx !== -1) {
    let currentName: string | null = null;
    let currentLocation: string | null = null;
    let buf: string[] = [];
    const flush = (): void => {
      if (currentName !== null) {
        const body = [currentLocation, ...buf].filter((x): x is string => x !== null && x.trim() !== "").join("\n");
        const list = failingDetails.get(currentName) ?? [];
        list.push(clipError(body));
        failingDetails.set(currentName, list);
      }
      currentName = null;
      currentLocation = null;
      buf = [];
    };

    for (let i = failSectionIdx + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      const trimmed = line.trim();
      if (trimmed.startsWith("test at ")) {
        flush();
        currentLocation = trimmed;
        continue;
      }
      const titleMatch = /^✖\s+(.+?)(?:\s+\(([\d.]+)(ms|s)\))?\s*$/.exec(trimmed);
      if (titleMatch !== null && !line.startsWith("    ")) {
        if (currentName !== null) flush();
        currentName = titleMatch[1]?.trim() ?? "";
        continue;
      }
      if (currentName !== null) {
        buf.push(line);
      }
    }
    flush();
  }

  const scanEnd = failSectionIdx === -1 ? lines.length : failSectionIdx;
  const suiteStack: { indent: number; name: string }[] = [];
  const suiteMap = new Map<string, ParsedTestCase[]>();
  const suiteOrder: string[] = [];
  let caseCount = 0;
  let truncated = false;

  const pushCase = (suiteName: string, tc: ParsedTestCase): void => {
    if (caseCount >= MAX_CASES) {
      truncated = true;
      return;
    }
    caseCount += 1;
    let arr = suiteMap.get(suiteName);
    if (arr === undefined) {
      arr = [];
      suiteMap.set(suiteName, arr);
      suiteOrder.push(suiteName);
    }
    arr.push(tc);
  };

  for (let i = 0; i < scanEnd; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("ℹ ")) continue;
    const indent = line.length - line.trimStart().length;

    const suiteStart = /^▶\s+(.+?)\s*$/.exec(trimmed);
    if (suiteStart !== null) {
      while (suiteStack.length > 0 && (suiteStack.at(-1)?.indent ?? 0) >= indent) {
        suiteStack.pop();
      }
      suiteStack.push({ indent, name: suiteStart[1]?.trim() ?? "" });
      continue;
    }

    const rowMatch = /^([✔✖﹣-])\s+(.+?)(?:\s+\(([\d.]+)(ms|s)\))?(?:\s+#\s*(SKIP|TODO).*)?\s*$/.exec(trimmed);
    if (rowMatch === null) continue;
    const sym = rowMatch[1];
    const name = rowMatch[2]?.trim() ?? "";
    const dur =
      rowMatch[3] !== undefined && rowMatch[4] !== undefined ? parseDurationMs(rowMatch[3], rowMatch[4]) : undefined;
    const tag = rowMatch[5];

    // Closing summary line of an open `▶ suite` block (`✔ suite name (12ms)` at same indent).
    const topSuite = suiteStack.at(-1);
    if (topSuite !== undefined && indent === topSuite.indent && name === topSuite.name) {
      suiteStack.pop();
      continue;
    }
    while (suiteStack.length > 0 && (suiteStack.at(-1)?.indent ?? 0) >= indent) {
      suiteStack.pop();
    }

    const status: TestCaseStatus =
      tag === "SKIP" || tag === "TODO" || sym === "﹣" || sym === "-" ? "skipped" : sym === "✖" ? "failed" : "passed";
    const suiteName = suiteStack.map((s) => s.name).join(" › ");
    let error: string | undefined;
    if (status === "failed") {
      const queue = failingDetails.get(name);
      if (queue !== undefined && queue.length > 0) {
        error = queue.shift();
      }
    }
    pushCase(suiteName, {
      name,
      status,
      ...(dur === undefined ? {} : { durationMs: dur }),
      ...(error !== undefined && error !== "" ? { error } : {}),
    });
  }

  // If failure details existed without matching spec header lines (e.g. truncated top), append them.
  for (const [name, errors] of failingDetails) {
    for (const err of errors) {
      pushCase("", { name, status: "failed", ...(err !== "" ? { error: err } : {}) });
    }
  }

  const suites = suiteOrder.map((name) => countSuite(name, suiteMap.get(name) ?? []));
  const effectiveFail = sumFail + sumCancelled;
  const effectiveSkip = sumSkipped + sumTodo;
  const total = sumTests > 0 ? sumTests : sumPass + effectiveFail + effectiveSkip;
  return {
    runner: "node",
    suites,
    summary: {
      total,
      passed: sumPass,
      failed: effectiveFail,
      skipped: effectiveSkip,
      ...(sumDurationMs === undefined ? {} : { durationMs: sumDurationMs }),
    },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

// --- 2. TAP (node --test --test-reporter=tap) ---
function tryParseTap(lines: readonly string[]): ParsedTestResults | null {
  const hasHeader = lines.some((l) => l.trim() === "TAP version 13");
  let sumTests: number | null = null;
  let sumPass = 0;
  let sumFail = 0;
  let sumSkip = 0;
  let sumDur: number | undefined;
  for (const line of lines) {
    const t = line.trim();
    const m = /^#\s+(tests|pass|fail|cancelled|skipped|todo|duration_ms)\s+([\d.]+)\s*$/.exec(t);
    if (m === null) continue;
    if (m[1] === "tests") sumTests = nonNegInt(m[2]);
    else if (m[1] === "pass") sumPass = nonNegInt(m[2]);
    else if (m[1] === "fail" || m[1] === "cancelled") sumFail += nonNegInt(m[2]);
    else if (m[1] === "skipped" || m[1] === "todo") sumSkip += nonNegInt(m[2]);
    else if (m[1] === "duration_ms") {
      const d = Number.parseFloat(m[2] ?? "");
      if (Number.isFinite(d)) sumDur = d;
    }
  }
  if (!hasHeader && sumTests === null) return null;

  const tests: ParsedTestCase[] = [];
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const m = /^(ok|not ok)\s+\d+\s*-\s*(.+?)\s*$/.exec(line);
    if (m === null) continue;
    const rawName = m[2] ?? "";
    const isSkip = /#\s*(?:SKIP|TODO)\b/i.test(rawName);
    const name = rawName.replace(/\s+#\s*(?:SKIP|TODO).*$/i, "").trim();
    const status: TestCaseStatus = isSkip ? "skipped" : m[1] === "not ok" ? "failed" : "passed";
    let durationMs: number | undefined;
    let error: string | undefined;
    if (lines[i + 1]?.trim() === "---") {
      const yamlLines: string[] = [];
      let j = i + 2;
      while (j < lines.length && lines[j]?.trim() !== "...") {
        const yl = lines[j] ?? "";
        const dm = /^\s*duration_ms:\s*([\d.]+)\s*$/.exec(yl);
        if (dm !== null) {
          const d = Number.parseFloat(dm[1] ?? "");
          if (Number.isFinite(d)) durationMs = d;
        }
        yamlLines.push(yl.replace(/^\s{2}/, ""));
        j += 1;
      }
      if (status === "failed" && yamlLines.length > 0) {
        error = clipError(yamlLines.join("\n"));
      }
      i = j;
    }
    if (tests.length < MAX_CASES) {
      tests.push({
        name,
        status,
        ...(durationMs === undefined ? {} : { durationMs }),
        ...(error === undefined ? {} : { error }),
      });
    } else {
      truncated = true;
    }
  }
  if (tests.length === 0 && sumTests === null) return null;
  const suites = tests.length > 0 ? [countSuite("", tests)] : [];
  const derived = summarizeSuites(suites);
  return {
    runner: "node",
    suites,
    summary: {
      total: sumTests ?? derived.total,
      passed: sumTests !== null ? sumPass : derived.passed,
      failed: sumTests !== null ? sumFail : derived.failed,
      skipped: sumTests !== null ? sumSkip : derived.skipped,
      ...(sumDur === undefined ? {} : { durationMs: sumDur }),
    },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

// --- 3. Vitest & Jest ---
function parseCountBucket(text: string): { passed: number; failed: number; skipped: number; total: number | null } {
  let passed = 0;
  let failed = 0;
  let skipped = 0;
  const pm = /(\d+)\s+passed\b/.exec(text);
  const fm = /(\d+)\s+failed\b/.exec(text);
  const sm = /(\d+)\s+(?:skipped|todo|pending)\b/.exec(text);
  const tm = /\((\d+)\)\s*$/.exec(text.trim()) ?? /(\d+)\s+total\b/.exec(text);
  if (pm !== null) passed = nonNegInt(pm[1]);
  if (fm !== null) failed = nonNegInt(fm[1]);
  if (sm !== null) skipped = nonNegInt(sm[1]);
  return { passed, failed, skipped, total: tm !== null ? nonNegInt(tm[1]) : null };
}

function tryParseVitest(lines: readonly string[]): ParsedTestResults | null {
  let summaryLine: string | null = null;
  let hasTestFiles = false;
  let durationMs: number | undefined;
  for (const line of lines) {
    const t = line.trim();
    if (/^Test Files\s+\d+/.test(t)) hasTestFiles = true;
    else if (/^Tests\s+\d+/.test(t)) summaryLine = t;
    else {
      const dm = /^Duration\s+([\d.]+)(ms|s)\b/.exec(t);
      if (dm !== null && dm[1] !== undefined && dm[2] !== undefined) {
        durationMs = parseDurationMs(dm[1], dm[2]);
      }
    }
  }
  if (!hasTestFiles || summaryLine === null) return null;

  const failBlocks = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const t = (lines[i] ?? "").trim();
    const fm = /^FAIL\s+(.+?)\s*>\s*(.+?)\s*$/.exec(t);
    if (fm === null) continue;
    const key = `${fm[1]?.trim() ?? ""}::${fm[2]?.trim() ?? ""}`;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const nl = (lines[j] ?? "").trim();
      if (/^[⎯─-]{3,}/.test(nl) || /^FAIL\s+/.test(nl) || /^Test Files\s+/.test(nl)) break;
      body.push(lines[j] ?? "");
      j += 1;
    }
    failBlocks.set(key, clipError(body.join("\n")));
    i = j - 1;
  }

  const suiteMap = new Map<string, ParsedTestCase[]>();
  const suiteOrder: string[] = [];
  let currentSuite = "";
  let caseCount = 0;
  let truncated = false;
  const addCase = (suite: string, tc: ParsedTestCase): void => {
    if (caseCount >= MAX_CASES) {
      truncated = true;
      return;
    }
    caseCount += 1;
    let arr = suiteMap.get(suite);
    if (arr === undefined) {
      arr = [];
      suiteMap.set(suite, arr);
      suiteOrder.push(suite);
    }
    arr.push(tc);
  };

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^[⎯─]{3,}\s*Failed Tests/.test(trimmed) || /^Test Files\s+/.test(trimmed)) break;
    const fileMatch =
      /^([✓×❯✖])\s+([^\s()]+\.(?:[cm]?[jt]sx?|spec\.[jt]s))\s+\((\d+)(?:\s+tests?)?.*?\)(?:\s+([\d.]+)(ms|s))?\s*$/.exec(
        trimmed,
      );
    if (fileMatch !== null) {
      currentSuite = fileMatch[2] ?? "";
      continue;
    }
    const caseMatch = /^([✓×✖↓○])\s+(.+?)(?:\s+([\d.]+)(ms|s))?(?:\s+\[skipped\])?\s*$/.exec(trimmed);
    if (caseMatch !== null && currentSuite !== "") {
      const sym = caseMatch[1];
      const name = caseMatch[2]?.trim() ?? "";
      const dur =
        caseMatch[3] !== undefined && caseMatch[4] !== undefined
          ? parseDurationMs(caseMatch[3], caseMatch[4])
          : undefined;
      const status: TestCaseStatus =
        sym === "↓" || sym === "○" || trimmed.includes("[skipped]")
          ? "skipped"
          : sym === "×" || sym === "✖"
            ? "failed"
            : "passed";
      let error: string | undefined;
      if (status === "failed") {
        error = failBlocks.get(`${currentSuite}::${name}`);
        if (error === undefined) {
          for (const [k, v] of failBlocks) {
            if (k.startsWith(`${currentSuite}::`) && k.endsWith(name)) {
              error = v;
              break;
            }
          }
        }
      }
      addCase(currentSuite, {
        name,
        status,
        ...(dur === undefined ? {} : { durationMs: dur }),
        ...(error !== undefined && error !== "" ? { error } : {}),
      });
    }
  }

  // Ensure any FAIL blocks not seen in verbose listing still appear as failed tests.
  for (const [key, err] of failBlocks) {
    const sep = key.indexOf("::");
    const suite = sep === -1 ? "" : key.slice(0, sep);
    const name = sep === -1 ? key : key.slice(sep + 2);
    const existing = suiteMap.get(suite);
    if (existing?.some((t) => t.status === "failed" && (t.name === name || name.endsWith(t.name)))) continue;
    addCase(suite, { name, status: "failed", ...(err !== "" ? { error: err } : {}) });
  }

  const bucket = parseCountBucket(summaryLine);
  const suites = suiteOrder.map((name) => countSuite(name, suiteMap.get(name) ?? []));
  return {
    runner: "vitest",
    suites,
    summary: {
      total: bucket.total ?? bucket.passed + bucket.failed + bucket.skipped,
      passed: bucket.passed,
      failed: bucket.failed,
      skipped: bucket.skipped,
      ...(durationMs === undefined ? {} : { durationMs }),
    },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

function tryParseJest(lines: readonly string[]): ParsedTestResults | null {
  let hasSuitesLine = false;
  let testsLine: string | null = null;
  let durationMs: number | undefined;
  for (const line of lines) {
    const t = line.trim();
    if (/^Test Suites:\s+/.test(t)) hasSuitesLine = true;
    else if (/^Tests:\s+/.test(t)) testsLine = t;
    else {
      const tm = /^Time:\s+([\d.]+)\s*(ms|s)\b/.exec(t);
      if (tm !== null && tm[1] !== undefined && tm[2] !== undefined) {
        durationMs = parseDurationMs(tm[1], tm[2]);
      }
    }
  }
  if (!hasSuitesLine || testsLine === null) return null;

  const suiteMap = new Map<string, ParsedTestCase[]>();
  const suiteOrder: string[] = [];
  const failDetails = new Map<string, string>();
  let currentSuite = "";
  let caseCount = 0;
  let truncated = false;

  const ensureSuite = (name: string): ParsedTestCase[] => {
    let arr = suiteMap.get(name);
    if (arr === undefined) {
      arr = [];
      suiteMap.set(name, arr);
      suiteOrder.push(name);
    }
    return arr;
  };

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const t = line.trim();
    if (/^Test Suites:\s+/.test(t)) break;

    const sf = /^(PASS|FAIL)\s+(\S+)(?:\s+\(([\d.]+)\s*(ms|s)\))?\s*$/.exec(t);
    if (sf !== null) {
      currentSuite = sf[2] ?? "";
      continue;
    }

    const failHdr = /^●\s+(.+?)\s*$/.exec(t);
    if (failHdr !== null && currentSuite !== "") {
      const fullName = failHdr[1] ?? "";
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nt = (lines[j] ?? "").trim();
        if (/^●\s+/.test(nt) || /^(?:PASS|FAIL)\s+\S+/.test(nt) || /^Test Suites:\s+/.test(nt)) break;
        body.push(lines[j] ?? "");
        j += 1;
      }
      failDetails.set(`${currentSuite}::${fullName}`, clipError(body.join("\n")));
      i = j - 1;
      continue;
    }

    const cm = /^([✓✕×○])\s+(.+?)(?:\s+\(([\d.]+)\s*(ms|s)\))?\s*$/.exec(t);
    if (cm !== null && currentSuite !== "") {
      if (caseCount >= MAX_CASES) {
        truncated = true;
        continue;
      }
      caseCount += 1;
      const sym = cm[1];
      const name = cm[2]?.trim() ?? "";
      const dur = cm[3] !== undefined && cm[4] !== undefined ? parseDurationMs(cm[3], cm[4]) : undefined;
      const status: TestCaseStatus = sym === "○" ? "skipped" : sym === "✕" || sym === "×" ? "failed" : "passed";
      ensureSuite(currentSuite).push({
        name,
        status,
        ...(dur === undefined ? {} : { durationMs: dur }),
      });
    }
  }

  // Attach failure detail blocks (or add synthetic failed rows when Jest ran non-verbose).
  for (const [key, err] of failDetails) {
    const sep = key.indexOf("::");
    const suite = key.slice(0, sep);
    const fullName = key.slice(sep + 2);
    const arr = ensureSuite(suite);
    const idx = arr.findIndex(
      (c) => c.status === "failed" && (c.name === fullName || fullName.endsWith(` › ${c.name}`)),
    );
    if (idx !== -1) {
      const cur = arr[idx];
      if (cur !== undefined) arr[idx] = { ...cur, error: err };
    } else if (caseCount < MAX_CASES) {
      caseCount += 1;
      arr.push({ name: fullName, status: "failed", error: err });
    } else {
      truncated = true;
    }
  }

  const bucket = parseCountBucket(testsLine);
  const suites = suiteOrder.map((name) => countSuite(name, suiteMap.get(name) ?? []));
  return {
    runner: "jest",
    suites,
    summary: {
      total: bucket.total ?? bucket.passed + bucket.failed + bucket.skipped,
      passed: bucket.passed,
      failed: bucket.failed,
      skipped: bucket.skipped,
      ...(durationMs === undefined ? {} : { durationMs }),
    },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

// --- 4. Pytest ---
function tryParsePytest(lines: readonly string[]): ParsedTestResults | null {
  let summaryMatch: RegExpExecArray | null = null;
  let durationMs: number | undefined;
  let hasSessionHeader = false;

  for (const line of lines) {
    const t = line.trim();
    if (/^=+\s*test session starts\s*=+$/.test(t)) hasSessionHeader = true;
    const m = /^=+\s+(.+?)\s+in\s+([\d.]+)s(?:\s+\([^)]*\))?\s*=+$/.exec(t);
    if (m !== null && /\b\d+\s+(?:passed|failed|skipped|errors?|xfailed|deselected)\b/.test(m[1] ?? "")) {
      summaryMatch = m;
      durationMs = parseDurationMs(m[2] ?? "0", "s");
    }
  }
  if (summaryMatch === null && !hasSessionHeader) return null;

  const failDetails = new Map<string, string>();
  const failStart = lines.findIndex((l) => /^=+\s*FAILURES\s*=+$/.test(l.trim()));
  if (failStart !== -1) {
    let curName: string | null = null;
    let buf: string[] = [];
    const flush = (): void => {
      if (curName !== null && buf.length > 0) {
        failDetails.set(curName, clipError(buf.join("\n")));
      }
      curName = null;
      buf = [];
    };
    for (let i = failStart + 1; i < lines.length; i += 1) {
      const t = (lines[i] ?? "").trim();
      if (/^=+\s+(?:short test summary|warnings summary|\d+\s+(?:passed|failed))/.test(t)) break;
      const hm = /^_{3,}\s+(.+?)\s+_{3,}$/.exec(t);
      if (hm !== null) {
        flush();
        curName = hm[1]?.trim() ?? "";
        continue;
      }
      if (curName !== null) buf.push(lines[i] ?? "");
    }
    flush();
  }

  const suiteMap = new Map<string, ParsedTestCase[]>();
  const suiteOrder: string[] = [];
  let caseCount = 0;
  let truncated = false;
  const addCase = (suite: string, tc: ParsedTestCase): void => {
    if (caseCount >= MAX_CASES) {
      truncated = true;
      return;
    }
    caseCount += 1;
    let arr = suiteMap.get(suite);
    if (arr === undefined) {
      arr = [];
      suiteMap.set(suite, arr);
      suiteOrder.push(suite);
    }
    arr.push(tc);
  };

  for (const line of lines) {
    const t = line.trim();
    const vm = /^([^\s:]+\.py)::(\S+(?:\s+[^[]+?)?)\s+(PASSED|FAILED|SKIPPED|XFAIL|XPASS|ERROR)\b/.exec(t);
    if (vm !== null) {
      const suite = vm[1] ?? "";
      const name = vm[2]?.trim() ?? "";
      const rawStatus = vm[3];
      const status: TestCaseStatus =
        rawStatus === "PASSED" || rawStatus === "XPASS"
          ? "passed"
          : rawStatus === "SKIPPED" || rawStatus === "XFAIL"
            ? "skipped"
            : "failed";
      const lookupName = name.replaceAll("::", ".");
      const error = status === "failed" ? (failDetails.get(lookupName) ?? failDetails.get(name)) : undefined;
      addCase(suite, { name, status, ...(error !== undefined ? { error } : {}) });
    }
  }

  // Fallback for quiet mode: grab `FAILED file.py::test_x - msg` lines from short summary.
  if (caseCount === 0) {
    for (const line of lines) {
      const t = line.trim();
      const sm = /^(FAILED|ERROR)\s+([^\s:]+\.py)::(\S+)(?:\s+-\s+(.*))?$/.exec(t);
      if (sm === null) continue;
      const suite = sm[2] ?? "";
      const name = sm[3] ?? "";
      const lookupName = name.replaceAll("::", ".");
      const error = failDetails.get(lookupName) ?? failDetails.get(name) ?? sm[4]?.trim();
      addCase(suite, { name, status: "failed", ...(error !== undefined && error !== "" ? { error } : {}) });
    }
  }

  let passed = 0;
  let failed = 0;
  let skipped = 0;
  if (summaryMatch !== null) {
    const body = summaryMatch[1] ?? "";
    const pm = /(\d+)\s+passed\b/.exec(body);
    const fm = /(\d+)\s+failed\b/.exec(body);
    const em = /(\d+)\s+errors?\b/.exec(body);
    const sm = /(\d+)\s+skipped\b/.exec(body);
    const xm = /(\d+)\s+xfailed\b/.exec(body);
    passed = nonNegInt(pm?.[1]);
    failed = nonNegInt(fm?.[1]) + nonNegInt(em?.[1]);
    skipped = nonNegInt(sm?.[1]) + nonNegInt(xm?.[1]);
  } else {
    const d = summarizeSuites(suiteOrder.map((n) => countSuite(n, suiteMap.get(n) ?? [])));
    if (d.total === 0) return null;
    passed = d.passed;
    failed = d.failed;
    skipped = d.skipped;
  }

  const suites = suiteOrder.map((name) => countSuite(name, suiteMap.get(name) ?? []));
  return {
    runner: "pytest",
    suites,
    summary: {
      total: passed + failed + skipped,
      passed,
      failed,
      skipped,
      ...(durationMs === undefined ? {} : { durationMs }),
    },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

// --- 5. Go test ---
function tryParseGoTest(lines: readonly string[]): ParsedTestResults | null {
  const logsByTest = new Map<string, string[]>();
  const currentTests: string[] = [];
  const pendingCases: ParsedTestCase[] = [];
  const suites: ParsedTestSuite[] = [];
  let pkgSummaryCount = 0;
  let caseCount = 0;
  let truncated = false;
  let totalDurationMs = 0;
  let hasDuration = false;

  for (const line of lines) {
    const runMatch = /^=== RUN\s+(\S+)\s*$/.exec(line);
    if (runMatch !== null) {
      const name = runMatch[1] ?? "";
      currentTests.push(name);
      logsByTest.set(name, []);
      continue;
    }

    const resMatch = /^\s*--- (PASS|FAIL|SKIP):\s+(\S+)\s+\(([\d.]+)s\)\s*$/.exec(line);
    if (resMatch !== null) {
      const status: TestCaseStatus = resMatch[1] === "PASS" ? "passed" : resMatch[1] === "FAIL" ? "failed" : "skipped";
      const name = resMatch[2] ?? "";
      const dur = parseDurationMs(resMatch[3] ?? "0", "s");
      const captured = logsByTest.get(name)?.join("\n").trim();
      logsByTest.delete(name);
      const idx = currentTests.lastIndexOf(name);
      if (idx !== -1) currentTests.splice(idx, 1);

      if (caseCount < MAX_CASES) {
        caseCount += 1;
        pendingCases.push({
          name,
          status,
          ...(dur === undefined ? {} : { durationMs: dur }),
          ...(status === "failed" && captured !== undefined && captured !== "" ? { error: clipError(captured) } : {}),
        });
      } else {
        truncated = true;
      }
      continue;
    }

    const pkgMatch = /^(ok|FAIL)\s+(\S+)\s+(?:([\d.]+)s|\(cached\))/.exec(line);
    if (pkgMatch !== null) {
      pkgSummaryCount += 1;
      const pkg = pkgMatch[2] ?? "";
      const dur = pkgMatch[3] !== undefined ? parseDurationMs(pkgMatch[3], "s") : undefined;
      if (dur !== undefined) {
        totalDurationMs += dur;
        hasDuration = true;
      }
      if (pendingCases.length > 0) {
        suites.push(countSuite(pkg, pendingCases.splice(0, pendingCases.length), dur));
      } else {
        suites.push(
          countSuite(
            pkg,
            [
              {
                name: pkg,
                status: pkgMatch[1] === "ok" ? "passed" : "failed",
                ...(dur === undefined ? {} : { durationMs: dur }),
              },
            ],
            dur,
          ),
        );
      }
      continue;
    }

    const active = currentTests.at(-1);
    if (active !== undefined && line !== "PASS" && line !== "FAIL") {
      logsByTest.get(active)?.push(line);
    }
  }

  if (pendingCases.length > 0) {
    suites.push(countSuite("", pendingCases));
  }
  if (caseCount === 0 && pkgSummaryCount === 0) return null;
  const summary = summarizeSuites(suites);
  return {
    runner: "go",
    suites,
    summary: { ...summary, ...(hasDuration ? { durationMs: totalDurationMs } : {}) },
    summaryOnly: caseCount === 0,
    truncated,
  };
}

// --- 6. Cargo test ---
function tryParseCargoTest(lines: readonly string[]): ParsedTestResults | null {
  let hasResultLine = false;
  let sumPass = 0;
  let sumFail = 0;
  let sumSkip = 0;
  let totalDurationMs = 0;
  let hasDuration = false;

  for (const line of lines) {
    const m =
      /^test result:\s+(?:ok|FAILED)\.\s+(\d+)\s+passed;\s+(\d+)\s+failed;\s+(\d+)\s+ignored;\s+\d+\s+measured;\s+\d+\s+filtered out(?:;\s+finished in\s+([\d.]+)s)?/.exec(
        line.trim(),
      );
    if (m === null) continue;
    hasResultLine = true;
    sumPass += nonNegInt(m[1]);
    sumFail += nonNegInt(m[2]);
    sumSkip += nonNegInt(m[3]);
    if (m[4] !== undefined) {
      const d = parseDurationMs(m[4], "s");
      if (d !== undefined) {
        totalDurationMs += d;
        hasDuration = true;
      }
    }
  }
  if (!hasResultLine) return null;

  const failLogs = new Map<string, string>();
  for (let i = 0; i < lines.length; i += 1) {
    const hm = /^----\s+(\S+)\s+stdout\s+----\s*$/.exec((lines[i] ?? "").trim());
    if (hm === null) continue;
    const name = hm[1] ?? "";
    const buf: string[] = [];
    let j = i + 1;
    while (j < lines.length) {
      const nt = (lines[j] ?? "").trim();
      if (/^----\s+\S+\s+stdout\s+----$/.test(nt) || nt === "failures:") break;
      buf.push(lines[j] ?? "");
      j += 1;
    }
    failLogs.set(name, clipError(buf.join("\n")));
    i = j - 1;
  }

  const suiteMap = new Map<string, ParsedTestCase[]>();
  const suiteOrder: string[] = [];
  let currentSuite = "";
  let caseCount = 0;
  let truncated = false;

  for (const line of lines) {
    const t = line.trim();
    const runHdr = /^\s*Running\s+(?:unittests\s+)?(.+?)\s+\(/.exec(line);
    if (runHdr !== null) {
      currentSuite = runHdr[1]?.trim() ?? "";
      continue;
    }
    const cm = /^test\s+(\S+)\s+\.\.\.\s+(ok|FAILED|ignored)(?:,\s+.*)?$/.exec(t);
    if (cm === null) continue;
    if (caseCount >= MAX_CASES) {
      truncated = true;
      continue;
    }
    caseCount += 1;
    const name = cm[1] ?? "";
    const status: TestCaseStatus = cm[2] === "ok" ? "passed" : cm[2] === "FAILED" ? "failed" : "skipped";
    const error = status === "failed" ? failLogs.get(name) : undefined;
    let arr = suiteMap.get(currentSuite);
    if (arr === undefined) {
      arr = [];
      suiteMap.set(currentSuite, arr);
      suiteOrder.push(currentSuite);
    }
    arr.push({ name, status, ...(error !== undefined && error !== "" ? { error } : {}) });
  }

  const suites = suiteOrder.map((name) => countSuite(name, suiteMap.get(name) ?? []));
  return {
    runner: "cargo",
    suites,
    summary: {
      total: sumPass + sumFail + sumSkip,
      passed: sumPass,
      failed: sumFail,
      skipped: sumSkip,
      ...(hasDuration ? { durationMs: totalDurationMs } : {}),
    },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

// --- 7. Gradle / JUnit ---
function tryParseGradle(lines: readonly string[]): ParsedTestResults | null {
  const suiteMap = new Map<string, ParsedTestCase[]>();
  const suiteOrder: string[] = [];
  let caseCount = 0;
  let truncated = false;
  let sumTotal: number | null = null;
  let sumFail = 0;
  let sumSkip = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const t = line.trim();

    const sm = /^(\d+)\s+tests completed,\s+(\d+)\s+failed(?:,\s+(\d+)\s+skipped)?/.exec(t);
    if (sm !== null) {
      sumTotal = (sumTotal ?? 0) + nonNegInt(sm[1]);
      sumFail += nonNegInt(sm[2]);
      sumSkip += nonNegInt(sm[3]);
      continue;
    }

    const cm = /^([A-Za-z0-9_$.]+)\s+>\s+(.+?)\s+(PASSED|FAILED|SKIPPED)\s*$/.exec(t);
    if (cm === null) continue;
    const suite = cm[1] ?? "";
    const name = cm[2]?.trim() ?? "";
    const status: TestCaseStatus = cm[3] === "PASSED" ? "passed" : cm[3] === "FAILED" ? "failed" : "skipped";
    let error: string | undefined;
    if (status === "failed") {
      const buf: string[] = [];
      let j = i + 1;
      while (j < lines.length) {
        const nextLine = lines[j] ?? "";
        if (nextLine.trim() === "" || !/^\s+/.test(nextLine)) break;
        buf.push(nextLine);
        j += 1;
      }
      if (buf.length > 0) error = clipError(buf.join("\n"));
      i = j - 1;
    }
    if (caseCount < MAX_CASES) {
      caseCount += 1;
      let arr = suiteMap.get(suite);
      if (arr === undefined) {
        arr = [];
        suiteMap.set(suite, arr);
        suiteOrder.push(suite);
      }
      arr.push({ name, status, ...(error !== undefined ? { error } : {}) });
    } else {
      truncated = true;
    }
  }

  if (caseCount === 0 && sumTotal === null) return null;
  const suites = suiteOrder.map((name) => countSuite(name, suiteMap.get(name) ?? []));
  const derived = summarizeSuites(suites);
  const total = sumTotal ?? derived.total;
  const failed = sumTotal !== null ? sumFail : derived.failed;
  const skipped = sumTotal !== null ? sumSkip : derived.skipped;
  const passed = Math.max(0, total - failed - skipped);
  return {
    runner: "gradle",
    suites,
    summary: { total, passed, failed, skipped },
    summaryOnly: suites.length === 0,
    truncated,
  };
}

/**
 * Parses structured test runner results from command output, returning `null` for ordinary output.
 */
export function parseTestResults(rawText: string): ParsedTestResults | null {
  if (!mightContainTestResults(rawText)) return null;
  const normalized = stripAnsi(rawText);
  const allLines = normalized.split("\n");
  const linesTruncated = allLines.length > MAX_SCAN_LINES;
  const lines = linesTruncated ? allLines.slice(0, MAX_SCAN_LINES) : allLines;

  const parsed =
    tryParseNodeSpec(lines) ??
    tryParseVitest(lines) ??
    tryParseJest(lines) ??
    tryParseCargoTest(lines) ??
    tryParsePytest(lines) ??
    tryParseGoTest(lines) ??
    tryParseGradle(lines) ??
    tryParseTap(lines);

  if (parsed === null || parsed.summary.total === 0) return null;
  return linesTruncated && !parsed.truncated ? { ...parsed, truncated: true } : parsed;
}
