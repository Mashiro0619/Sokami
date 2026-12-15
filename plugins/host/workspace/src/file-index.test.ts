import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { FileCatalog, FileNameDecoder, scoreFileMatch } from "./file-index-engine.ts";
import { WorkspaceFileIndex } from "./find-files.ts";

test("NUL framing retains whitespace, embedded line breaks and split Unicode, never an unfinished path", () => {
  const decoder = new FileNameDecoder();
  const bytes = Buffer.from(" 名字 \n\t\0folder/other \0partial");
  const paths = [
    ...decoder.push(bytes.subarray(0, 2)),
    ...decoder.push(bytes.subarray(2, 15)),
    ...decoder.push(bytes.subarray(15)),
  ];
  assert.deepEqual(paths, [" 名字 \n\t", "folder/other "]);
  assert.equal(decoder.complete(), false);
});

test("character prefilter preserves ranked results for Unicode, hidden paths, repeated characters and digits", () => {
  const names = [
    "pkg000/sample000100.ts",
    "中文/测试.ts",
    "src/İnput.ts",
    "lib/🙂🚀.ts",
    ".hidden/motion.ts",
    "src/project-tree.tsx",
    "package/a-7b8c.ts",
    "abc/abc",
    "z/z/ab",
    "a/try/abc",
    "x/y/888.js",
  ];
  const catalog = new FileCatalog();
  try {
    assert.equal(
      catalog.addBatch(names, () => true),
      true,
    );
    for (const q of [
      "",
      "中文",
      "测",
      "🙂",
      "🚀",
      "İN",
      "i",
      "abc",
      "a/b",
      "a-7b",
      "888",
      "abc/abc",
      "pkg000/",
      "sample000100.ts",
      ".",
      "tree",
      "missing",
      "0001",
    ]) {
      const expected = names
        .map((path) => ({ path, score: scoreFileMatch(path, q) }))
        .filter((m) => m.score >= 0)
        .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : 1))
        .map((m) => m.path);
      const actual = catalog.search({ kind: "quick", query: q, limit: 20 }, new Int32Array(1));
      assert.deepEqual(
        actual.entries.map((e) => e.path),
        expected,
        q,
      );
    }
    for (const path of names.filter((p) => !p.startsWith("."))) {
      const q = path.split("/").at(-1) ?? "";
      const found = catalog.search({ kind: "mention", query: q, limit: 20 }, new Int32Array(1));
      assert.ok(
        found.entries.some((e) => e.path === path),
        q,
      );
    }
  } finally {
    catalog.close();
  }
});

test("ranking, removals and cancellation span metadata pages without resurrecting old slots", () => {
  const catalog = new FileCatalog();
  const cancelled = new Int32Array(new SharedArrayBuffer(4));
  const query = { kind: "mention", query: "模块", limit: 2 } as const;
  try {
    for (let i = 0; i < 8500; i++) catalog.addFile(`src/模块${i}.ts`);
    catalog.addFile("src2/模块.ts");
    assert.equal(catalog.search(query, cancelled).truncated, true);
    catalog.removePath("src/模块4095.ts");
    assert.equal(catalog.search({ ...query, query: "模块4095" }, cancelled).entries.length, 0);
    catalog.removePath("src");
    assert.deepEqual(catalog.search(query, cancelled), {
      entries: [{ kind: "file", path: "src2/模块.ts" }],
      truncated: false,
    });
    catalog.addFile("src/模块4095.ts");
    assert.deepEqual(catalog.search({ ...query, dirPrefix: "src" }, cancelled).entries, [
      { kind: "file", path: "src/模块4095.ts" },
    ]);
    Atomics.store(cancelled, 0, 1);
    assert.throws(() => catalog.search(query, cancelled), /cancelled/);
  } finally {
    catalog.close();
  }
});

test("ranking retains bounded deterministic ties, exact prefixes and hidden directory penalty", () => {
  const catalog = new FileCatalog();
  try {
    for (const path of [
      "src/z.ts",
      "src/za.ts",
      "src/a.ts",
      "src/components/button.tsx",
      "package.json",
      ".agents/skills/pack.ts",
      `.agents/${"nested-directory/".repeat(30)}target-file.ts`,
    ])
      catalog.addFile(path);
    const query = (query: string, dirPrefix = "", limit = 10) =>
      catalog.search({ query, kind: "mention", dirPrefix, limit }, new Int32Array(1));
    assert.equal(query("btn").entries[0]?.path, "src/components/button.tsx");
    assert.equal(query("pack").entries[0]?.path, "package.json");
    assert.equal(query(".agents/skills").entries.length, 2);
    assert.equal(query("target").entries.length, 1);
    assert.deepEqual(query("", "src", 2), {
      entries: [
        { kind: "dir", path: "src/components" },
        { kind: "file", path: "src/a.ts" },
      ],
      truncated: true,
    });
    catalog.removePath("src/components");
    assert.deepEqual(
      query("", "src").entries.map((row) => row.path),
      ["src/a.ts", "src/z.ts", "src/za.ts"],
    );
  } finally {
    catalog.close();
  }
});

test("one workspace powers both searches with distinct visibility, ignores, incremental invalidation, eviction and refresh", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-index-"));
  const index = new WorkspaceFileIndex({ maxRoots: 1 });
  const scope = { project: "prj" };
  const quick = { kind: "quick", query: "", limit: 40 } as const;
  const mention = { ...quick, kind: "mention" } as const;
  try {
    for (const folder of [
      ".git",
      "node_modules",
      ".references",
      "tmp-cache",
      "dist",
      "kept-dir/sub",
      "src/components",
    ]) {
      mkdirSync(join(root, folder), { recursive: true });
      writeFileSync(join(root, folder, "main.ts"), "");
    }
    writeFileSync(join(root, ".gitignore"), "\uFEFF# comment\r\ntmp-cache/\r\nkept-dir/*\r\n!kept-dir/sub/\r\n");
    writeFileSync(join(root, " 空格.ts"), "");
    const controller = new AbortController();
    const old = index.search(root, scope, quick, controller.signal);
    const shared = Promise.all([index.search(root, scope, quick), index.search(root, scope, mention)]);
    controller.abort();
    await assert.rejects(old, { name: "AbortError" });
    const [files, refs] = await shared;
    assert.deepEqual(files.entries.map((row) => row.path).sort(), [
      " 空格.ts",
      ".gitignore",
      "dist/main.ts",
      "kept-dir/sub/main.ts",
      "src/components/main.ts",
    ]);
    assert.equal(files.partial, undefined);
    assert.ok(refs.entries.some((row) => row.path === "src/components" && row.kind === "dir"));
    assert.ok(!refs.entries.some((row) => row.path.startsWith("dist")));
    writeFileSync(join(root, "new.ts"), "");
    index.invalidate({ root, removed: "src/components" });
    const fresh = await index.search(root, scope, mention);
    assert.ok(!fresh.entries.some((row) => row.path.startsWith("src/components") || row.path === "new.ts"));
    await index.search(join(root, "src"), scope, quick);
    assert.ok((await index.search(root, scope, quick)).entries.some((row) => row.path === "new.ts"));
    writeFileSync(join(root, "manual.ts"), "");
    assert.ok(
      (await index.search(root, scope, { ...quick, refresh: true })).entries.some((row) => row.path === "manual.ts"),
    );
  } finally {
    await index.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an idle index releases the worker and the next request enumerates again", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-idle-"));
  const index = new WorkspaceFileIndex({ idleMs: 10 });
  const query = { kind: "quick", query: "", limit: 2 } as const;
  try {
    writeFileSync(join(root, "original"), "");
    assert.equal((await index.search(root, { project: null }, query)).entries.length, 1);
    writeFileSync(join(root, "added"), "");
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal((await index.search(root, { project: null }, query)).entries.length, 2);
  } finally {
    await index.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("resource limits and failed enumeration cannot be mistaken for a complete list", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-index-"));
  const limited = new WorkspaceFileIndex({ budgetBytes: 1 });
  const error = new WorkspaceFileIndex({ binary: join(root, "missing-rg") });
  const query = { kind: "quick", query: "", limit: 80 } as const;
  try {
    for (let i = 0; i < 30; i++) writeFileSync(join(root, `source-${i}.ts`), "");
    const result = await limited.search(root, { project: null }, query);
    assert.equal(result.truncated, true);
    assert.equal(result.partial, "budget");
    assert.ok(result.entries.length < 30);
    await assert.rejects(error.search(root, { project: null }, query), { code: "workspace.io_failed" });
  } finally {
    await Promise.all([limited.dispose(), error.dispose()]);
    rmSync(root, { recursive: true, force: true });
  }
});

test("F-P1-46: incremental invalidate({ root, added }) inserts new files without dropping catalog", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-inc-add-"));
  const index = new WorkspaceFileIndex({ idleMs: 60_000 });
  const query = { kind: "quick", query: "freshly-added", limit: 10 } as const;
  try {
    writeFileSync(join(root, "alpha.ts"), "");
    assert.equal((await index.search(root, { project: null }, query)).entries.length, 0);
    index.invalidate({ root, added: "src/freshly-added.ts" });
    const res = await index.search(root, { project: null }, query);
    assert.deepEqual(
      res.entries.map((e) => e.path),
      ["src/freshly-added.ts"],
      "incremental added path must appear without full ripgrep drop",
    );
  } finally {
    await index.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});
