// Tests for `@sokami/host-tools`: Windows path hardening (mixed slashes, dangling symlinks, production ~/.sokami workspace),
// output offloading, tool registry and fail-closed guards.

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as toolsPlugin from "./index.ts";
import { applyOutputBudget, truncateTextHeadTail } from "./offload.ts";
import {
  classifyProtectedPath,
  isPathWithinRoot,
  parseWslUncPath,
  stripWindowsExtendedPrefix,
  validateAndResolvePath,
} from "./path-guard.ts";
import { ToolService } from "./service.ts";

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

  // Controlled WSL2 paths (`\\wsl.localhost\<distro>\...`) normalize `..`, reject leading-hyphen distro names,
  // are accepted when baseDir itself is a WSL workspace (or allowUnc is set), and stay blocked from non-WSL workspaces.
  assert.deepEqual(parseWslUncPath("\\\\wsl.localhost\\Ubuntu-24.04\\home\\dev\\repo"), {
    distro: "Ubuntu-24.04",
    linuxPath: "/home/dev/repo",
    canonicalPrefix: "\\\\wsl.localhost\\Ubuntu-24.04",
  });
  assert.deepEqual(parseWslUncPath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\..\\..\\etc\\passwd"), {
    distro: "Ubuntu",
    linuxPath: "/etc/passwd",
    canonicalPrefix: "\\\\wsl.localhost\\Ubuntu",
  });
  assert.equal(parseWslUncPath("\\\\wsl.localhost\\--exec\\home"), null);
  assert.equal(parseWslUncPath("\\\\evil-server\\share\\file.txt"), null);
  const wslFromWindows = validateAndResolvePath("\\\\wsl.localhost\\Ubuntu\\home\\dev\\app.ts", base, {
    platform: "win32",
  });
  assert.equal(wslFromWindows.ok, false);
  if (!wslFromWindows.ok) assert.equal(wslFromWindows.reason, "unc_not_allowed");
  const wslFromWslBase = validateAndResolvePath(
    "\\\\wsl.localhost\\Ubuntu\\home\\dev\\app.ts",
    "\\\\wsl.localhost\\Ubuntu\\home\\dev",
    { platform: "win32" },
  );
  assert.equal(wslFromWslBase.ok, true);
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

test("applyOutputBudget replaces >4 KiB indexed outputs with compact digest and honors Lost-Bet passthrough up to 16 KiB", async () => {
  const ses = newId("ses");
  const lostBets = new Set<string>();
  const resources = {
    getBlobPath: () => undefined,
    createFromBuffer: async ({ data }: { data: Uint8Array }) => ({
      id: newId("res"),
      sha256: createHash("sha256").update(data).digest("hex"),
      kind: "tool_output" as const,
      filename: null,
      meta: null,
      width: null,
      height: null,
      mimeType: "text/plain",
      sessionId: ses,
      sizeBytes: data.length,
      createdAt: 1,
    }),
  };
  const indexer = {
    describeOutput: () => "120 lines, 1 rare: ERROR needle",
    hasLostBet: (_sessionId: typeof ses, toolKey: string) => lostBets.has(toolKey),
    markLostBet: (_sessionId: typeof ses, toolKey: string) => {
      lostBets.add(toolKey);
    },
  };

  // 8 KiB output (> 4 KiB trigger, <= 16 KiB Lost-Bet cap, <= 32 KiB default maxBytes)
  const payload = Array.from({ length: 100 }, (_, i) => `row-${i}: ${"x".repeat(70)}`).join("\n");
  assert.ok(Buffer.byteLength(payload, "utf8") > 4096 && Buffer.byteLength(payload, "utf8") < 16_384);

  // Before Lost-Bet: replaced with compact preview + shapeDigest + tool_output_search hint
  const compact = await applyOutputBudget(
    { content: [{ type: "text", text: payload }], isError: false },
    {
      outputIndexer: indexer,
      resources,
      turnId: "turn",
      stepId: "step",
      sessionId: ses,
      toolName: "shell",
      callId: "very-long-provider-call-id-prefix-000000001",
    },
  );
  assert.equal(compact.truncated, true);
  const compactText = compact.content[0]?.type === "text" ? compact.content[0].text : "";
  assert.ok(Buffer.byteLength(compactText, "utf8") < 3500);
  assert.match(compactText, /Shape digest:/);
  assert.match(compactText, /tool_output_search/);

  // Long callIds sharing the first 24 chars MUST produce distinct hashed handleIds
  const second = await applyOutputBudget(
    { content: [{ type: "text", text: payload }], isError: false },
    {
      outputIndexer: indexer,
      resources,
      turnId: "turn",
      stepId: "step",
      sessionId: ses,
      toolName: "shell",
      callId: "very-long-provider-call-id-prefix-000000002",
    },
  );
  assert.ok(compact.outputRef);
  assert.deepEqual(compact.resourceIds, [compact.outputRef.resourceId]);
  assert.notEqual(compact.outputRef.handleId, second.outputRef?.handleId);
  const opts = {
    sessionId: ses,
    turnId: "turn",
    stepId: "step2",
    callId: "very-long-provider-call-id-prefix-000000001",
    toolName: "shell",
    outputIndexer: indexer,
  };
  const raw = { content: [{ type: "text" as const, text: payload }], isError: false };
  const repeated = await applyOutputBudget(raw, { ...opts, resources });
  assert.notEqual(compact.outputRef.handleId, repeated.outputRef?.handleId);
  assert.equal(await applyOutputBudget(raw, opts), raw);
  const failed = await applyOutputBudget(raw, {
    ...opts,
    maxBytes: 1024,
    resources: {
      ...resources,
      createFromBuffer: async () => {
        throw new Error("full");
      },
    },
  });
  assert.equal(failed.outputRef, undefined);
  assert.match(JSON.stringify(failed.content), /unavailable/);

  // After Lost-Bet is active: same 8 KiB output passes through intact!
  lostBets.add("shell");
  const passthrough = await applyOutputBudget(
    { content: [{ type: "text", text: payload }], isError: false },
    {
      outputIndexer: indexer,
      resources,
      turnId: "turn",
      stepId: "step",
      sessionId: ses,
      toolName: "shell",
      callId: "call_after_lost_bet",
    },
  );
  assert.equal(passthrough.truncated, undefined);
  const passText = passthrough.content[0]?.type === "text" ? passthrough.content[0].text : "";
  assert.ok(passText.includes("row-50:"));
  assert.match(passText, /Lost-Bet passthrough/);

  // F-P1-34: When outputIndexer reports unavailable (search disabled / broken), NEVER compress >4 KiB to 1.5 KiB or advertise tool_output_search!
  const unavailableIndexer = {
    ...indexer,
    isAvailable: () => false,
  };
  const unindexed = await applyOutputBudget(
    { content: [{ type: "text", text: payload }], isError: false },
    {
      outputIndexer: unavailableIndexer,
      resources,
      turnId: "turn",
      stepId: "step",
      sessionId: ses,
      toolName: "shell",
      callId: "call_when_search_disabled",
    },
  );
  assert.equal(unindexed.outputRef, undefined);
  assert.equal(unindexed.truncated, undefined);
  const unindexedText = unindexed.content[0]?.type === "text" ? unindexed.content[0].text : "";
  assert.equal(unindexedText, payload, "8 KiB payload within 32 KiB inline budget must pass through untouched");
  assert.equal(unindexedText.includes("tool_output_search"), false);
});

test("F-P1-13: ToolService enforces uniform per-tool execution timeout and aborts hung tools cleanly", async () => {
  const ctx = new Context();
  const service = new ToolService(ctx, undefined, { defaultExecutionTimeoutMs: 60 });
  let sawAbort = false;
  service.register({
    name: "hung_tool",
    description: "Never resolves unless aborted",
    parameters: { type: "object", properties: {} },
    category: "read",
    concurrency: "shared",
    execute: async (_args, execCtx) => {
      await new Promise<void>((resolve) => {
        execCtx.signal.addEventListener(
          "abort",
          () => {
            sawAbort = true;
            resolve();
          },
          { once: true },
        );
      });
      return { content: [{ type: "text", text: "late" }], isError: false };
    },
  });

  const res = await service.execute(
    "hung_tool",
    {},
    {
      sessionId: newId("ses"),
      turnId: newId("trn"),
      stepId: newId("stp"),
      callId: "call_timeout_1",
      cwd: tmpdir(),
      workspaceRoot: tmpdir(),
      sokamiDataRoot: tmpdir(),
      modelSupportsImages: false,
      signal: new AbortController().signal,
      onDelta: () => {},
    },
  );
  assert.equal(res.isError, true);
  assert.equal(sawAbort, true, "timeout must abort the tool execution signal");
  const text = res.content[0]?.type === "text" ? res.content[0].text : "";
  assert.match(text, /timed out after 60ms/);
  await ctx.fiber.dispose();
});
