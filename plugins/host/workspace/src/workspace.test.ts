// Tests for `@sokami/host-workspace`: path confinement, BOM/CRLF preservation, baseHash conflict lock, ripgrep find, shallow watch.

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type ProjectId } from "@sokami/contracts";
import { isPathWithinRoot, validateAndResolvePath } from "../../tools/src/path-guard.ts";
import { scoreFileMatch } from "./find-files.ts";
import { type WorkspaceChangedNotification, WorkspaceErrorCode } from "./protocol.ts";
import { WorkspaceService } from "./service.ts";
import { createWatchManager } from "./watcher.ts";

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
      await watcher.dispose();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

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

test("workspace/readFile and writeFile preserve UTF-8 BOM + CRLF and enforce baseHash optimistic lock", async () => {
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
      baseHash: read1.hash,
    });
    assert.equal(write1.ok, true);
    const savedBytes = readFileSync(filePath);
    assert.deepEqual(savedBytes.subarray(0, 3), Buffer.from([0xef, 0xbb, 0xbf]));
    assert.equal(savedBytes.subarray(3).toString("utf8"), "line1\r\nline2\r\nline3\r\n");

    // External modification triggers conflict when saving with stale baseHash!
    writeFileSync(filePath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("external\r\n", "utf8")]));
    const conflict = await h.service.writeFile(h.projectId, "src/win.ts", "mine\n", { baseHash: read1.hash });
    assert.equal(conflict.ok, false);
    if (!conflict.ok) {
      assert.equal(conflict.conflict, true);
      assert.equal(conflict.diskContent, "external\n");
    }

    // Force overwrite succeeds cleanly.
    const forced = await h.service.writeFile(h.projectId, "src/win.ts", "forced\n", {
      baseHash: read1.hash,
      force: true,
    });
    assert.equal(forced.ok, true);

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

    h.service.watch(h.projectId, ["src"]);
    await new Promise((r) => setTimeout(r, 150));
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

test("workspace/writeFile detects externally deleted files on baseHash and readFile normalizes mixed EOL", async () => {
  const h = makeHarness();
  try {
    // Mixed EOL (majority LF with one stray CRLF) must normalize cleanly to `\n` for CM6.
    const mixedPath = join(h.projectDir, "src", "mixed.ts");
    writeFileSync(mixedPath, "const a = 1;\nconst b = 2;\nconst c = 3;\r\nconst d = 4;\n", "utf8");
    const readRes = await h.service.readFile(h.projectId, "src/mixed.ts");
    assert.equal(readRes.kind, "text");
    if (readRes.kind === "text") {
      assert.equal(readRes.text.includes("\r"), false);
      // Externally delete the file, then save with previous baseHash -> must report conflict!
      await import("node:fs/promises").then(({ unlink }) => unlink(mixedPath));
      const conflictRes = await h.service.writeFile(h.projectId, "src/mixed.ts", "updated\n", {
        baseHash: readRes.hash,
      });
      assert.equal(conflictRes.ok, false);
      if (!conflictRes.ok) {
        assert.equal(conflictRes.conflict, true);
        assert.equal(conflictRes.diskHash, "");
      }
      // Forced save recreates the file cleanly.
      const forcedRes = await h.service.writeFile(h.projectId, "src/mixed.ts", "updated\n", {
        baseHash: readRes.hash,
        force: true,
      });
      assert.equal(forcedRes.ok, true);
    }
  } finally {
    await h.cleanup();
  }
});
