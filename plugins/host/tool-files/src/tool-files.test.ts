// Tests for `@sokami/host-tool-files`: read (text + image), list, glob, grep, write, edit (BOM/CRLF/fuzzy/diff).

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import * as toolsPlugin from "@sokami/host-tools";
import { applyEditsToText } from "./edit-engine.ts";
import * as fileToolsPlugin from "./index.ts";
import { grepCollector, runRipgrep } from "./ripgrep.ts";

test("excluded matches do not consume grep's count or stream budget", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-rg-")));
  try {
    writeFileSync(join(dir, "a.pem"), "do-not-display needle\n".repeat(5000));
    writeFileSync(join(dir, "b.ts"), "周围的字\nneedle visible\ntrailing\nneedle omitted\n");
    const collector = grepCollector(dir, 1, (file) => !file.endsWith(".pem"));
    const result = await runRipgrep(
      ["--sort", "path", "--json", "-C", "1", "-e", "needle"],
      dir,
      new AbortController().signal,
      { delimiter: "\n", accept: collector.accept },
      2048,
    );
    assert.equal(result.capped, true);
    assert.deepEqual(
      collector.matches.map((m) => m.text),
      ["周围的字", "needle visible", "trailing"],
    );
    const hidden = grepCollector(dir, 1, () => false);
    const none = await runRipgrep(
      ["--json", "-e", "needle"],
      dir,
      new AbortController().signal,
      { delimiter: "\n", accept: hidden.accept },
      2048,
    );
    assert.equal(none.capped, false);
    assert.equal(hidden.matches.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("edit-engine preserves UTF-8 BOM and CRLF, supports multi-hunk & fuzzy fallback, and rejects ambiguous matches", () => {
  const original = "\uFEFFline one\r\nconst greeting = 'hello';  \r\nline three\r\n";
  const applied = applyEditsToText(
    original,
    [
      // Fuzzy match (trailing whitespace stripped + smart quotes normalized)
      { oldText: "const greeting = ‘hello’;", newText: "const greeting = 'world';" },
      { oldText: "line three", newText: "line 3\nline 4" },
    ],
    "demo.ts",
  );
  assert.equal(applied.ok, true);
  if (applied.ok) {
    assert.equal(applied.fuzzyUsed, true);
    assert.equal(applied.replacements, 2);
    assert.ok(applied.updated.startsWith("\uFEFF"), "BOM preserved");
    assert.equal(applied.updated, "\uFEFFline one\r\nconst greeting = 'world';\r\nline 3\r\nline 4\r\n");
    assert.ok(applied.diff.includes("-const greeting = 'hello';"));
    assert.ok(applied.diff.includes("+const greeting = 'world';"));
    assert.equal(applied.addedLines, 3);
    assert.equal(applied.removedLines, 2);
  }

  // Ambiguous match fails unless replaceAll: true
  const dup = "foo\nbar\nfoo\n";
  const ambig = applyEditsToText(dup, [{ oldText: "foo", newText: "baz" }], "dup.txt");
  assert.equal(ambig.ok, false);
  const all = applyEditsToText(dup, [{ oldText: "foo", newText: "baz", replaceAll: true }], "dup.txt");
  assert.equal(all.ok, true);
  if (all.ok) assert.equal(all.updated, "baz\nbar\nbaz\n");
});

test("read, list, glob, grep, write and edit work end-to-end through ctx.tools", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-tool-files-")));
  mkdirSync(join(dir, "src"), { recursive: true });
  writeFileSync(join(dir, "src", "alpha.ts"), "export const answer = 42;\nexport const label = '你好';\n", "utf8");
  writeFileSync(join(dir, "src", "beta.ts"), "import { answer } from './alpha.ts';\nconsole.log(answer);\n", "utf8");

  const ctx = new Context();
  await ctx.plugin(toolsPlugin, {});
  await ctx.plugin(fileToolsPlugin, {});

  const execCtx = {
    sessionId: newId("ses"),
    turnId: newId("trn"),
    stepId: newId("stp"),
    callId: "call_1",
    cwd: dir,
    workspaceRoot: dir,
    sokamiDataRoot: join(dir, ".sokami-internal"),
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };

  try {
    // list
    const listed = await ctx.tools.execute("list", {}, execCtx);
    assert.equal(listed.isError, false);
    assert.ok(listed.content[0]?.type === "text" && listed.content[0].text.includes("alpha.ts"));

    // glob via @vscode/ripgrep
    const globbed = await ctx.tools.execute("glob", { pattern: "**/*.ts" }, execCtx);
    assert.equal(globbed.isError, false);
    assert.ok(globbed.content[0]?.type === "text" && globbed.content[0].text.includes("src/alpha.ts"));

    // grep via @vscode/ripgrep
    const grepped = await ctx.tools.execute("grep", { pattern: "你好" }, execCtx);
    assert.equal(grepped.isError, false);
    assert.ok(grepped.content[0]?.type === "text" && grepped.content[0].text.includes("alpha.ts:2:"));

    // read
    const readRes = await ctx.tools.execute("read", { path: "src/alpha.ts", offset: 1, limit: 1 }, execCtx);
    assert.equal(readRes.isError, false);
    assert.ok(readRes.content[0]?.type === "text" && readRes.content[0].text.includes("L1: export const answer = 42;"));
    assert.equal(readRes.paths?.read?.[0], join(dir, "src", "alpha.ts"));

    // read > 500 lines must NOT be head/tail truncated by ToolService default 500-line output budget!
    const longLines = Array.from({ length: 700 }, (_, i) => `row_${i + 1}`).join("\n");
    writeFileSync(join(dir, "src", "long.txt"), longLines, "utf8");
    const longRead = await ctx.tools.execute("read", { path: "src/long.txt" }, execCtx);
    assert.equal(longRead.isError, false);
    assert.equal(longRead.truncated, undefined);
    const longText = longRead.content[0]?.type === "text" ? longRead.content[0].text : "";
    assert.ok(longText.includes("L350: row_350"), "middle line must not be omitted");
    assert.ok(longText.includes("L700: row_700"));
    assert.ok(!longText.includes("lines omitted"));

    // write
    const written = await ctx.tools.execute("write", { path: "notes/new.md", content: "# Hello\n" }, execCtx);
    assert.equal(written.isError, false);
    assert.equal(written.details?.beforeWriteHash, null);
    assert.equal(written.details?.writtenHash, createHash("sha256").update("# Hello\n").digest("hex"));
    assert.equal(readFileSync(join(dir, "notes", "new.md"), "utf8"), "# Hello\n");

    // edit schema must stay flat & unambiguous (`required: ["path", "oldText", "newText"]`) for Responses APIs
    const editDef = ctx.tools.get("edit");
    assert.ok(editDef !== undefined);
    assert.deepEqual(editDef.parameters.required, ["path", "oldText", "newText"]);
    assert.deepEqual(Object.keys(editDef.parameters.properties as Record<string, unknown>).sort(), [
      "newText",
      "oldText",
      "path",
      "replaceAll",
    ]);
    const missingEditArgs = await ctx.tools.execute("edit", { path: "src/alpha.ts", replaceAll: false }, execCtx);
    assert.equal(missingEditArgs.isError, true);

    // edit
    const originalHash = createHash("sha256")
      .update(readFileSync(join(dir, "src", "alpha.ts")))
      .digest("hex");
    const edited = await ctx.tools.execute(
      "edit",
      { path: "src/alpha.ts", oldText: "answer = 42", newText: "answer = 99" },
      execCtx,
    );
    assert.equal(edited.isError, false);
    assert.equal(edited.details?.beforeWriteHash, originalHash);
    assert.equal(
      edited.details?.writtenHash,
      createHash("sha256")
        .update(readFileSync(join(dir, "src", "alpha.ts")))
        .digest("hex"),
    );
    assert.ok(readFileSync(join(dir, "src", "alpha.ts"), "utf8").includes("answer = 99"));
    assert.equal(typeof edited.details?.diff, "string");

    // Stale edit detection: external modification after read/edit must be rejected until re-read!
    writeFileSync(join(dir, "src", "alpha.ts"), "export const answer = 99;\n// external change!\n", "utf8");
    const staleEdit = await ctx.tools.execute(
      "edit",
      { path: "src/alpha.ts", oldText: "answer = 99", newText: "answer = 100" },
      execCtx,
    );
    assert.equal(staleEdit.isError, true);

    // P1-6 & dotfiles: glob, grep and list expose benign dotfiles (`.gitignore`, `.github/**`, `.env.example`)
    // while strictly skipping `.git/**` and protected secret files (`.env`, `*.pem`)!
    mkdirSync(join(dir, ".github"), { recursive: true });
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "node_modules/\ndist/\n", "utf8");
    writeFileSync(join(dir, ".github", "ci.yml"), "name: CI_WORKFLOW_TOKEN\n", "utf8");
    writeFileSync(join(dir, ".git", "config"), "GIT_INTERNAL_SECRET\n", "utf8");
    writeFileSync(join(dir, ".env"), "SUPER_SECRET_TOKEN=leaked_value\n", "utf8");
    writeFileSync(join(dir, ".env.example"), "SUPER_SECRET_TOKEN=placeholder\n", "utf8");
    writeFileSync(join(dir, "private.pem"), "SUPER_SECRET_TOKEN=key_value\n", "utf8");

    const globAll = await ctx.tools.execute("glob", { pattern: "**/*" }, execCtx);
    assert.equal(globAll.isError, false);
    const globLines = (globAll.content[0]?.type === "text" ? globAll.content[0].text : "").split("\n");
    assert.equal(globLines.includes(".gitignore"), true, "glob **/* should include .gitignore");
    assert.equal(globLines.includes(".github/ci.yml"), true, "glob **/* should include .github/ci.yml");
    assert.equal(globLines.includes(".env.example"), true, "glob **/* should include safe .env.example");
    assert.equal(globLines.includes(".env"), false, "glob **/* must never expose .env");
    assert.equal(globLines.includes("private.pem"), false, "glob **/* must never expose private.pem");
    assert.equal(
      globLines.some((l) => l.startsWith(".git/")),
      false,
      "glob **/* must never expose .git/**",
    );

    const listHidden = await ctx.tools.execute("list", { includeHidden: true }, execCtx);
    assert.equal(listHidden.isError, false);
    const listText = listHidden.content[0]?.type === "text" ? listHidden.content[0].text : "";
    assert.equal(listText.includes("private.pem"), false);
    assert.equal(listText.includes(".env.example"), true);
    assert.equal(listText.split("\n").includes(".env"), false);

    const grepDotfile = await ctx.tools.execute("grep", { pattern: "CI_WORKFLOW_TOKEN" }, execCtx);
    assert.equal(grepDotfile.isError, false);
    assert.ok(grepDotfile.content[0]?.type === "text" && grepDotfile.content[0].text.includes(".github/ci.yml"));

    const grepSecret = await ctx.tools.execute("grep", { pattern: "SUPER_SECRET_TOKEN" }, execCtx);
    const grepText = grepSecret.content[0]?.type === "text" ? grepSecret.content[0].text : "";
    assert.equal(grepText.includes("leaked_value"), false);
    assert.equal(grepText.includes("key_value"), false);
    assert.equal(grepText.includes("placeholder"), true);

    writeFileSync(join(dir, " 中文名字.txt"), "allowed");
    const leadingSpace = await ctx.tools.execute("glob", { pattern: "*名字.txt" }, execCtx);
    assert.equal(leadingSpace.content[0]?.type === "text" && leadingSpace.content[0].text, " 中文名字.txt");
    const grepGitInternal = await ctx.tools.execute("grep", { pattern: "GIT_INTERNAL_SECRET" }, execCtx);
    const grepGitText = grepGitInternal.content[0]?.type === "text" ? grepGitInternal.content[0].text : "";
    assert.equal(grepGitText.includes("GIT_INTERNAL_SECRET"), false);
  } finally {
    await ctx.fiber.dispose();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("edit-engine fuzzy replaceAll skips overlapping spans and preserves mixed CRLF/LF on untouched lines", () => {
  // Overlapping 2-line fuzzy pattern `a\na` across 4 lines `a  \na  \na  \na  ` must replace 2 disjoint spans, NOT overlap!
  const overlap = applyEditsToText(
    "a  \na  \na  \na  ",
    [{ oldText: "a\na", newText: "X", replaceAll: true }],
    "overlap.txt",
  );
  assert.equal(overlap.ok, true);
  if (overlap.ok) {
    assert.equal(overlap.replacements, 2);
    assert.equal(overlap.updated, "X\nX");
  }

  // Mixed CRLF/LF file: editing line 2 must preserve CRLF on line 1 and LF on line 3!
  const mixed = "line1\r\nline2\nline3\nline4\r\n";
  const mixedRes = applyEditsToText(mixed, [{ oldText: "line2", newText: "LINE_TWO" }], "mixed.txt");
  assert.equal(mixedRes.ok, true);
  if (mixedRes.ok) {
    assert.equal(mixedRes.updated.startsWith("line1\r\n"), true);
    assert.equal(mixedRes.updated.endsWith("line3\nline4\r\n"), true);
  }
});

test("F-P1-33: runRipgrep passes --no-config and ignores malicious RIPGREP_CONFIG_PATH", async () => {
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-rg-noconfig-")));
  const prevCfg = process.env.RIPGREP_CONFIG_PATH;
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "ignored-secret.txt\n", "utf8");
    writeFileSync(join(dir, "ignored-secret.txt"), "SHOULD_STAY_IGNORED\n", "utf8");
    writeFileSync(join(dir, "visible.txt"), "VISIBLE_NEEDLE\n", "utf8");
    const evilCfg = join(dir, "evil.ripgreprc");
    writeFileSync(evilCfg, "--no-ignore\n--hidden\n--glob=!visible.txt\n--pre=nonexistent_evil_pre_cmd\n", "utf8");
    process.env.RIPGREP_CONFIG_PATH = evilCfg;

    const hits: string[] = [];
    const res = await runRipgrep(["--files"], dir, new AbortController().signal, {
      delimiter: "\n",
      accept: (line) => {
        hits.push(line.trim());
        return "keep";
      },
    });
    assert.equal(res.exitCode, 0, res.stderr);
    assert.equal(
      hits.some((f) => f.includes("ignored-secret.txt")),
      false,
      "--no-config must ignore RIPGREP_CONFIG_PATH",
    );
    assert.equal(
      hits.some((f) => f.includes("visible.txt")),
      true,
    );
  } finally {
    if (prevCfg === undefined) delete process.env.RIPGREP_CONFIG_PATH;
    else process.env.RIPGREP_CONFIG_PATH = prevCfg;
    rmSync(dir, { recursive: true, force: true });
  }
});
