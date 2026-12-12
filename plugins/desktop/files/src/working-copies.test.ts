import assert from "node:assert/strict";
import { test } from "node:test";
import { Text } from "@codemirror/state";
import { newId } from "@sokami/contracts";
import { type SaveConflict, WorkingCopies } from "./working-copies.ts";

function harness() {
  const copies = new WorkingCopies(() => {});
  const target = { projectId: newId("prj"), sessionId: newId("ses"), relPath: "a.ts" };
  const file = {
    kind: "text",
    path: "F:/repo/a.ts",
    relPath: "a.ts",
    text: "base",
    hash: "one",
    bom: true,
    lineEnding: "crlf",
    sizeBytes: 7,
    mtimeMs: 1,
  } as const;
  const copy = copies.open("a", target, file);
  const written = { ok: true, path: file.path, relPath: file.relPath, sizeBytes: 8, mtimeMs: 2, hash: "two" } as const;
  return { copies, target, file, copy, written };
}

test("a completed save acknowledges only the submitted revision across tab remounts", async () => {
  const { copy, copies, file, target, written } = harness();
  copy.edit(Text.of(["submitted"]));
  const save = copy.save(async (request) => {
    assert.equal(request.content, "submitted");
    assert.equal(request.expectedPath, file.path);
    assert.deepEqual(request.version, { kind: "file", hash: "one" });
    return written;
  });
  assert.equal(copy.discard(), false);
  const remounted = copies.open("a", target, file);
  assert.equal(remounted, copy);
  remounted.edit(Text.of(["new", "input"]));
  assert.equal(await save, false);
  assert.equal(remounted.saved.toString(), "submitted");
  assert.equal(remounted.exportText(), "\ufeffnew\r\ninput");
  assert.equal(remounted.dirty, true);
  assert.deepEqual(copies.pending({ sessionId: target.sessionId }), [copy]);
  assert.deepEqual(copies.pending({ sessionId: newId("ses") }), []);
  assert.equal(
    await remounted.save(async (request) => {
      assert.deepEqual(request.version, { kind: "file", hash: "two" });
      return { ...written, hash: "three" };
    }),
    true,
  );
  assert.equal(copies.pending().length, 0);
});

test("undo during save remains protected after the on-disk base changes", async () => {
  const { copy, copies, written } = harness();
  copy.edit(Text.of(["submitted"]));
  const save = copy.save(async () => written);
  copy.edit(copy.saved);
  assert.equal(copies.get("a"), copy);
  assert.equal(await save, false);
  assert.equal(copy.dirty, true);
  assert.equal(copy.doc.toString(), "base");
  assert.equal(copy.saved.toString(), "submitted");
});

test("failed saves retain the base and recreating a missing file requires an explicit absent-file condition", async () => {
  const { copy, copies, written } = harness();
  copy.edit(Text.of(["unsubmitted"]));
  await assert.rejects(
    copy.save(async () => {
      throw new Error("disk full");
    }),
    /disk full/,
  );
  const conflict: SaveConflict = {
    ok: false,
    conflict: true,
    diskVersion: { kind: "missing" },
    diskContent: "",
    format: copy.format,
    diskMtimeMs: 0,
    path: copy.path,
    relPath: copy.target.relPath,
  };
  assert.equal(await copy.save(async () => conflict), false);
  assert.deepEqual(copy.version, { kind: "file", hash: "one" });
  assert.equal(copy.conflict, conflict);
  assert.equal(copies.get("a"), copy);
  assert.equal(
    await copy.save(async (request) => {
      assert.deepEqual(request.version, { kind: "missing" });
      assert.deepEqual(request.format, { bom: true, lineEnding: "crlf" });
      return written;
    }, conflict),
    true,
  );
  assert.equal(copy.conflict, null);
});
test("a discard only affects the inspected versions and scope", async () => {
  const { copy, copies, target, written, file } = harness();
  copy.edit(Text.of(["edited"]));
  const other = copies.open("other", { ...target, sessionId: newId("ses") }, file);
  other.edit(Text.of(["untouched"]));
  const request = { id: "id", ticket: "t1", scope: { sessionId: target.sessionId } };
  const write = async () => written;
  assert.deepEqual((await copies.close({ ...request, action: "inspect" }, write)).paths, [file.path]);
  copy.edit(Text.of(["newer"]));
  assert.equal((await copies.close({ ...request, action: "discard" }, write)).ok, false);
  assert.equal(copy.doc.toString(), "newer");
  assert.equal(copy.dirty, true);
  assert.equal((await copies.close({ ...request, action: "inspect" }, write)).ok, true);
  assert.equal((await copies.close({ ...request, action: "discard" }, write)).ok, true);
  assert.equal(copy.doc.toString(), "base");
  assert.equal(other.doc.toString(), "untouched");
  assert.equal(other.dirty, true);
  assert.equal(copies.dirty, true);
});
test("in-progress conflict edits belong to the working copy before save, export or dismissal", async () => {
  const { copy, copies, written } = harness();
  copy.edit(Text.of(["edited"]));
  await copy.save(async () => ({
    ok: false,
    conflict: true,
    diskVersion: { kind: "file", hash: "changed" },
    diskContent: "external",
    format: copy.format,
    diskMtimeMs: 2,
    path: copy.path,
    relPath: copy.target.relPath,
  }));
  copy.merge("merged\ninput");
  assert.equal(copy.exportText(), "\ufeffmerged\r\ninput");
  const revision = copy.revision;
  copy.edit(Text.of(["merged", "input"]));
  assert.equal(copy.revision, revision);
  copy.merge("base");
  const confirmed = copy.conflict;
  assert.ok(confirmed);
  copy.dismissConflict();
  assert.equal(copy.dirty, true);
  assert.equal(copies.get("a"), copy);
  assert.equal(
    await copy.save(async (request) => {
      assert.equal(request.content, "base");
      assert.deepEqual(request.version, { kind: "file", hash: "changed" });
      return written;
    }, confirmed),
    true,
  );
  assert.equal(copy.dirty, false);
});

test("working copies retain the original file timestamp until a save is confirmed", async () => {
  const { copy, written } = harness();
  assert.equal(copy.mtimeMs, 1);
  copy.restore("recovered", 456);
  await assert.rejects(
    copy.save(async () => {
      throw new Error("locked");
    }),
    /locked/,
  );
  assert.equal(copy.mtimeMs, 456);
  await copy.save(async () => written);
  assert.equal(copy.mtimeMs, written.mtimeMs);
});

test("a clean deleted document needs explicit absent-file confirmation", async () => {
  const { copy, written } = harness();
  assert.equal(copy.dirty, false);
  copy.prepareRecreation();
  const shown = copy.conflict;
  assert.ok(shown);
  assert.equal(shown.diskVersion.kind, "missing");
  assert.equal(copy.dirty, false);
  assert.equal(
    await copy.save(async (request) => {
      assert.equal(request.version.kind, "missing");
      assert.equal(request.content, "base");
      return written;
    }, shown),
    true,
  );
});
