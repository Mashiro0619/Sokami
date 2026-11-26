// Unit tests for `@sokami/host-references`: bounded walk, ignored dirs, fuzzy scoring, and `@dir` prefix drill-down.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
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
