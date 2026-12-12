// Unit tests for `@sokami/desktop-diagnostics` helpers.

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { newId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { DiagnosticItem } from "@sokami/host-diagnostics/protocol";
import { buildBatchDiagnosticsQuote, buildDiagnosticQuote, filterDiagnostics, toFileDiagnostics } from "./helpers.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createDiagnosticsStore, diagnosticTarget, workspaceKey } from "./store.ts";

const translator =
  (dictionary: Record<string, unknown>): Translate =>
  (key, params = {}) =>
    Object.entries(params).reduce(
      (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
      String(dictionary[key]),
    );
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
  it("keeps worktrees distinct, shares the same worktree between sessions and rejects late snapshots", () => {
    const projectId = newId("prj");
    const store = createDiagnosticsStore();
    const state = {
      projectId,
      updatedAt: 1,
      revision: 3,
      running: false,
      projectTrusted: true,
      blockedProjectRunners: [],
      runnersUsed: ["biome"],
      items: sampleItems,
      errorCount: 1,
      warningCount: 1,
    };
    store.actions.setSnapshot({ ...state, workspacePath: "D:/repo" });
    store.actions.setSnapshot({ ...state, workspacePath: "D:/work", revision: 6 });
    store.actions.setSnapshot({ ...state, workspacePath: "d:\\work", revision: 4 });
    assert.equal(store.getSnapshot().byWorkspace[workspaceKey(projectId, "D:/work")]?.revision, 6);
    assert.equal(store.getSnapshot().byWorkspace[workspaceKey(projectId, "D:/repo")]?.revision, 3);
    const sessionId = newId("ses");
    const scope = { projectId, projectPath: "D:/repo", workspacePath: "D:/work", projectName: "test", sessionId };
    assert.deepEqual(diagnosticTarget({ ...scope, scopeId: projectId, workspacePath: "D:/repo" }), { projectId });
    assert.deepEqual(diagnosticTarget({ ...scope, scopeId: `${projectId}:${newId("wkt")}` }), { projectId, sessionId });
    store.actions.dropProject(projectId);
    assert.deepEqual(store.getSnapshot().byWorkspace, {});
  });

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
    const single = buildDiagnosticQuote(first, translator(enUS));
    assert.match(single.markdown, /Please identify the cause/);
    assert.equal(single.kind, "diagnostic");
    assert.equal(single.label, "src/app.ts:12:5");
    assert.ok(single.markdown.includes("TS2322"));

    const batch = buildBatchDiagnosticsQuote(sampleItems, translator(zhCN));
    assert.equal(batch.kind, "diagnostic");
    assert.equal(batch.label, "代码错误（1/1）");
    assert.match(batch.markdown, /请逐一修复/);
    const mixed = buildBatchDiagnosticsQuote([{ ...first, stale: true, message: "rejected" }, first], translator(zhCN));
    assert.equal(mixed.label, "代码错误（1/2）");
    assert.ok(!mixed.markdown.includes("rejected"));
    const large = buildBatchDiagnosticsQuote(
      Array.from({ length: 23 }, (_, i) => ({ ...first, line: i + 1 })),
      translator(enUS),
    );
    assert.equal(large.label, "Code errors (20/23)");
    assert.match(large.markdown, /3 additional errors omitted/);
    assert.ok(!large.markdown.includes("app.ts:21:"));
    assert.ok(batch.markdown.includes("src/app.ts:12:5"));
    assert.ok(!batch.markdown.includes("util.ts"));
  });
});
