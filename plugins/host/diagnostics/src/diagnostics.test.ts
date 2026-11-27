// Unit & integration tests for `@sokami/host-diagnostics`: parsers, real Biome runner, and post-edit enrichment.

import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId } from "@sokami/contracts";
import {
  finalizeDiagnostics,
  parseBiomeRdjson,
  parseCargoJson,
  parseEslintJson,
  parseGenericOutput,
  parseGoVetOutput,
  parseOxlintJson,
  parseRuffJson,
  parseTscOutput,
} from "./parsers.ts";
import { DiagnosticsErrorCode, type ProjectDiagnosticsSnapshot } from "./protocol.ts";
import { resolveSafeSubprocessLaunch } from "./runners.ts";
import { DiagnosticsService, formatDiagnosticsForModel } from "./service.ts";

describe("@sokami/host-diagnostics parsers", () => {
  it("parses Biome rdjson, Oxlint, ESLint, Ruff, tsc, Cargo, Go vet, and generic output", () => {
    const biome = parseBiomeRdjson(
      JSON.stringify({
        diagnostics: [
          {
            message: "Unexpected var, use let or const instead.",
            severity: "ERROR",
            code: { value: "lint/style/noVar" },
            location: { path: "src/a.ts", range: { start: { line: 2, column: 1 }, end: { line: 2, column: 10 } } },
          },
        ],
      }),
    );
    assert.equal(biome.length, 1);
    assert.equal(biome[0]?.code, "lint/style/noVar");
    assert.equal(biome[0]?.severity, "error");

    const oxlint = parseOxlintJson(
      JSON.stringify({
        diagnostics: [
          {
            message: "Debugger statement is not allowed",
            code: "eslint(no-debugger)",
            severity: "warning",
            filename: "src/b.ts",
            labels: [{ span: { line: 4, column: 3 } }],
          },
        ],
      }),
    );
    assert.equal(oxlint[0]?.line, 4);
    assert.equal(oxlint[0]?.severity, "warning");

    const eslint = parseEslintJson(
      JSON.stringify([
        {
          filePath: "src/c.ts",
          messages: [{ line: 10, column: 2, severity: 2, message: "No unused", ruleId: "no-unused-vars" }],
        },
      ]),
    );
    assert.equal(eslint[0]?.severity, "error");
    assert.equal(eslint[0]?.code, "no-unused-vars");

    const ruff = parseRuffJson(
      JSON.stringify([
        { filename: "app.py", code: "F401", message: "`os` imported but unused", location: { row: 1, column: 8 } },
      ]),
    );
    assert.equal(ruff[0]?.code, "F401");
    assert.equal(ruff[0]?.col, 8);

    const tsc = parseTscOutput("src/index.ts(12,5): error TS2322: Type 'string' is not assignable to type 'number'.\n");
    assert.equal(tsc[0]?.line, 12);
    assert.equal(tsc[0]?.col, 5);
    assert.equal(tsc[0]?.code, "TS2322");

    const cargo = parseCargoJson(
      JSON.stringify({
        reason: "compiler-message",
        message: {
          level: "error",
          message: "mismatched types",
          code: { code: "E0308" },
          spans: [{ file_name: "src/main.rs", line_start: 7, column_start: 9, is_primary: true }],
        },
      }),
    );
    assert.equal(cargo[0]?.code, "E0308");
    assert.equal(cargo[0]?.line, 7);

    const govet = parseGoVetOutput("main.go:15:2: unreachable code\n");
    assert.equal(govet[0]?.line, 15);
    assert.equal(govet[0]?.severity, "warning");

    const generic = parseGenericOutput("src/x.ts:9:3: error [E1]: custom failure\n");
    assert.equal(generic[0]?.line, 9);
    assert.equal(generic[0]?.code, "E1");
  });

  it("deduplicates and orders errors before warnings", () => {
    const items = finalizeDiagnostics("D:/repo", [
      { filePath: "src/b.ts", line: 1, severity: "warning", message: "warn", source: "biome" },
      { filePath: "src/a.ts", line: 5, severity: "error", message: "err", source: "tsc", code: "TS1" },
      { filePath: "src/a.ts", line: 5, severity: "error", message: "err", source: "lsp", code: "TS1" },
    ]);
    assert.equal(items.length, 2);
    assert.equal(items[0]?.severity, "error");
    assert.equal(items[1]?.severity, "warning");
    assert.ok(formatDiagnosticsForModel(items).includes("<diagnostics>"));
  });
});

describe("@sokami/host-diagnostics service post-edit enrichment", () => {
  it("runs Tier 1 / Tier 2 diagnostics on edit and enriches tool.result & snapshot", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-test-"));
    const ctx = new Context();
    try {
      const brokenFile = join(dir, "broken.ts");
      await writeFile(brokenFile, "export const n: number = 'bad';\n", "utf8");
      const projectId = newId("prj") as ProjectId;
      const notifications: ProjectDiagnosticsSnapshot[] = [];

      const service = new DiagnosticsService(ctx, {
        projects: {
          get: (id) =>
            id === projectId
              ? { id: projectId, path: dir, name: "demo", folderStatus: "available", createdAt: 1, updatedAt: 1 }
              : undefined,
          list: () => [
            { id: projectId, path: dir, name: "demo", folderStatus: "available", createdAt: 1, updatedAt: 1 },
          ],
        },
        lsp: {
          isEnabled: () => true,
          diagnoseFile: async (_root, absFile) => [
            {
              filePath: absFile,
              line: 1,
              col: 14,
              severity: "error",
              message: "Type 'string' is not assignable to type 'number'.",
              source: "lsp:typescript",
              code: "TS2322",
            },
          ],
        },
        isEnabled: () => true,
        isAutoAfterEdit: () => true,
        getCustomCommand: () => "",
        notifyUpdated: (snap) => notifications.push(snap),
      });

      const enriched = await service.enrichAfterEdit(dir, [brokenFile], {
        content: [{ type: "text", text: "Edited broken.ts successfully." }],
        isError: false,
        paths: { modified: [brokenFile] },
      });

      assert.equal(enriched.content[0]?.type, "text");
      if (enriched.content[0]?.type === "text") {
        assert.ok(enriched.content[0].text.includes("<diagnostics>"));
        assert.ok(enriched.content[0].text.includes("TS2322"));
      }
      const detailsDiags = enriched.details?.diagnostics as Array<{ relPath: string; line: number; code?: string }>;
      assert.equal(detailsDiags.length, 1);
      assert.equal(detailsDiags[0]?.relPath, "broken.ts");
      assert.equal(detailsDiags[0]?.code, "TS2322");

      assert.equal(notifications.length, 1);
      assert.equal(notifications[0]?.errorCount, 1);
      assert.equal(service.list(projectId).errorCount, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("unwraps Windows .cmd Node shims without shell and rejects unsafe fallback metacharacters", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-shim-test-"));
    try {
      const targetScript = join(dir, "tool-cli.js");
      await writeFile(targetScript, "console.log('ok');\n", "utf8");
      const nodeShim = join(dir, "biome.cmd");
      await writeFile(
        nodeShim,
        '@SETLOCAL\r\n@IF EXIST "%~dp0\\node.exe" (\r\n  "%~dp0\\node.exe" "%~dp0\\tool-cli.js" %*\r\n) ELSE (\r\n  node "%~dp0\\tool-cli.js" %*\r\n)\r\n',
        "utf8",
      );

      const unwrapped = resolveSafeSubprocessLaunch(nodeShim, ["check", "src/my file&calc.ts"], "win32");
      assert.equal("error" in unwrapped, false);
      if (!("error" in unwrapped)) {
        assert.equal(unwrapped.args[0], targetScript);
        assert.equal(unwrapped.args[2], "src/my file&calc.ts");
        assert.equal(unwrapped.windowsVerbatimArguments, undefined);
      }

      const rawBatch = join(dir, "opaque.cmd");
      await writeFile(rawBatch, "@echo off\r\necho hello\r\n", "utf8");
      const blocked = resolveSafeSubprocessLaunch(rawBatch, ["%COMSPEC%"], "win32");
      assert.equal("error" in blocked, true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects out-of-project filePath, respects isEnabled=false, and resets running flag on failure", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-guard-"));
    const ctx = new Context();
    try {
      const projectId = newId("prj") as ProjectId;
      let enabled = true;
      const service = new DiagnosticsService(ctx, {
        projects: {
          get: (id) =>
            id === projectId
              ? { id: projectId, path: dir, name: "demo", folderStatus: "available", createdAt: 1, updatedAt: 1 }
              : undefined,
          list: () => [
            { id: projectId, path: dir, name: "demo", folderStatus: "available", createdAt: 1, updatedAt: 1 },
          ],
        },
        isEnabled: () => enabled,
        isAutoAfterEdit: () => true,
        getCustomCommand: () => "",
        notifyUpdated: () => {},
      });

      await assert.rejects(
        () => service.run(projectId, { filePath: "../escape.ts" }),
        (err: unknown) => err instanceof Error && "code" in err && err.code === DiagnosticsErrorCode.invalidPath,
      );
      assert.equal(service.list(projectId).running, false);

      enabled = false;
      const disabledSnap = await service.run(projectId);
      assert.equal(disabledSnap.running, false);
      assert.equal(disabledSnap.items.length, 0);
      assert.equal(disabledSnap.runnersUsed.length, 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
