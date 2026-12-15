// Unit tests for `@sokami/host-prompts`: 3-layer merging, presets, tool overrides, and AGENTS.md root + nested discovery.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context, Service } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as storagePlugin from "@sokami/host-storage";
import { discoverNestedRules, discoverRootRules, formatRuleFilesForContext } from "./agents-discovery.ts";
import { DEFAULT_PROMPTS } from "./defaults.ts";
import * as promptsPlugin from "./index.ts";
import { formatEnvironmentContext } from "./index.ts";

class FakePlatform extends Service {
  private readonly data: string;
  constructor(ctx: Context, data: string) {
    super(ctx, "platform");
    this.data = data;
  }
  paths(): { data: string; credentials: string; logs: string } {
    return { data: this.data, credentials: join(this.data, "..", "cred"), logs: join(this.data, "..", "logs") };
  }
}

class FakeRpc extends Service {
  readonly notifications: Array<{ method: string; params: unknown }> = [];
  constructor(ctx: Context) {
    super(ctx, "rpc");
  }
  method(): () => void {
    return () => {};
  }
  notify(method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
  notifyOrigin(_origin: "local" | "remote", method: string, params: unknown): void {
    this.notifications.push({ method, params });
  }
}

test("3-layer prompt merging respects default -> global -> project -> preset and updates revision", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-prompts-test-"));
  const ctx = new Context();
  new FakePlatform(ctx, dir);
  const rpc = new FakeRpc(ctx);
  await ctx.plugin(storagePlugin);
  await ctx.plugin(promptsPlugin, {});
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const projectId = newId("prj");
  const base = ctx.prompts.resolveSlot("system", projectId);
  assert.equal(base.content, DEFAULT_PROMPTS.system);

  // Global append
  ctx.prompts.setTemplate({
    slot: "system",
    scope: "global",
    content: "Always explain trade-offs.",
    mode: "append",
  });
  const afterGlobal = ctx.prompts.resolveSlot("system", projectId);
  assert.ok(afterGlobal.content.includes(DEFAULT_PROMPTS.system));
  assert.ok(afterGlobal.content.includes("Always explain trade-offs."));
  assert.notEqual(afterGlobal.revision, base.revision);

  // Project append
  ctx.prompts.setTemplate({
    slot: "system",
    scope: "project",
    projectId,
    content: "Use TypeScript strict mode.",
    mode: "append",
  });
  const afterProject = ctx.prompts.resolveSlot("system", projectId);
  assert.ok(afterProject.content.includes("Always explain trade-offs."));
  assert.ok(afterProject.content.includes("Use TypeScript strict mode."));

  // Preset replace overrides lower layers when active
  ctx.prompts.setTemplate({
    slot: "system",
    scope: "preset",
    presetName: "concise",
    content: "Ultra concise responder.",
    mode: "replace",
  });
  ctx.prompts.setActivePreset("concise", projectId);
  const afterPreset = ctx.prompts.resolveSlot("system", projectId);
  assert.equal(afterPreset.content, "Ultra concise responder.");

  // Tool description override
  ctx.prompts.setTemplate({
    slot: "tool:read",
    scope: "global",
    content: "Custom read tool docs.",
    mode: "replace",
  });
  const overrides = ctx.prompts.resolveToolDescriptionOverrides(projectId);
  assert.equal(overrides.get("read"), "Custom read tool docs.");

  // Resetting global and clearing preset restores cleanly
  ctx.prompts.setActivePreset(null, projectId);
  ctx.prompts.resetTemplate({ slot: "system", scope: "project", projectId });
  ctx.prompts.resetTemplate({ slot: "system", scope: "global" });
  assert.equal(ctx.prompts.resolveSlot("system", projectId).revision, base.revision);
  assert.ok(rpc.notifications.some((n) => n.method === "prompt/updated"));
});

test("AGENTS.md / CLAUDE.md root chain and nested subdirectory on-demand discovery with dedup", () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-agents-disc-"));
  try {
    const repo = join(dir, "repo");
    const pkg = join(repo, "packages", "core");
    const sub = join(pkg, "src");
    mkdirSync(join(repo, ".git"), { recursive: true });
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(repo, "AGENTS.md"), "Root repo instructions.");
    writeFileSync(join(repo, "CLAUDE.md"), "Root Claude rules.");
    writeFileSync(join(pkg, "AGENTS.md"), "Core package instructions.");
    writeFileSync(join(sub, "AGENTS.override.md"), "Src override instructions.");
    writeFileSync(join(sub, "index.ts"), "export const x = 1;");

    // Root chain stops at `.git` root and finds root AGENTS.md + CLAUDE.md
    const rootFiles = discoverRootRules(repo);
    assert.equal(rootFiles.length, 2);
    assert.equal(rootFiles[0]?.filename, "AGENTS.md");
    assert.equal(rootFiles[1]?.filename, "CLAUDE.md");

    // Nested discovery from touching `packages/core/src/index.ts` picks up both `packages/core/AGENTS.md` and `src/AGENTS.override.md`!
    const loaded = new Set(rootFiles.map((f) => f.path));
    const nested = discoverNestedRules(repo, [join(sub, "index.ts")], loaded);
    assert.equal(nested.length, 2);
    assert.ok(nested[0]?.content.includes("Core package instructions."));
    assert.ok(nested[1]?.content.includes("Src override instructions."));

    // Touching again with loaded paths updated yields 0 duplicates!
    for (const f of nested) loaded.add(f.path);
    const second = discoverNestedRules(repo, [join(sub, "index.ts")], loaded);
    assert.equal(second.length, 0);

    // Path outside repo yields 0
    writeFileSync(join(dir, "AGENTS.md"), "Outside repo!");
    const outside = discoverNestedRules(repo, [join(dir, "outside.ts")], loaded);
    assert.equal(outside.length, 0);

    // P2-7: `AGENTS.override.md` in same directory overrides `AGENTS.md` (does NOT concatenate both)!
    writeFileSync(join(repo, "AGENTS.override.md"), "Root override wins.");
    const overrideRoot = discoverRootRules(repo);
    assert.equal(
      overrideRoot.some((f) => f.filename === "AGENTS.override.md"),
      true,
    );
    assert.equal(
      overrideRoot.some((f) => f.filename === "AGENTS.md"),
      false,
    );

    // Non-Git directory must stop strictly at `projectRoot` and NOT leak ancestor `AGENTS.md` files (`[S-11]`).
    const nonGitChild = join(dir, "standalone-folder", "nested");
    mkdirSync(nonGitChild, { recursive: true });
    writeFileSync(join(dir, "standalone-folder", "AGENTS.md"), "Ancestor non-git rule must NOT load.");
    writeFileSync(join(nonGitChild, "AGENTS.md"), "Local standalone rule.");
    const nonGitRules = discoverRootRules(nonGitChild);
    assert.equal(nonGitRules.length, 1);
    assert.equal(nonGitRules[0]?.content, "Local standalone rule.");

    // Repo-relative rule headers keep main checkout and isolated Worktrees byte-identical for Prompt Caching.
    const formattedRel = formatRuleFilesForContext(nested, repo);
    assert.ok(formattedRel.includes("# Instructions from packages/core/AGENTS.md"));
    assert.ok(formattedRel.includes("# Instructions from packages/core/src/AGENTS.override.md"));

    // Directory targets (e.g. `list_dir` / `grep_files` on a folder containing AGENTS.md) include rules inside that directory itself.
    const dirTargetRules = discoverNestedRules(repo, [sub], new Set(rootFiles.map((f) => f.path)));
    assert.ok(dirTargetRules.some((r) => r.content.includes("Src override instructions.")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("renderSystem splits static global and project/preset segments while formatEnvironmentContext formats cleanly", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-prompts-split-"));
  const ctx = new Context();
  new FakePlatform(ctx, dir);
  new FakeRpc(ctx);
  await ctx.plugin(storagePlugin);
  await ctx.plugin(promptsPlugin, {});
  t.after(async () => {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  });

  const projectId = newId("prj");
  const base = ctx.prompts.renderSystem(projectId);
  assert.equal(base.parts.length, 1);
  assert.equal(base.content.includes("Environment:"), false);

  ctx.prompts.setTemplate({ slot: "system", scope: "global", content: "Global rule.", mode: "append" });
  ctx.prompts.setTemplate({ slot: "system", scope: "project", projectId, content: "Project rule.", mode: "append" });
  const split = ctx.prompts.renderSystem(projectId);
  assert.equal(split.parts.length, 2);
  assert.ok(split.parts[0]?.includes("Global rule."));
  assert.equal(split.parts[1], "Project rule.");
  assert.equal(split.content, split.parts.join("\n\n"));

  ctx.prompts.setTemplate({
    slot: "system",
    scope: "project",
    projectId,
    content: "Replaced system.",
    mode: "replace",
  });
  assert.deepEqual(ctx.prompts.renderSystem(projectId).parts, ["Replaced system."]);

  const day1 = formatEnvironmentContext({
    date: "2026-12-04",
    os: "Windows 11",
    project: { name: "Sokami", path: "D:\\Project\\Sokami" },
    hasTools: true,
  });
  const day2 = formatEnvironmentContext({
    date: "2026-12-05",
    os: "Windows 11",
    project: { name: "Sokami", path: "D:\\Project\\Sokami" },
    hasTools: true,
  });
  assert.match(day1, /- Date: 2026-12-04/);
  assert.match(day2, /- Date: 2026-12-05/);
});

test("F-P1-81: AGENTS.md bounded fd read prevents OOM/U+FFFD split on oversized CJK files and handles whitespace-only overrides", () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-agents-bounded-"));
  try {
    const repo = join(dir, "repo");
    mkdirSync(join(repo, ".git"), { recursive: true });

    // 1. Oversized (> 64 KiB) CJK file (3-byte UTF-8 chars straddling 65536 boundary):
    //    - Must read boundedly and truncate cleanly with ZERO U+FFFD replacement chars!
    const prefix = "a"; // 1 byte + 25000 * 3 bytes = 75001 bytes -> 65536 lands inside a 3-byte Han char!
    const hugeCjk = `${prefix}${"汉".repeat(25_000)}`;
    writeFileSync(join(repo, "AGENTS.md"), hugeCjk, "utf8");
    const cjkRules = discoverRootRules(repo);
    assert.equal(cjkRules.length, 1);
    assert.equal(cjkRules[0]?.truncated, true);
    assert.equal(cjkRules[0]?.content.includes("\uFFFD"), false, "bounded UTF-8 read must never emit U+FFFD");
    assert.ok(Buffer.byteLength(cjkRules[0]?.content ?? "", "utf8") <= 64 * 1024);

    // 2. Huge whitespace-only `AGENTS.override.md` does NOT suppress same-dir `AGENTS.md` and does not OOM!
    writeFileSync(join(repo, "AGENTS.override.md"), " \n\t".repeat(100_000), "utf8");
    const withEmptyOverride = discoverRootRules(repo);
    assert.equal(withEmptyOverride.length, 1);
    assert.equal(withEmptyOverride[0]?.filename, "AGENTS.md");

    // 3. F-P2-19: relative touchedPaths resolve against workspaceRoot, not process.cwd().
    const subDir = join(repo, "packages", "core");
    mkdirSync(subDir, { recursive: true });
    writeFileSync(join(subDir, "AGENTS.md"), "# Core rules\nUse strict types.\n", "utf8");
    writeFileSync(join(subDir, "index.ts"), "export const x = 1;\n", "utf8");
    const nested = discoverNestedRules(repo, ["packages/core/index.ts"], new Set());
    assert.equal(nested.length, 1);
    assert.equal(nested[0]?.filename, "AGENTS.md");
    assert.ok(nested[0]?.path.endsWith(join("packages", "core", "AGENTS.md")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
