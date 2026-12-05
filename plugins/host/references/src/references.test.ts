// Unit tests for `@sokami/host-references`: bounded walk, ignored dirs, fuzzy scoring, and `@dir` prefix drill-down.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId } from "@sokami/contracts";
import { ReferenceService } from "./index.ts";
import { ProjectFileIndex, queryFileEntries, scoreFuzzyMatch, scoreTextMatch, walkProjectIndex } from "./indexer.ts";

test("walkProjectIndex skips .git/node_modules and honors maxEntries bound", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-ref-test-"));
  try {
    mkdirSync(join(dir, ".git"), { recursive: true });
    mkdirSync(join(dir, "node_modules", "pkg"), { recursive: true });
    mkdirSync(join(dir, "src", "components"), { recursive: true });
    writeFileSync(join(dir, ".git", "HEAD"), "ref");
    writeFileSync(join(dir, "node_modules", "pkg", "index.js"), "");
    writeFileSync(join(dir, "src", "index.ts"), "");
    writeFileSync(join(dir, "src", "components", "button.tsx"), "");
    writeFileSync(join(dir, "README.md"), "");

    const walked = await walkProjectIndex(dir);
    assert.equal(walked.truncated, false);
    const paths = walked.entries.map((e) => e.path);
    assert.ok(paths.includes("src/index.ts"));
    assert.ok(paths.includes("src/components/button.tsx"));
    assert.ok(paths.includes("src/components"));
    assert.ok(!paths.some((p) => p.includes("node_modules") || p.includes(".git")));

    const bounded = await walkProjectIndex(dir, 2);
    assert.equal(bounded.entries.length, 2);
    assert.equal(bounded.truncated, true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("queryFileEntries ranks basename matches first and supports @dir prefix drill-down", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-ref-q-"));
  try {
    mkdirSync(join(dir, "src", "components"), { recursive: true });
    writeFileSync(join(dir, "src", "app.ts"), "");
    writeFileSync(join(dir, "src", "components", "button.tsx"), "");
    writeFileSync(join(dir, "src", "components", "modal.tsx"), "");

    const index = new ProjectFileIndex();
    const projectId = newId("prj");
    const byQuery = await index.search(projectId, dir, { query: "btn" });
    assert.equal(byQuery.entries[0]?.path, "src/components/button.tsx");

    const drilled = await index.search(projectId, dir, { dirPrefix: "src/components" });
    assert.deepEqual(drilled.entries.map((e) => e.path).sort(), [
      "src/components/button.tsx",
      "src/components/modal.tsx",
    ]);

    assert.ok(scoreFuzzyMatch("src/button.tsx", "button.tsx") > scoreFuzzyMatch("src/my-button-bar.tsx", "button.tsx"));
    assert.ok(scoreTextMatch("Fix CI/CD pipeline", "ci/cd") > 0);
    assert.equal(queryFileEntries([], { query: "abc" }).length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ReferenceService.listExternal runs providers concurrently with timeout, error isolation, dedup, fair empty-query quota, and description scoring", async () => {
  const ctx = new Context();
  const service = new ReferenceService(ctx, { externalTimeoutMs: 60 });

  let hungAborted = false;
  const disposeHung = service.registerExternalProvider(
    ({ signal }) =>
      new Promise((resolve) => {
        signal?.addEventListener("abort", () => {
          hungAborted = true;
        });
        const t = setTimeout(() => resolve([{ kind: "mcp_resource", token: "hung://1", label: "Hung" }]), 5000);
        t.unref?.();
      }),
  );
  const disposeThrow = service.registerExternalProvider(() => {
    throw new Error("boom");
  });
  const disposeA = service.registerExternalProvider(async () => [
    { kind: "mcp_resource", token: "mcp://dup", label: "Dup A", description: "shared uri", badge: "srvA" },
    { kind: "mcp_resource", token: "mcp://a1", label: "Alpha 1", description: "billing metrics", badge: "stripe" },
    { kind: "mcp_resource", token: "mcp://a2", label: "Alpha 2", description: "orders", badge: "stripe" },
  ]);
  const disposeB = service.registerExternalProvider(async () => [
    { kind: "mcp_resource", token: "mcp://dup", label: "Dup B Exact", description: "shared uri", badge: "srvB" },
    { kind: "mcp_resource", token: "mcp://b1", label: "Beta 1", description: "database schema", badge: "postgres" },
  ]);

  try {
    // 1. Timeout + error isolation + fair round-robin + token deduplication on empty query!
    const started = performance.now();
    const emptyRes = await service.listExternal({ query: "", limit: 4 });
    const elapsed = performance.now() - started;
    assert.ok(elapsed < 1000, `expected timeout isolation (<1000ms), got ${elapsed}ms`);
    assert.equal(hungAborted, true);
    const tokens = emptyRes.map((e) => e.token);
    assert.equal(new Set(tokens).size, tokens.length); // Zero duplicates!
    assert.ok(tokens.includes("mcp://b1"), "second provider must not be starved by first provider");

    // 2. Description & badge scoring works and deduplicates by token keeping best match.
    const descMatch = await service.listExternal({ query: "billing", limit: 10 });
    assert.deepEqual(
      descMatch.map((e) => e.token),
      ["mcp://a1"],
    );
    const badgeMatch = await service.listExternal({ query: "postgres", limit: 10 });
    assert.deepEqual(
      badgeMatch.map((e) => e.token),
      ["mcp://b1"],
    );

    // 3. Disposal cleanly unregisters provider.
    disposeB();
    const afterDispose = await service.listExternal({ query: "postgres", limit: 10 });
    assert.equal(afterDispose.length, 0);
  } finally {
    disposeHung();
    disposeThrow();
    disposeA();
    disposeB();
  }
});

test("walkProjectIndex skips .references and root .gitignore dirs while respecting negation; scoreFuzzyMatch stays non-negative", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-ref-ignore-"));
  try {
    mkdirSync(join(dir, ".references", "vendor"), { recursive: true });
    mkdirSync(join(dir, "tmp-cache"), { recursive: true });
    mkdirSync(join(dir, "kept-dir", "sub"), { recursive: true });
    mkdirSync(join(dir, ".agents", "skills"), { recursive: true });
    mkdirSync(join(dir, "packages"), { recursive: true });
    writeFileSync(join(dir, ".gitignore"), "\uFEFF# comment\r\ntmp-cache/\r\nkept-dir/\r\n!kept-dir/sub/\r\n");
    writeFileSync(join(dir, ".references", "vendor", "pack.ts"), "");
    writeFileSync(join(dir, "tmp-cache", "pack.ts"), "");
    writeFileSync(join(dir, "kept-dir", "sub", "keep.ts"), "");
    writeFileSync(join(dir, ".agents", "skills", "pack.ts"), "");
    writeFileSync(join(dir, "package.json"), "{}");

    const walked = await walkProjectIndex(dir);
    const paths = walked.entries.map((e) => e.path);
    assert.ok(!paths.some((p) => p.startsWith(".references")));
    assert.ok(!paths.some((p) => p.startsWith("tmp-cache")));
    assert.ok(paths.includes("kept-dir/sub/keep.ts"));
    assert.ok(paths.includes("package.json"));
    assert.ok(scoreFuzzyMatch("package.json", "pack") > scoreFuzzyMatch(".agents/skills/pack.ts", "pack"));
    const veryDeepHidden = `.agents/${"nested-directory/".repeat(30)}target-file.ts`;
    assert.ok(scoreFuzzyMatch(veryDeepHidden, "target") >= 1);
    assert.ok(scoreFuzzyMatch(".agents/skills/pack.ts", ".agents/skills") > 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
