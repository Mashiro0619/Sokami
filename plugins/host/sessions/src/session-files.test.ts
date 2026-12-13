// Isolated scratch workspaces and destination folders. All test links stay inside the fixture.
import assert from "node:assert/strict";
import {
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import { newId, SokamiError } from "@sokami/contracts";
import {
  previewSessionFiles,
  removeSessionFiles,
  verifySessionFileChoice,
  type WorkspaceExporter,
} from "./session-files.ts";

function directoryLink(target: string, path: string) {
  symlinkSync(target, path, process.platform === "win32" ? "junction" : "dir");
}

function fixture(t: TestContext) {
  const base = realpathSync.native(mkdtempSync(join(tmpdir(), "sokami-session-export-")));
  t.after(() => rmSync(base, { force: true, recursive: true }));
  const id = newId("ses");
  const data = join(base, "data");
  const root = join(data, "workspaces", id);
  const target = join(base, "exports", id);
  const file = join(root, "note.txt");
  mkdirSync(root, { recursive: true });
  mkdirSync(target, { recursive: true });
  writeFileSync(file, "unique content");
  const verify = async (
    exporter: WorkspaceExporter = async (_, path) => {
      copyFileSync(file, join(path, "note.txt"));
      return { path };
    },
  ) => {
    const preview = await previewSessionFiles(root, false);
    assert.ok(preview);
    return verifySessionFileChoice(
      id,
      root,
      { action: "export", targetPath: target, version: preview.version },
      exporter,
    );
  };
  return { base, data, root, target, file, verify };
}

test("the failed deletion identifies an unverified staging folder and keeps the original", async (t) => {
  const { base, file, verify } = fixture(t);
  const retainedPath = join(base, "staging");
  await assert.rejects(
    verify(async () => {
      throw new SokamiError("workspace.io_failed", "Cleanup failed", { details: { retainedPath } });
    }),
    { code: "session.workspace_export_failed", details: { retainedPath } },
  );
  assert.equal(readFileSync(file, "utf8"), "unique content");
});

test("deletion retains the source when the accepted export was replaced by a byte-identical directory", async (t) => {
  const { base, root, target, file, verify } = fixture(t);
  const approved = await verify();
  renameSync(target, join(base, "original-export"));
  cpSync(join(base, "original-export"), target, { recursive: true });
  await assert.rejects(removeSessionFiles(root, approved), { code: "session.workspace_changed" });
  assert.equal(readFileSync(file, "utf8"), "unique content");
});

test("a replaced export parent cannot make the source pass verification as its own backup", async (t) => {
  const { base, root, target, file, verify } = fixture(t);
  const approved = await verify();
  renameSync(dirname(target), join(base, "moved-exports"));
  directoryLink(dirname(root), dirname(target));
  assert.equal(realpathSync.native(target), root);
  await assert.rejects(removeSessionFiles(root, approved), { code: "session.workspace_changed" });
  assert.equal(readFileSync(file, "utf8"), "unique content");
});

test("an exporter cannot substitute a hard link for an independent file", async (t) => {
  const { file, verify } = fixture(t);
  await assert.rejects(
    verify(async (_, path) => {
      linkSync(file, join(path, "note.txt"));
      return { path };
    }),
    { code: /session\.workspace_(changed|export_failed)/ },
  );
  assert.equal(readFileSync(file, "utf8"), "unique content");
});

test("links to other session data and indirect links back to the source stop before copying", async (t) => {
  const { base, data, root, file, verify } = fixture(t);
  const alias = join(base, "alias");
  const resources = join(data, "resources");
  mkdirSync(resources);
  directoryLink(root, alias);
  let exports = 0;
  for (const destination of [alias, resources]) {
    const reference = join(root, "reference");
    directoryLink(destination, reference);
    await assert.rejects(
      verify(async (_, path) => {
        exports++;
        return { path };
      }),
      { code: "session.workspace_export_failed" },
    );
    unlinkSync(reference);
  }
  assert.equal(exports, 0);
  assert.equal(readFileSync(file, "utf8"), "unique content");
});

test("an external reference cannot depend on a workspace link even if its final target is external", async (t) => {
  const { base, root, file, verify } = fixture(t);
  const external = join(base, "kept");
  const alias = join(base, "alias");
  mkdirSync(external);
  directoryLink(external, join(root, "intermediate"));
  directoryLink(join(root, "intermediate"), alias);
  directoryLink(alias, join(root, "reference"));
  assert.equal(realpathSync.native(join(root, "reference")), external);
  await assert.rejects(
    verify(async (_, path) => {
      copyFileSync(file, join(path, "note.txt"));
      directoryLink(external, join(path, "intermediate"));
      directoryLink(alias, join(path, "reference"));
      return { path };
    }),
    { code: "session.workspace_export_failed" },
  );
  assert.equal(readFileSync(file, "utf8"), "unique content");
});

test("a normal external reference survives source cleanup, but redirecting it to managed data prevents cleanup", async (t) => {
  for (const redirect of [false, true]) {
    const { base, data, root, target, file, verify } = fixture(t);
    const external = join(base, "outside");
    const alias = join(base, "alias");
    mkdirSync(external);
    writeFileSync(join(external, "kept.txt"), "outside");
    directoryLink(external, alias);
    directoryLink(alias, join(root, "reference"));
    if (process.platform !== "win32") symlinkSync("note.txt", join(root, "relative"));
    const approved = await verify(async (_, path) => {
      copyFileSync(file, join(path, "note.txt"));
      directoryLink(alias, join(path, "reference"));
      if (process.platform !== "win32") symlinkSync("note.txt", join(path, "relative"));
      return { path };
    });
    if (redirect) {
      unlinkSync(alias);
      directoryLink(data, alias);
      await assert.rejects(removeSessionFiles(root, approved), { code: "session.workspace_changed" });
      assert.equal(readFileSync(file, "utf8"), "unique content");
      // Break the deliberate root -> alias -> data -> root cycle before recursive fixture cleanup.
      unlinkSync(alias);
    } else {
      await removeSessionFiles(root, approved);
      assert.equal(existsSync(root), false);
      assert.equal(readFileSync(join(target, "note.txt"), "utf8"), "unique content");
      assert.equal(readFileSync(join(target, "reference", "kept.txt"), "utf8"), "outside");
      if (process.platform !== "win32") assert.equal(readFileSync(join(target, "relative"), "utf8"), "unique content");
    }
  }
});
