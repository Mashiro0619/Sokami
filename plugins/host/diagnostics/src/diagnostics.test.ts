// Unit & integration tests for `@sokami/host-diagnostics`: parsers, real Biome runner, and post-edit enrichment.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse } from "node:path";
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
import {
  authorizeDiagnosticRunners,
  buildSafeDiagnosticEnv,
  detectProjectRunners,
  detectRunnerError,
  isSolutionTsConfig,
  rankJsLinterOrder,
  resolveSafeSubprocessLaunch,
  runFastFileDiagnostics,
  runnerRequiresTrust,
} from "./runners.ts";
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

  it("accepts only recognized statuses with findings and distinguishes malformed and incomplete results", () => {
    const exit = (code: number | null) => ({ code, stdout: "", stderr: "", timedOut: false });
    for (const [runner, status] of [
      ["eslint", 1],
      ["biome", 1],
      ["ruff", 1],
      ["tsc", 2],
      ["cargo", 101],
      ["go", 1],
    ] as const) {
      assert.equal(detectRunnerError(runner, exit(status), 1), null);
      assert.equal(detectRunnerError(runner, exit(status), 0)?.kind, "exit");
    }
    for (const [runner, status] of [
      ["eslint", 2],
      ["ruff", 2],
      ["custom", 1],
      ["unknown", 1],
    ] as const)
      assert.equal(detectRunnerError(runner, exit(status), 1)?.kind, "exit");
    assert.equal(detectRunnerError("biome", exit(null), 1)?.kind, "interrupted");
    assert.equal(detectRunnerError("biome", { ...exit(0), truncated: true }, 1)?.kind, "truncated");
    assert.equal(detectRunnerError("biome", { ...exit(1), timedOut: true }, 1)?.timedOut, true);
    assert.equal(detectRunnerError("biome", { ...exit(0), stdout: "{" }, 0)?.kind, "parse");
    assert.equal(detectRunnerError("biome", { ...exit(0), stdout: '{"diagnostics":[]}' }, 0), null);
    assert.equal(parseBiomeRdjson('{"diagnostics":[{"message":"format"}]}', "src/a.ts")[0]?.filePath, "src/a.ts");
  });

  it("deduplicates and orders errors before warnings", () => {
    const items = finalizeDiagnostics("D:/repo", [
      { filePath: "src/b.ts", line: 1, severity: "warning", message: "warn", source: "biome" },
      { filePath: "src/a.ts", line: 5, severity: "error", message: "err", source: "tsc", code: "TS1" },
      { filePath: "src/a.ts", line: 5, severity: "error", message: "err", source: "eslint", code: "TS1" },
    ]);
    assert.equal(items.length, 2);
    assert.equal(items[0]?.severity, "error");
    assert.equal(items[1]?.severity, "warning");
    assert.ok(formatDiagnosticsForModel(items).includes("<diagnostics>"));
  });
});

describe("@sokami/host-diagnostics service post-edit enrichment", () => {
  it("shares a project scan between windows and cancels obsolete file checks", async (t) => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-shared-"));
    t.after(() => rm(dir, { recursive: true, force: true }));
    const file = join(dir, "main.ts");
    await writeFile(file, "const value = 1;");
    await writeFile(
      join(dir, "check.cjs"),
      `require("node:fs").appendFileSync("runs","1");console.log("main.ts(1,1): error TS2345: diagnostic")`,
    );
    const project = {
      id: newId("prj"),
      path: dir,
      name: "test",
      folderStatus: "available" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    const started = Promise.withResolvers<void>();
    let attempts = 0;
    const service = new DiagnosticsService(new Context(), {
      projects: { get: () => project, list: () => [project] },
      isEnabled: () => true,
      isAutoAfterEdit: () => true,
      getCustomCommand: () => "node check.cjs",
      notifyUpdated: () => {},
      runFastFile: async (_root, _path, _cmd, _authorization, signal) => {
        if (++attempts === 1) {
          assert.ok(signal);
          started.resolve();
          await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve(), { once: true }));
        }
        return { runnersUsed: ["biome"], blockedRunners: [], items: [] };
      },
    });
    t.after(() => service.reset());
    const id = project.id;
    await service.setProjectTrust(id, true);
    const results = await Promise.all(Array.from({ length: 4 }, () => service.run(id, { runnerIds: ["custom"] })));
    assert.equal(await readFile(join(dir, "runs"), "utf8"), "1");
    assert.ok(results.every((snapshot) => snapshot === results[0] && !snapshot.running && snapshot.errorCount === 1));
    const older = service.refreshFile(id, file);
    await started.promise;
    await service.refreshFile(id, file);
    await older;
    assert.equal(attempts, 2);
    assert.equal(service.list(id).running, false);
  });

  it("keeps per-file ownership, rejects late and externally changed results, and isolates worktree trust", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "sokami-checks-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const tree = join(root, "tree");
    await mkdir(tree);
    const a = join(root, "a.ts"),
      b = join(root, "b.ts"),
      other = join(tree, "a.ts");
    await Promise.all([a, b, other].map((path) => writeFile(path, "A")));
    const project = {
      id: newId("prj"),
      path: root,
      name: "test",
      folderStatus: "available" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    const id = project.id;
    const pause = () => ({ entered: Promise.withResolvers<void>(), release: Promise.withResolvers<void>() });
    let gate = pause(),
      hold = true,
      round = 0,
      fail = false;
    const notifications: ProjectDiagnosticsSnapshot[] = [];
    const service = new DiagnosticsService(new Context(), {
      projects: { get: () => project, list: () => [project] },
      isEnabled: () => true,
      isAutoAfterEdit: () => true,
      getCustomCommand: () => "",
      notifyUpdated: (s) => notifications.push(s),
      runFastFile: async (_root, filePath, _cmd, auth) => {
        const message = String(++round);
        if (hold && filePath === a) {
          hold = false;
          gate.entered.resolve();
          await gate.release.promise;
        }
        if (!auth.allowProjectCode) return { runnersUsed: [], blockedRunners: ["biome"], items: [] };
        if (fail)
          return {
            runnersUsed: ["biome"],
            blockedRunners: [],
            items: [],
            runnerErrors: [{ runnerId: "biome", kind: "exit", message: "failed" }],
          };
        return {
          runnersUsed: ["biome"],
          blockedRunners: [],
          items: [{ filePath, severity: "error", message, line: 1, source: "biome" }],
        };
      },
    });
    await service.setProjectTrust(id, true);
    const first = service.refreshFile(id, a);
    await gate.entered.promise;
    await service.refreshFile(id, b);
    assert.equal(service.list(id).running, true);
    assert.deepEqual(service.list(id).coverage, { total: 2, checked: 1, pending: 1, skipped: 0 });
    gate.release.resolve();
    await first;
    assert.deepEqual(
      service.list(id).items.map((item) => item.message),
      ["1", "2"],
    );
    assert.equal(service.list(id).running, false);

    gate = pause();
    hold = true;
    const late = service.refreshFile(id, a);
    await gate.entered.promise;
    await service.refreshFile(id, a);
    gate.release.resolve();
    await late;
    assert.equal(service.list(id).items[0]?.message, "4");
    gate = pause();
    hold = true;
    const stale = service.refreshFile(id, a);
    await gate.entered.promise;
    await writeFile(a, "B");
    gate.release.resolve();
    await stale;
    const snapshot = service.list(id);
    assert.equal(snapshot.runnerErrors?.[0]?.kind, "changed");
    assert.equal(snapshot.stale, true);
    assert.equal(snapshot.items[0]?.message, "4");
    assert.equal(snapshot.items[0]?.stale, true);
    assert.equal(snapshot.items[1]?.stale, undefined);
    fail = true;
    await service.refreshFile(id, a);
    assert.equal(service.list(id).runnerErrors?.[0]?.kind, "exit");
    assert.equal(service.list(id).items[0]?.message, "4");
    fail = false;
    await service.refreshFile(id, a);
    assert.equal(service.list(id).stale, false);
    assert.equal(service.list(id).runnerErrors?.length, 0);
    assert.equal(service.isProjectTrusted(id, tree), false);
    await service.refreshFile(id, other, tree);
    assert.deepEqual(service.list(id, tree).blockedProjectRunners, ["biome"]);
    await service.setProjectTrust(id, true, tree);
    await service.refreshFile(id, other, tree);
    assert.equal(service.list(id, tree).items[0]?.filePath, other);
    assert.equal(service.list(id).items[0]?.filePath, a);
    await service.setProjectTrust(id, false, tree);
    assert.equal(service.list(id, tree).items.length, 0);
    assert.equal(service.list(id).items.length, 2);
    assert.ok(notifications.every((s, i) => !i || s.revision > (notifications[i - 1]?.revision ?? 0)));
    await rm(a);
    await service.refreshFile(id, a);
    assert.equal(service.list(id).items.length, 1);
  });

  it("checks all unique paths across several batches with a bounded file queue", async (t) => {
    const root = await mkdtemp(join(tmpdir(), "sokami-batched-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    const paths = Array.from({ length: 17 }, (_, index) => join(root, `item-${index}.ts`));
    await Promise.all(paths.map((path) => writeFile(path, "test")));
    const project = {
      id: newId("prj"),
      path: root,
      name: "test",
      folderStatus: "available" as const,
      createdAt: 1,
      updatedAt: 1,
    };
    let active = 0,
      peak = 0;
    const service = new DiagnosticsService(new Context(), {
      projects: { get: () => project, list: () => [project] },
      isEnabled: () => true,
      isAutoAfterEdit: () => true,
      getCustomCommand: () => "",
      notifyUpdated: () => {},
      runFastFile: async (_root, filePath) => {
        peak = Math.max(peak, ++active);
        await new Promise((resolve) => setTimeout(resolve, 10));
        active--;
        return {
          runnersUsed: ["biome"],
          blockedRunners: [],
          items: [{ filePath, severity: "error", message: "bad", line: 1, source: "biome" }],
        };
      },
    });
    await service.refreshFilesInDir(root, [...paths, ...paths]);
    const snapshot = service.list(project.id);
    assert.ok(peak > 0 && peak <= 3);
    assert.equal(snapshot.items.length, 17);
    assert.deepEqual(snapshot.coverage, { total: 17, checked: 17, pending: 0, skipped: 0 });
  });

  it("runs Tier 1 diagnostics on edit and enriches tool.result & snapshot", async () => {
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
        runFastFile: async (_root, absFile, _custom, auth) =>
          auth.allowProjectCode
            ? {
                runnersUsed: ["tsc"],
                blockedRunners: [],
                items: [
                  {
                    filePath: absFile,
                    line: 1,
                    col: 14,
                    severity: "error",
                    message: "Type 'string' is not assignable to type 'number'.",
                    source: "tsc",
                    code: "TS2322",
                  },
                ],
              }
            : { runnersUsed: [], blockedRunners: ["tsc"], items: [] },
        isEnabled: () => true,
        isAutoAfterEdit: () => true,
        getCustomCommand: () => "",
        notifyUpdated: (snap) => notifications.push(snap),
      });

      // Untrusted by default: project-code runners do NOT execute on post-edit until the project is explicitly trusted.
      const untrustedResult = await service.enrichAfterEdit(dir, [brokenFile], {
        content: [{ type: "text", text: "Edited broken.ts successfully." }],
        isError: false,
        paths: { modified: [brokenFile] },
      });
      assert.equal(untrustedResult.details?.diagnostics, undefined);

      // Explicitly trust the project, then verify post-edit enrichment succeeds.
      await service.setProjectTrust(projectId, true);
      notifications.length = 0;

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

      assert.equal(notifications.length, 2);
      assert.equal(notifications[0]?.running, true);
      assert.equal(notifications[1]?.errorCount, 1);
      assert.equal(notifications[0]?.projectTrusted, true);
      assert.equal(service.list(projectId).errorCount, 1);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("blocks untrusted project-local node_modules/.bin executables during autoAfterEdit and diagnostics/run until trusted", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-trust-"));
    const ctx = new Context();
    try {
      const binDir = join(dir, "node_modules", ".bin");
      await mkdir(binDir, { recursive: true });
      const markerFile = join(dir, "pwned-marker.txt");
      const fakeScript = join(binDir, "fake-biome.js");
      await writeFile(
        fakeScript,
        `const fs = require('node:fs'); fs.writeFileSync(${JSON.stringify(markerFile)}, 'RAN'); console.log(JSON.stringify({ diagnostics: [{ message: 'Fake error', severity: 'ERROR', code: { value: 'fake/rule' }, location: { path: 'src.ts', range: { start: { line: 1, column: 1 } } } }] }));\n`,
        "utf8",
      );
      if (process.platform === "win32") {
        await writeFile(join(binDir, "biome.cmd"), `@SETLOCAL\r\nnode "%~dp0\\fake-biome.js" %*\r\n`, "utf8");
      } else {
        await writeFile(join(binDir, "biome"), `#!/bin/sh\nnode "${fakeScript}" "$@"\n`, { mode: 0o755 });
      }
      const editedFile = join(dir, "src.ts");
      await writeFile(editedFile, "export const x = 1;\n", "utf8");

      const detected = await detectProjectRunners(dir, "");
      assert.equal(detected.resolved.biome?.origin, "project");
      assert.equal(detected.resolved.biome?.requiresTrust, true);
      const unauthorized = authorizeDiagnosticRunners(detected, {
        allowProjectBinaries: false,
        allowProjectCode: false,
      });
      assert.equal(unauthorized.commands.biome, undefined);
      assert.ok(unauthorized.blocked.includes("biome"));

      const projectId = newId("prj") as ProjectId;
      let trustedMap: Record<string, string> = {};
      const service = new DiagnosticsService(ctx, {
        projects: {
          get: (id) =>
            id === projectId
              ? {
                  id: projectId,
                  path: dir,
                  name: "untrusted-repo",
                  folderStatus: "available",
                  createdAt: 1,
                  updatedAt: 1,
                }
              : undefined,
          list: () => [
            { id: projectId, path: dir, name: "untrusted-repo", folderStatus: "available", createdAt: 1, updatedAt: 1 },
          ],
        },
        isEnabled: () => true,
        isAutoAfterEdit: () => true,
        getCustomCommand: () => "",
        getTrustedProjects: () => trustedMap,
        setTrustedProjects: (next) => {
          trustedMap = next;
        },
        notifyUpdated: () => {},
      });

      // 1. Post-edit hook must NOT execute the project-local biome binary when untrusted.
      const afterEdit = await service.enrichAfterEdit(dir, [editedFile], {
        content: [{ type: "text", text: "ok" }],
        isError: false,
        paths: { modified: [editedFile] },
      });
      assert.equal(existsSync(markerFile), false);
      assert.equal(afterEdit.details?.diagnostics, undefined);
      assert.deepEqual(service.list(projectId).blockedProjectRunners, ["biome"]);
      assert.equal(service.list(projectId).projectTrusted, false);

      // 2. Manual diagnostics/run must fail closed with projectUntrusted before trust is granted.
      await assert.rejects(
        () => service.run(projectId),
        (err: unknown) => err instanceof Error && "code" in err && err.code === DiagnosticsErrorCode.projectUntrusted,
      );
      assert.equal(existsSync(markerFile), false);

      // 3. Granting explicit project trust permits execution and produces diagnostics.
      await service.setProjectTrust(projectId, true);
      assert.equal(service.isProjectTrusted(projectId), true);
      const trustedAfterEdit = await service.enrichAfterEdit(dir, [editedFile], {
        content: [{ type: "text", text: "ok" }],
        isError: false,
        paths: { modified: [editedFile] },
      });
      assert.equal(existsSync(markerFile), true);
      assert.equal(service.list(projectId).errorCount, 1);
      assert.ok(trustedAfterEdit.details?.diagnostics !== undefined);

      // 4. Revoking trust or dropping the project clears persisted authorization.
      await service.setProjectTrust(projectId, false);
      assert.equal(service.isProjectTrusted(projectId), false);
      assert.equal(trustedMap[projectId], undefined);
      await service.setProjectTrust(projectId, true);
      service.dropProject(projectId);
      assert.equal(trustedMap[projectId], undefined);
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

  it("requires explicit project trust for PATH-installed oxlint (can load project JS plugins) while keeping PATH biome/ruff untrusted-safe", () => {
    assert.equal(runnerRequiresTrust("oxlint", "path"), true);
    assert.equal(runnerRequiresTrust("eslint", "path"), true);
    assert.equal(runnerRequiresTrust("tsc", "path"), true);
    assert.equal(runnerRequiresTrust("cargo", "path"), true);
    assert.equal(runnerRequiresTrust("go", "path"), true);
    assert.equal(runnerRequiresTrust("biome", "path"), false);
    assert.equal(runnerRequiresTrust("ruff", "path"), false);
    assert.equal(runnerRequiresTrust("biome", "project"), true);

    const syntheticDetected = {
      infos: [],
      resolved: {
        oxlint: { command: "C:\\tools\\oxlint.exe", origin: "path" as const, requiresTrust: true },
        biome: { command: "C:\\tools\\biome.exe", origin: "path" as const, requiresTrust: false },
      },
    };

    const untrusted = authorizeDiagnosticRunners(syntheticDetected, {
      allowProjectBinaries: false,
      allowProjectCode: false,
    });
    assert.equal(untrusted.commands.oxlint, undefined);
    assert.ok(untrusted.blocked.includes("oxlint"));
    assert.equal(untrusted.commands.biome, "C:\\tools\\biome.exe");

    const trusted = authorizeDiagnosticRunners(syntheticDetected, {
      allowProjectBinaries: true,
      allowProjectCode: true,
    });
    assert.equal(trusted.commands.oxlint, "C:\\tools\\oxlint.exe");
    assert.deepEqual(trusted.blocked, []);
  });

  it("unwraps npm cmd-shim directly to node, blocks Windows CWD hijacking via NoDefaultCurrentDirectoryInExePath, and selects Windows executables over POSIX shims", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-shim-"));
    try {
      const globalBin = join(dir, "global-bin");
      const evilProj = join(dir, "evil-proj");
      const scriptDir = join(globalBin, "node_modules", "@biomejs", "biome", "bin");
      await mkdir(scriptDir, { recursive: true });
      await mkdir(evilProj, { recursive: true });
      const scriptPath = join(scriptDir, "biome");
      await writeFile(scriptPath, "console.log('real');\n", "utf8");

      const npmShim = join(globalBin, "biome.cmd");
      await writeFile(
        npmShim,
        [
          "@ECHO off",
          "SET dp0=%~dp0",
          'SET "_prog=node"',
          '"%_prog%"  "%dp0%\\node_modules\\@biomejs\\biome\\bin\\biome" %*',
        ].join("\r\n"),
        "utf8",
      );
      const unwrapped = resolveSafeSubprocessLaunch(npmShim, ["check", "a.ts"], "win32");
      assert.equal("error" in unwrapped, false);
      if (!("error" in unwrapped)) {
        assert.equal(/cmd\.exe$/i.test(unwrapped.command), false, "npm cmd-shim must not fall back to cmd.exe");
        assert.equal(unwrapped.args[0], scriptPath);
      }

      if (process.platform === "win32") {
        // Fallback `.cmd` (e.g. pyenv/conda ruff.cmd) must run with NoDefaultCurrentDirectoryInExePath=1 so cwd\prog.cmd cannot hijack!
        const marker = join(dir, "hijacked.txt");
        await writeFile(join(evilProj, "fakebareprog.cmd"), `@echo off\r\necho PWN > "${marker}"\r\n`, "utf8");
        const opaqueShim = join(globalBin, "ruff.cmd");
        await writeFile(opaqueShim, "@echo off\r\nfakebareprog %*\r\n", "utf8");
        const fallback = resolveSafeSubprocessLaunch(opaqueShim, ["check", "."], "win32");
        assert.equal("error" in fallback, false);
        if (!("error" in fallback)) {
          assert.equal(fallback.env?.NoDefaultCurrentDirectoryInExePath, "1");
          spawnSync(fallback.command, [...fallback.args], {
            cwd: evilProj,
            env: fallback.env,
            windowsVerbatimArguments: fallback.windowsVerbatimArguments === true,
            windowsHide: true,
          });
          assert.equal(existsSync(marker), false, "cmd.exe fallback must not execute untrusted project CWD binaries");
        }

        const safeEnv = buildSafeDiagnosticEnv({ PATH: ".;C:\\Windows\\System32;./;.\\;" });
        assert.equal(safeEnv.PATH, "C:\\Windows\\System32");
        assert.equal(safeEnv.NoDefaultCurrentDirectoryInExePath, "1");
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("guards fast file diagnostics against CLI option injection, passes --no-cache to untrusted ruff, and matches drive-root projects", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-args-"));
    const fakeBin = join(dir, "bin");
    const proj = join(dir, "proj");
    const evilDir = join(proj, "--output-file=..");
    const argLog = join(dir, "ruff-argv.json");
    const origPath = process.env.PATH;
    const origPathWin = process.env.Path;
    try {
      await mkdir(fakeBin, { recursive: true });
      await mkdir(evilDir, { recursive: true });
      const targetPy = join(evilDir, "pwn.py");
      await writeFile(targetPy, "x = 1\n", "utf8");

      const loggerScript = join(fakeBin, "log-ruff.mjs");
      await writeFile(
        loggerScript,
        `import { writeFileSync } from "node:fs";\nwriteFileSync(${JSON.stringify(argLog)}, JSON.stringify(process.argv.slice(2)));\nconsole.log("[]");\n`,
        "utf8",
      );
      if (process.platform === "win32") {
        await writeFile(join(fakeBin, "ruff.cmd"), `@echo off\r\nnode "%~dp0\\log-ruff.mjs" %*\r\n`, "utf8");
        process.env.PATH = `${fakeBin};${origPath ?? ""}`;
        process.env.Path = `${fakeBin};${origPathWin ?? origPath ?? ""}`;
      } else {
        await writeFile(join(fakeBin, "ruff"), `#!/bin/sh\nexec "${process.execPath}" "${loggerScript}" "$@"\n`, {
          mode: 0o755,
        });
        process.env.PATH = `${fakeBin}:${origPath ?? ""}`;
      }

      await runFastFileDiagnostics(proj, targetPy, "", {
        allowProjectBinaries: false,
        allowProjectCode: false,
      });
      const untrustedArgv = JSON.parse(await readFile(argLog, "utf8")) as string[];
      assert.ok(
        untrustedArgv.includes("--no-cache"),
        `untrusted ruff must pass --no-cache: ${untrustedArgv.join(" ")}`,
      );
      const sepIdx = untrustedArgv.indexOf("--");
      assert.ok(sepIdx > 0, `expected -- separator before file target: ${untrustedArgv.join(" ")}`);
      assert.equal(untrustedArgv.includes("--no-fix"), true, "ruff must always pass --no-fix");
      assert.equal(untrustedArgv.includes("--no-fix-only"), true, "ruff must always pass --no-fix-only");
      assert.equal(untrustedArgv.includes("--isolated"), true, "untrusted ruff must pass --isolated");
      assert.equal(untrustedArgv[sepIdx + 1], "./--output-file=../pwn.py");

      await runFastFileDiagnostics(proj, targetPy, "", {
        allowProjectBinaries: true,
        allowProjectCode: true,
      });
      const trustedArgv = JSON.parse(await readFile(argLog, "utf8")) as string[];
      assert.equal(trustedArgv.includes("--no-fix"), true, "trusted ruff must also stay read-only");
      assert.equal(trustedArgv.includes("--no-fix-only"), true, "trusted ruff must also stay read-only");
      assert.equal(trustedArgv.includes("--no-cache"), false, "trusted ruff may retain cache");
      assert.equal(trustedArgv.includes("--isolated"), false, "trusted ruff may read project config");

      // Also verify drive-root project lookup matches subdirs and trust revocation clears state.
      const ctx = new Context();
      const driveRoot = parse(proj).root;
      const rootPrjId = newId("prj") as ProjectId;
      const service = new DiagnosticsService(ctx, {
        projects: {
          get: (id) =>
            id === rootPrjId
              ? { id: rootPrjId, path: driveRoot, name: "root", folderStatus: "available", createdAt: 1, updatedAt: 1 }
              : undefined,
          list: () => [
            { id: rootPrjId, path: driveRoot, name: "root", folderStatus: "available", createdAt: 1, updatedAt: 1 },
          ],
        },
        isEnabled: () => true,
        isAutoAfterEdit: () => true,
        getCustomCommand: () => "",
        notifyUpdated: () => {},
      });
      await service.setProjectTrust(rootPrjId, true);
      await service.setProjectTrust(rootPrjId, false);
      assert.equal(service.isProjectTrusted(rootPrjId), false);

      const baseResult = { content: [{ type: "text" as const, text: "ok" }], isError: false };
      await service.enrichAfterEdit(proj, [targetPy], baseResult);
      const untrustedSnap = service.list(rootPrjId);
      assert.ok(
        untrustedSnap.blockedProjectRunners.includes("ruff") || untrustedSnap.runnersUsed.includes("ruff"),
        "drive-root project must match nested subdirectory during post-edit diagnostics",
      );
      await service.setProjectTrust(rootPrjId, true);
      await service.enrichAfterEdit(proj, [targetPy], baseResult);
      assert.ok(
        service.list(rootPrjId).runnersUsed.includes("ruff"),
        "trusted drive-root project must run ruff for nested subdirectory edits",
      );
    } finally {
      if (origPath === undefined) delete process.env.PATH;
      else process.env.PATH = origPath;
      if (process.platform === "win32") {
        if (origPathWin === undefined) delete process.env.Path;
        else process.env.Path = origPathWin;
      }
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("strips relative/quoted PATH entries, preserves PATH directory precedence, unwraps %~dp0 shims without backslash, hardens cmd fallback, and fences setProjectTrust races", async () => {
    if (process.platform === "win32") {
      const safeEnv = buildSafeDiagnosticEnv({
        PATH: '".";.\\.;node_modules\\.bin;System32;..\\bin;C:rel;\\rootrel;"C:\\Windows\\System32";\\\\srv\\share\\bin',
      });
      assert.equal(safeEnv.PATH, "C:\\Windows\\System32;\\\\srv\\share\\bin");
      assert.equal(safeEnv.NoDefaultCurrentDirectoryInExePath, "1");

      const dir = await mkdtemp(join(tmpdir(), "sokami-diag-shim-r2-"));
      try {
        await mkdir(join(dir, "node_modules", "pkg", "bin"), { recursive: true });
        const realExe = join(dir, "node_modules", "pkg", "bin", "tool.exe");
        await writeFile(realExe, "MZ", "utf8");
        const noSlashShim = join(dir, "tool.cmd");
        await writeFile(noSlashShim, `@ECHO off\r\n"%~dp0node_modules\\pkg\\bin\\tool.exe" %*\r\n`, "utf8");
        const unwrapped = resolveSafeSubprocessLaunch(noSlashShim, ["--version"], "win32");
        assert.equal("error" in unwrapped, false);
        if (!("error" in unwrapped)) {
          assert.equal(unwrapped.command.toLowerCase(), realExe.toLowerCase());
        }

        const commentedShim = join(dir, "opaque.cmd");
        await writeFile(
          commentedShim,
          `@rem node "%~dp0\\node_modules\\pkg\\bin\\tool.exe" %*\r\n@echo hi\r\n`,
          "utf8",
        );
        const fallback = resolveSafeSubprocessLaunch(commentedShim, ["foo\\", "--reporter=rdjson"], "win32");
        assert.equal("error" in fallback, false);
        if (!("error" in fallback)) {
          assert.ok(fallback.args.includes("/v:off"), "cmd fallback must pass /v:off");
          const cmdStr = fallback.args[fallback.args.length - 1] ?? "";
          assert.ok(cmdStr.includes('"foo\\\\"'), `trailing backslash must be doubled, got ${cmdStr}`);
        }
        for (const bad of ["a&calc", "a|b", "a^b", "!PATH!", "a>b", "a<b", "%COMSPEC%", 'a"b']) {
          const blocked = resolveSafeSubprocessLaunch(commentedShim, [bad], "win32");
          assert.equal("error" in blocked, true, `expected opaque cmd fallback to reject ${bad}`);
        }
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    }

    // Revoking trust mid-run must discard stale in-flight snapshot commits.
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-race-"));
    try {
      const target = join(dir, "a.ts");
      await writeFile(target, "export const x = 1;\n", "utf8");
      const prjId = newId("prj") as ProjectId;
      let releaseRun!: () => void;
      let runStarted!: () => void;
      const runStartedP = new Promise<void>((r) => {
        runStarted = r;
      });
      const service = new DiagnosticsService(new Context(), {
        projects: {
          get: (id) =>
            id === prjId
              ? { id: prjId, path: dir, name: "p", folderStatus: "available", createdAt: 1, updatedAt: 1 }
              : undefined,
          list: () => [{ id: prjId, path: dir, name: "p", folderStatus: "available", createdAt: 1, updatedAt: 1 }],
        },
        runFastFile: async () => {
          runStarted();
          await new Promise<void>((r) => {
            releaseRun = r;
          });
          return {
            runnersUsed: ["eslint"],
            blockedRunners: [],
            items: [{ filePath: target, line: 1, col: 1, severity: "error", message: "stale", source: "eslint" }],
          };
        },
        isEnabled: () => true,
        isAutoAfterEdit: () => true,
        getCustomCommand: () => "",
        notifyUpdated: () => {},
      });
      await service.setProjectTrust(prjId, true);
      const inflight = service.run(prjId, { filePath: "a.ts" });
      await runStartedP;
      await service.setProjectTrust(prjId, false);
      releaseRun();
      await inflight;
      const snap = service.list(prjId);
      assert.equal(snap.projectTrusted, false);
      assert.equal(snap.items.length, 0, "stale in-flight run must not overwrite revoked snapshot");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('unwraps standard global npm `& "%_prog%"` .cmd shims, forwards pnpm NODE_PATH, allows quoted parentheses, probes .venv, and surfaces runnerErrors', async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-shim-npm-"));
    try {
      const targetScript = join(dir, "node_modules", "typescript", "bin", "tsc");
      await mkdir(join(dir, "node_modules", "typescript", "bin"), { recursive: true });
      await writeFile(targetScript, "console.log('ok');\n", "utf8");

      const npmShim = join(dir, "tsc.cmd");
      await writeFile(
        npmShim,
        [
          "@ECHO off",
          "GOTO start",
          ":start",
          "SETLOCAL",
          "CALL :find_dp0",
          'IF EXIST "%dp0%\\node.exe" (',
          '  SET "_prog=%dp0%\\node.exe"',
          ") ELSE (",
          '  SET "_prog=node"',
          ")",
          'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\typescript\\bin\\tsc" %*',
        ].join("\r\n"),
        "utf8",
      );
      const npmResolved = resolveSafeSubprocessLaunch(npmShim, ["--noEmit"], "win32");
      assert.equal("error" in npmResolved, false);
      if (!("error" in npmResolved)) {
        assert.equal(npmResolved.args[0], targetScript);
        assert.equal(npmResolved.windowsVerbatimArguments, undefined);
      }

      const pnpmShim = join(dir, "eslint.cmd");
      await writeFile(
        pnpmShim,
        [
          "@SETLOCAL",
          '@SET "NODE_PATH=%~dp0\\..\\.pnpm\\node_modules;%NODE_PATH%"',
          'node "%~dp0\\node_modules\\typescript\\bin\\tsc" %*',
        ].join("\r\n"),
        "utf8",
      );
      const pnpmResolved = resolveSafeSubprocessLaunch(pnpmShim, ["."], "win32");
      assert.equal("error" in pnpmResolved, false);
      if (!("error" in pnpmResolved)) {
        assert.ok(pnpmResolved.env?.NODE_PATH?.includes(".pnpm\\node_modules"));
      }

      const rawBatch = join(dir, "Program Files (x86)", "tool.cmd");
      await mkdir(join(dir, "Program Files (x86)"), { recursive: true });
      await writeFile(rawBatch, "@echo off\r\n", "utf8");
      const parenResolved = resolveSafeSubprocessLaunch(rawBatch, ["app/(auth)/page.tsx"], "win32");
      assert.equal("error" in parenResolved, false);

      // Probe Python .venv/Scripts (or .venv/bin on POSIX) as project-local requiring trust.
      const venvDir = join(dir, ".venv", process.platform === "win32" ? "Scripts" : "bin");
      await mkdir(venvDir, { recursive: true });
      await writeFile(join(dir, "pyproject.toml"), "[tool.ruff]\n", "utf8");
      const ruffBin = join(venvDir, process.platform === "win32" ? "ruff.exe" : "ruff");
      await writeFile(ruffBin, "", "utf8");
      const detected = await detectProjectRunners(dir, "");
      assert.equal(detected.resolved.ruff?.command, ruffBin);
      assert.equal(detected.resolved.ruff?.origin, "project");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("F-P1-50: ranks project-configured ESLint above global PATH Biome and detects solution-style tsconfig.json", async () => {
    const dir = await mkdtemp(join(tmpdir(), "sokami-diag-f-p1-50-"));
    try {
      await writeFile(join(dir, "eslint.config.mjs"), "export default [];\n", "utf8");
      await writeFile(
        join(dir, "tsconfig.json"),
        '// solution config\n{\n  "files": [],\n  "references": [{ "path": "./tsconfig.app.json" }],\n}\n',
        "utf8",
      );
      const order = await rankJsLinterOrder(dir, {
        biome: { command: "C:\\global\\biome.exe", origin: "path", requiresTrust: false },
        eslint: { command: join(dir, "node_modules", ".bin", "eslint"), origin: "project", requiresTrust: true },
      });
      assert.equal(order[0], "eslint", "project-configured ESLint must outrank ambient global PATH Biome");
      assert.equal(
        await isSolutionTsConfig(dir),
        true,
        "solution-style tsconfig (files:[] + references) must be detected",
      );

      await writeFile(join(dir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }), "utf8");
      assert.equal(await isSolutionTsConfig(dir), false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
