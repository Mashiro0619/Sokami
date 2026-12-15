// Tests for `@sokami/host-workspace`: path confinement, BOM/CRLF preservation, document version conflict lock, ripgrep find, shallow watch.

import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type { ConnectionId } from "@sokami/host-rpc";
import chokidar from "chokidar";
import { isPathWithinRoot, validateAndResolvePath } from "../../tools/src/path-guard.ts";
import { DocumentClaims } from "./document-claims.ts";
import { publishWorkspace } from "./export-workspace.ts";
import { scoreFileMatch } from "./file-index-engine.ts";
import { type WorkspaceChangedNotification, WorkspaceErrorCode } from "./protocol.ts";
import { WorkspaceService } from "./service.ts";
import { createWatchManager } from "./watcher.ts";

test("working copy claims survive transport loss, reconnect and deferred local recovery", () => {
  const claims = new DocumentClaims();
  const original = "client1" as ConnectionId,
    restored = "client2" as ConnectionId;
  const contains = (path: string) => path.startsWith("F:/tree/");
  claims.update(original, { owner: "owner", paths: ["F:/tree/a", "F:/other/b"], recovery: false });
  assert.ok(claims.blocks(contains));
  assert.ok(!claims.blocks((path) => path.startsWith("F:/unknown/")));
  assert.deepEqual(claims.blockers(contains), ["unsaved editor (F:/tree/a)"]);
  claims.disconnect(original);
  assert.ok(claims.blocks(contains));
  assert.deepEqual(claims.blockers(contains), ["offline editor (F:/tree/a)"]);
  claims.update(restored, { owner: "owner", paths: ["F:/tree/a"], recovery: true });
  claims.disconnect(original);
  assert.ok(claims.blocks(contains));
  assert.deepEqual(claims.blockers(contains), ["pending recovery (F:/tree/a)"]);
  claims.update(restored, { owner: "owner", paths: [], recovery: true });
  assert.ok(!claims.blocks(contains));
  assert.deepEqual(claims.blockers(contains), []);
});

function makeHarness(maxReadBytes?: number) {
  const root = mkdtempSync(join(tmpdir(), "sokami-workspace-test-"));
  const projectDir = join(root, "proj");
  mkdirSync(join(projectDir, "src"), { recursive: true });
  const projectId: ProjectId = newId("prj");
  const events: WorkspaceChangedNotification[] = [];

  const watcher = createWatchManager({
    debounceMs: 40,
    onChanged: (payload) => events.push(payload),
    logWarn: () => {},
  });

  const ctx = new Context();
  const service = new WorkspaceService(ctx, {
    projects: {
      get: (id) =>
        id === projectId
          ? ({ id, name: "proj", path: projectDir, createdAt: 1, updatedAt: 1, missing: false } as never)
          : undefined,
    },
    tools: { validatePath: validateAndResolvePath, isWithinRoot: isPathWithinRoot },
    watcher,
    ...(maxReadBytes !== undefined ? { maxReadBytes } : {}),
  });

  return {
    root,
    projectDir,
    projectId,
    service,
    events,
    async cleanup() {
      await service.disposeFileIndex();
      await watcher.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("windows share a directory budget, evictions are reported and released slots can be reclaimed", async () => {
  const h = makeHarness();
  const revoked: string[] = [];
  const w = createWatchManager({
    maxDirsPerProject: 3,
    onChanged: () => {},
    onFailed: ({ relPath }) => revoked.push(relPath),
    logWarn: () => {},
  });
  const watch = (owner: string, ...names: string[]) =>
    w.watch(
      h.projectId,
      h.projectDir,
      names.map((relPath) => ({ relPath, absPath: join(h.projectDir, relPath) })),
      undefined,
      owner,
    );
  try {
    for (const name of ["tree", "editor", "extra"]) mkdirSync(join(h.projectDir, name));
    assert.deepEqual(await watch("a", "src", "tree", ""), ["src", "tree", ""]);
    assert.deepEqual(await watch("b", "editor", "extra", ""), ["editor", ""]);
    assert.deepEqual(revoked, ["tree"]);
    assert.deepEqual(await w.unwatch(h.projectId, [], undefined, "a"), ["src", ""]);
    assert.deepEqual(await watch("c", "src", ""), ["src", ""]);
    await w.disconnect("b");
    assert.deepEqual(await watch("a", "src", "tree", ""), ["src", "tree", ""]);
  } finally {
    await w.dispose();
    await h.cleanup();
  }
});

test("a new connection cannot spend a directory slot while the old subscription is still closing", async (t) => {
  const h = makeHarness();
  const closing = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const opened: string[] = [];
  const watch = chokidar.watch;
  t.mock.method(chokidar, "watch", (...args: Parameters<typeof watch>) => {
    const handle = watch(...args);
    opened.push(String(args[0]));
    if (opened.length === 1) {
      const close = handle.close.bind(handle);
      t.mock.method(handle, "close", async () => {
        closing.resolve();
        await release.promise;
        return close();
      });
    }
    return handle;
  });
  const w = createWatchManager({ maxDirsPerProject: 1, onChanged: () => {}, logWarn: () => {} });
  const request = (owner: string, relPath: string) =>
    w.watch(h.projectId, h.projectDir, [{ relPath, absPath: join(h.projectDir, relPath) }], undefined, owner);
  try {
    assert.deepEqual(await request("first", "src"), ["src"]);
    const disconnected = w.disconnect("first");
    await closing.promise;
    const second = request("next", "");
    const latest = request("next", "src");
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(opened.length, 1);
    release.resolve();
    await disconnected;
    assert.deepEqual(await second, []);
    assert.deepEqual(await latest, ["src"]);
    assert.equal(opened.length, 2);
  } finally {
    release.resolve();
    await w.dispose();
    await h.cleanup();
  }
});

test("shared directory watches survive a different window releasing, reconnecting and disconnecting", async () => {
  const h = makeHarness();
  const emitted: string[] = [];
  const w = createWatchManager({
    maxDirsPerProject: 2,
    debounceMs: 10,
    onChanged: (event) => emitted.push(...event.paths),
    logWarn: () => {},
  });
  const paths = (...names: string[]) => names.map((relPath) => ({ relPath, absPath: join(h.projectDir, relPath) }));
  const watch = (who: string, ...names: string[]) =>
    w.watch(h.projectId, h.projectDir, paths(...names), undefined, who);
  try {
    mkdirSync(join(h.projectDir, "other"));
    assert.deepEqual(await watch("a", "src", "other", ""), ["src", ""]);
    assert.deepEqual(await watch("b", "src"), ["src"]);
    assert.deepEqual(await w.unwatch(h.projectId, ["src"], undefined, "a"), [""]);
    await w.disconnect("a");
    writeFileSync(join(h.projectDir, "src", "kept.txt"), "retained");
    for (let i = 0; i < 60 && !emitted.includes("src/kept.txt"); i++) await new Promise((r) => setTimeout(r, 25));
    assert.ok(emitted.includes("src/kept.txt"));
    assert.deepEqual(await watch("a", "other"), ["other"]);
    await w.disconnect("b");
    assert.deepEqual(await w.unwatch(h.projectId, [], undefined, "b"), []);
    assert.deepEqual(await w.unwatch(h.projectId, [], undefined, "a"), ["other"]);
  } finally {
    await w.dispose();
    await h.cleanup();
  }
});

test("watch confirms the current directory revision after an unobserved edit, including single-page lists", async () => {
  const h = makeHarness();
  try {
    const before = await h.service.list(h.projectId, "src");
    assert.equal(before.next, null);
    const first = await h.service.watch(h.projectId, ["src"], undefined, "first");
    assert.equal(first.versions.src, before.directoryVersion);
    await h.service.unwatch(h.projectId, ["src"], undefined, "first");
    writeFileSync(join(h.projectDir, "src", "offline.ts"), "new");
    const second = await h.service.watch(h.projectId, ["src"], undefined, "second");
    const after = await h.service.list(h.projectId, "src", true);
    assert.notEqual(second.versions.src, before.directoryVersion);
    assert.equal(second.versions.src, after.directoryVersion);
    assert.deepEqual(
      after.entries.map((entry) => entry.name),
      ["offline.ts"],
    );
  } finally {
    await h.cleanup();
  }
});

test("workspace/list pages all names without per-file stats and resets stale cursors", async () => {
  const h = makeHarness();
  try {
    for (let i = 0; i < 425; i++) writeFileSync(join(h.projectDir, `part${i}.ts`), "");
    const first = await h.service.list(h.projectId);
    assert.equal(first.total, 426);
    assert.equal(first.entries.length, 200);
    assert.equal(first.entries[1]?.name, "part0.ts");
    assert.equal(
      first.entries.some((e) => "size" in e || "mtimeMs" in e),
      false,
    );
    assert.ok(first.next);
    const second = await h.service.list(h.projectId, "", false, undefined, first.next);
    assert.ok(second.next);
    const last = await h.service.list(h.projectId, "", false, undefined, second.next);
    assert.equal(last.offset, 400);
    assert.equal(last.next, null);
    assert.equal(last.entries.at(-1)?.name, "part424.ts");
    assert.equal(new Set([...first.entries, ...second.entries, ...last.entries].map((e) => e.name)).size, 426);
    const changed = await h.service.list(h.projectId, "", true, undefined, first.next);
    assert.equal(changed.offset, 0);
  } finally {
    await h.cleanup();
  }
});

test("workspace/list sorts dirs before files, hides .git by default, and blocks path traversal", async () => {
  const h = makeHarness();
  try {
    mkdirSync(join(h.projectDir, ".git"), { recursive: true });
    mkdirSync(join(h.projectDir, "node_modules"), { recursive: true });
    writeFileSync(join(h.projectDir, "b.ts"), "b\n");
    writeFileSync(join(h.projectDir, "a.ts"), "a\n");

    const listed = await h.service.list(h.projectId);
    assert.deepEqual(
      listed.entries.map((e) => `${e.kind}:${e.name}`),
      ["dir:node_modules", "dir:src", "file:a.ts", "file:b.ts"],
    );
    assert.equal(listed.entries[0]?.dimmed, true);

    const withHidden = await h.service.list(h.projectId, "", true);
    assert.ok(withHidden.entries.some((e) => e.name === ".git"));

    await assert.rejects(
      () => h.service.list(h.projectId, "../outside"),
      (err: unknown) => err instanceof Error && "code" in err && err.code === WorkspaceErrorCode.outsideProject,
    );
  } finally {
    await h.cleanup();
  }
});

test("workspace/readFile and writeFile preserve UTF-8 BOM + CRLF and enforce document version optimistic lock", async () => {
  const h = makeHarness(256);
  try {
    const filePath = join(h.projectDir, "src", "win.ts");
    const bomCrlf = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("line1\r\nline2\r\n", "utf8")]);
    writeFileSync(filePath, bomCrlf);

    const read1 = await h.service.readFile(h.projectId, "src/win.ts");
    assert.equal(read1.kind, "text");
    if (read1.kind !== "text") return;
    assert.equal(read1.bom, true);
    assert.equal(read1.lineEnding, "crlf");
    assert.equal(read1.text, "line1\nline2\n");

    // Normal save preserves BOM + CRLF!
    const write1 = await h.service.writeFile(h.projectId, "src/win.ts", "line1\nline2\nline3\n", {
      version: { kind: "file", hash: read1.hash },
    });
    assert.equal(write1.ok, true);
    const savedBytes = readFileSync(filePath);
    assert.deepEqual(savedBytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.equal(savedBytes.subarray(3).toString("utf8"), "line1\r\nline2\r\nline3\r\n");

    // External modification triggers conflict when saving with stale document version!
    writeFileSync(filePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("external\r\n", "utf8")]));
    const conflict = await h.service.writeFile(h.projectId, "src/win.ts", "mine\n", {
      version: { kind: "file", hash: read1.hash },
    });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.equal(conflict.conflict, true);
      assert.equal(conflict.diskContent, "external\n");
    }

    if (conflict.ok) return;
    writeFileSync(filePath, "third version");
    const raced = await h.service.writeFile(h.projectId, "src/win.ts", "forced\n", { version: conflict.diskVersion });
    assert.equal(raced.ok, false);
    assert.equal(readFileSync(filePath, "utf8"), "third version");
    if (raced.ok) return;
    const confirmed = await h.service.writeFile(h.projectId, "src/win.ts", "confirmed\n", {
      version: raced.diskVersion,
    });
    assert.equal(confirmed.ok, true);
    await assert.rejects(
      () =>
        h.service.writeFile(h.projectId, "src/win.ts", "wrong target", {
          version: raced.diskVersion,
          expectedPath: "other.ts",
        }),
      /path has changed/,
    );

    writeFileSync(filePath, Buffer.from([0x61, 0x80, 0x42]));
    assert.equal((await h.service.readFile(h.projectId, "src/win.ts")).kind, "binary");
    await assert.rejects(
      () => h.service.writeFile(h.projectId, "src/win.ts", "lossy", { version: raced.diskVersion }),
      /binary file/,
    );
    assert.deepEqual(readFileSync(filePath), Buffer.from([0x61, 0x80, 0x42]));

    // Binary and oversized detection.
    writeFileSync(join(h.projectDir, "src", "img.bin"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    const bin = await h.service.readFile(h.projectId, "src/img.bin");
    assert.equal(bin.kind, "binary");

    writeFileSync(join(h.projectDir, "src", "big.txt"), "a".repeat(512));
    const big = await h.service.readFile(h.projectId, "src/big.txt");
    assert.equal(big.kind, "too_large");
  } finally {
    await h.cleanup();
  }
});

test("workspace/findFiles ranks basename matches first and shallow watcher emits workspace/changed", async () => {
  const h = makeHarness();
  try {
    writeFileSync(join(h.projectDir, "src", "router.ts"), "export {};\n");
    writeFileSync(join(h.projectDir, "src", "deep-router-helper.ts"), "export {};\n");
    assert.ok(scoreFileMatch("src/router.ts", "router") > scoreFileMatch("src/deep-router-helper.ts", "router"));

    const found = await h.service.findFiles(h.projectId, "router", 10);
    assert.equal(found.files[0]?.relPath, "src/router.ts");

    assert.deepEqual((await h.service.watch(h.projectId, ["src"])).watched, ["src"]);
    writeFileSync(join(h.projectDir, "src", "new-file.ts"), "export const x = 1;\n");

    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && h.events.length === 0) {
      await new Promise((r) => setTimeout(r, 60));
    }
    assert.ok(h.events.length > 0, "expected workspace/changed event");
    assert.ok(h.events.some((e) => e.dirs.includes("src")));
  } finally {
    await h.cleanup();
  }
});

test("workspace/writeFile detects externally deleted files on document version and readFile normalizes mixed EOL", async () => {
  const h = makeHarness();
  try {
    // Mixed EOL (majority LF with one stray CRLF) must normalize cleanly to `\n` for CM6.
    const mixedPath = join(h.projectDir, "src", "mixed.ts");
    writeFileSync(mixedPath, "const a = 1;\nconst b = 2;\nconst c = 3;\r\nconst d = 4;\n", "utf8");
    const readRes = await h.service.readFile(h.projectId, "src/mixed.ts");
    assert.equal(readRes.kind, "text");
    if (readRes.kind === "text") {
      assert.equal(readRes.text.includes("\r"), false);
      // Externally delete the file, then save with previous document version -> must report conflict!
      await import("node:fs/promises").then(({ unlink }) => unlink(mixedPath));
      assert.deepEqual(await h.service.readFile(h.projectId, "src/mixed.ts"), {
        kind: "missing",
        relPath: "src/mixed.ts",
        path: readRes.path,
      });
      const conflictRes = await h.service.writeFile(h.projectId, "src/mixed.ts", "updated\n", {
        version: { kind: "file", hash: readRes.hash },
      });
      assert.equal(conflictRes.ok, false);
      if (!conflictRes.ok) {
        assert.equal(conflictRes.conflict, true);
        assert.equal(conflictRes.diskVersion.kind, "missing");
      }
      // Only a confirmed absent-file write can recreate the file.
      const forcedRes = await h.service.writeFile(h.projectId, "src/mixed.ts", "updated\n", {
        version: { kind: "missing" },
        format: { lineEnding: "crlf", bom: true },
      });
      assert.equal(forcedRes.ok, true);
      assert.equal(readFileSync(mixedPath, "utf8"), "\uFEFFupdated\r\n");
      const raced = await h.service.writeFile(h.projectId, "src/mixed.ts", "again", { version: { kind: "missing" } });
      assert.equal(raced.ok, false);
    }
  } finally {
    await h.cleanup();
  }
});

test("workspace/writeFile serializes concurrent saves to the same canonical path so only one succeeds per document version", async () => {
  const h = makeHarness();
  try {
    const filePath = join(h.projectDir, "src", "notes.txt");
    writeFileSync(filePath, "initial\n", "utf8");
    const readRes = await h.service.readFile(h.projectId, "src/notes.txt");
    assert.equal(readRes.kind, "text");
    if (readRes.kind !== "text") return;

    const caseInsensitiveFs = existsSync(join(h.projectDir, "src", "NOTES.TXT"));
    const results = await Promise.all([
      h.service.writeFile(h.projectId, "src/notes.txt", "First accepted edit.\n", {
        version: { kind: "file", hash: readRes.hash },
      }),
      h.service.writeFile(
        h.projectId,
        caseInsensitiveFs ? "src/NOTES.TXT" : "src/notes.txt",
        "Second competing edit.\n",
        { version: { kind: "file", hash: readRes.hash } },
      ),
      h.service.writeFile(h.projectId, "src/notes.txt", "Third competing edit.\n", {
        version: { kind: "file", hash: readRes.hash },
      }),
    ]);

    const okResults = results.filter((r) => r.ok);
    const conflictResults = results.filter((r) => !r.ok);
    assert.equal(okResults.length, 1);
    assert.equal(conflictResults.length, 2);

    const winner = okResults[0];
    if (!winner?.ok) {
      assert.fail("expected exactly one winning write");
    }
    const diskText = readFileSync(filePath, "utf8");
    for (const loser of conflictResults) {
      assert.equal(loser.ok, false);
      if (!loser.ok) {
        assert.equal(loser.conflict, true);
        assert.deepEqual(loser.diskVersion, { kind: "file", hash: winner.hash });
        assert.equal(loser.diskContent, diskText);
      }
    }
  } finally {
    await h.cleanup();
  }
});

test("workspace/writeFile rejects existing files over maxReadBytes and watcher emits events for double-dot filenames (..notes.txt)", async () => {
  const h = makeHarness();
  try {
    const bigPath = join(h.projectDir, "src", "huge.txt");
    writeFileSync(bigPath, Buffer.alloc(3 * 1024 * 1024, 0x61));
    await assert.rejects(
      () => h.service.writeFile(h.projectId, "src/huge.txt", "small\n", { version: { kind: "missing" } }),
      {
        code: "workspace.io_failed",
        details: { reason: "diskTooLarge", maxBytes: 2 * 1024 * 1024, sizeBytes: 3 * 1024 * 1024 },
      },
    );
    // Outgoing content > maxReadBytes is also rejected before writing so save #1 cannot self-lock save #2.
    await assert.rejects(
      () =>
        h.service.writeFile(h.projectId, "src/new-huge.txt", "x".repeat(3 * 1024 * 1024), {
          version: { kind: "missing" },
        }),
      {
        code: "workspace.io_failed",
        details: { reason: "contentTooLarge", maxBytes: 2 * 1024 * 1024, sizeBytes: 3 * 1024 * 1024 },
      },
    );

    const emitted: string[] = [];
    const { createWatchManager } = await import("./watcher.ts");
    const wm = createWatchManager({
      debounceMs: 30,
      onChanged: (n) => emitted.push(...n.paths),
      logWarn: () => {},
    });
    try {
      await wm.watch(h.projectId, h.projectDir, [{ relPath: "", absPath: h.projectDir }]);
      writeFileSync(join(h.projectDir, "..notes.txt"), "double dot note\n", "utf8");
      for (let i = 0; i < 25 && !emitted.includes("..notes.txt"); i += 1) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.ok(
        emitted.includes("..notes.txt"),
        `expected watcher to emit ..notes.txt, got ${JSON.stringify(emitted)}`,
      );
    } finally {
      await wm.dispose();
    }
  } finally {
    h.cleanup();
  }
});

test("workspace isolates worktree sessions and lazily creates standalone scratch session directories", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-workspace-session-"));
  const projectDir = join(root, "main-repo");
  const worktreeDir = join(root, "wt-repo");
  const scratchDir = join(root, "workspaces", "standalone");
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(worktreeDir, { recursive: true });
  writeFileSync(join(projectDir, "branch.txt"), "main\n", "utf8");
  writeFileSync(join(worktreeDir, "branch.txt"), "worktree\n", "utf8");

  const projectId: ProjectId = newId("prj");
  const wtSession: SessionId = newId("ses");
  const standaloneSession: SessionId = newId("ses");
  const watcher = createWatchManager({ debounceMs: 40, onChanged: () => {}, logWarn: () => {} });
  const ctx = new Context();
  const service = new WorkspaceService(ctx, {
    projects: {
      get: (id) =>
        id === projectId
          ? ({ id, name: "repo", path: projectDir, createdAt: 1, updatedAt: 1, missing: false } as never)
          : undefined,
    },
    tools: { validatePath: validateAndResolvePath, isWithinRoot: isPathWithinRoot },
    watcher,
    resolveSessionWorkspace: (sid) => {
      if (sid === wtSession) return { path: worktreeDir, projectId, ensureDir: false, isolated: true };
      if (sid === standaloneSession) return { path: scratchDir, projectId: null, ensureDir: true, isolated: true };
      return undefined;
    },
  });

  try {
    const mainRead = await service.readFile(projectId, "branch.txt");
    const wtRead = await service.readFile(projectId, "branch.txt", wtSession);
    assert.equal(mainRead.kind === "text" ? mainRead.text : "", "main\n");
    assert.equal(wtRead.kind === "text" ? wtRead.text : "", "worktree\n");

    const listed = await service.list(null, "", false, standaloneSession);
    assert.deepEqual(listed.entries, []);
    const wrote = await service.writeFile(null, "note.md", "hello\n", {
      sessionId: standaloneSession,
      version: { kind: "missing" },
    });
    assert.equal(wrote.ok, true);
    assert.equal(readFileSync(join(scratchDir, "note.md"), "utf8"), "hello\n");

    // Export copies scratch workspace into an empty external folder and rejects nested/non-empty targets.
    const exportDir = join(root, "exported-project");
    mkdirSync(exportDir, { recursive: true });
    await assert.rejects(service.exportSession(wtSession, exportDir), { code: WorkspaceErrorCode.invalidPath });
    await assert.rejects(service.exportSession(standaloneSession, exportDir, AbortSignal.abort()), {
      name: "AbortError",
    });
    const exported = await service.exportSession(standaloneSession, exportDir);
    assert.equal(exported.copiedEntries, 1);
    assert.equal(readFileSync(join(exportDir, "note.md"), "utf8"), "hello\n");
    await assert.rejects(() => service.exportSession(standaloneSession, exportDir), /empty/i);
    await assert.rejects(() => service.exportSession(standaloneSession, scratchDir), /outside/i);
  } finally {
    await watcher.dispose();
    rmSync(root, { recursive: true, force: true });
  }
});

test("scoreFileMatch rejects noisy matches while preserving boundary abbreviations, Windows slashes, and positive scores", () => {
  assert.ok(scoreFileMatch("LICENSE", "license") > 900);
  assert.equal(scoreFileMatch("plugins/desktop/conversation/src/errors.ts", "license"), -1);
  assert.equal(scoreFileMatch("plugins/desktop/connection/src/index.ts", "license"), -1);
  assert.ok(scoreFileMatch("src/button.tsx", "src/btn") > 0);
  assert.ok(scoreFileMatch("src\\button.tsx", "src\\btn") > 0);
  assert.ok(scoreFileMatch("package.json", "pack") > scoreFileMatch(".agents/package.json", "pack"));
  assert.ok(scoreFileMatch("package.json", "pack") > scoreFileMatch(".agents\\package.json", "pack"));
  // Word-boundary abbreviations across hyphens must not be dropped by gap threshold.
  assert.ok(scoreFileMatch("command-palette.tsx", "cpal") > 0);
  assert.ok(scoreFileMatch("session-header.tsx", "shdr") > 0);
  assert.ok(scoreFileMatch("src/application-config.ts", "acfg") > 0);
  assert.ok(scoreFileMatch("src/a-long-prefix-card.tsx", "acrd") > 0);
  // Valid matches on long/hidden paths must remain positive (never dropped by `score > 0`).
  assert.ok(scoreFileMatch("plugins/desktop/conversation/src/components/session-overview-card.tsx", "p/card") >= 1);
  assert.ok(
    scoreFileMatch(
      ".agents/notes/implemented/architecture/2026-12-05-frontend-ui-ux-shadcn-alignment.md",
      "notes/align",
    ) >= 1,
  );
  assert.ok(
    scoreFileMatch(".agents/notes/implemented/architecture/2026-12-05-frontend-ui-ux-shadcn-alignment.md", "26a") >= 1,
  );
});

test("workspace export leaves the selected folder untouched on partial copy and restores it after a failed swap", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-export-"));
  const target = join(root, "selected");
  const source = join(root, "copied");
  writeFileSync(source, "partial");
  mkdirSync(target);
  const warn = (message: string) => assert.fail(message);
  try {
    await assert.rejects(
      publishWorkspace(
        target,
        async (_stage, copy) => {
          await copy(source);
          assert.deepEqual(readdirSync(target), []);
          throw new Error("ENOSPC");
        },
        warn,
      ),
      /ENOSPC/,
    );
    assert.deepEqual(readdirSync(target), []);
    assert.deepEqual(readdirSync(root).sort(), ["copied", "selected"]);
    await assert.rejects(
      publishWorkspace(target, async (stage) => rmdirSync(stage), warn),
      { code: WorkspaceErrorCode.targetChanged },
    );
    assert.deepEqual(readdirSync(target), []);
    assert.deepEqual(readdirSync(root).sort(), ["copied", "selected"]);
    writeFileSync(source, "complete");
    await publishWorkspace(target, async (_stage, copy) => copy(source), warn);
    assert.equal(readFileSync(join(target, "copied"), "utf8"), "complete");
    assert.deepEqual(readdirSync(root).sort(), ["copied", "selected"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace export detects replacement and concurrent writes to the original directory", async () => {
  const root = mkdtempSync(join(tmpdir(), "sokami-export-race-"));
  const target = join(root, "selected");
  const source = join(root, "sokami");
  writeFileSync(source, "copy");
  mkdirSync(target);
  const warn = (message: string) => assert.fail(message);
  try {
    await assert.rejects(
      publishWorkspace(
        target,
        async (_stage, copy) => {
          await copy(source);
          renameSync(target, join(root, "prior"));
          mkdirSync(target);
        },
        warn,
      ),
      { code: WorkspaceErrorCode.targetChanged },
    );
    assert.deepEqual(readdirSync(target), []);
    await assert.rejects(
      publishWorkspace(
        target,
        async (_stage, copy) => {
          await copy(source);
          writeFileSync(join(target, "user"), "keep");
        },
        warn,
      ),
      { code: WorkspaceErrorCode.targetNotEmpty },
    );
    assert.deepEqual(readdirSync(target), ["user"]);
    assert.equal(readFileSync(join(target, "user"), "utf8"), "keep");
    assert.deepEqual(readdirSync(root).sort(), ["prior", "selected", "sokami"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("workspace export never removes foreign, edited or replaced staging contents", async (t) => {
  for (const change of ["foreign", "edit", "replace"] as const) {
    const root = mkdtempSync(join(tmpdir(), "sokami-export-staging-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const target = join(root, "selected");
    const source = join(root, "docs");
    mkdirSync(source);
    mkdirSync(target);
    writeFileSync(join(source, "note"), "copy");
    let staging = "",
      personal = "";
    const warnings: unknown[] = [];
    await assert.rejects(
      publishWorkspace(
        target,
        async (stage, copy) => {
          await copy(source);
          staging = dirname(stage);
          if (change === "replace") {
            renameSync(stage, join(root, "moved"));
            mkdirSync(join(stage, "docs"), { recursive: true });
          }
          personal = join(stage, "docs", change === "foreign" ? "personal" : "note");
          writeFileSync(personal, "user content");
          if (change === "foreign") throw new Error("copy interrupted");
        },
        (_, fields) => warnings.push(fields.path),
      ),
      (error: unknown) => {
        assert.ok(error instanceof Error && "details" in error);
        assert.deepEqual(error.details, { retainedPath: staging });
        return true;
      },
    );
    assert.deepEqual(warnings, [staging]);
    assert.deepEqual(readdirSync(target), []);
    assert.equal(readFileSync(personal, "utf8"), "user content");
    if (change === "foreign") assert.equal(existsSync(join(staging, "content", "docs", "note")), false);
  }
});

test("F-P1-37: workspace/writeFile respects explicit options.format when modifying an existing file", async () => {
  const h = makeHarness();
  try {
    const filePath = join(h.projectDir, "src", "fmt.ts");
    writeFileSync(filePath, "a\nb\n", "utf8");
    const r = await h.service.readFile(h.projectId, "src/fmt.ts");
    assert.equal(r.kind, "text");
    if (r.kind !== "text") return;
    assert.equal(r.lineEnding, "lf");
    assert.equal(r.bom, false);

    // Caller explicitly asks to convert to CRLF + UTF-8 BOM on save.
    const w = await h.service.writeFile(h.projectId, "src/fmt.ts", "a\nb\nc\n", {
      version: { kind: "file", hash: r.hash },
      format: { lineEnding: "crlf", bom: true },
    });
    assert.equal(w.ok, true);
    const bytes = readFileSync(filePath);
    assert.deepEqual(bytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.equal(bytes.subarray(3).toString("utf8"), "a\r\nb\r\nc\r\n");
  } finally {
    await h.cleanup();
  }
});
