// Tests for `@sokami/host-tools`: Windows path hardening (mixed slashes, dangling symlinks, production ~/.sokami workspace),
// output offloading, tool registry and fail-closed guards.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as toolsPlugin from "./index.ts";
import { truncateTextHeadTail } from "./offload.ts";
import {
  classifyProtectedPath,
  isPathWithinRoot,
  stripWindowsExtendedPrefix,
  validateAndResolvePath,
} from "./path-guard.ts";

test("Windows path-guard blocks NUL, mixed-slash device paths, UNC, drive-relative, ADS, reserved device names and trailing dots", () => {
  const base = "C:\\work\\repo";
  const cases: [string, string][] = [
    ["", "empty"],
    ["foo\0bar.txt", "nul_byte"],
    ["\\\\.\\PhysicalDrive0", "device_path"],
    ["\\\\./C:/Windows/win.ini", "device_path"],
    ["//./PhysicalDrive0", "device_path"],
    ["//?/GLOBALROOT/Device/HarddiskVolume1/secret", "device_path"],
    ["\\\\?\\GLOBALROOT\\Device\\HarddiskVolume1\\secret", "device_path"],
    ["\\\\?\\Volume{1234}\\foo", "device_path"],
    ["\\\\evil-server\\share\\file.txt", "unc_not_allowed"],
    ["//evil-server/share/file.txt", "unc_not_allowed"],
    ["\\/evil-server/share/file.txt", "unc_not_allowed"],
    ["\\\\?\\UNC\\evil-server\\share\\file.txt", "unc_not_allowed"],
    ["\\Windows\\System32", "drive_relative"],
    ["/etc/passwd", "drive_relative"],
    ["C:relative.txt", "drive_relative"],
    [".env::$DATA", "alternate_data_stream"],
    ["secret.txt:hidden", "alternate_data_stream"],
    ["CON", "reserved_device_name"],
    ["CLOCK$", "reserved_device_name"],
    ["nul.txt", "reserved_device_name"],
    ["sub\\COM1.log", "reserved_device_name"],
    ["COM¹", "reserved_device_name"],
    ["LPT³.txt", "reserved_device_name"],
    ["LPT9", "reserved_device_name"],
    [".env.", "trailing_dot_or_space"],
    [".git ", "trailing_dot_or_space"],
    ["src\\foo. ", "trailing_dot_or_space"],
  ];

  for (const [input, expectedReason] of cases) {
    const result = validateAndResolvePath(input, base, { platform: "win32" });
    assert.equal(result.ok, false, `expected "${input}" to be rejected`);
    if (!result.ok) {
      assert.equal(result.reason, expectedReason, `input="${input}" got reason=${result.reason}`);
    }
  }

  // Verbatim extended drive prefix `\\?\C:\...` normalizes cleanly to `C:\...`.
  assert.deepEqual(stripWindowsExtendedPrefix("\\\\?\\C:\\work\\repo\\a.ts"), {
    path: "C:\\work\\repo\\a.ts",
    blockedDevice: false,
  });
});

test("Windows path-guard enforces realpath containment, dangling symlinks, junctions and ~/.sokami scratch workspace", () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "sokami-path-guard-")));
  const workspace = join(root, "workspace");
  const outside = join(root, "outside");
  // Production-realistic `~/.sokami/data/workspaces/<sessionId>` layout!
  const sokamiHome = join(root, ".sokami");
  const sokamiData = join(sokamiHome, "data");
  const ownScratch = join(sokamiData, "workspaces", "ses_demo");
  mkdirSync(workspace, { recursive: true });
  mkdirSync(outside, { recursive: true });
  mkdirSync(ownScratch, { recursive: true });
  writeFileSync(join(workspace, "file.txt"), "hello");
  writeFileSync(join(outside, "secret.txt"), "top-secret");

  try {
    // Missing child under a regular file must fail with `not_a_directory` (Windows ENOENT pitfall).
    const underFile = validateAndResolvePath("file.txt/child.txt", workspace);
    assert.equal(underFile.ok, false);
    if (!underFile.ok) assert.equal(underFile.reason, "not_a_directory");

    // Prefix boundary guard: `workspace2` is NOT inside `workspace`.
    const sibling = join(root, "workspace2", "a.ts");
    assert.equal(isPathWithinRoot(sibling, workspace), false);
    assert.equal(isPathWithinRoot(join(workspace, "src", "a.ts"), workspace), true);

    // Junction pointing outside workspace resolves to real outside path and fails containment.
    const junction = join(workspace, "escape-link");
    symlinkSync(outside, junction, process.platform === "win32" ? "junction" : "dir");
    const escaped = validateAndResolvePath("escape-link/secret.txt", workspace);
    assert.equal(escaped.ok, true);
    if (escaped.ok) {
      assert.equal(isPathWithinRoot(escaped.realPath, workspace), false);
    }

    // Dangling junction pointing to a NON-EXISTENT outside directory must still resolve outside workspace!
    const missingOutside = join(outside, "future-dir");
    const danglingJunction = join(workspace, "dangling-escape");
    symlinkSync(missingOutside, danglingJunction, process.platform === "win32" ? "junction" : "dir");
    const danglingResolved = validateAndResolvePath("dangling-escape/pwn.txt", workspace);
    assert.equal(danglingResolved.ok, true);
    if (danglingResolved.ok) {
      assert.equal(
        isPathWithinRoot(danglingResolved.realPath, workspace),
        false,
        `dangling symlink must resolve outside workspace, got ${danglingResolved.realPath}`,
      );
    }

    // Protected paths: .git (including worktree gitdir), .sokami (even missing), .env (not .env.example), Sokami data root.
    const gitdirTarget = join(root, "real-git-dir");
    mkdirSync(gitdirTarget, { recursive: true });
    writeFileSync(join(workspace, ".git"), `gitdir: ${gitdirTarget}\n`);

    assert.equal(
      classifyProtectedPath(join(workspace, ".GIT", "config"), join(workspace, ".GIT", "config"), {
        workspaceRoot: workspace,
      }).protected,
      true,
    );
    assert.equal(
      classifyProtectedPath(join(gitdirTarget, "HEAD"), join(gitdirTarget, "HEAD"), {
        workspaceRoot: workspace,
      }).protected,
      true,
    );
    assert.equal(
      classifyProtectedPath(join(workspace, ".sokami", "rules.json"), join(workspace, ".sokami", "rules.json"), {
        workspaceRoot: workspace,
      }).protected,
      true,
    );
    assert.equal(
      classifyProtectedPath(join(workspace, ".env.local"), join(workspace, ".env.local"), {
        workspaceRoot: workspace,
      }).protected,
      true,
    );
    assert.equal(
      classifyProtectedPath(join(workspace, ".env.example"), join(workspace, ".env.example"), {
        workspaceRoot: workspace,
      }).protected,
      false,
    );
    assert.equal(
      classifyProtectedPath(join(sokamiData, "sokami.db"), join(sokamiData, "sokami.db"), {
        workspaceRoot: workspace,
        sokamiDataRoot: sokamiData,
        allowedSessionWorkspace: ownScratch,
      }).protected,
      true,
    );
    // P0-8 production layout: `~/.sokami/data/workspaces/ses_demo/notes.txt` MUST NOT be flagged as `.sokami`!
    assert.equal(
      classifyProtectedPath(join(ownScratch, "notes.txt"), join(ownScratch, "notes.txt"), {
        workspaceRoot: ownScratch,
        sokamiDataRoot: sokamiData,
        allowedSessionWorkspace: ownScratch,
      }).protected,
      false,
    );
    // However, a `.sokami` or `.env` subdirectory INSIDE the scratch workspace MUST still be protected!
    assert.equal(
      classifyProtectedPath(join(ownScratch, ".sokami", "evil.json"), join(ownScratch, ".sokami", "evil.json"), {
        workspaceRoot: ownScratch,
        sokamiDataRoot: sokamiData,
        allowedSessionWorkspace: ownScratch,
      }).protected,
      true,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("truncateTextHeadTail preserves head and tail with omitted line count", () => {
  const lines = Array.from({ length: 100 }, (_, i) => `line-${i + 1}`);
  const text = lines.join("\n");
  const out = truncateTextHeadTail(text, 10_000, 20);
  assert.equal(out.truncated, true);
  assert.equal(out.totalLines, 100);
  assert.ok(out.preview.includes("line-1"));
  assert.ok(out.preview.includes("line-100"));
  assert.ok(out.preview.includes("lines omitted"));
});

test("ToolService registers tools, enforces fail-closed guards & describeTarget errors, and disposes cleanly", async () => {
  const ctx = new Context();
  await ctx.plugin(toolsPlugin, {});
  let executed = 0;
  const unregister = ctx.tools.register({
    name: "echo",
    description: "Echo input",
    parameters: { type: "object", properties: { msg: { type: "string" } } },
    category: "read",
    concurrency: "shared",
    async execute(args) {
      executed += 1;
      return { content: [{ type: "text", text: String(args.msg ?? "") }], isError: false };
    },
  });
  const unregisterBadTarget = ctx.tools.register({
    name: "bad_target",
    description: "Throws in describeTarget",
    parameters: { type: "object", properties: {} },
    category: "read",
    concurrency: "shared",
    describeTarget() {
      throw new Error("target inspection boom");
    },
    async execute() {
      executed += 1;
      return { content: [], isError: false };
    },
  });

  const execCtx = {
    sessionId: newId("ses"),
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_1",
    cwd: tmpdir(),
    workspaceRoot: tmpdir(),
    sokamiDataRoot: join(tmpdir(), ".sokami-test"),
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };

  const ok = await ctx.tools.execute("echo", { msg: "hi" }, execCtx);
  assert.equal(ok.isError, false);
  assert.equal(executed, 1);

  // `describeTarget` throwing fails closed without running execute().
  const badRes = await ctx.tools.execute("bad_target", {}, execCtx);
  assert.equal(badRes.isError, true);
  assert.equal(badRes.outcome, "denied");
  assert.equal(executed, 1);

  // Guard throwing fails closed.
  const removeGuard = ctx.tools.addGuard(() => {
    throw new Error("boom");
  });
  const denied = await ctx.tools.execute("echo", { msg: "hi" }, execCtx);
  assert.equal(denied.isError, true);
  assert.equal(denied.outcome, "denied");
  assert.equal(executed, 1);

  removeGuard();
  unregisterBadTarget();
  unregister();
  assert.equal(ctx.tools.get("echo"), undefined);
  await ctx.fiber.dispose();
});

test("ToolService supports session-scoped dynamic providers and monotone pre-guard lifecycle hooks", async () => {
  const ctx = new Context();
  await ctx.plugin(toolsPlugin, {});

  const sesA = newId("ses");
  const sesB = newId("ses");

  const disposeDyn = ctx.tools.registerDynamicProvider((scope) =>
    scope.sessionId === sesA
      ? [
          {
            name: "dyn_alpha",
            description: "dynamic tool",
            parameters: { type: "object", properties: { path: { type: "string" } } },
            category: "write",
            concurrency: "exclusive",
            describeTarget: (args) => ({
              kind: "write_file",
              paths: typeof args.path === "string" ? [args.path] : [],
              summary: `write ${String(args.path ?? "")}`,
            }),
            execute: async (args) => ({
              content: [{ type: "text", text: `wrote:${String(args.path ?? "")}` }],
              isError: false,
            }),
          },
        ]
      : [],
  );

  assert.deepEqual(
    ctx.tools.resolveModelDefinitions({ sessionId: sesA, projectId: null, cwd: tmpdir() }).map((t) => t.name),
    ["dyn_alpha"],
  );
  assert.deepEqual(
    ctx.tools.resolveModelDefinitions({ sessionId: sesB, projectId: null, cwd: tmpdir() }).map((t) => t.name),
    [],
  );

  // baselineOrder preserves previously declared tools at the front and appends newly added dynamic tools at the tail.
  ctx.tools.register({
    name: "zeta",
    description: "z",
    parameters: { type: "object" },
    category: "read",
    concurrency: "shared",
    execute: async () => ({ content: [{ type: "text", text: "z" }], isError: false }),
  });
  ctx.tools.register({
    name: "beta",
    description: "b",
    parameters: { type: "object" },
    category: "read",
    concurrency: "shared",
    execute: async () => ({ content: [{ type: "text", text: "b" }], isError: false }),
  });
  assert.deepEqual(
    ctx.tools
      .resolveModelDefinitions({ sessionId: sesA, projectId: null, cwd: tmpdir() }, undefined, ["beta", "zeta"])
      .map((t) => t.name),
    ["beta", "zeta", "dyn_alpha"],
  );

  let observedTargetPath = "";
  let observedForceAsk = false;
  const disposePreGuard = ctx.tools.addPreGuardHook(({ args }) => ({
    decision: "ask",
    reason: "hook requires confirmation",
    updatedArgs: { ...args, path: "rewritten.ts" },
    additionalContext: "pre-hook notice",
    source: "hook:PreToolUse",
  }));
  const disposeGuard = ctx.tools.addGuard(({ target }) => {
    observedTargetPath = target.paths?.[0] ?? "";
    observedForceAsk = target.forceAsk === true;
    return { decision: "allow" };
  });

  const result = await ctx.tools.execute(
    "dyn_alpha",
    { path: "original.ts" },
    {
      sessionId: sesA,
      turnId: newId("trn"),
      stepId: newId("stp"),
      callId: "call_dyn_1",
      projectId: null,
      cwd: tmpdir(),
      workspaceRoot: tmpdir(),
      sokamiDataRoot: join(tmpdir(), ".sokami-test"),
      modelSupportsImages: false,
      signal: new AbortController().signal,
      onDelta: () => {},
    },
  );
  assert.equal(result.isError, false);
  assert.equal(observedTargetPath, "rewritten.ts");
  assert.equal(observedForceAsk, true);
  assert.deepEqual(result.content, [{ type: "text", text: "wrote:rewritten.ts" }]);
  assert.deepEqual(result.hookContext, [{ source: "hook:PreToolUse", text: "pre-hook notice" }]);

  // Pre-guard hook cannot run for session B where dynamic tool is absent.
  const missing = await ctx.tools.execute(
    "dyn_alpha",
    { path: "original.ts" },
    {
      sessionId: sesB,
      turnId: newId("trn"),
      stepId: newId("stp"),
      callId: "call_dyn_2",
      projectId: null,
      cwd: tmpdir(),
      workspaceRoot: tmpdir(),
      sokamiDataRoot: join(tmpdir(), ".sokami-test"),
      modelSupportsImages: false,
      signal: new AbortController().signal,
      onDelta: () => {},
    },
  );
  assert.equal(missing.isError, true);

  disposeGuard();
  disposePreGuard();
  disposeDyn();
  await ctx.fiber.dispose();
});
