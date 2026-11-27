// Unit tests for `@sokami/desktop-diagnostics` helpers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { DiagnosticItem } from "@sokami/host-diagnostics/protocol";
import { buildBatchDiagnosticsQuote, buildDiagnosticQuote, filterDiagnostics, toFileDiagnostics } from "./helpers.ts";

const sampleItems: DiagnosticItem[] = [
  {
    id: "1",
    filePath: "D:/repo/src/app.ts",
    relPath: "src/app.ts",
    line: 12,
    col: 5,
    severity: "error",
    message: "Type 'string' is not assignable to type 'number'.",
    source: "tsc",
    code: "TS2322",
  },
  {
    id: "2",
    filePath: "D:/repo/src/util.ts",
    relPath: "src/util.ts",
    line: 3,
    severity: "warning",
    message: "Unused variable foo",
    source: "biome",
    code: "lint/correctness/noUnusedVariables",
  },
];

describe("@sokami/desktop-diagnostics helpers", () => {
  it("converts Host DiagnosticItems to FileDiagnosticItems for editor/tree sync", () => {
    const mapped = toFileDiagnostics(sampleItems);
    assert.equal(mapped.length, 2);
    assert.equal(mapped[0]?.relPath, "src/app.ts");
    assert.equal(mapped[0]?.col, 5);
    assert.equal(mapped[1]?.severity, "warning");
  });

  it("filters diagnostics by severity and search query", () => {
    assert.equal(filterDiagnostics(sampleItems, "error", "").length, 1);
    assert.equal(filterDiagnostics(sampleItems, "warning", "").length, 1);
    assert.equal(filterDiagnostics(sampleItems, "all", "TS2322").length, 1);
    assert.equal(filterDiagnostics(sampleItems, "all", "util.ts").length, 1);
  });

  it("formats single and batch diagnostic quotes for Composer", () => {
    const first = sampleItems[0];
    assert.ok(first !== undefined);
    const single = buildDiagnosticQuote(first);
    assert.equal(single.kind, "diagnostic");
    assert.equal(single.label, "src/app.ts:12:5");
    assert.ok(single.markdown.includes("TS2322"));

    const batch = buildBatchDiagnosticsQuote(sampleItems, "1 个代码错误");
    assert.equal(batch.kind, "diagnostic");
    assert.equal(batch.label, "1 个代码错误");
    assert.ok(batch.markdown.includes("src/app.ts:12:5"));
    assert.ok(!batch.markdown.includes("util.ts"));
  });
});
