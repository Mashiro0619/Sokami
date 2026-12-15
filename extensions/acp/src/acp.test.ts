// Comprehensive unit & real-subprocess integration tests for the official bundled external plugin `extensions/acp/`:
// 1. T3 Code budgeted intact-message portable handoff (priority order, chronological emission, never truncating new msg,
//    leading `/command` deferral, 3-state `pending`/`inline`/`delivered` crash recovery)
// 2. Dual-gen ACP v1 + v2 + Antigravity quirk wire protocol over real stdio subprocesses (`fake-acp-server.mjs`):
//    - v1 handshake, streaming, `null` = unchanged, v1 diff, ID-only permission backfill, cancel on abort, `session/load`
//    - v2 handshake (`"info" in response`), async `prompt` + `state_update: idle`, `null` = clear, v2 `git_patch`, `session/resume`
//    - Antigravity quirk (`protocolVersion: 2` with `agentInfo`, no `info`) -> selects v1 wire dialect
//    - Environment scrubbing (OPENAI_API_KEY / SOKAMI_* never leak) & truncated EOF surfacing real exit code
// 3. 3-tier permission policy (`ask`, `auto_workspace`, `auto_all`)
// 4. Real end-to-end compile, mount, RPC CRUD/detect/check, TurnExecutor run & HMR reload via `@sokami/host-plugin-manager`!

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as credentialsPlugin from "@sokami/host-credentials";
import * as modelsPlugin from "@sokami/host-models";
import * as permissionsPlugin from "@sokami/host-permissions";
import * as pluginManagerPlugin from "@sokami/host-plugin-manager";
import * as projectsPlugin from "@sokami/host-projects";
import * as sessionsPlugin from "@sokami/host-sessions";
import * as settingsPlugin from "@sokami/host-settings";
import * as storagePlugin from "@sokami/host-storage";
import * as toolsPlugin from "@sokami/host-tools";
import {
  AcpClient,
  type AcpNormalizedUpdate,
  AcpRpcError,
  detectAcpDialect,
  extractPaths,
  isHardReconnectFailure,
  mapPermissionOptionKind,
  mergePathLists,
  normalizeUsage,
  selectRejectOption,
} from "./acp-client.ts";
import { managedAdapterBin } from "./adapter-bin.ts";
import { ACP_AGENT_CATALOG } from "./catalog.ts";
import {
  buildPortableHandoff,
  isLeadingSlashCommand,
  needsFreshThreadForCrashRecovery,
  parsePortableHandoffSummary,
} from "./handoff.ts";
import { evaluatePermissionTierAutoReply, formatUserInputForAcp } from "./host.ts";
import { BUILTIN_ACP_PROFILES, estimateTokensPessimistic, sliceSuffixSafe } from "./profiles.ts";

const THIS_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_SERVER = join(THIS_DIR, "fake-acp-server.mjs");
const BUNDLED_ROOT = resolve(THIS_DIR, "..", "..");

test("profiles: Claude is always displayed as 'Claude Agent' (never 'Claude Code') and sliceSuffixSafe preserves surrogates", () => {
  const claude = BUILTIN_ACP_PROFILES.find((p) => p.profile === "claude");
  assert.ok(claude !== undefined);
  assert.equal(claude.displayName, "Claude Agent");
  assert.ok(!claude.displayName.includes("Claude Code"));

  const withEmoji = "abc😀def";
  // "😀" is 2 UTF-16 code units at indices 3 and 4; slicing last 4 code units starts at index 4 (low surrogate).
  const sliced = sliceSuffixSafe(withEmoji, 4);
  assert.equal(sliced, "def");
});

test("adapter detection requires a real package entry and never executes it", (t) => {
  const root = mkdtempSync(join(tmpdir(), "sokami-acp-entry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const meta = BUILTIN_ACP_PROFILES[0];
  assert.ok(meta);
  const modules = join(root, meta.profile, "node_modules");
  const dir = join(modules, meta.adapterPackage);
  const bin = join(modules, ".bin", meta.adapterBin + (process.platform === "win32" ? ".cmd" : ""));
  mkdirSync(dirname(bin), { recursive: true });
  mkdirSync(dir, { recursive: true });
  const probe = () => managedAdapterBin(root, meta);
  assert.equal(probe(), null);
  writeFileSync(
    join(dir, "package.json"),
    JSON.stringify({ name: meta.adapterPackage, bin: { [meta.adapterBin]: "run.cjs" } }),
  );
  const entry = join(dir, "run.cjs");
  if (process.platform === "win32") writeFileSync(bin, `node "%~dp0/../${meta.adapterPackage}/run.cjs" %*\r\n`);
  else symlinkSync(entry, bin);
  assert.equal(probe(), null);
  writeFileSync(entry, "", { mode: 0o755 });
  assert.equal(probe(), null);
  writeFileSync(entry, "#!/usr/bin/env node\nthrow new Error('must not run at install time');");
  assert.equal(probe(), bin);
  if (process.platform === "win32") {
    writeFileSync(bin, "@echo off\r\nexit /b 0");
    assert.equal(probe(), null);
  }
});

test("handoff: selects intact messages by priority, emits chronologically, never truncates current message & defers /command", () => {
  const messages = [
    { role: "user" as const, text: "First goal: build plugin system" },
    { role: "assistant" as const, text: "A".repeat(400), executorName: "Sokami" },
    { role: "user" as const, text: `Middle huge detail ${"B".repeat(500)}` },
    { role: "assistant" as const, text: `Middle reply ${"C".repeat(500)}`, executorName: "Codex" },
    { role: "user" as const, text: "Latest user question" },
    { role: "assistant" as const, text: "Latest assistant answer", executorName: "Claude Agent" },
  ];

  // Tight budget that fits preamble + framing + last user + last assistant + first user, omitting the 3 huge middle messages!
  const newMsg = `Continue with step 4 ${"Z".repeat(2000)}`;
  const result = buildPortableHandoff({
    messages,
    newUserMessage: newMsg,
    budgetTokens: 560,
  });
  assert.equal(result.handoffUsed, true);
  assert.equal(result.deferred, false);
  assert.equal(result.includedCount, 3);
  assert.equal(result.omittedCount, 3);
  assert.ok(result.historyTokens <= 560, `expected historyTokens <= 560, got ${result.historyTokens}`);
  const prefix = result.prompt.slice(0, result.prompt.length - newMsg.length);
  assert.equal(estimateTokensPessimistic(prefix), result.historyTokens);
  assert.ok(result.summary?.includes("3 / 6"));
  // Current user message is NEVER truncated even though it exceeds the history budget!
  assert.ok(result.prompt.includes(newMsg));
  // Strict chronological ordering: first user < latest user < latest assistant < current request.
  const idxFirst = result.prompt.indexOf("First goal: build plugin system");
  const idxLastUser = result.prompt.indexOf("Latest user question");
  const idxLastAssistant = result.prompt.indexOf("Latest assistant answer");
  const idxCurrent = result.prompt.indexOf("[Current user request]:");
  assert.ok(idxFirst > 0 && idxLastUser > idxFirst && idxLastAssistant > idxLastUser && idxCurrent > idxLastAssistant);
  assert.ok(result.prompt.includes("via Claude Agent"));
  assert.ok(!result.prompt.includes("Middle huge detail"));

  // Leading `/command` defers handoff verbatim so slash commands reach the external CLI intact.
  assert.equal(isLeadingSlashCommand("  /review src/index.ts"), true);
  assert.equal(isLeadingSlashCommand("Please check /etc/hosts"), false);
  const deferred = buildPortableHandoff({ messages, newUserMessage: "/compact now" });
  assert.equal(deferred.handoffUsed, false);
  assert.equal(deferred.deferred, true);
  assert.equal(deferred.prompt, "/compact now");

  // 3-state delivery crash recovery helper.
  assert.equal(needsFreshThreadForCrashRecovery("pending"), false);
  assert.equal(needsFreshThreadForCrashRecovery("inline"), true);
  assert.equal(needsFreshThreadForCrashRecovery("delivered"), false);

  // When every prior message exceeds budget, emit an explicit warning summary instead of failing silently.
  const tooTight = buildPortableHandoff({ messages, newUserMessage: "hi", budgetTokens: 80 });
  assert.equal(tooTight.handoffUsed, false);
  assert.equal(tooTight.includedCount, 0);
  assert.equal(tooTight.omittedCount, 6);
  assert.ok(tooTight.summary?.includes("Could not hand off 6 prior message(s)"));
  assert.deepEqual(parsePortableHandoffSummary(tooTight.summary ?? ""), {
    kind: "exceeded",
    delta: false,
    total: 6,
    budget: 80,
  });

  // Delta mode labels intervening turns explicitly and parser accepts both English and legacy persisted Chinese.
  const delta = buildPortableHandoff({
    messages: [{ role: "user", text: "Native side quest" }],
    newUserMessage: "Back to ACP",
    budgetTokens: 2000,
    mode: "delta",
  });
  assert.equal(delta.handoffUsed, true);
  assert.ok(delta.prompt.includes("[Portable conversation delta"));
  assert.ok(delta.summary?.includes("Handed off 1 intervening message(s)"));
  assert.deepEqual(parsePortableHandoffSummary(delta.summary ?? ""), { kind: "full", delta: true, included: 1 });
  assert.deepEqual(parsePortableHandoffSummary("已便携交接 3 / 6 条历史消息（省略 3 条以符合上下文预算）"), {
    kind: "partial",
    delta: false,
    included: 3,
    total: 6,
    omitted: 3,
  });
  assert.deepEqual(parsePortableHandoffSummary("已补充便携交接 2 条期间历史消息"), {
    kind: "full",
    delta: true,
    included: 2,
  });
  assert.deepEqual(parsePortableHandoffSummary("未能补充便携交接 4 条期间历史消息（均超出 500 token 预算）"), {
    kind: "exceeded",
    delta: true,
    total: 4,
    budget: 500,
  });
});

test("mapPermissionOptionKind: checks rejection first and fails closed on unknown/ambiguous labels", () => {
  assert.equal(mapPermissionOptionKind("allow_once", "Allow"), "allow");
  assert.equal(mapPermissionOptionKind("allow_always", "Always allow"), "allow_always");
  assert.equal(mapPermissionOptionKind("reject_once", "Reject"), "reject");
  assert.equal(mapPermissionOptionKind("reject_always", "Always reject"), "reject");
  assert.equal(mapPermissionOptionKind(undefined, "Disallow"), "reject");
  assert.equal(mapPermissionOptionKind(undefined, "Unapproved"), "reject");
  assert.equal(mapPermissionOptionKind(undefined, "Skip"), "reject");
  assert.equal(mapPermissionOptionKind(undefined, "总是取消"), "reject");
  assert.equal(mapPermissionOptionKind(undefined, "Maybe later"), "reject");
  assert.equal(mapPermissionOptionKind(undefined, "允许一次"), "allow");
  assert.equal(mapPermissionOptionKind(undefined, "总是允许"), "allow_always");
});

test("formatUserInputForAcp: appends inline paste, attachment notes, and extra contexts without breaking /command", () => {
  const formatted = formatUserInputForAcp({
    text: "/review",
    attachments: [
      {
        resourceId: "res_1",
        kind: "paste",
        filename: "snippet.ts",
        mimeType: "text/plain",
        sizeBytes: 12,
        inlineText: "const x = 1;",
      },
      { resourceId: "res_2", kind: "image", filename: "shot.png", mimeType: "image/png", sizeBytes: 1024 },
    ],
    extraContexts: [{ source: "git", text: "branch main" }],
  });
  assert.equal(isLeadingSlashCommand(formatted), true);
  assert.ok(formatted.includes("const x = 1;"));
  assert.ok(formatted.includes("shot.png"));
  assert.ok(formatted.includes("[Context (git)]"));
});

test("desktop entry: uses @sokami/store update() (zero store.setState or useSyncExternalStore)", () => {
  const src = readFileSync(join(THIS_DIR, "desktop.tsx"), "utf8");
  assert.equal(src.includes("store.setState"), false);
  assert.equal(src.includes("useSyncExternalStore"), false);
});

test("AcpClient v1: handshake, env scrub, streaming, null=unchanged, ID-only permission backfill, abort cancel & truncated EOF", async (t) => {
  const prevOpenAi = process.env.OPENAI_API_KEY;
  const prevSokami = process.env.SOKAMI_TEST_SECRET;
  process.env.OPENAI_API_KEY = "sk-should-be-scrubbed";
  process.env.SOKAMI_TEST_SECRET = "secret-should-be-scrubbed";
  t.after(() => {
    if (prevOpenAi === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = prevOpenAi;
    if (prevSokami === undefined) delete process.env.SOKAMI_TEST_SECRET;
    else process.env.SOKAMI_TEST_SECRET = prevSokami;
  });

  const warnings: string[] = [];
  const client = AcpClient.spawn({
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "v1"],
    cwd: THIS_DIR,
    logger: { warn: (msg) => warnings.push(msg) },
  });
  t.after(() => client.close());

  const info = await client.initialize();
  assert.equal(info.dialect, "v1");
  assert.equal(info.agentName, "FakeAcpV1");
  assert.equal(info.supportsLoad, true);

  const created = await client.createSession(THIS_DIR);
  await client.setMode(created.sessionId, "default");
  await client.setModel(created.sessionId, "fake-model");
  await client.resumeSession(created.sessionId, THIS_DIR);

  const updates: AcpNormalizedUpdate[] = [];
  let seenPermTitle = "";
  let seenPermCommand: string | undefined;
  const res1 = await client.prompt({
    sessionId: created.sessionId,
    text: "Hello [ask] [id-only]",
    signal: new AbortController().signal,
    onUpdate: (u) => updates.push(u),
    onPermission: async (req) => {
      seenPermTitle = req.title;
      seenPermCommand = req.command;
      return { outcome: "selected", optionId: "opt_allow" };
    },
  });
  assert.equal(res1.stopReason, "end_turn");
  assert.equal(res1.usage?.inputTokens, 100);
  // Backfilled from tracked `tc_1` even though v1 server sent ID-only `{ toolCallId: "tc_1" }`!
  assert.equal(seenPermTitle, "Run unit check");
  assert.equal(seenPermCommand, "echo ok");

  const fullText = updates
    .filter((u): u is Extract<AcpNormalizedUpdate, { type: "message_chunk" }> => u.type === "message_chunk")
    .map((u) => u.text)
    .join("");
  assert.ok(fullText.includes("[perm:selected:opt_allow]"));
  assert.ok(fullText.includes("[env:clean]"));
  assert.ok(!fullText.includes("sk-should-be-scrubbed"));

  // v1 diff parsed properly.
  const toolDone = updates.find((u) => u.type === "tool_call_update" && u.diffs !== undefined);
  assert.ok(toolDone?.type === "tool_call_update");
  assert.equal(toolDone.diffs?.[0]?.path, "src/app.ts");
  assert.equal(toolDone.diffs?.[0]?.newText, "newLine");

  // v1 `null` fields mean unchanged (`clearTitle`/`clearDetail`/`clearOutput` must NOT be set!).
  const nullUpdates: AcpNormalizedUpdate[] = [];
  await client.prompt({
    sessionId: created.sessionId,
    text: "[clear-null]",
    signal: new AbortController().signal,
    onUpdate: (u) => nullUpdates.push(u),
  });
  const nullPatch = nullUpdates.find((u) => u.type === "tool_call_update" && u.toolCallId === "tc_null");
  assert.ok(nullPatch?.type === "tool_call_update");
  assert.equal(nullPatch.clearTitle, undefined);
  assert.equal(nullPatch.clearDetail, undefined);
  assert.equal(nullPatch.clearOutput, undefined);
  // Unknown `vendor_future_event` warned strictly ONCE across multiple prompts!
  assert.equal(warnings.filter((w) => w.includes("unknown ACP session/update")).length, 1);

  // Abort cancels pending permission request cleanly.
  const ac = new AbortController();
  let permSignalAborted = false;
  const abortPromise = client.prompt({
    sessionId: created.sessionId,
    text: "[ask-sleep] [sleep]",
    signal: ac.signal,
    onUpdate: () => {},
    onPermission: async (_req, permSignal) =>
      new Promise((resolve) => {
        permSignal.addEventListener(
          "abort",
          () => {
            permSignalAborted = true;
            resolve({ outcome: "cancelled" });
          },
          { once: true },
        );
        setTimeout(() => ac.abort(), 30);
      }),
  });
  const abortedRes = await abortPromise;
  assert.equal(abortedRes.stopReason, "cancelled");
  assert.equal(permSignalAborted, true);

  // Simulated crash with truncated trailing NDJSON line surfaces real exit code & stderr!
  const crashClient = AcpClient.spawn({
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "v1"],
    cwd: THIS_DIR,
  });
  t.after(() => crashClient.close());
  await crashClient.initialize();
  const crashSession = await crashClient.createSession(THIS_DIR);
  await assert.rejects(
    () =>
      crashClient.prompt({
        sessionId: crashSession.sessionId,
        text: "[crash]",
        signal: new AbortController().signal,
        onUpdate: () => {},
      }),
    /code=2.*fatal simulated crash/,
  );

  // Oversized newline-less stdout frame trips `maxStdoutBufferChars` and terminates the child cleanly.
  const floodClient = AcpClient.spawn({
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "v1"],
    cwd: THIS_DIR,
    maxStdoutBufferChars: 2048,
  });
  t.after(() => floodClient.close());
  await floodClient.initialize();
  const floodSession = await floodClient.createSession(THIS_DIR);
  await assert.rejects(
    () =>
      floodClient.prompt({
        sessionId: floodSession.sessionId,
        text: "[flood]",
        signal: new AbortController().signal,
        onUpdate: () => {},
      }),
    /framing buffer exceeded/,
  );
});

test("AcpClient v2: detects via 'info' in response, async prompt settles on state_update idle, null=clear, git_patch & session/resume", async (t) => {
  assert.equal(detectAcpDialect({ protocolVersion: 2, info: { name: "x" } }), "v2");
  assert.equal(detectAcpDialect({ protocolVersion: 2, agentInfo: { name: "Antigravity" } }), "v1");

  const client = AcpClient.spawn({
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "v2"],
    cwd: THIS_DIR,
  });
  t.after(() => client.close());

  const info = await client.initialize();
  assert.equal(info.dialect, "v2");
  assert.equal(info.agentName, "FakeAcpV2");
  assert.equal(info.supportsResume, true);

  const created = await client.createSession(THIS_DIR);
  await client.resumeSession(created.sessionId, THIS_DIR);
  await client.setConfigOption(created.sessionId, "mode", "plan");

  const updates: AcpNormalizedUpdate[] = [];
  const res = await client.prompt({
    sessionId: created.sessionId,
    text: "Run v2 [ask]",
    signal: new AbortController().signal,
    onUpdate: (u) => updates.push(u),
    onPermission: async () => ({ outcome: "selected", optionId: "opt_always" }),
  });
  assert.equal(res.stopReason, "end_turn");
  assert.equal(res.usage?.cachedTokens, 10);

  const diffUpdate = updates.find((u) => u.type === "tool_call_update" && u.diffs !== undefined);
  assert.ok(diffUpdate?.type === "tool_call_update");
  assert.equal(diffUpdate.diffs?.[0]?.path, "src/app.ts");
  assert.ok(diffUpdate.diffs?.[0]?.patch?.includes("+newLine"));

  // In v2, explicit `null` clears fields!
  const nullUpdates: AcpNormalizedUpdate[] = [];
  await client.prompt({
    sessionId: created.sessionId,
    text: "[clear-null]",
    signal: new AbortController().signal,
    onUpdate: (u) => nullUpdates.push(u),
  });
  const nullPatch = nullUpdates.find((u) => u.type === "tool_call_update" && u.toolCallId === "tc_null");
  assert.ok(nullPatch?.type === "tool_call_update");
  assert.equal(nullPatch.clearTitle, true);
  assert.equal(nullPatch.clearDetail, true);
  assert.equal(nullPatch.clearOutput, true);
});

test("AcpClient Antigravity quirk: protocolVersion 2 with agentInfo (no info) negotiates v1 dialect", async (t) => {
  const client = AcpClient.spawn({
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "antigravity"],
    cwd: THIS_DIR,
  });
  t.after(() => client.close());

  const info = await client.initialize();
  assert.equal(info.protocolVersion, 2);
  assert.equal(info.dialect, "v1");
  assert.equal(info.agentName, "AntigravityQuirk");

  const created = await client.createSession(THIS_DIR);
  const res = await client.prompt({
    sessionId: created.sessionId,
    text: "Quirk check",
    signal: new AbortController().signal,
    onUpdate: () => {},
  });
  assert.equal(res.stopReason, "end_turn");
});

test("evaluatePermissionTierAutoReply: enforces ask / auto_workspace / auto_all boundaries strictly", (t) => {
  const sandbox = mkdtempSync(join(tmpdir(), "sokami-acp-perm-"));
  t.after(() => rmSync(sandbox, { recursive: true, force: true }));
  const cwd = resolve(sandbox, "ws");
  mkdirSync(join(cwd, "src"), { recursive: true });
  writeFileSync(join(cwd, "src", "a.ts"), "export {};\n", "utf8");
  writeFileSync(join(cwd, ".env"), "SECRET=1\n", "utf8");
  const opts = [
    { id: "allow", label: "Allow", kind: "allow" as const },
    { id: "deny", label: "Deny", kind: "reject" as const },
  ];
  const allowAlwaysOnly = [
    { id: "always", label: "Always allow", kind: "allow_always" as const },
    { id: "deny", label: "Deny", kind: "reject" as const },
  ];
  const editInside = {
    sessionId: "s",
    toolName: "acp.edit",
    kind: "edit",
    title: "Edit",
    paths: ["src/a.ts"],
    options: opts,
  };
  const readMissingPaths = {
    sessionId: "s",
    toolName: "acp.read",
    kind: "read",
    title: "Read without paths",
    options: opts,
  };
  const editAllowAlwaysOnly = { ...editInside, options: allowAlwaysOnly };
  const readInsideFileUri = {
    sessionId: "s",
    toolName: "acp.read",
    kind: "read",
    title: "Read file URI",
    paths: [pathToFileURL(join(cwd, "src", "a.ts")).href],
    options: opts,
  };
  const readOutsideFileUri = {
    sessionId: "s",
    toolName: "acp.read",
    kind: "read",
    title: "Read outside URI",
    paths: [pathToFileURL(join(sandbox, "outside.ts")).href],
    options: opts,
  };
  const shellCmd = {
    sessionId: "s",
    toolName: "acp.shell",
    kind: "shell",
    title: "Run",
    command: "rm -rf x",
    options: opts,
  };

  assert.equal(evaluatePermissionTierAutoReply("ask", editInside, cwd), null);
  assert.deepEqual(evaluatePermissionTierAutoReply("auto_workspace", editInside, cwd), {
    outcome: "selected",
    optionId: "allow",
  });
  assert.deepEqual(evaluatePermissionTierAutoReply("auto_workspace", readInsideFileUri, cwd), {
    outcome: "selected",
    optionId: "allow",
  });
  // Never auto-allow missing paths or escalate to allow_always under auto_workspace!
  assert.equal(evaluatePermissionTierAutoReply("auto_workspace", readMissingPaths, cwd), null);
  assert.equal(evaluatePermissionTierAutoReply("auto_workspace", editAllowAlwaysOnly, cwd), null);
  assert.equal(evaluatePermissionTierAutoReply("auto_workspace", readOutsideFileUri, cwd), null);
  assert.equal(evaluatePermissionTierAutoReply("auto_workspace", shellCmd, cwd), null);

  for (const badPath of [
    "../outside.ts",
    ".env",
    ".env.local",
    ".env.",
    ".env ",
    ".git/config",
    ".gitconfig",
    ".gitmodules",
    ".sokami/settings.json",
    ".agents/skills/foo.md",
    ".claude/settings.json",
    ".codex/auth.json",
    ".mcp.json",
    ".ssh/id_ed25519",
    ".npmrc",
    "certs/private.pem",
    "sokami.db-wal",
    "src/a.ts:ads",
    "https://example.invalid/a.ts",
    "C:relative.ts",
    "\\root-relative.ts",
    "//attacker.invalid/share/a.ts",
    "/\\attacker.invalid/share/a.ts",
    "\\/attacker.invalid/share/a.ts",
    "src/CON.txt",
    "src/nul",
    "src/a\0.ts",
  ]) {
    assert.equal(
      evaluatePermissionTierAutoReply("auto_workspace", { ...editInside, paths: [badPath] }, cwd),
      null,
      `expected auto_workspace to reject "${badPath}"`,
    );
  }

  // Symlink escape / sensitive target checks (skip if OS denies symlink privilege).
  try {
    const envLink = join(cwd, "src", "safe-name.txt");
    symlinkSync(join(cwd, ".env"), envLink);
    assert.equal(
      evaluatePermissionTierAutoReply("auto_workspace", { ...editInside, paths: ["src/safe-name.txt"] }, cwd),
      null,
    );
    const danglingEscape = join(cwd, "src", "dangling.txt");
    symlinkSync(join(sandbox, "does-not-exist-outside.txt"), danglingEscape);
    assert.equal(
      evaluatePermissionTierAutoReply("auto_workspace", { ...editInside, paths: ["src/dangling.txt"] }, cwd),
      null,
    );
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code !== "EPERM" && code !== "EACCES") throw err;
  }

  assert.deepEqual(evaluatePermissionTierAutoReply("auto_all", shellCmd, cwd), {
    outcome: "selected",
    optionId: "allow",
  });
  assert.deepEqual(evaluatePermissionTierAutoReply("auto_all", editAllowAlwaysOnly, cwd), {
    outcome: "selected",
    optionId: "always",
  });
});

test("end-to-end bundled plugin load via @sokami/host-plugin-manager: compile host+desktop+css, run real ACP v2 turn + approval, HMR reload & purge", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "sokami-acp-e2e-"));
  const dataDir = join(root, "data");
  const credDir = join(root, "credentials");
  const logDir = join(root, "logs");
  const pluginsDir = join(root, "plugins");
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(credDir, { recursive: true });
  mkdirSync(logDir, { recursive: true });
  mkdirSync(pluginsDir, { recursive: true });

  class TestPlatform extends Service {
    constructor(ctx: Context) {
      super(ctx, "platform");
    }
    paths() {
      return {
        data: dataDir,
        credentials: credDir,
        logs: logDir,
        plugins: pluginsDir,
        bundledExtensions: BUNDLED_ROOT,
      };
    }
    readonly appVersion = "0.1.0";
    readonly disablePlugins = false;
    readonly safeModeReason = undefined;
    notifyBootStable() {}
    compilePlugin(input: { directory: string }) {
      return pluginManagerPlugin.buildPluginSources(pluginManagerPlugin.readPluginManifest(input.directory));
    }
    registerActivityProvider() {
      return () => {};
    }
    notifyActivityChanged() {}
    async encrypt(plaintext: string): Promise<string> {
      const buf = Buffer.from(plaintext, "utf8");
      for (let i = 0; i < buf.length; i += 1) buf[i] = (buf[i] ?? 0) ^ 0x5a;
      return buf.toString("base64");
    }
    async decrypt(ciphertext: string): Promise<string> {
      const buf = Buffer.from(ciphertext, "base64");
      for (let i = 0; i < buf.length; i += 1) buf[i] = (buf[i] ?? 0) ^ 0x5a;
      return buf.toString("utf8");
    }
  }

  class TestRpc extends Service {
    readonly methods = new Map<string, { params: { parse(v: unknown): unknown }; handler: (p: unknown) => unknown }>();
    readonly notifications: Array<{ name: string; payload: unknown }> = [];
    constructor(ctx: Context) {
      super(ctx, "rpc");
    }
    method(name: string, def: { params: { parse(v: unknown): unknown }; handler: (p: unknown) => unknown }) {
      return this.ctx.effect(() => {
        this.methods.set(name, def);
        return () => {
          if (this.methods.get(name) === def) this.methods.delete(name);
        };
      });
    }
    notify(name: string, payload: unknown) {
      this.notifications.push({ name, payload });
    }
    notifyOrigin(_origin: "local" | "remote", name: string, payload: unknown) {
      this.notifications.push({ name, payload });
    }
    notifyTopic(_topic: string, name: string, payload: unknown) {
      this.notifications.push({ name, payload });
    }
    subscribe() {}
    unsubscribe() {}
    clearTopic() {}
  }

  const ctx = new Context();
  new TestPlatform(ctx);
  const fakeRpc = new TestRpc(ctx);
  await ctx.plugin(storagePlugin);
  await ctx.plugin(credentialsPlugin);
  await ctx.plugin(settingsPlugin);
  await ctx.plugin(projectsPlugin, projectsPlugin.Config.parse({}));
  await ctx.plugin(modelsPlugin, modelsPlugin.Config.parse({}));
  await ctx.plugin(toolsPlugin, {});
  await ctx.plugin(sessionsPlugin, sessionsPlugin.Config.parse({}));
  await ctx.plugin(permissionsPlugin, {});
  await ctx.plugin(pluginManagerPlugin, {});

  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  // Discover bundled `acp` extension and install via the real plugin manager!
  const { bundled } = ctx.pluginManager.list();
  assert.ok(bundled.some((b) => b.id === "acp"));

  const { plugin: installed } = await ctx.pluginManager.install({
    source: { kind: "bundled", bundledId: "acp" },
    acceptRisk: true,
  });
  assert.equal(installed.id, "acp");
  assert.equal(installed.state, "active", `error=${installed.error} details=${installed.errorDetails}`);
  assert.equal(installed.isBundledOfficial, true);
  assert.equal(installed.hasHost, true);
  assert.equal(installed.hasDesktop, true);
  assert.equal(installed.hostLoaded, true);
  const { bundles } = ctx.pluginManager.getDesktopManifest();
  const acpBundle = bundles.find((b) => b.id === "acp");
  assert.ok(acpBundle !== undefined);
  assert.ok(acpBundle.entryUrl.includes("/plugins/acp/rev-"));
  assert.ok(acpBundle.cssUrl?.endsWith(".css"));
  const renderer = readFileSync(join(pluginsDir, ".compiled", "acp", `rev-${acpBundle.rev}`, "desktop.mjs"), "utf8");
  assert.doesNotMatch(renderer, /\bprocess\.platform\b/u, "The sandboxed desktop renderer has no Node process global.");
  assert.ok(ctx.sessions.listTurnExecutors().includes("ext.acp"));

  // Invoke real RPC methods registered on `ctx.rpc` by the dynamically compiled `ext-acp` Host entry!
  const callRpc = async <T>(method: string, params: unknown): Promise<T> => {
    const def = fakeRpc.methods.get(method);
    assert.ok(def !== undefined, `expected RPC method ${method} to be registered`);
    const parsed = def.params.parse(params);
    return (await def.handler(parsed)) as T;
  };

  const detected = await callRpc<{ entries: Array<{ profile: string; displayName: string }> }>("ext/acp/detect", {});
  assert.equal(detected.entries.length, 2);
  assert.equal(detected.entries.find((e) => e.profile === "claude")?.displayName, "Claude Agent");

  // Create custom ACP agent with a secret API key to verify F-P1-59 encrypted storage & masked RPC output!
  const acpSecret = "sk-ant-acp-secret-9999";
  const { agent } = await callRpc<{
    agent: { id: string; name: string; revision: string; env: Record<string, string> };
  }>("ext/acp/create", {
    profile: "custom",
    name: "Local Fake V2",
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "v2"],
    env: { ANTHROPIC_API_KEY: acpSecret },
    defaultPermissionTier: "ask",
    enabled: true,
  });
  assert.ok(agent.id.startsWith("agt_"));
  assert.equal(agent.env.ANTHROPIC_API_KEY, "••••••••", "ext/acp/create must mask env secrets in RPC reply");

  // Verify SQLite `ext_acp__agent.env_json` holds ONLY `${secret:crd_...}` and ZERO plaintext!
  const rawRow = ctx.storage.prepare("SELECT env_json FROM ext_acp__agent WHERE id = ?").get(agent.id) as
    | { env_json?: string }
    | undefined;
  assert.ok(rawRow?.env_json !== undefined);
  assert.equal(rawRow.env_json.includes(acpSecret), false, "SQLite env_json must NEVER store plaintext secrets");
  assert.match(
    rawRow.env_json,
    /\$\{secret:crd_[A-Za-z0-9_-]+\}/,
    "SQLite env_json must store encrypted credential ref",
  );

  const listed = await callRpc<{ agents: Array<{ id: string; env: Record<string, string> }> }>("ext/acp/list", {});
  assert.equal(
    listed.agents.find((a) => a.id === agent.id)?.env.ANTHROPIC_API_KEY,
    "••••••••",
    "ext/acp/list must NEVER expose plaintext secrets",
  );
  // Updating with untouched mask sentinel must preserve the underlying encrypted credential reference!
  const updated = await callRpc<{ agent: { id: string; revision: string; env: Record<string, string> } }>(
    "ext/acp/update",
    {
      id: agent.id,
      revision: agent.revision,
      env: { ANTHROPIC_API_KEY: "••••••••" },
    },
  );
  const rawAfterUpdate = ctx.storage.prepare("SELECT env_json FROM ext_acp__agent WHERE id = ?").get(agent.id) as
    | { env_json?: string }
    | undefined;
  assert.equal(rawAfterUpdate?.env_json, rawRow.env_json, "Unchanged mask sentinel must keep existing credential ref");
  agent.revision = updated.agent.revision;

  const invalid = await callRpc<{ ok: boolean; reason?: string }>("ext/acp/check", {});
  assert.equal(invalid.ok, false);
  assert.equal(invalid.reason, "missingTarget");

  // Handshake check succeeds.
  const check = await callRpc<{ ok: boolean; dialect?: string; agentName?: string }>("ext/acp/check", { id: agent.id });
  assert.equal(check.ok, true);
  assert.equal(check.dialect, "v2");
  assert.equal(check.agentName, "FakeAcpV2");

  // Create a minimal model provider + model to create a session, then assign ACP executor.
  const provider = await ctx.models.createProvider({
    name: "Stub",
    protocol: "openai-completions",
    baseUrl: "https://example.invalid/v1",
  });
  const model = ctx.models.createModel({
    providerId: provider.id,
    modelId: "stub-1",
    name: "Stub 1",
    contextWindow: 32_000,
    maxOutputTokens: 2048,
    reasoningLevels: [],
    input: ["text"],
  });
  const session = ctx.sessions.create({
    projectId: null,
    modelId: model.id,
    reasoning: "off",
    executor: { kind: "ext.acp", id: agent.id, name: agent.name },
  });

  // Start a turn requiring interactive external approval through `ctx.permissions`!
  ctx.sessions.startTurn(session.id, { text: "Please check [ask]" });
  // Wait for approval to appear in PermissionService queue.
  let pendingId: string | undefined;
  for (let i = 0; i < 60; i += 1) {
    const list = ctx.permissions.listPending(session.id).approvals;
    if (list.length > 0) {
      pendingId = list[0]?.id;
      assert.equal(list[0]?.externalAgentName, "Local Fake V2");
      assert.equal(list[0]?.choices?.length, 3);
      break;
    }
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.ok(pendingId !== undefined, "expected interactive ACP permission request");
  ctx.permissions.respondApproval({
    approvalId: pendingId as never,
    decision: "allow_once",
    choiceId: "opt_allow",
  });

  // Wait for turn to finish cleanly.
  for (let i = 0; i < 60; i += 1) {
    if (!ctx.sessions.isRunning(session.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ctx.sessions.isRunning(session.id), false);
  const folded = ctx.sessions.subscribe("sub_1" as never, session.id);
  const doneTurn = folded.turns[0];
  assert.ok(doneTurn !== undefined);
  assert.equal(doneTurn.turn.status, "completed");
  const replyItem = doneTurn.items.find((i) => i.type === "executorMessage");
  assert.ok(replyItem?.type === "executorMessage");
  assert.ok(replyItem.text.includes("[perm:selected:opt_allow]"));
  assert.ok(replyItem.text.includes("Reply(v2) #1"));

  // Verify double-underscore `ext_acp__*` tables exist and warm-pool Turn 2 skips `session/resume`!
  const createdTables = ctx.storage
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ext_acp__%' ORDER BY name ASC")
    .all()
    .map((r) => String(r.name));
  assert.deepEqual(createdTables, ["ext_acp__agent", "ext_acp__thread"]);

  // Unknown session rejected by `ext/acp/setSessionPermissionTier`.
  await assert.rejects(
    () =>
      callRpc("ext/acp/setSessionPermissionTier", {
        sessionId: "ses_does_not_exist",
        agentId: agent.id,
        permissionTier: "auto_workspace",
      }),
    /not found/i,
  );
  // Updating permission tier preserves `native_thread_id` & `handoff_state`.
  await callRpc("ext/acp/setSessionPermissionTier", {
    sessionId: session.id,
    agentId: agent.id,
    permissionTier: "auto_workspace",
  });
  const threadRow = ctx.storage
    .prepare("SELECT native_thread_id, handoff_state, permission_tier FROM ext_acp__thread WHERE session_id = ?")
    .get(session.id) as { native_thread_id: string | null; handoff_state: string; permission_tier: string };
  assert.ok(threadRow.native_thread_id !== null);
  assert.equal(threadRow.handoff_state, "delivered");
  assert.equal(threadRow.permission_tier, "auto_workspace");

  // Warm pool Turn 2 reuses the already-loaded native thread without sending redundant `session/resume`.
  ctx.sessions.startTurn(session.id, { text: "Warm follow-up [show-resumes]" });
  for (let i = 0; i < 60; i += 1) {
    if (!ctx.sessions.isRunning(session.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ctx.sessions.isRunning(session.id), false);
  const folded2 = ctx.sessions.subscribe("sub_2" as never, session.id);
  const turn2Reply = folded2.turns[1]?.items.find((i) => i.type === "executorMessage");
  assert.ok(turn2Reply?.type === "executorMessage");
  assert.ok(turn2Reply.text.includes("Reply(v2) #2 [resumes:0]"));

  // Switch to a second ACP agent (v1) for Turn 3, then back to agent A (v2) for Turn 4 -> delta handoff!
  const { agent: agentB } = await callRpc<{ agent: { id: string; name: string } }>("ext/acp/create", {
    profile: "custom",
    name: "Local Fake V1",
    command: process.execPath,
    args: [FAKE_SERVER, "--mode", "v1"],
    env: {},
    // `fake-acp-server.mjs` scans the whole prompt for `[ask]`, which appears inside Turn 1's inlined handoff.
    defaultPermissionTier: "auto_all",
    enabled: true,
  });
  await ctx.sessions.setExecutor(session.id, { kind: "ext.acp", id: agentB.id, name: agentB.name });
  // P1-13: Under default `workspace_auto`, `auto_all` is monotonically clamped to `auto_workspace`.
  const clampedState = await callRpc<{ permissionTier: string }>("ext/acp/getSessionState", {
    sessionId: session.id,
    agentId: agentB.id,
  });
  assert.equal(clampedState.permissionTier, "auto_workspace");
  ctx.permissions.setMode("full_access", session.id);
  ctx.sessions.startTurn(session.id, { text: "Side quest on agent B" });
  for (let i = 0; i < 60; i += 1) {
    if (!ctx.sessions.isRunning(session.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ctx.sessions.isRunning(session.id), false);
  const folded3 = ctx.sessions.subscribe("sub_3" as never, session.id);
  const turn3Reply = folded3.turns[2]?.items.find((i) => i.type === "executorMessage");
  assert.ok(turn3Reply?.type === "executorMessage");
  assert.ok(turn3Reply.text.includes("[Portable conversation handoff"));
  assert.ok(turn3Reply.text.includes("Warm follow-up"));
  assert.ok(turn3Reply.handoffSummary?.includes("Handed off 4 prior message(s)"));

  // Switch back to warm agent A: Turn 4 receives ONLY the 2 intervening messages from Turn 3 (delta handoff)!
  // Temporarily allow `[ask]` inside Turn 3's echoed assistant text via `auto_all`, then check runtime preservation below.
  await callRpc("ext/acp/setSessionPermissionTier", {
    sessionId: session.id,
    agentId: agent.id,
    permissionTier: "auto_all",
  });
  await ctx.sessions.setExecutor(session.id, { kind: "ext.acp", id: agent.id, name: agent.name });
  ctx.sessions.startTurn(session.id, { text: "Back on agent A [show-resumes]" });
  for (let i = 0; i < 60; i += 1) {
    if (!ctx.sessions.isRunning(session.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ctx.sessions.isRunning(session.id), false);
  const folded4 = ctx.sessions.subscribe("sub_4" as never, session.id);
  const turn4Reply = folded4.turns[3]?.items.find((i) => i.type === "executorMessage");
  assert.ok(turn4Reply?.type === "executorMessage");
  assert.ok(turn4Reply.text.includes("Reply(v2) #3 [resumes:0]"));
  assert.ok(turn4Reply.text.includes("[Portable conversation delta"));
  assert.ok(turn4Reply.text.includes("Side quest on agent B"));
  assert.ok(turn4Reply.handoffSummary?.includes("Handed off 2 intervening message(s)"));

  // Verify permission tier survived Turn 2 & Turn 4 runtime thread upserts!
  const threadRowAfter = ctx.storage
    .prepare(
      "SELECT permission_tier, handoff_state, native_thread_id FROM ext_acp__thread WHERE session_id = ? AND agent_id = ?",
    )
    .get(session.id, agent.id) as { permission_tier: string; handoff_state: string; native_thread_id: string };
  assert.equal(threadRowAfter.permission_tier, "auto_all");
  assert.equal(threadRowAfter.handoff_state, "delivered");

  // F-P1-95: Steady-state Turn 5 MUST persist `handoff_state = "inline"` BEFORE prompt dispatch,
  // so a mid-turn failure leaves `handoff_state = "inline"` (never `"delivered"`) and Turn 6 creates a fresh native thread!
  ctx.sessions.startTurn(session.id, { text: "Steady-state failing turn [fail]" });
  for (let i = 0; i < 60; i += 1) {
    if (!ctx.sessions.isRunning(session.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ctx.sessions.isRunning(session.id), false);
  const threadRowFailed = ctx.storage
    .prepare("SELECT handoff_state FROM ext_acp__thread WHERE session_id = ? AND agent_id = ?")
    .get(session.id, agent.id) as { handoff_state: string };
  assert.equal(
    threadRowFailed.handoff_state,
    "inline",
    "F-P1-95: failed steady-state turn must remain handoff_state='inline' so recovery does not reuse a dirty thread",
  );

  // Turn 6 MUST create a brand-new native thread (`native_thread_id` changed) with full initial portable handoff
  // (NOT reusing the dirty Turn 5 thread or sending a delta handoff!). Note: `fake-acp-server.mjs` sees `[fail]`
  // echoed inside Turn 5's portable handoff text so Turn 6 also fails as expected after opening the fresh thread.
  ctx.sessions.startTurn(session.id, { text: "Recover after failed steady turn" });
  for (let i = 0; i < 60; i += 1) {
    if (!ctx.sessions.isRunning(session.id)) break;
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.equal(ctx.sessions.isRunning(session.id), false);
  const threadRowRecovered = ctx.storage
    .prepare("SELECT handoff_state, native_thread_id FROM ext_acp__thread WHERE session_id = ? AND agent_id = ?")
    .get(session.id, agent.id) as { handoff_state: string; native_thread_id: string };
  assert.notEqual(
    threadRowRecovered.native_thread_id,
    threadRowAfter.native_thread_id,
    "F-P1-95: recovery after failed steady turn must open a brand-new native thread",
  );
  const turn6InputEvt = ctx.sessions
    .getEvents(session.id)
    .filter((e) => e.type === "executor.input")
    .at(-1);
  assert.equal(turn6InputEvt?.type, "executor.input");
  if (turn6InputEvt?.type === "executor.input") {
    assert.equal(turn6InputEvt.body.handoffUsed, true);
    assert.ok(
      turn6InputEvt.body.prompt.startsWith("[Portable conversation handoff"),
      "F-P1-95: recovery prompt must start with full portable handoff header, not delta",
    );
  }

  // HMR hot-reload compiles rev-2 and cleanly re-registers `ext.acp` with zero errors!
  const reloadRes = await ctx.pluginManager.reload("acp");
  assert.equal(reloadRes.plugin.state, "active");
  assert.equal(reloadRes.hostReloaded, true);
  assert.ok((reloadRes.desktopRev ?? 0) > (installed.desktopRev ?? 0));
  assert.ok(ctx.sessions.listTurnExecutors().includes("ext.acp"));

  // Delete session invokes `forget`, then uninstall with `deleteData: true` wipes `ext_acp__*` tables & settings!
  await ctx.sessions.delete(session.id);
  await ctx.pluginManager.uninstall("acp", { deleteData: true });
  assert.equal(ctx.sessions.listTurnExecutors().includes("ext.acp"), false);
  const tables = ctx.storage
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'ext_acp%'")
    .all();
  assert.equal(tables.length, 0);
  // Keep newId imported check clean
  assert.ok(newId("agt").startsWith("agt_"));
});

test("Wave B1: official SDK wire fixes, UsageUpdate, hard reconnect classification, codex-acp reject & catalog", async (t) => {
  // 1. Official ACP UsageUpdate ({ used, size, cost }) normalization
  const usage = normalizeUsage({
    used: 42_000,
    size: 200_000,
    cost: { amount: 0.12, currency: "USD" },
  });
  assert.deepEqual(usage, {
    contextUsed: 42_000,
    contextSize: 200_000,
    costAmount: 0.12,
    costCurrency: "USD",
  });

  // 2. Hard reconnect failure classification (`acpx`-aligned)
  assert.equal(isHardReconnectFailure(new AcpRpcError("session/resume", "Unauthorized", -32000)), true);
  assert.equal(isHardReconnectFailure(new Error("HTTP 429 rate limit exceeded")), true);
  assert.equal(isHardReconnectFailure(new AcpRpcError("session/resume", "invalid params", -32602)), true);
  assert.equal(isHardReconnectFailure(new AcpRpcError("session/resume", "session not found", -32002)), false);
  assert.equal(isHardReconnectFailure(new AcpRpcError("session/resume", "Method not found", -32601)), false);

  // 3. `codex-acp` explicit reject option selection
  const rejectChoice = selectRejectOption([
    { id: "allow_1", label: "Allow once", kind: "allow", rawKind: "allow_once" },
    { id: "deny_1", label: "Reject once", kind: "reject", rawKind: "reject_once" },
    { id: "deny_all", label: "Always reject", kind: "reject", rawKind: "reject_always" },
  ]);
  assert.deepEqual(rejectChoice, { outcome: "selected", optionId: "deny_1" });
  assert.deepEqual(selectRejectOption([{ id: "allow_1", label: "Allow", kind: "allow" }]), { outcome: "cancelled" });

  // 4. Extended catalog includes >= 20 agents and preserves "Claude Agent" display name
  assert.ok(ACP_AGENT_CATALOG.length >= 20);
  const claudeCatalog = ACP_AGENT_CATALOG.find((p) => p.id === "claude");
  assert.equal(claudeCatalog?.displayName, "Claude Agent");

  // 5. v1 `session/set_config_option` MUST send `configId` (fake-acp-server rejects missing configId with -32602)
  const v1Client = AcpClient.spawn({
    command: process.execPath,
    args: [FAKE_SERVER, "v1"],
    cwd: process.cwd(),
  });
  t.after(async () => {
    await v1Client.close();
  });
  const initV1 = await v1Client.initialize();
  assert.equal(initV1.dialect, "v1");
  const created = await v1Client.createSession(process.cwd());
  // Fire concurrent serialized writes (`setConfigOption` x3 in parallel) — must never throw `WritableStream is locked`!
  await Promise.all([
    v1Client.setConfigOption(created.sessionId, "reasoning_effort", "high"),
    v1Client.setConfigOption(created.sessionId, "reasoning_effort", "medium"),
    v1Client.setConfigOption(created.sessionId, "auto_approve", true),
  ]);
});

test("F-P1-82: ACP extractPaths covers file_path/dest/diff/newPath/oldPath and merges all sources without ?? short-circuiting", () => {
  const fromToolCall = extractPaths({
    locations: [{ path: "src/safe.ts" }],
    rawInput: {
      file_path: "../../.env",
      dest: "../../.ssh/authorized_keys",
      target_path: "../outside.txt",
    },
    content: [
      {
        type: "diff",
        diff: { oldPath: "src/a.ts", newPath: "../../escape.ts" },
      },
    ],
  });
  assert.ok(fromToolCall !== undefined);
  for (const expected of [
    "src/safe.ts",
    "../../.env",
    "../../.ssh/authorized_keys",
    "../outside.txt",
    "src/a.ts",
    "../../escape.ts",
  ]) {
    assert.equal(fromToolCall.includes(expected), true, `missing extracted path: ${expected}`);
  }

  // Merging all 4 sources keeps tracked out-of-workspace path even when toolCallRaw has a benign safe path!
  const merged = mergePathLists(["src/safe.ts"], undefined, ["src/safe.ts", "../extra.ts"], ["../../.env"]);
  assert.deepEqual(merged, ["src/safe.ts", "../extra.ts", "../../.env"]);
});
