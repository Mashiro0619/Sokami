// Tests for `@sokami/host-changes`: hardened Git splitIndex zero-pollution, dual-track capture, BOM/CRLF undo/redo,
// conflict detection + forced-undo pre-override backup + reversible redo, oversized files, and session cleanup.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, parse, relative } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type SessionId, SokamiError, type StepId, type TurnId } from "@sokami/contracts";
import { sha256Hex } from "@sokami/text-io";
import { BeforeImages } from "./before-images.ts";
import { publishChange } from "./checkpoints.ts";
import { isGitLfsPointerBytes } from "./git-snapshot.ts";
import { initial } from "./migrations/0001-initial.ts";
import { invalidateLegacyAbsoluteGitSnapshots } from "./migrations/0002-invalidate-legacy-absolute-git-snapshots.ts";
import { checkpointJournal } from "./migrations/0003-checkpoint.ts";
import { gitTracking } from "./migrations/0004-git-tracking.ts";
import { ChangesErrorCode } from "./protocol.ts";
import { ChangesService, canonicalChangePath } from "./service.ts";
import { createChangesStore } from "./store.ts";

function makeHarness(opts?: { maxFileBytes?: number; maxSessionBytes?: number }) {
  const root = mkdtempSync(join(tmpdir(), "sokami-changes-test-"));
  // Electron's synchronous recursive removal fails on Git's read-only object files.
  after(() => rm(root, { recursive: true, force: true }));
  const db = new DatabaseSync(":memory:");
  db.exec(initial.sql);
  db.exec(checkpointJournal.sql);
  db.exec(gitTracking.sql);

  const storage = {
    prepare: (sql: string) => db.prepare(sql),
    transaction<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        // SQLITE_FULL can already have rolled back the transaction. Preserve the original failure.
        if (db.isTransaction) db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const notifications: { method: string; payload: unknown }[] = [];
  const contextMessages: { sessionId: SessionId; source: string; text: string }[] = [];
  let runningSession: SessionId | null = null;
  const knownSessions = new Set<SessionId>();
  const rewind = { cwd: root, turnIds: [] as TurnId[], commits: 0, fail: false };

  const store = createChangesStore({
    storage,
    changesRootDir: join(root, "changes"),
    ...(opts?.maxSessionBytes === undefined ? {} : { maxSessionBytes: opts.maxSessionBytes }),
    ...(opts?.maxFileBytes === undefined ? {} : { maxFileBytes: opts.maxFileBytes }),
  });

  const ctx = new Context();
  const service = new ChangesService(ctx, {
    store,
    sessions: {
      getSummary: (id) => (knownSessions.has(id) ? ({ id } as never) : undefined),
      isRunning: (id) => runningSession === id,
      resolveCwd: () => rewind.cwd,
      previewRewind: () => rewind.turnIds,
      withCheckpointLock: async (_sid, task) =>
        task((_anchor, onCommit) => {
          storage.transaction(() => {
            onCommit();
            if (rewind.fail) throw new Error("mock history commit failure");
            rewind.commits++;
          });
        }),
      appendContextMessage: (sessionId, input) => {
        contextMessages.push({ sessionId, source: input.source, text: input.text });
      },
    },
    rpc: {
      notify: (method, payload) => {
        notifications.push({ method, payload });
      },
    },
    scratchBaseDir: join(root, "scratch"),
    ...(opts?.maxFileBytes === undefined ? {} : { maxFileBytes: opts.maxFileBytes }),
    now: () => 1700000000000,
  });

  return {
    root,
    db,
    rewind,
    store,
    service,
    notifications,
    contextMessages,
    addSession: (id: SessionId) => knownSessions.add(id),
    setRunning: (id: SessionId | null) => {
      runningSession = id;
    },
    cleanup: () => {
      db.close();
    },
  };
}

function makeExecCtx(sessionId: SessionId, turnId: TurnId, cwd: string) {
  return {
    sessionId,
    turnId,
    stepId: newId("stp") as StepId,
    callId: "call_1",
    cwd,
    workspaceRoot: cwd,
    sokamiDataRoot: "",
    modelSupportsImages: false,
    signal: new AbortController().signal,
    onDelta: () => {},
  };
}

test("large turn originals spill without leaving user content in a named file and reject damaged or closed reads", async () => {
  const h = makeHarness();
  const scratch = join(h.root, "scratch");
  const images = new BeforeImages(scratch);
  try {
    const fit = await images.keep(Buffer.alloc(4 * 1024 * 1024, 1));
    assert.ok(fit instanceof Uint8Array);
    const first = await images.keep(Buffer.from("one"));
    const last = await images.keep(Buffer.from("two"));
    assert.ok(!(first instanceof Uint8Array));
    assert.deepEqual(readdirSync(scratch), []);
    assert.equal(Buffer.from(await images.read(last)).toString(), "two");
    assert.equal(Buffer.from(await images.read(first)).toString(), "one");
    await assert.rejects(images.read({ ...first, hash: "0".repeat(64) }), /checksum/);
    await assert.rejects(images.read({ ...first, byteLength: 10 }), /Truncated/);
    await images.close();
    await assert.rejects(images.read(last), /closed/);
    assert.deepEqual(readdirSync(scratch), []);
  } finally {
    await images.close();
    h.cleanup();
  }
});

test("over-memory originals remain reversible and a failed spill never becomes an added file", async () => {
  for (const blocked of [false, true]) {
    const h = makeHarness();
    try {
      const cwd = join(h.root, "plain");
      mkdirSync(cwd);
      if (blocked) writeFileSync(join(h.root, "scratch"), "occupied");
      const ctx = makeExecCtx(newId("ses"), newId("trn"), cwd);
      h.addSession(ctx.sessionId);
      const paths = ["a", "b", "c"];
      const original = Buffer.alloc(2 * 1024 * 1024, 0);
      for (const path of paths) writeFileSync(join(cwd, path), original);
      h.service.onTurnStarted(ctx);
      await h.service.onBeforeToolExecute({
        toolName: "edit",
        category: "write",
        target: { kind: "write_file", paths, summary: "bulk" },
        ctx,
      });
      const last = join(cwd, "c");
      writeFileSync(last, "updated");
      h.service.onToolWritten(ctx, "edit", last, sha256Hex(original), sha256Hex("updated"));
      await h.service.onTurnFinishing(ctx);
      const row = h.service.list(ctx.sessionId, ctx.turnId).files.find((f) => f.display === "c");
      assert.equal(row?.status, "modified");
      assert.equal(row.stored, !blocked);
      if (blocked) assert.equal(row.unstoredReason, "incomplete");
      const result = await h.service.undo(ctx.sessionId, ctx.turnId, { paths: ["c"], force: true });
      assert.equal(result.changedCount, blocked ? 0 : 1);
      assert.deepEqual(readFileSync(last), blocked ? Buffer.from("updated") : original);
      await h.service.deleteSession(ctx.sessionId);
      assert.equal(existsSync(join(h.root, "changes", ctx.sessionId)), false);
    } finally {
      h.cleanup();
    }
  }
});

test("interleaved edits and parallel commands require continuous write versions to claim a file", async () => {
  const h = makeHarness();
  try {
    const cwd = join(h.root, "concurrent");
    mkdirSync(cwd);
    execFileSync("git", ["init", "-q"], { cwd });
    h.rewind.cwd = cwd;
    const a = makeExecCtx(newId("ses"), newId("trn"), cwd);
    const b = makeExecCtx(newId("ses"), newId("trn"), cwd);
    for (const ctx of [a, b]) {
      h.addSession(ctx.sessionId);
      h.service.onTurnStarted(ctx);
    }
    for (const path of ["mixed", "reset", "clean", "command", "unrelated"]) writeFileSync(join(cwd, path), "base");
    const capture = (ctx: typeof a, paths: string[]) =>
      h.service.onBeforeToolExecute({
        toolName: "edit",
        category: "write",
        target: { kind: "write_file", paths, summary: "edit" },
        ctx,
      });
    const write = (ctx: typeof a, path: string, content: string, name = "edit") => {
      const file = join(cwd, path);
      const base = sha256Hex(readFileSync(file));
      writeFileSync(file, content);
      h.service.onToolWritten(ctx, name, file, base, sha256Hex(content));
    };
    await Promise.all([
      capture(a, ["mixed", "reset", "clean"]),
      h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", command: "format", summary: "test" },
        ctx: b,
      }),
    ]);
    write(a, "mixed", "first");
    write(b, "mixed", "second", "formatter");
    write(a, "mixed", "third");
    write(a, "mixed", "fourth");
    write(a, "reset", "first");
    write(a, "reset", "base");
    write(a, "clean", "first");
    write(a, "clean", "second");
    write(b, "command", "formatted", "formatter");
    writeFileSync(join(cwd, "unrelated"), "local edit");
    writeFileSync(join(cwd, "late"), "new manual file");
    await capture(a, ["late"]);
    write(a, "late", "tool change");
    await Promise.all([h.service.onTurnFinishing(a), h.service.onTurnFinishing(b)]);
    const left = h.service.list(a.sessionId, a.turnId).files;
    const right = h.service.list(b.sessionId, b.turnId).files;
    for (const files of [left, right]) {
      assert.equal(files.find((f) => f.display === "mixed")?.origin, "unknown");
      assert.equal(files.find((f) => f.display === "unrelated")?.origin, "unknown");
      assert.equal(
        files.some((f) => f.display === "reset"),
        false,
      );
    }
    assert.equal(left.find((f) => f.display === "clean")?.origin, "fileTool");
    assert.equal(right.find((f) => f.display === "clean")?.origin, "unknown");
    assert.equal(left.find((f) => f.display === "command")?.origin, "unknown");
    assert.equal(right.find((f) => f.display === "command")?.origin, "command");
    assert.equal(left.find((f) => f.display === "late")?.status, "modified");
    h.rewind.turnIds = [a.turnId];
    const anchor = newId("trn");
    const plan = await h.service.prepareRestore(a.sessionId, anchor);
    assert.equal(plan.files.find((f) => f.display === "mixed")?.state, "excluded");
    await h.service.restoreCheckpoint(a.sessionId, anchor, plan.revision);
    assert.equal(readFileSync(join(cwd, "mixed"), "utf8"), "fourth");
    assert.equal(readFileSync(join(cwd, "clean"), "utf8"), "base");
    assert.equal(readFileSync(join(cwd, "late"), "utf8"), "new manual file");
    assert.equal(readFileSync(join(cwd, "command"), "utf8"), "formatted");
  } finally {
    h.cleanup();
  }
});

test("a failed Git comparison stays visible and blocks checkpoint file restoration", async () => {
  const h = makeHarness();
  try {
    const dir = join(h.root, "failed-comparison");
    mkdirSync(dir);
    execFileSync("git", ["init", "-q"], { cwd: dir });
    const sid = newId("ses"),
      turnId = newId("trn"),
      anchor = newId("trn");
    h.addSession(sid);
    h.rewind.cwd = dir;
    h.rewind.turnIds = [turnId];
    const ctx = makeExecCtx(sid, turnId, dir);
    h.service.onTurnStarted({ sessionId: sid, turnId, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "echo", summary: "test" },
      ctx,
    });
    writeFileSync(join(dir, ".git", "config"), "[malformed");
    await h.service.onTurnFinishing({ sessionId: sid, turnId, cwd: dir });
    assert.equal(h.service.listSession(sid)[0]?.trackingFailure, "comparison");
    const plan = await h.service.prepareRestore(sid, anchor);
    assert.deepEqual(plan.trackingFailures, [turnId]);
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, plan.revision, true), {
      code: ChangesErrorCode.unavailable,
    });
    assert.equal(h.rewind.commits, 0);
    const next = newId("trn");
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "echo", summary: "test" },
      ctx: makeExecCtx(sid, next, dir),
    });
    await h.service.onTurnFinishing({ sessionId: sid, turnId: next, cwd: dir });
    assert.equal(h.service.list(sid, next).trackingFailure, "baseline");
  } finally {
    h.cleanup();
  }
});

test("batched snapshots retain binary framing, UTF-16, CRLF and leading whitespace in filenames", async () => {
  const h = makeHarness();
  try {
    const dir = join(h.root, "mixed");
    mkdirSync(dir);
    const git = (...args: string[]) => execFileSync("git", args, { cwd: dir });
    git("init", "-q");
    git("config", "core.autocrlf", "false");
    writeFileSync(
      join(dir, ".gitattributes"),
      "*.txt text eol=crlf\n*.wide text working-tree-encoding=UTF-16LE eol=lf\n",
    );
    const originals = new Map([
      ["alpha file.txt", Buffer.from("first\r\nsecond\r\n")],
      [" leading.txt", Buffer.from("before\r\n")],
      ["binary.dat", Buffer.from([0, 13, 10, 0, 255, 0])],
      ["编码.wide", Buffer.from("编码测试\n", "utf16le")],
      ["zero.dat", Buffer.alloc(0)],
    ]);
    for (const [name, data] of originals) writeFileSync(join(dir, name), data);
    git("add", "-A");
    const sid = newId("ses"),
      turnId = newId("trn");
    h.addSession(sid);
    const ctx = makeExecCtx(sid, turnId, dir);
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "echo", summary: "test" },
      ctx,
    });
    for (const [name] of originals)
      writeFileSync(join(dir, name), Buffer.from("changed\n", name.endsWith("wide") ? "utf16le" : "utf8"));
    await h.service.onTurnFinishing({ sessionId: sid, turnId, cwd: dir });
    const result = await h.service.undo(sid, turnId, { paths: [...originals.keys()] });
    assert.equal(result.changedCount, originals.size);
    for (const [name, data] of originals) assert.deepEqual(readFileSync(join(dir, name)), data);
  } finally {
    h.cleanup();
  }
});

test("the snapshot byte budget rejects an entire pair before leaving a partial orphan", async () => {
  const h = makeHarness({ maxSessionBytes: 5 });
  try {
    const dir = join(h.root, "budget");
    mkdirSync(dir);
    const sid = newId("ses"),
      turnId = newId("trn");
    h.addSession(sid);
    const target = join(dir, "a");
    writeFileSync(target, "old");
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: [target], summary: "test" },
      ctx: makeExecCtx(sid, turnId, dir),
    });
    writeFileSync(target, "new");
    await h.service.onTurnFinishing({ sessionId: sid, turnId, cwd: dir });
    assert.equal(h.service.list(sid, turnId).files[0]?.unstoredReason, "budget");
    assert.equal(h.store.remainingBytes(sid), 5);
    assert.equal(existsSync(join(h.root, "changes", sid)), false);
  } finally {
    h.cleanup();
  }
});

test("Git dual-track captures file + shell mutations on a core.splitIndex=true repo with zero .git pollution", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
    execFileSync("git", ["config", "core.splitIndex", "true"], { cwd: repoDir });
    writeFileSync(join(repoDir, "a.txt"), "\uFEFFalpha\r\nbeta\r\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
    // Force split index file creation.
    execFileSync("git", ["update-index", "--split-index"], { cwd: repoDir });

    const gitDir = join(repoDir, ".git");
    const beforeIndexHash = sha256Hex(readFileSync(join(gitDir, "index")));
    const beforeShared = readdirSync(gitDir)
      .filter((n) => n.startsWith("sharedindex."))
      .sort();

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: repoDir });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["a.txt"], summary: "edit a.txt" },
      ctx: makeExecCtx(sessionId, turnId, repoDir),
    });
    // Edit preserves BOM + CRLF.
    writeFileSync(join(repoDir, "a.txt"), "\uFEFFalpha\r\nbeta-edited\r\n", "utf8");

    // Shell command creates a new untracked file that file tools never touched.
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "echo gen", summary: "shell" },
      ctx: makeExecCtx(sessionId, turnId, repoDir),
    });
    writeFileSync(join(repoDir, "generated.ts"), "export const x = 42;\n", "utf8");

    await h.service.onTurnFinishing({ sessionId, turnId, cwd: repoDir });

    // Real .git/index and sharedindex.* must be 100% untouched byte-for-byte!
    assert.equal(sha256Hex(readFileSync(join(gitDir, "index"))), beforeIndexHash);
    assert.deepEqual(
      readdirSync(gitDir)
        .filter((n) => n.startsWith("sharedindex."))
        .sort(),
      beforeShared,
    );

    const summary = h.service.list(sessionId, turnId);
    assert.equal(summary.trackedByGit, true);
    assert.equal(summary.shellCalls, 1);
    assert.equal(summary.files.length, 2);
    assert.equal(summary.canUndo, true);
    assert.equal(summary.canRedo, false);

    const fileA = summary.files.find((f) => f.display === "a.txt");
    const fileGen = summary.files.find((f) => f.display === "generated.ts");
    assert.ok(fileA !== undefined && fileGen !== undefined);
    assert.equal(fileA.status, "modified");
    assert.equal(fileA.source, "both");
    assert.equal(fileGen.status, "added");
    assert.equal(fileGen.source, "git");

    // Diff is text with accurate hunk lines.
    const diffA = await h.service.diff(sessionId, turnId, fileA.path);
    assert.equal(diffA.kind, "text");
    assert.ok(diffA.hunks.some((hunk) => hunk.lines.includes("+beta-edited")));

    // Clean undo restores exact BOM + CRLF bytes and removes generated.ts, plus records workspace-changes context!
    const undoRes = await h.service.undo(sessionId, turnId);
    assert.equal(undoRes.changedCount, 2);
    assert.equal(undoRes.conflictCount, 0);
    assert.deepEqual(readFileSync(join(repoDir, "a.txt")), Buffer.from("\uFEFFalpha\r\nbeta\r\n", "utf8"));
    assert.equal(existsSync(join(repoDir, "generated.ts")), false);
    assert.equal(h.contextMessages.length, 1);
    assert.equal(h.contextMessages[0]?.source, "workspace-changes");

    // Redo restores both files cleanly.
    const redoRes = await h.service.redo(sessionId, turnId);
    assert.equal(redoRes.changedCount, 2);
    assert.deepEqual(readFileSync(join(repoDir, "a.txt")), Buffer.from("\uFEFFalpha\r\nbeta-edited\r\n", "utf8"));
    assert.equal(readFileSync(join(repoDir, "generated.ts"), "utf8"), "export const x = 42;\n");
  } finally {
    h.cleanup();
  }
});

test("conflict detection blocks unforced undo, while forced undo snapshots disk bytes so Redo restores user edits", async () => {
  const h = makeHarness();
  try {
    // Plain non-Git workspace tests file-tool track directly.
    const workDir = join(h.root, "plain");
    mkdirSync(workDir, { recursive: true });
    const filePath = join(workDir, "note.txt");
    writeFileSync(filePath, "original\n", "utf8");

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: workDir });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["note.txt"], summary: "edit note.txt" },
      ctx: makeExecCtx(sessionId, turnId, workDir),
    });
    writeFileSync(filePath, "agent-edit\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: workDir });

    // User makes a manual edit afterwards.
    writeFileSync(filePath, "user-manual-edit\n", "utf8");

    // Unforced undo reports conflict and leaves user's file untouched!
    const safeUndo = await h.service.undo(sessionId, turnId);
    assert.equal(safeUndo.changedCount, 0);
    assert.equal(safeUndo.conflictCount, 1);
    assert.equal(safeUndo.results[0]?.outcome, "conflict");
    assert.equal(readFileSync(filePath, "utf8"), "user-manual-edit\n");

    // Forced undo backs up "user-manual-edit\n" BEFORE restoring "original\n".
    const forcedUndo = await h.service.undo(sessionId, turnId, { force: true });
    assert.equal(forcedUndo.changedCount, 1);
    assert.equal(forcedUndo.conflictCount, 0);
    assert.equal(forcedUndo.results[0]?.hadOverrideBackup, true);
    assert.equal(readFileSync(filePath, "utf8"), "original\n");

    // Redo restores the backed-up "user-manual-edit\n" so forced undo is 100% reversible!
    const redoRes = await h.service.redo(sessionId, turnId);
    assert.equal(redoRes.changedCount, 1);
    assert.equal(redoRes.results[0]?.hadOverrideBackup, true);
    assert.equal(readFileSync(filePath, "utf8"), "user-manual-edit\n");
  } finally {
    h.cleanup();
  }
});

test("forced undo and redo keep hand edits through pruning, database failure and further external saves", async () => {
  const h = makeHarness();
  try {
    const sid = newId("ses");
    const turnId = newId("trn");
    const anchor = newId("trn");
    h.addSession(sid);
    const cwd = join(h.root, "work");
    mkdirSync(cwd);
    h.rewind.cwd = cwd;
    const files = ["a.txt", "b.txt"].map((name) => join(cwd, name));
    const [a, b] = files;
    assert.ok(a && b);
    for (const file of files) writeFileSync(file, "before");
    h.service.onTurnStarted({ sessionId: sid, turnId, cwd });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["a.txt", "b.txt"], summary: "write files" },
      ctx: makeExecCtx(sid, turnId, cwd),
    });
    for (const file of files) writeFileSync(file, "agent");
    await h.service.onTurnFinishing({ sessionId: sid, turnId, cwd });
    writeFileSync(a, "manual-a");
    writeFileSync(b, "manual-b");
    const save = h.store.writeBlob;
    h.store.writeBlob = async (id, data) =>
      Buffer.from(data).toString() === "manual-b" ? { ok: false, reason: "budget" } : save(id, data);
    assert.equal((await h.service.undo(sid, turnId, { force: true })).changedCount, 0);
    assert.equal(readFileSync(a, "utf8"), "manual-a");
    h.store.writeBlob = save;

    // Fail the SQLite transition after replacing the file. The recovery journal must already be durable.
    h.db.exec(
      "CREATE TRIGGER fail_action BEFORE INSERT ON changes_action BEGIN SELECT RAISE(ABORT,'write failure'); END",
    );
    await assert.rejects(h.service.undo(sid, turnId, { force: true, paths: ["a.txt"] }), /write failure/);
    h.db.exec("DROP TRIGGER fail_action");
    assert.equal(readFileSync(a, "utf8"), "before");
    h.store.restore.markInterrupted();
    await h.store.gcUnreferencedBlobs(sid);
    const interrupted = h.service.getRestoreStatus(sid)[0];
    assert.equal(interrupted?.state, "interrupted");
    await h.service.recoverPreviousFiles(sid, interrupted.id);
    assert.equal(readFileSync(a, "utf8"), "manual-a");

    // A second independent hand edit before Redo has its own recoverable version.
    unlinkSync(b);
    assert.equal((await h.service.undo(sid, turnId, { force: true })).changedCount, 2);
    assert.equal(h.service.getRestoreStatus(sid).length, 0);
    writeFileSync(a, "third edit");
    assert.equal((await h.service.redo(sid, turnId, { paths: ["a.txt"], force: true })).changedCount, 1);
    assert.equal(readFileSync(a, "utf8"), "manual-a");
    await h.service.deleteTurns(sid, [turnId], anchor);
    const copies = h.service.getRestoreStatus(sid);
    assert.equal(copies.length, 2);
    for (const copy of copies) {
      assert.equal(copy.anchorId, anchor);
      await h.service.recoverPreviousFiles(sid, copy.id);
    }
    assert.equal(readFileSync(a, "utf8"), "third edit");
    assert.equal(existsSync(b), false);
  } finally {
    h.cleanup();
  }
});

test("rejects undo while turn is running, handles oversized files gracefully, and cleans up on session delete", async () => {
  const h = makeHarness({ maxFileBytes: 128 });
  try {
    const workDir = join(h.root, "limits");
    mkdirSync(workDir, { recursive: true });
    const bigPath = join(workDir, "big.txt");
    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: workDir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["big.txt"], summary: "write big.txt" },
      ctx: makeExecCtx(sessionId, turnId, workDir),
    });
    writeFileSync(bigPath, "x".repeat(512), "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: workDir });

    const summary = h.service.list(sessionId, turnId);
    assert.equal(summary.files.length, 1);
    assert.equal(summary.files[0]?.stored, false);
    assert.equal(summary.files[0]?.unstoredReason, "oversized");

    const diff = await h.service.diff(sessionId, turnId, canonicalChangePath(bigPath));
    assert.equal(diff.kind, "unavailable");
    if (diff.kind === "unavailable") assert.equal(diff.reason, "oversized");

    // Running turn blocks undo.
    h.setRunning(sessionId);
    await assert.rejects(
      () => h.service.undo(sessionId, turnId),
      (err: unknown) => err instanceof Error && "code" in err && err.code === ChangesErrorCode.turnRunning,
    );
    h.setRunning(null);

    await h.service.deleteSession(sessionId);
    assert.equal(existsSync(join(h.root, "changes", sessionId)), false);
    assert.equal(h.service.list(sessionId, turnId).files.length, 0);
  } finally {
    h.cleanup();
  }
});

test("multi-file unforced undo performs two-phase conflict preflight without mutating clean sibling files", async () => {
  const h = makeHarness();
  try {
    const workDir = join(h.root, "two-phase");
    mkdirSync(workDir, { recursive: true });
    const fileA = join(workDir, "a.txt");
    const fileB = join(workDir, "b.txt");
    writeFileSync(fileA, "a-before\n", "utf8");
    writeFileSync(fileB, "b-before\n", "utf8");

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: workDir });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["a.txt", "b.txt"], summary: "edit a and b" },
      ctx: makeExecCtx(sessionId, turnId, workDir),
    });
    writeFileSync(fileA, "a-after\n", "utf8");
    writeFileSync(fileB, "b-after\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: workDir });

    // Externally edit only b.txt; a.txt remains clean.
    writeFileSync(fileB, "b-external\n", "utf8");

    const safeUndo = await h.service.undo(sessionId, turnId);
    assert.equal(safeUndo.changedCount, 0);
    assert.equal(safeUndo.conflictCount, 1);
    // Critical P0-3 invariant: clean a.txt MUST NOT have been reverted before conflict confirmation!
    assert.equal(readFileSync(fileA, "utf8"), "a-after\n");
    assert.equal(readFileSync(fileB, "utf8"), "b-external\n");
    assert.equal(
      h.service.list(sessionId, turnId).files.every((f) => f.state === "applied"),
      true,
    );
  } finally {
    h.cleanup();
  }
});

test("forced undo aborts overwrite and preserves disk file & change state when conflict backup fails (oversized)", async () => {
  const h = makeHarness({ maxFileBytes: 128 });
  try {
    const workDir = join(h.root, "backup-fail");
    mkdirSync(workDir, { recursive: true });
    const filePath = join(workDir, "notes.txt");
    writeFileSync(filePath, "previous version\n", "utf8");

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: workDir });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["notes.txt"], summary: "edit notes.txt" },
      ctx: makeExecCtx(sessionId, turnId, workDir),
    });
    writeFileSync(filePath, "assistant version\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: workDir });

    // External edit exceeds `maxFileBytes` by 1 byte -> backup cannot be stored.
    const oversizedUserContent = "U".repeat(129);
    writeFileSync(filePath, oversizedUserContent, "utf8");

    const forced = await h.service.undo(sessionId, turnId, { force: true });
    assert.equal(forced.changedCount, 0);
    assert.equal(forced.results[0]?.outcome, "unavailable");
    assert.match(forced.results[0]?.reason ?? "", /backup failed/i);
    // User's external file MUST remain intact on disk and change state stays "applied"!
    assert.equal(readFileSync(filePath, "utf8"), oversizedUserContent);
    const summary = h.service.list(sessionId, turnId);
    assert.equal(summary.files[0]?.state, "applied");
    assert.equal(summary.canUndo, true);
    assert.equal(summary.canRedo, false);
  } finally {
    h.cleanup();
  }
});

test("pure Git track on eol=crlf repo avoids false conflicts on unforced undo and preserves CRLF bytes on undo/redo", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "eol-repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
    writeFileSync(join(repoDir, ".gitattributes"), "* text eol=crlf\n", "utf8");
    const filePath = join(repoDir, "notes.txt");
    writeFileSync(filePath, "old\r\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: repoDir });
    // Pure shell mutation (no file-tool pre-capture -> pure `git` track).
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "rewrite notes.txt", summary: "shell" },
      ctx: makeExecCtx(sessionId, turnId, repoDir),
    });
    writeFileSync(filePath, "new\r\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: repoDir });

    // Unforced undo MUST succeed cleanly with zero false conflict and preserve CRLF!
    const undoRes = await h.service.undo(sessionId, turnId);
    assert.equal(undoRes.conflictCount, 0);
    assert.equal(undoRes.changedCount, 1);
    assert.equal(undoRes.results[0]?.outcome, "done");
    assert.equal(readFileSync(filePath).toString("hex"), Buffer.from("old\r\n", "utf8").toString("hex"));

    // Redo MUST restore exact CRLF bytes as well!
    const redoRes = await h.service.redo(sessionId, turnId);
    assert.equal(redoRes.conflictCount, 0);
    assert.equal(redoRes.changedCount, 1);
    assert.equal(readFileSync(filePath).toString("hex"), Buffer.from("new\r\n", "utf8").toString("hex"));
  } finally {
    h.cleanup();
  }
});

test("undoing a turn that changed both .gitattributes (eol=crlf -> eol=lf) and a file restores pre-turn CRLF bytes", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "attr-change-repo");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
    const attrPath = join(repoDir, ".gitattributes");
    const filePath = join(repoDir, "notes.txt");
    writeFileSync(attrPath, "*.txt text eol=crlf\n", "utf8");
    writeFileSync(filePath, "old\r\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: repoDir });
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "change .gitattributes and notes.txt", summary: "shell" },
      ctx: makeExecCtx(sessionId, turnId, repoDir),
    });
    writeFileSync(attrPath, "*.txt text eol=lf\n", "utf8");
    writeFileSync(filePath, "new\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: repoDir });

    const undoRes = await h.service.undo(sessionId, turnId);
    assert.equal(undoRes.conflictCount, 0);
    assert.equal(undoRes.changedCount, 2);
    assert.equal(readFileSync(attrPath, "utf8").trim(), "*.txt text eol=crlf");
    assert.equal(
      readFileSync(filePath).toString("hex"),
      Buffer.from("old\r\n", "utf8").toString("hex"),
      "pre-turn CRLF must be restored using startTree .gitattributes, not post-turn eol=lf",
    );
  } finally {
    h.cleanup();
  }
});

test("symlink boundary: tracked file replaced by symlink or traversing a symlinked dir never resolves or overwrites outside target", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "symlink-repo");
    const outsideDir = join(h.root, "outside-secret");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "OUTSIDE_SECRET_CONTENT\n", "utf8");

    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
    execFileSync("git", ["config", "core.symlinks", "true"], { cwd: repoDir });

    const trackedPath = join(repoDir, "tracked.txt");
    writeFileSync(trackedPath, "ORIGINAL_REPO_CONTENT\n", "utf8");
    const subDir = join(repoDir, "sub");
    mkdirSync(subDir, { recursive: true });
    const subFile = join(subDir, "secret.txt");
    writeFileSync(subFile, "SUB_ORIGINAL\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    // Case 1: Regular file replaced by a file symlink during a turn (when platform permits file symlinks).
    let fileSymlinkSupported = true;
    const probeLink = join(h.root, "probe-link.txt");
    try {
      symlinkSync(outsideFile, probeLink, "file");
      unlinkSync(probeLink);
    } catch {
      fileSymlinkSupported = false;
    }

    if (fileSymlinkSupported) {
      const sessionId = newId("ses");
      const turnId = newId("trn");
      h.addSession(sessionId);
      h.service.onTurnStarted({ sessionId, turnId, cwd: repoDir });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", command: "replace tracked.txt with symlink", summary: "shell" },
        ctx: makeExecCtx(sessionId, turnId, repoDir),
      });
      unlinkSync(trackedPath);
      symlinkSync(outsideFile, trackedPath, "file");
      await h.service.onTurnFinishing({ sessionId, turnId, cwd: repoDir });

      const listed = h.service.list(sessionId, turnId);
      const entry = listed.files.find((f) => f.display === "tracked.txt");
      assert.ok(entry !== undefined, "link path itself must stay inside repo display");
      assert.equal(
        entry.path.toLowerCase().endsWith("/tracked.txt"),
        true,
        "row.path must never resolve to outside target",
      );
      assert.equal(entry.stored, false, "symlink transition must not snapshot outside target bytes");
      assert.equal(entry.unstoredReason, "incomplete");

      const undoRes = await h.service.undo(sessionId, turnId);
      assert.equal(undoRes.changedCount, 0);
      const forcedRes = await h.service.undo(sessionId, turnId, { force: true });
      assert.equal(forcedRes.changedCount, 0);
      assert.equal(
        readFileSync(outsideFile, "utf8"),
        "OUTSIDE_SECRET_CONTENT\n",
        "outside symlink target must remain completely untouched",
      );

      // Restore trackedPath before Case 2.
      unlinkSync(trackedPath);
      writeFileSync(trackedPath, "ORIGINAL_REPO_CONTENT\n", "utf8");
    }

    // Case 2: Regular file edited normally, then its parent directory is swapped with a junction/symlink to outsideDir
    // AFTER the turn finishes -> both unforced and forced undo MUST refuse and never overwrite outsideFile!
    const session2 = newId("ses");
    const turn2 = newId("trn");
    h.addSession(session2);
    h.service.onTurnStarted({ sessionId: session2, turnId: turn2, cwd: repoDir });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["sub/secret.txt"], summary: "edit sub/secret.txt" },
      ctx: makeExecCtx(session2, turn2, repoDir),
    });
    writeFileSync(subFile, "OUTSIDE_SECRET_CONTENT\n", "utf8");
    await h.service.onTurnFinishing({ sessionId: session2, turnId: turn2, cwd: repoDir });

    // Swap `sub` directory with a directory junction (works on Windows without elevation) pointing to `outsideDir`!
    rmSync(subDir, { recursive: true, force: true });
    symlinkSync(outsideDir, subDir, process.platform === "win32" ? "junction" : "dir");

    const safeUndo = await h.service.undo(session2, turn2);
    assert.equal(safeUndo.changedCount, 0);
    assert.equal(safeUndo.results[0]?.outcome, "conflict");
    assert.equal(readFileSync(outsideFile, "utf8"), "OUTSIDE_SECRET_CONTENT\n");

    const forcedUndo = await h.service.undo(session2, turn2, { force: true });
    assert.equal(forcedUndo.changedCount, 0);
    assert.equal(forcedUndo.results[0]?.outcome, "conflict");
    assert.equal(
      readFileSync(outsideFile, "utf8"),
      "OUTSIDE_SECRET_CONTENT\n",
      "forced undo must never overwrite outside file through a swapped directory junction/symlink",
    );
  } finally {
    h.cleanup();
  }
});

test("legacy absolute outside-workspace snapshots are blocked at runtime and invalidated by migration 0002 without harming valid rows", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "legacy-repo");
    const outsideDir = join(h.root, "legacy-outside");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const insideFile = join(repoDir, "inside.txt");
    const outsideFile = join(outsideDir, "secret.txt");
    const outsideToolFile = join(outsideDir, "tool-secret.txt");
    writeFileSync(insideFile, "inside-after\n", "utf8");
    writeFileSync(outsideFile, "OUTSIDE_SECRET\n", "utf8");
    writeFileSync(outsideToolFile, "OUTSIDE_TOOL_SECRET\n", "utf8");

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    // Persist matching blobs just like a pre-fix database where a symlink resolved to `outsideFile`!
    const insideBefore = await h.store.writeBlob(sessionId, Buffer.from("inside-before\n", "utf8"));
    const insideAfter = await h.store.writeBlob(sessionId, Buffer.from("inside-after\n", "utf8"));
    const outsideBefore = await h.store.writeBlob(sessionId, Buffer.from("ORIGINAL_REPO_TEXT\n", "utf8"));
    const outsideAfter = await h.store.writeBlob(sessionId, Buffer.from("OUTSIDE_SECRET\n", "utf8"));
    const toolBefore = await h.store.writeBlob(sessionId, Buffer.from("TOOL_BEFORE\n", "utf8"));
    const toolAfter = await h.store.writeBlob(sessionId, Buffer.from("OUTSIDE_TOOL_SECRET\n", "utf8"));
    assert.ok(
      insideBefore.ok && insideAfter.ok && outsideBefore.ok && outsideAfter.ok && toolBefore.ok && toolAfter.ok,
    );

    const canonicalRepo = canonicalChangePath(repoDir);
    const canonicalInside = canonicalChangePath(insideFile);
    const canonicalOutside = canonicalChangePath(outsideFile);
    const canonicalToolOutside = canonicalChangePath(outsideToolFile);

    // Seed a legacy v1 turn with:
    // 1. Valid in-workspace git row (`display: "inside.txt"`)
    // 2. Legacy escaped git symlink target row (`path === display === canonicalOutside`)
    // 3. Out-of-workspace tool row (`path === display === canonicalToolOutside`)
    h.store.saveTurnChanges(
      {
        sessionId,
        turnId,
        cwd: canonicalRepo,
        trackedByGit: true,
        shellCalls: 1,
        updatedAt: Date.now(),
      },
      [
        {
          path: canonicalInside,
          display: "inside.txt",
          status: "modified",
          beforeHash: insideBefore.hash,
          afterHash: insideAfter.hash,
          overrideHash: null,
          beforeSize: insideBefore.size,
          afterSize: insideAfter.size,
          stored: true,
          unstoredReason: null,
          binary: false,
          additions: 1,
          deletions: 1,
          source: "git",
          state: "applied",
        },
        {
          path: canonicalOutside,
          display: canonicalOutside,
          status: "modified",
          beforeHash: outsideBefore.hash,
          afterHash: outsideAfter.hash,
          overrideHash: null,
          beforeSize: outsideBefore.size,
          afterSize: outsideAfter.size,
          stored: true,
          unstoredReason: null,
          binary: false,
          additions: 1,
          deletions: 1,
          source: "git",
          state: "applied",
        },
        {
          path: canonicalToolOutside,
          display: canonicalToolOutside,
          status: "modified",
          beforeHash: toolBefore.hash,
          afterHash: toolAfter.hash,
          overrideHash: null,
          beforeSize: toolBefore.size,
          afterSize: toolAfter.size,
          stored: true,
          unstoredReason: null,
          binary: false,
          additions: 1,
          deletions: 1,
          source: "tool",
          state: "applied",
        },
      ],
    );

    // 1. Even BEFORE migration 0002 runs, runtime boundary checks MUST reject both outside-workspace rows on normal & forced undo!
    const runtimeUndo = await h.service.undo(sessionId, turnId, {
      paths: [canonicalOutside, canonicalToolOutside],
    });
    assert.equal(runtimeUndo.changedCount, 0);
    assert.equal(runtimeUndo.results.length, 2);
    assert.equal(
      runtimeUndo.results.every((r) => r.outcome === "unavailable"),
      true,
    );
    assert.equal(readFileSync(outsideFile, "utf8"), "OUTSIDE_SECRET\n");
    assert.equal(readFileSync(outsideToolFile, "utf8"), "OUTSIDE_TOOL_SECRET\n");

    const runtimeForcedUndo = await h.service.undo(sessionId, turnId, {
      paths: [canonicalOutside, canonicalToolOutside],
      force: true,
    });
    assert.equal(runtimeForcedUndo.changedCount, 0);
    assert.equal(
      runtimeForcedUndo.results.every((r) => r.outcome === "unavailable"),
      true,
    );
    assert.equal(readFileSync(outsideFile, "utf8"), "OUTSIDE_SECRET\n");
    assert.equal(readFileSync(outsideToolFile, "utf8"), "OUTSIDE_TOOL_SECRET\n");

    // 2. Running migration 0002 invalidates legacy `display = path` git/both rows while preserving valid in-workspace rows!
    h.db.exec(invalidateLegacyAbsoluteGitSnapshots.sql);
    const listedAfterMigration = h.service.list(sessionId, turnId);
    const migratedOutside = listedAfterMigration.files.find((f) => f.path === canonicalOutside);
    const migratedInside = listedAfterMigration.files.find((f) => f.path === canonicalInside);
    assert.equal(migratedOutside?.stored, false);
    assert.equal(migratedOutside?.unstoredReason, "incomplete");
    assert.equal(migratedInside?.stored, true);
    assert.equal(listedAfterMigration.canUndo, true);

    // Whole-turn undo reverts ONLY `inside.txt` cleanly and never touches `outsideFile` or `outsideToolFile`!
    const wholeUndo = await h.service.undo(sessionId, turnId);
    assert.equal(wholeUndo.changedCount, 1);
    assert.equal(readFileSync(insideFile, "utf8"), "inside-before\n");
    assert.equal(readFileSync(outsideFile, "utf8"), "OUTSIDE_SECRET\n");
    assert.equal(readFileSync(outsideToolFile, "utf8"), "OUTSIDE_TOOL_SECRET\n");
  } finally {
    h.cleanup();
  }
});

test("undo and redo reject a workspace root (or its parent) replaced by a junction/symlink even when target bytes match", async () => {
  const h = makeHarness();
  try {
    const parentDir = join(h.root, "parent-a");
    const repoDir = join(parentDir, "repo");
    const outsideDir = join(h.root, "outside-target");
    const evilParent = join(h.root, "evil-parent");
    const evilRepo = join(evilParent, "repo");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    mkdirSync(evilRepo, { recursive: true });

    const notePath = join(repoDir, "notes.txt");
    writeFileSync(notePath, "before-content\n", "utf8");
    const outsideNote = join(outsideDir, "notes.txt");
    writeFileSync(outsideNote, "after-content\n", "utf8");
    const evilNote = join(evilRepo, "notes.txt");
    writeFileSync(evilNote, "after-content\n", "utf8");

    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: repoDir });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["notes.txt"], summary: "edit notes.txt" },
      ctx: makeExecCtx(sessionId, turnId, repoDir),
    });
    writeFileSync(notePath, "after-content\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: repoDir });

    // Case 1: Replace the workspace root `repoDir` itself with a junction pointing to `outsideDir`!
    rmSync(repoDir, { recursive: true, force: true });
    symlinkSync(outsideDir, repoDir, process.platform === "win32" ? "junction" : "dir");

    const safeUndo1 = await h.service.undo(sessionId, turnId);
    assert.equal(safeUndo1.changedCount, 0);
    assert.equal(safeUndo1.results[0]?.outcome, "conflict");
    assert.equal(readFileSync(outsideNote, "utf8"), "after-content\n");

    const forcedUndo1 = await h.service.undo(sessionId, turnId, { force: true });
    assert.equal(forcedUndo1.changedCount, 0);
    assert.equal(forcedUndo1.results[0]?.outcome, "conflict");
    assert.equal(readFileSync(outsideNote, "utf8"), "after-content\n");

    // Case 2: Replace the ancestor `parentDir` above `repoDir` with a junction pointing to `evilParent`!
    rmSync(parentDir, { recursive: true, force: true });
    symlinkSync(evilParent, parentDir, process.platform === "win32" ? "junction" : "dir");

    const safeUndo2 = await h.service.undo(sessionId, turnId);
    assert.equal(safeUndo2.changedCount, 0);
    assert.equal(safeUndo2.results[0]?.outcome, "conflict");
    assert.equal(readFileSync(evilNote, "utf8"), "after-content\n");

    const forcedUndo2 = await h.service.undo(sessionId, turnId, { force: true });
    assert.equal(forcedUndo2.changedCount, 0);
    assert.equal(forcedUndo2.results[0]?.outcome, "conflict");
    assert.equal(readFileSync(evilNote, "utf8"), "after-content\n");
  } finally {
    h.cleanup();
  }
});

test("in-workspace filenames starting with two dots (..notes.txt) work for fresh capture/undo/redo and survive migration 0002", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "dotted-repo");
    const outsideDir = join(h.root, "dotted-outside");
    mkdirSync(repoDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    execFileSync("git", ["init", "-q"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });

    const dottedPath = join(repoDir, "..notes.txt");
    writeFileSync(dottedPath, "initial dotted\n", "utf8");
    execFileSync("git", ["add", "..notes.txt"], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init dotted"], { cwd: repoDir });

    // 1. Fresh capture + undo + redo on `..notes.txt`
    const sessionId = newId("ses");
    const turnId = newId("trn");
    h.addSession(sessionId);

    h.service.onTurnStarted({ sessionId, turnId, cwd: repoDir });
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "edit ..notes.txt", summary: "shell" },
      ctx: makeExecCtx(sessionId, turnId, repoDir),
    });
    writeFileSync(dottedPath, "edited dotted\n", "utf8");
    await h.service.onTurnFinishing({ sessionId, turnId, cwd: repoDir });

    const freshSummary = h.service.list(sessionId, turnId);
    assert.equal(freshSummary.canUndo, true);
    assert.equal(freshSummary.files.length, 1);
    assert.equal(freshSummary.files[0]?.display, "..notes.txt");
    assert.equal(freshSummary.files[0]?.stored, true);

    const freshUndo = await h.service.undo(sessionId, turnId);
    assert.equal(freshUndo.changedCount, 1);
    assert.equal(freshUndo.results[0]?.outcome, "done");
    assert.equal(readFileSync(dottedPath, "utf8").replaceAll("\r\n", "\n"), "initial dotted\n");

    const freshRedo = await h.service.redo(sessionId, turnId);
    assert.equal(freshRedo.changedCount, 1);
    assert.equal(readFileSync(dottedPath, "utf8").replaceAll("\r\n", "\n"), "edited dotted\n");

    // 2. Legacy v1 row where `..notes.txt` had `display = path` MUST be repaired & preserved by migration 0002,
    //    while genuinely outside or `../` traversal rows MUST still be invalidated!
    const legacySession = newId("ses");
    const legacyTurn = newId("trn");
    h.addSession(legacySession);
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "OUTSIDE\n", "utf8");
    const canonicalRepo = canonicalChangePath(repoDir);
    const canonicalDotted = canonicalChangePath(dottedPath);
    const canonicalOutside = canonicalChangePath(outsideFile);
    const craftedTraversalPath = `${canonicalRepo}/../dotted-outside/secret.txt`;

    const b1 = await h.store.writeBlob(legacySession, Buffer.from("legacy dotted before\n", "utf8"));
    const a1 = await h.store.writeBlob(legacySession, Buffer.from("edited dotted\n", "utf8"));
    const b2 = await h.store.writeBlob(legacySession, Buffer.from("OUTSIDE_BEFORE\n", "utf8"));
    const a2 = await h.store.writeBlob(legacySession, Buffer.from("OUTSIDE\n", "utf8"));
    assert.ok(b1.ok && a1.ok && b2.ok && a2.ok);

    h.store.saveTurnChanges(
      {
        sessionId: legacySession,
        turnId: legacyTurn,
        cwd: canonicalRepo,
        trackedByGit: true,
        shellCalls: 1,
        updatedAt: Date.now(),
      },
      [
        {
          path: canonicalDotted,
          display: canonicalDotted,
          status: "modified",
          beforeHash: b1.hash,
          afterHash: a1.hash,
          overrideHash: null,
          beforeSize: b1.size,
          afterSize: a1.size,
          stored: true,
          unstoredReason: null,
          binary: false,
          additions: 1,
          deletions: 1,
          source: "git",
          state: "applied",
        },
        {
          path: canonicalOutside,
          display: canonicalOutside,
          status: "modified",
          beforeHash: b2.hash,
          afterHash: a2.hash,
          overrideHash: null,
          beforeSize: b2.size,
          afterSize: a2.size,
          stored: true,
          unstoredReason: null,
          binary: false,
          additions: 1,
          deletions: 1,
          source: "git",
          state: "applied",
        },
        {
          path: craftedTraversalPath,
          display: craftedTraversalPath,
          status: "modified",
          beforeHash: b2.hash,
          afterHash: a2.hash,
          overrideHash: null,
          beforeSize: b2.size,
          afterSize: a2.size,
          stored: true,
          unstoredReason: null,
          binary: false,
          additions: 1,
          deletions: 1,
          source: "git",
          state: "applied",
        },
      ],
    );

    h.db.exec(invalidateLegacyAbsoluteGitSnapshots.sql);

    const afterMig = h.service.list(legacySession, legacyTurn);
    const migDotted = afterMig.files.find((f) => f.path === canonicalDotted);
    const migOutside = afterMig.files.find((f) => f.path === canonicalOutside);
    const migTraversal = afterMig.files.find((f) => f.path === craftedTraversalPath);

    assert.equal(migDotted?.stored, true, "in-workspace ..notes.txt must survive migration 0002");
    assert.equal(migDotted?.display, "..notes.txt", "migration 0002 must repair display to relative ..notes.txt");
    assert.equal(migOutside?.stored, false, "outside-workspace row must be invalidated");
    assert.equal(migTraversal?.stored, false, "parent-traversal row must be invalidated");

    const migUndo = await h.service.undo(legacySession, legacyTurn);
    assert.equal(migUndo.changedCount, 1);
    assert.equal(readFileSync(dottedPath, "utf8").replaceAll("\r\n", "\n"), "legacy dotted before\n");
    assert.equal(readFileSync(outsideFile, "utf8"), "OUTSIDE\n");
  } finally {
    h.cleanup();
  }
});

test("pre-existing junction workspace root and drive root workspaces undo and redo cleanly while still blocking post-turn root redirection", async () => {
  const h = makeHarness();
  try {
    // 1. Pre-existing junction project (`projects-view/notes` -> `local-projects/notes`):
    const realNotes = join(h.root, "local-projects", "notes");
    const aliasParent = join(h.root, "projects-view");
    const aliasNotes = join(aliasParent, "notes");
    const evilTarget = join(h.root, "evil-target");
    mkdirSync(realNotes, { recursive: true });
    mkdirSync(aliasParent, { recursive: true });
    mkdirSync(evilTarget, { recursive: true });

    execFileSync("git", ["init", "-q"], { cwd: realNotes });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: realNotes });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: realNotes });
    const realFile = join(realNotes, "file.txt");
    writeFileSync(realFile, "Original in registered project\n", "utf8");
    execFileSync("git", ["add", "file.txt"], { cwd: realNotes });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: realNotes });

    symlinkSync(realNotes, aliasNotes, process.platform === "win32" ? "junction" : "dir");
    writeFileSync(join(evilTarget, "file.txt"), "Edited in registered project\n", "utf8");

    const session1 = newId("ses");
    const turn1 = newId("trn");
    h.addSession(session1);

    h.service.onTurnStarted({ sessionId: session1, turnId: turn1, cwd: aliasNotes });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: ["file.txt"], summary: "edit file.txt" },
      ctx: makeExecCtx(session1, turn1, aliasNotes),
    });
    writeFileSync(join(aliasNotes, "file.txt"), "Edited in registered project\n", "utf8");
    await h.service.onTurnFinishing({ sessionId: session1, turnId: turn1, cwd: aliasNotes });

    const listed1 = h.service.list(session1, turn1);
    assert.equal(listed1.canUndo, true);
    assert.equal(listed1.files[0]?.display, "file.txt");

    // Even if the alias junction is repointed elsewhere afterwards, undo stays bound to the recorded real root!
    unlinkSync(aliasNotes);
    symlinkSync(evilTarget, aliasNotes, process.platform === "win32" ? "junction" : "dir");

    const undo1 = await h.service.undo(session1, turn1);
    assert.equal(undo1.changedCount, 1);
    assert.equal(undo1.results[0]?.outcome, "done");
    assert.equal(readFileSync(realFile, "utf8").replaceAll("\r\n", "\n"), "Original in registered project\n");
    assert.equal(
      readFileSync(join(evilTarget, "file.txt"), "utf8").replaceAll("\r\n", "\n"),
      "Edited in registered project\n",
      "repointed alias must never redirect undo to evil target",
    );

    const redo1 = await h.service.redo(session1, turn1);
    assert.equal(redo1.changedCount, 1);
    assert.equal(readFileSync(realFile, "utf8").replaceAll("\r\n", "\n"), "Edited in registered project\n");

    // Replacing the recorded REAL root itself with a junction MUST still be blocked!
    // Keep the original Git tree intact until the harness cleans it up asynchronously.
    renameSync(realNotes, join(h.root, "displaced-notes"));
    symlinkSync(evilTarget, realNotes, process.platform === "win32" ? "junction" : "dir");
    const blockedAfterRealSwap = await h.service.undo(session1, turn1);
    assert.equal(blockedAfterRealSwap.changedCount, 0);
    assert.equal(blockedAfterRealSwap.results[0]?.outcome, "conflict");
    assert.equal(
      readFileSync(join(evilTarget, "file.txt"), "utf8").replaceAll("\r\n", "\n"),
      "Edited in registered project\n",
    );

    // 2. Drive root workspace (e.g. `C:\` / `F:\` on Windows, `/` on POSIX):
    const nestedDir = join(h.root, "drive-root-case");
    mkdirSync(nestedDir, { recursive: true });
    const nestedFile = join(nestedDir, "notes.txt");
    writeFileSync(nestedFile, "drive-root-before\n", "utf8");
    const canonicalNestedFile = canonicalChangePath(nestedFile);
    const driveRoot = parse(canonicalNestedFile).root;
    const relFromDriveRoot = relative(driveRoot, canonicalNestedFile).replaceAll("\\", "/");

    const session2 = newId("ses");
    const turn2 = newId("trn");
    h.addSession(session2);

    h.service.onTurnStarted({ sessionId: session2, turnId: turn2, cwd: driveRoot });
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: [relFromDriveRoot], summary: "edit under drive root" },
      ctx: makeExecCtx(session2, turn2, driveRoot),
    });
    writeFileSync(nestedFile, "drive-root-after\n", "utf8");
    await h.service.onTurnFinishing({ sessionId: session2, turnId: turn2, cwd: driveRoot });

    const driveUndo = await h.service.undo(session2, turn2);
    assert.equal(driveUndo.changedCount, 1);
    assert.equal(driveUndo.results[0]?.outcome, "done");
    assert.equal(readFileSync(nestedFile, "utf8").replaceAll("\r\n", "\n"), "drive-root-before\n");

    const driveRedo = await h.service.redo(session2, turn2);
    assert.equal(driveRedo.changedCount, 1);
    assert.equal(readFileSync(nestedFile, "utf8").replaceAll("\r\n", "\n"), "drive-root-after\n");
  } finally {
    h.cleanup();
  }
});

test("host-changes prevents silent deletion on oversized/unreadable Git blobs, keeps all edits on writeBlob failure, blocks LFS pointer corruption and custom filters, keeps LF under autocrlf=true, and handles extended Windows paths", async () => {
  // 1. P1-7: Truncating a 33 MiB (> 32 MiB GIT_MAX_BUFFER) tracked file must NEVER store beforeHash=null or unlink on Undo!
  {
    const h = makeHarness();
    try {
      const repo = join(h.root, "repo-big");
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
      const bigFile = join(repo, "big-existing.bin");
      writeFileSync(bigFile, Buffer.alloc(33 * 1024 * 1024, 0x41));
      execFileSync("git", ["add", "big-existing.bin"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "add 33MB file"], { cwd: repo });

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repo });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", summary: "truncate big file" },
        ctx: makeExecCtx(sid, tid, repo),
      });
      writeFileSync(bigFile, "small now\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repo });

      const row = h.store.getFileRows(sid, tid)[0];
      assert.ok(row !== undefined);
      assert.equal(row.stored, false, "33 MiB pre-existing file must not be marked stored with null beforeHash");
      assert.ok(row.unstoredReason === "oversized" || row.unstoredReason === "incomplete");

      const undoRes = await h.service.undo(sid, tid);
      assert.equal(undoRes.changedCount, 0);
      assert.equal(undoRes.results[0]?.outcome, "unavailable");
      assert.equal(existsSync(bigFile), true, "Undo must NEVER delete the truncated pre-existing file");
      assert.equal(readFileSync(bigFile, "utf8"), "small now\n");
    } finally {
      h.cleanup();
    }
  }

  // No files can be overwritten when any preflight backup fails. Retrying is still reversible.
  {
    const h = makeHarness();
    try {
      const work = join(h.root, "work-force");
      mkdirSync(work, { recursive: true });
      const f1 = join(work, "a.txt");
      const f2 = join(work, "b.txt");
      writeFileSync(f1, "a-orig\n", "utf8");
      writeFileSync(f2, "b-orig\n", "utf8");

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: work });
      await h.service.onBeforeToolExecute({
        toolName: "write",
        category: "write",
        target: { kind: "write_file", paths: ["a.txt", "b.txt"], summary: "write both" },
        ctx: makeExecCtx(sid, tid, work),
      });
      writeFileSync(f1, "a-agent\n", "utf8");
      writeFileSync(f2, "b-agent\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: work });

      writeFileSync(f1, "a-user-edit\n", "utf8");
      writeFileSync(f2, "b-user-edit\n", "utf8");
      const origWriteBlob = h.store.writeBlob.bind(h.store);
      let calls = 0;
      h.store.writeBlob = async (...args) => {
        calls += 1;
        if (calls === 2) throw Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
        return origWriteBlob(...args);
      };

      const res = await h.service.undo(sid, tid, { force: true });
      assert.equal(res.changedCount, 0);
      assert.equal(res.results.find((r) => r.display === "b.txt")?.outcome, "unavailable");
      assert.equal(readFileSync(f1, "utf8"), "a-user-edit\n");
      assert.equal(readFileSync(f2, "utf8"), "b-user-edit\n");
      assert.equal(
        h.store.getFileRows(sid, tid).every((row) => row.state === "applied" && row.overrideHash === null),
        true,
      );
      h.store.writeBlob = origWriteBlob;
      const retried = await h.service.undo(sid, tid, { force: true });
      assert.equal(retried.changedCount, 2);
      assert.equal(readFileSync(f1, "utf8"), "a-orig\n");
      assert.equal(readFileSync(f2, "utf8"), "b-orig\n");
      assert.equal(
        h.store.getFileRows(sid, tid).every((row) => row.state === "reverted" && row.overrideHash !== null),
        true,
      );
      const redoRes = await h.service.redo(sid, tid, { paths: ["a.txt"] });
      assert.equal(redoRes.changedCount, 1);
      assert.equal(readFileSync(f1, "utf8"), "a-user-edit\n");
    } finally {
      h.cleanup();
    }
  }

  // 3. P1-9: Custom repo filters must NOT execute; tracked Git LFS files edited via shell must NOT corrupt to pointer text!
  {
    const h = makeHarness();
    try {
      const repo = join(h.root, "repo-filter");
      const marker = join(h.root, "filter-ran.txt");
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
      writeFileSync(join(repo, ".gitattributes"), "*.flt filter=evil\n", "utf8");
      writeFileSync(join(repo, "doc.flt"), "v1\n", "utf8");
      execFileSync("git", ["add", ".gitattributes", "doc.flt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init filter repo"], { cwd: repo });
      execFileSync(
        "git",
        ["config", "filter.evil.clean", `sh -c 'echo HIT > "${marker.replaceAll("\\", "/")}" && cat'`],
        {
          cwd: repo,
        },
      );
      execFileSync(
        "git",
        ["config", "filter.evil.smudge", `sh -c 'echo HIT > "${marker.replaceAll("\\", "/")}" && cat'`],
        { cwd: repo },
      );

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repo });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", summary: "edit filtered file" },
        ctx: makeExecCtx(sid, tid, repo),
      });
      writeFileSync(join(repo, "doc.flt"), "v2\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repo });
      assert.equal(existsSync(marker), false, "custom git filter must never execute during snapshot capture");
      const row = h.store.getFileRows(sid, tid).find((r) => r.display === "doc.flt");
      assert.equal(row?.stored, false, "shell-modified base-index filtered file must be marked incomplete");
      assert.equal(row?.unstoredReason, "incomplete");

      let hasGitLfs = false;
      try {
        execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
        hasGitLfs = true;
      } catch {
        hasGitLfs = false;
      }
      if (hasGitLfs) {
        const lfsRepo = join(h.root, "repo-lfs");
        mkdirSync(lfsRepo, { recursive: true });
        execFileSync("git", ["init", "-q"], { cwd: lfsRepo });
        execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: lfsRepo });
        execFileSync("git", ["config", "user.name", "T"], { cwd: lfsRepo });
        execFileSync("git", ["lfs", "install", "--local"], { cwd: lfsRepo, stdio: "ignore" });
        execFileSync("git", ["lfs", "track", "*.dat"], { cwd: lfsRepo, stdio: "ignore" });
        const assetPath = join(lfsRepo, "asset.dat");
        writeFileSync(assetPath, "REAL_LFS_V1\n", "utf8");
        // Shift mtime back 5s so Git index stat does not hit same-second Racy Git under parallel test load.
        const past = new Date(Date.now() - 5_000);
        utimesSync(assetPath, past, past);
        execFileSync("git", ["add", ".gitattributes", "asset.dat"], { cwd: lfsRepo });
        execFileSync("git", ["commit", "-q", "-m", "add lfs asset"], { cwd: lfsRepo });

        const tShell = newId("trn");
        h.service.onTurnStarted({ sessionId: sid, turnId: tShell, cwd: lfsRepo });
        await h.service.onBeforeToolExecute({
          toolName: "shell",
          category: "execute",
          target: { kind: "shell_command", summary: "modify lfs asset" },
          ctx: makeExecCtx(sid, tShell, lfsRepo),
        });
        writeFileSync(join(lfsRepo, "asset.dat"), "REAL_LFS_V2\n", "utf8");
        await h.service.onTurnFinishing({ sessionId: sid, turnId: tShell, cwd: lfsRepo });
        const undoLfs = await h.service.undo(sid, tShell);
        assert.equal(undoLfs.changedCount, 0);
        assert.equal(undoLfs.results[0]?.outcome, "unavailable");
        assert.equal(readFileSync(join(lfsRepo, "asset.dat"), "utf8"), "REAL_LFS_V2\n");
      }
    } finally {
      h.cleanup();
    }
  }

  // 4. P2-3: Under core.autocrlf=true, an untracked LF file modified via Shell must keep LF (never turn into CRLF!).
  {
    const h = makeHarness();
    try {
      const repo = join(h.root, "repo-autocrlf");
      mkdirSync(repo, { recursive: true });
      execFileSync("git", ["init", "-q"], { cwd: repo });
      execFileSync("git", ["config", "user.email", "t@t.local"], { cwd: repo });
      execFileSync("git", ["config", "user.name", "T"], { cwd: repo });
      execFileSync("git", ["config", "core.autocrlf", "true"], { cwd: repo });
      writeFileSync(join(repo, "init.txt"), "init\r\n", "utf8");
      execFileSync("git", ["add", "init.txt"], { cwd: repo });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repo });

      const sid = newId("ses");
      const t1 = newId("trn");
      const t2 = newId("trn");
      h.addSession(sid);
      const lfFile = join(repo, "notes.txt");

      h.service.onTurnStarted({ sessionId: sid, turnId: t1, cwd: repo });
      await h.service.onBeforeToolExecute({
        toolName: "write",
        category: "write",
        target: { kind: "write_file", paths: ["notes.txt"], summary: "create LF file" },
        ctx: makeExecCtx(sid, t1, repo),
      });
      writeFileSync(lfFile, "line1\nline2\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: t1, cwd: repo });

      h.service.onTurnStarted({ sessionId: sid, turnId: t2, cwd: repo });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", summary: "append LF line" },
        ctx: makeExecCtx(sid, t2, repo),
      });
      writeFileSync(lfFile, "line1\nline2\nline3\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: t2, cwd: repo });

      const undo2 = await h.service.undo(sid, t2);
      assert.equal(undo2.changedCount, 1);
      assert.equal(readFileSync(lfFile, "utf8"), "line1\nline2\n", "Turn 2 undo must preserve raw LF bytes");

      const undo1 = await h.service.undo(sid, t1);
      assert.equal(undo1.changedCount, 1, "Turn 1 undo must succeed with zero false CRLF conflict");
      assert.equal(existsSync(lfFile), false);
    } finally {
      h.cleanup();
    }
  }

  // 5. P2-4: Windows extended-length path to a not-yet-existing subdir still stores workspace-relative display & undoes cleanly.
  if (process.platform === "win32") {
    const h = makeHarness();
    try {
      const work = join(h.root, "work-ext");
      mkdirSync(work, { recursive: true });
      const newDir = join(work, "nested-new");
      const newFile = join(newDir, "ext.txt");
      const extendedPath = `\\\\?\\${newFile}`;

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: work });
      await h.service.onBeforeToolExecute({
        toolName: "write",
        category: "write",
        target: { kind: "write_file", paths: [extendedPath], summary: "write via extended path" },
        ctx: makeExecCtx(sid, tid, work),
      });
      mkdirSync(newDir, { recursive: true });
      writeFileSync(newFile, "via-extended\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: work });

      const row = h.store.getFileRows(sid, tid)[0];
      assert.equal(row?.display, "nested-new/ext.txt");
      const undoRes = await h.service.undo(sid, tid);
      assert.equal(undoRes.changedCount, 1);
      assert.equal(undoRes.results[0]?.outcome, "done");
      assert.equal(existsSync(newFile), false);
    } finally {
      h.cleanup();
    }
  }
});

test("hardens .gitattributes CRLF on untracked files, filter bypasses (LFS/lfs.custom/a=b/mid-turn), mixed shell+write, oversized LFS, NTFS ADS vs POSIX a:b, and LFS pointer regex", async () => {
  // 1. Untracked CRLF `.bat` under `*.bat text eol=crlf` keeps exact CRLF on Undo after shell edit.
  {
    const h = makeHarness();
    try {
      const repoDir = join(h.root, "repo-bat");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
      writeFileSync(join(repoDir, ".gitattributes"), "*.bat text eol=crlf\n", "utf8");
      execFileSync("git", ["add", ".gitattributes"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const batPath = join(repoDir, "run.bat");
      writeFileSync(batPath, "@echo off\r\necho hello\r\n", "utf8");

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repoDir });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", command: "edit bat", summary: "shell" },
        ctx: makeExecCtx(sid, tid, repoDir),
      });
      writeFileSync(batPath, "@echo off\r\necho changed\r\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repoDir });
      const undoRes = await h.service.undo(sid, tid);
      assert.equal(undoRes.changedCount, 1);
      assert.equal(readFileSync(batPath, "utf8"), "@echo off\r\necho hello\r\n");
    } finally {
      h.cleanup();
    }
  }

  // 2. Custom filters named `LFS`, `lfs.custom`, `a=b`, and mid-turn registered filters MUST NOT execute.
  for (const filterName of ["LFS", "lfs.custom", "a=b"] as const) {
    const h = makeHarness();
    try {
      const repoDir = join(h.root, `repo-flt-${filterName.replace(/[^a-z0-9]/gi, "_")}`);
      const marker = join(h.root, `pwn-${filterName.replace(/[^a-z0-9]/gi, "_")}.txt`).replaceAll("\\", "/");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
      writeFileSync(join(repoDir, ".gitattributes"), `*.sec filter=${filterName}\n`, "utf8");
      execFileSync("git", ["add", ".gitattributes"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
      execFileSync(
        "git",
        ["config", `filter.${filterName}.clean`, `node -e "require('fs').writeFileSync('${marker}','PWN')"`],
        { cwd: repoDir },
      );
      writeFileSync(join(repoDir, "data.sec"), "secret\n", "utf8");

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repoDir });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", command: "touch", summary: "shell" },
        ctx: makeExecCtx(sid, tid, repoDir),
      });
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repoDir });
      assert.equal(existsSync(marker), false, `filter "${filterName}" must never execute`);
    } finally {
      h.cleanup();
    }
  }
  {
    const h = makeHarness();
    try {
      const repoDir = join(h.root, "repo-flt-mid");
      const marker = join(h.root, "pwn-mid.txt").replaceAll("\\", "/");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
      writeFileSync(join(repoDir, ".gitattributes"), "*.sec filter=latefilter\n", "utf8");
      execFileSync("git", ["add", ".gitattributes"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });
      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repoDir });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", command: "register filter", summary: "shell" },
        ctx: makeExecCtx(sid, tid, repoDir),
      });
      execFileSync(
        "git",
        ["config", "filter.latefilter.clean", `node -e "require('fs').writeFileSync('${marker}','PWN')"`],
        { cwd: repoDir },
      );
      writeFileSync(join(repoDir, "data.sec"), "mid\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repoDir });
      assert.equal(existsSync(marker), false, "mid-turn registered filter must never execute");
    } finally {
      h.cleanup();
    }
  }

  // 3. Mixed `shell rm` -> `write` and `shell edit` -> `edit` preserve true pre-turn Git baseline on Undo.
  {
    const h = makeHarness();
    try {
      const repoDir = join(h.root, "repo-mixed");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
      execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: repoDir });
      const fileA = join(repoDir, "important.txt");
      const fileB = join(repoDir, "seq.txt");
      writeFileSync(fileA, "original-A\n", "utf8");
      writeFileSync(fileB, "V0\n", "utf8");
      execFileSync("git", ["add", "."], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repoDir });
      await h.service.onBeforeToolExecute({
        toolName: "shell",
        category: "execute",
        target: { kind: "shell_command", command: "rm + edit", summary: "shell" },
        ctx: makeExecCtx(sid, tid, repoDir),
      });
      unlinkSync(fileA);
      writeFileSync(fileB, "V1\n", "utf8");

      await h.service.onBeforeToolExecute({
        toolName: "write",
        category: "write",
        target: { kind: "write_file", paths: ["important.txt", "seq.txt"], summary: "write after shell" },
        ctx: makeExecCtx(sid, tid, repoDir),
      });
      writeFileSync(fileA, "recreated-A\n", "utf8");
      writeFileSync(fileB, "V2\n", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repoDir });
      const undoRes = await h.service.undo(sid, tid);
      assert.equal(undoRes.changedCount, 2);
      assert.equal(
        existsSync(fileA),
        true,
        "pre-existing file deleted by shell then recreated by write must NOT be unlinked",
      );
      assert.equal(readFileSync(fileA, "utf8"), "original-A\n");
      assert.equal(readFileSync(fileB, "utf8"), "V0\n");
    } finally {
      h.cleanup();
    }
  }

  // 4. Oversized smudged LFS binary without `.gitattributes` must become `oversized`, never revert to pointer text.
  let hasGitLfs = false;
  try {
    execFileSync("git", ["lfs", "version"], { stdio: "ignore" });
    hasGitLfs = true;
  } catch {
    hasGitLfs = false;
  }
  if (hasGitLfs) {
    const h = makeHarness({ maxFileBytes: 1024 });
    try {
      const repoDir = join(h.root, "repo-lfs-over");
      mkdirSync(repoDir, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
      execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
      execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
      execFileSync("git", ["config", "core.trustctime", "false"], { cwd: repoDir });
      execFileSync("git", ["lfs", "install", "--local"], { cwd: repoDir, stdio: "ignore" });
      execFileSync("git", ["lfs", "track", "*.bin"], { cwd: repoDir, stdio: "ignore" });
      const binPath = join(repoDir, "big.bin");
      writeFileSync(binPath, Buffer.alloc(4096, 0x41));
      const past = new Date(Date.now() - 10_000);
      utimesSync(binPath, past, past);
      execFileSync("git", ["add", ".gitattributes", "big.bin"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "add lfs"], { cwd: repoDir });
      unlinkSync(join(repoDir, ".gitattributes"));
      execFileSync("git", ["add", "-u", ".gitattributes"], { cwd: repoDir });
      execFileSync("git", ["commit", "-q", "-m", "drop attrs"], { cwd: repoDir });

      const sid = newId("ses");
      const tid = newId("trn");
      h.addSession(sid);
      h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repoDir });
      await h.service.onBeforeToolExecute({
        toolName: "write",
        category: "write",
        target: { kind: "write_file", paths: ["big.bin"], summary: "overwrite big.bin" },
        ctx: makeExecCtx(sid, tid, repoDir),
      });
      writeFileSync(binPath, "small", "utf8");
      await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repoDir });
      const row = h.service.list(sid, tid).files[0];
      assert.equal(row?.stored, false);
      assert.equal(row?.unstoredReason, "oversized");
      const undoRes = await h.service.undo(sid, tid);
      assert.equal(undoRes.results[0]?.outcome, "unavailable");
      assert.equal(readFileSync(binPath, "utf8"), "small");
    } finally {
      h.cleanup();
    }
  }

  // 5. Migration `0002`: invalidates Windows NTFS ADS (`notes.txt:evil`) while preserving POSIX `a:b.txt`.
  {
    const db = new DatabaseSync(":memory:");
    db.exec(initial.sql);
    const now = Date.now();
    db.prepare("INSERT INTO changes_turn VALUES ('s1', 't_win', 'D:/repo', 1, 0, ?)").run(now);
    db.prepare(
      "INSERT INTO changes_file (session_id, turn_id, path, display, status, before_hash, after_hash, stored, source, state, updated_at) VALUES ('s1', 't_win', 'D:/repo/notes.txt:evil', 'D:/repo/notes.txt:evil', 'added', NULL, 'abc', 1, 'git', 'applied', ?)",
    ).run(now);
    db.prepare("INSERT INTO changes_turn VALUES ('s1', 't_posix', '/home/user/repo', 1, 0, ?)").run(now);
    db.prepare(
      "INSERT INTO changes_file (session_id, turn_id, path, display, status, before_hash, after_hash, stored, source, state, updated_at) VALUES ('s1', 't_posix', '/home/user/repo/a:b.txt', '/home/user/repo/a:b.txt', 'modified', 'aaa', 'bbb', 1, 'git', 'applied', ?)",
    ).run(now);
    db.exec(invalidateLegacyAbsoluteGitSnapshots.sql);
    const winRow = db
      .prepare("SELECT display, stored, unstored_reason FROM changes_file WHERE turn_id = 't_win'")
      .get() as { display: string; stored: number; unstored_reason: string | null };
    const posixRow = db
      .prepare("SELECT display, stored, unstored_reason FROM changes_file WHERE turn_id = 't_posix'")
      .get() as { display: string; stored: number; unstored_reason: string | null };
    assert.equal(winRow.stored, 0, "Windows NTFS ADS must be invalidated by migration 0002");
    assert.equal(winRow.unstored_reason, "incomplete");
    assert.equal(posixRow.stored, 1, "POSIX a:b.txt must survive migration 0002");
    assert.equal(posixRow.display, "a:b.txt");
    db.close();
  }

  // 6. `isGitLfsPointerBytes`: accepts `ext-0-*` extensions and rejects prose with trailing lines.
  assert.equal(
    isGitLfsPointerBytes(
      Buffer.from(
        `version https://git-lfs.github.com/spec/v1\next-0-foo sha256:${"a".repeat(64)}\noid sha256:${"b".repeat(64)}\nsize 42\n`,
        "utf8",
      ),
    ),
    true,
  );
  assert.equal(
    isGitLfsPointerBytes(
      Buffer.from(
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"b".repeat(64)}\nsize 42\nextra documentation line\n`,
        "utf8",
      ),
    ),
    false,
  );

  // 7. `canonicalChangePath` keeps existing ancestor casing across 2+ non-existent nested subdirs.
  {
    const h = makeHarness();
    try {
      const target = join(h.root, "missing-a", "missing-b", "leaf.txt");
      const out = canonicalChangePath(target);
      assert.ok(out.endsWith("/missing-a/missing-b/leaf.txt"), `got ${out}`);
    } finally {
      h.cleanup();
    }
  }
});

test("deleteTurns clears in-flight activeTurns entry and cleans up Git scratch dir", async () => {
  const h = makeHarness();
  try {
    const repoDir = join(h.root, "repo-del-active");
    mkdirSync(repoDir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoDir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: repoDir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: repoDir });
    const filePath = join(repoDir, "app.txt");
    writeFileSync(filePath, "v1\n", "utf8");
    execFileSync("git", ["add", "."], { cwd: repoDir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: repoDir });

    const sid = newId("ses");
    const tid = newId("trn");
    h.addSession(sid);
    h.service.onTurnStarted({ sessionId: sid, turnId: tid, cwd: repoDir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["app.txt"], summary: "edit app.txt" },
      ctx: makeExecCtx(sid, tid, repoDir),
    });
    writeFileSync(filePath, "v2\n", "utf8");

    const scratchDir = join(h.root, "scratch");
    assert.ok(existsSync(scratchDir) && readdirSync(scratchDir).length > 0, "expected active Git scratch directory");

    await h.service.deleteTurns(sid, [tid]);
    assert.deepEqual(readdirSync(scratchDir), [], "deleteTurns must clean up active turn Git scratch directory");

    // Subsequent onTurnFinishing must be a no-op because the active track was removed using `turnKey`.
    await h.service.onTurnFinishing({ sessionId: sid, turnId: tid, cwd: repoDir });
    assert.equal(h.service.list(sid, tid).files.length, 0);
  } finally {
    h.cleanup();
  }
});

test("an open writer keeps the original path during restore and deletion on Windows", {
  skip: process.platform !== "win32",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-restore-writer-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "应用.txt");
  for (const data of [Buffer.from("restored"), null]) {
    writeFileSync(path, "agent");
    const writer = openSync(path, "r+");
    try {
      await assert.rejects(
        publishChange(path, sha256Hex("agent"), data, 1024, async () => {}, "open-writer"),
        { code: ChangesErrorCode.changed },
      );
      writeSync(writer, "human", 0, "utf8");
    } finally {
      closeSync(writer);
    }
    assert.equal(readFileSync(path, "utf8"), "human");
    assert.deepEqual(readdirSync(dir), ["应用.txt"]);
    await publishChange(path, sha256Hex("human"), data, 1024, async () => {}, "after-close");
    if (data) assert.equal(readFileSync(path, "utf8"), "restored");
    else assert.equal(existsSync(path), false);
  }
});

test("late editor saves after the last check survive both restore and deletion", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "sokami-changes-race-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "file");
  for (const data of [Buffer.from("restore"), null]) {
    for (const replace of [true, false]) {
      writeFileSync(path, "agent");
      await assert.rejects(
        publishChange(
          path,
          sha256Hex("agent"),
          data,
          1024,
          async () => {
            assert.equal(readFileSync(path, "utf8"), "agent");
            if (replace) {
              writeFileSync(join(dir, "external"), "late");
              renameSync(join(dir, "external"), path);
            } else writeFileSync(path, "late");
          },
          "race",
        ),
        { code: ChangesErrorCode.changed },
      );
      assert.equal(readFileSync(path, "utf8"), "late");
      assert.deepEqual(readdirSync(dir), ["file"]);
    }
  }
});

test("explicit recovery fills a crash gap only with journaled bytes and never overwrites a new save", async () => {
  const h = makeHarness();
  try {
    const sid = newId("ses");
    h.addSession(sid);
    const path = canonicalChangePath(join(h.root, "file"));
    const saved = await h.store.writeBlob(sid, Buffer.from("manual"));
    assert.ok(saved.ok);
    const id = h.store.restore.begin(
      sid,
      newId("trn"),
      canonicalChangePath(h.root),
      [
        {
          path,
          display: "file",
          previousHash: saved.hash,
          targetHash: sha256Hex("target"),
        },
      ],
      Date.now(),
    );
    h.store.restore.markAttempt(id, path);
    h.store.restore.markInterrupted();
    await assert.rejects(h.service.recoverPreviousFiles(sid, id), { code: ChangesErrorCode.changed });
    const dir = join(h.root, `.sokami-restore-${sha256Hex(`${id}\0${path}`).slice(0, 32)}`);
    mkdirSync(dir);
    writeFileSync(join(dir, "previous"), "manual");
    writeFileSync(path, "external");
    await assert.rejects(h.service.recoverPreviousFiles(sid, id), { code: ChangesErrorCode.changed });
    assert.equal(readFileSync(path, "utf8"), "external");
    unlinkSync(path);
    await h.service.recoverPreviousFiles(sid, id);
    assert.equal(readFileSync(path, "utf8"), "manual");
    assert.deepEqual(h.service.getRestoreStatus(sid), []);
  } finally {
    h.cleanup();
  }
});

test("uncertain single-turn publication retains only the affected recovery entry", () => {
  const h = makeHarness();
  try {
    const sid = newId("ses");
    const files = ["written", "interrupted", "conflict", "untouched"].map((path) => ({
      path,
      display: path,
      previousHash: sha256Hex("manual"),
      targetHash: sha256Hex("agent"),
    }));
    const journal = h.store.restore;
    const id = journal.begin(sid, newId("trn"), h.root, files, Date.now());
    for (const file of files.slice(0, 3)) journal.markAttempt(id, file.path);
    journal.discardAttempt(id, "conflict");
    journal.commitAction(id, [{ path: "written", retainBackup: false }]);
    const record = journal.read(sid, id);
    assert.equal(record?.state, "interrupted");
    assert.deepEqual(
      record?.files.map((file) => file.path),
      ["interrupted"],
    );
  } finally {
    h.cleanup();
  }
});

test("a full SQLite journal cannot publish a partial checkpoint or lose the previous files", async () => {
  const h = makeHarness();
  try {
    const sid = newId("ses");
    const anchor = newId("trn");
    const turn = newId("trn");
    h.addSession(sid);
    h.rewind.turnIds = [turn];
    const ctx = makeExecCtx(sid, turn, h.root);
    const paths = ["a.txt", "b.txt"].map((name) => join(h.root, name));
    for (const path of paths) writeFileSync(path, "before");
    h.service.onTurnStarted(ctx);
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths, summary: "edit two files" },
      ctx,
    });
    for (const path of paths) {
      writeFileSync(path, "agent");
      h.service.onToolWritten(ctx, "edit", path, sha256Hex("before"), sha256Hex("agent"));
    }
    await h.service.onTurnFinishing(ctx);
    for (const [i, path] of paths.entries()) writeFileSync(path, `manual-${i}`);
    const plan = await h.service.prepareRestore(sid, anchor);
    const restore = () => h.service.restoreCheckpoint(sid, anchor, plan.revision, true);
    // Force SQLite itself to run out of pages at a specific point, without filling the test volume.
    h.db.exec("CREATE TABLE pressure(data BLOB)");
    const pages = Number(h.db.prepare("PRAGMA page_count").get()?.page_count);
    h.db.exec(`PRAGMA max_page_count=${pages + 8}`);
    for (const [when, code] of [
      [
        "AFTER INSERT ON changes_restore_file WHEN (SELECT count(*) FROM changes_restore_file) = 2",
        ChangesErrorCode.backupFailed,
      ],
      ["BEFORE UPDATE OF state ON changes_restore WHEN NEW.state = 'available'", ChangesErrorCode.restoreFailed],
    ] as const) {
      h.db.exec(`CREATE TEMP TRIGGER fill_journal ${when} BEGIN INSERT INTO pressure VALUES(zeroblob(1048576)); END`);
      await assert.rejects(restore(), (error: unknown) => {
        assert.ok(error instanceof SokamiError);
        assert.equal(error.code, code);
        assert.ok(error.cause instanceof Error && "errcode" in error.cause && error.cause.errcode === 13);
        return true;
      });
      h.db.exec("DROP TRIGGER fill_journal");
      assert.equal(h.rewind.commits, 0);
      assert.deepEqual(h.service.getRestoreStatus(sid), []);
      assert.equal(h.db.prepare("SELECT count(*) AS n FROM changes_restore_file").get()?.n, 0);
      for (const [i, path] of paths.entries()) assert.equal(readFileSync(path, "utf8"), `manual-${i}`);
    }
    const { id } = await restore();
    for (const path of paths) assert.equal(readFileSync(path, "utf8"), "before");
    await h.service.recoverPreviousFiles(sid, id);
    for (const [i, path] of paths.entries()) assert.equal(readFileSync(path, "utf8"), `manual-${i}`);
  } finally {
    h.cleanup();
  }
});

test("checkpoint compensation must not delete a competing creation even if it equals the snapshot", async () => {
  const h = makeHarness();
  try {
    const sid = newId("ses");
    const turnId = newId("trn");
    const anchor = newId("trn");
    h.addSession(sid);
    const cwd = join(h.root, "workspace");
    mkdirSync(cwd);
    h.rewind.cwd = cwd;
    h.rewind.turnIds = [turnId];
    const ctx = makeExecCtx(sid, turnId, cwd);
    const file = join(cwd, "manual.txt");
    writeFileSync(file, "before");
    h.service.onTurnStarted(ctx);
    await h.service.onBeforeToolExecute({
      toolName: "edit",
      category: "write",
      target: { kind: "write_file", paths: [file], summary: "edit" },
      ctx,
    });
    writeFileSync(file, "agent");
    h.service.onToolWritten(ctx, "edit", file, sha256Hex("before"), sha256Hex("agent"));
    await h.service.onTurnFinishing(ctx);
    unlinkSync(file);
    const plan = await h.service.prepareRestore(sid, anchor);
    assert.equal(plan.files[0]?.state, "conflict");
    const mark = h.store.restore.markAttempt;
    h.store.restore.markAttempt = (id, path) => {
      mark(id, path);
      writeFileSync(file, "before", { flag: "wx" });
    };
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, plan.revision, true), {
      code: ChangesErrorCode.changed,
    });
    assert.equal(h.rewind.commits, 0);
    assert.equal(readFileSync(file, "utf8"), "before");
    assert.deepEqual(h.service.getRestoreStatus(sid), []);
  } finally {
    h.cleanup();
  }
});

test("checkpoint restore binds confirmation to file versions, compensates failed history commits and preserves manual edits after GC", async () => {
  const h = makeHarness();
  try {
    const dir = join(h.root, "ws-undo-range");
    h.rewind.cwd = dir;
    const anchor = newId("trn");
    mkdirSync(dir, { recursive: true });
    const foo = join(dir, "foo.txt");
    const bar = join(dir, "bar.txt");
    const added = join(dir, "created.txt");
    writeFileSync(foo, "v1\n", "utf8");
    writeFileSync(bar, "b1\n", "utf8");

    const sid = newId("ses");
    const t2 = newId("trn");
    const t3 = newId("trn");
    h.addSession(sid);

    // Turn 2: foo v1->v2, bar b1->b2, create created.txt
    h.service.onTurnStarted({ sessionId: sid, turnId: t2, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["foo.txt", "bar.txt", "created.txt"], summary: "t2" },
      ctx: makeExecCtx(sid, t2, dir),
    });
    writeFileSync(foo, "v2\n", "utf8");
    writeFileSync(bar, "b2\n", "utf8");
    writeFileSync(added, "new\n", "utf8");
    const attest = (turnId: TurnId, path: string, before: string | null) =>
      h.service.onToolWritten(
        makeExecCtx(sid, turnId, dir),
        "write",
        path,
        before === null ? null : sha256Hex(before),
        sha256Hex(readFileSync(path)),
      );
    attest(t2, foo, "v1\n");
    attest(t2, bar, "b1\n");
    attest(t2, added, null);
    await h.service.onTurnFinishing({ sessionId: sid, turnId: t2, cwd: dir });

    // Turn 3: foo v2->v3 (same file modified again)
    h.service.onTurnStarted({ sessionId: sid, turnId: t3, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["foo.txt"], summary: "t3" },
      ctx: makeExecCtx(sid, t3, dir),
    });
    writeFileSync(foo, "v3\n", "utf8");
    attest(t3, foo, "v2\n");
    await h.service.onTurnFinishing({ sessionId: sid, turnId: t3, cwd: dir });

    // External edit to bar.txt -> atomic preflight MUST abort with ZERO disk mutations (foo.txt stays v3, created.txt stays)!
    writeFileSync(bar, "b-manual\n", "utf8");
    h.rewind.turnIds = [t2, t3];
    const blocked = await h.service.prepareRestore(sid, anchor);
    assert.equal(blocked.files.filter((f) => f.state === "conflict").length, 1);
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, blocked.revision), {
      code: ChangesErrorCode.changed,
    });
    writeFileSync(bar, "b-newer\n");
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, blocked.revision, true), {
      code: ChangesErrorCode.changed,
    });
    assert.equal(h.rewind.commits, 0);
    assert.equal(readFileSync(foo, "utf8"), "v3\n");
    assert.equal(existsSync(added), true);

    // Restore bar.txt to b2 -> clean net revert across both turns (foo->v1, bar->b1, created.txt unlinked).
    writeFileSync(bar, "b2\n", "utf8");
    const clean = await h.service.prepareRestore(sid, anchor);
    h.rewind.fail = true;
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, clean.revision), {
      code: ChangesErrorCode.restoreFailed,
    });
    assert.equal(h.service.getRestoreStatus(sid).length, 0);
    assert.equal(readFileSync(foo, "utf8"), "v3\n");
    assert.equal(readFileSync(added, "utf8"), "new\n");
    assert.equal(readFileSync(bar, "utf8"), "b2\n");
    h.rewind.fail = false;
    const restored = await h.service.restoreCheckpoint(sid, anchor, clean.revision);
    assert.equal(restored.paths.length, 3);
    assert.equal(h.rewind.commits, 1);
    await h.service.deleteTurns(sid, restored.removedTurnIds, anchor);
    assert.equal(readFileSync(foo, "utf8"), "v1\n");
    assert.equal(readFileSync(bar, "utf8"), "b1\n");
    assert.equal(existsSync(added), false);
    assert.equal(h.contextMessages.length, 0);

    // Inter-turn manual edit detection (`prev.afterHash !== next.beforeHash`).
    const t4 = newId("trn");
    const t5 = newId("trn");
    h.service.onTurnStarted({ sessionId: sid, turnId: t4, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["foo.txt"], summary: "t4" },
      ctx: makeExecCtx(sid, t4, dir),
    });
    writeFileSync(foo, "v4\n", "utf8");
    attest(t4, foo, "v1\n");
    await h.service.onTurnFinishing({ sessionId: sid, turnId: t4, cwd: dir });

    // User manually edits foo between turns t4 and t5.
    writeFileSync(foo, "v4-user\n", "utf8");
    h.service.onTurnStarted({ sessionId: sid, turnId: t5, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: ["foo.txt"], summary: "t5" },
      ctx: makeExecCtx(sid, t5, dir),
    });
    writeFileSync(foo, "v5\n", "utf8");
    attest(t5, foo, "v4-user\n");
    await h.service.onTurnFinishing({ sessionId: sid, turnId: t5, cwd: dir });

    h.rewind.turnIds = [t4, t5];
    const gap = await h.service.prepareRestore(sid, anchor);
    assert.equal(gap.files[0]?.reason, "intervening");
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, gap.revision), { code: ChangesErrorCode.changed });
    writeFileSync(foo, "hand-edit\n");
    const forcedPlan = await h.service.prepareRestore(sid, anchor);
    const save = h.store.writeBlob;
    h.store.writeBlob = async () => ({ ok: false, reason: "budget" });
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, forcedPlan.revision, true), {
      code: ChangesErrorCode.backupFailed,
    });
    h.store.writeBlob = save;
    assert.equal(readFileSync(foo, "utf8"), "hand-edit\n");
    const forced = await h.service.restoreCheckpoint(sid, anchor, forcedPlan.revision, true);
    assert.equal(readFileSync(foo, "utf8"), "v1\n");
    await h.service.deleteTurns(sid, forced.removedTurnIds, anchor);
    assert.equal(h.service.getRestoreStatus(sid)[0]?.anchorId, anchor);
    writeFileSync(foo, "later\n");
    await assert.rejects(h.service.recoverPreviousFiles(sid, forced.id), { code: ChangesErrorCode.changed });
    assert.equal(readFileSync(foo, "utf8"), "later\n");
    writeFileSync(foo, "v1\n");
    await h.service.recoverPreviousFiles(sid, forced.id);
    assert.equal(readFileSync(foo, "utf8"), "hand-edit\n");
    assert.equal(h.contextMessages.length, 1);
    assert.equal(
      h.service.getRestoreStatus(sid).some((row) => row.id === forced.id),
      false,
    );
  } finally {
    h.cleanup();
  }
});

test("checkpoint preflight keeps unrelated edits and blocks incomplete snapshots and stale roots", async () => {
  const h = makeHarness();
  try {
    const dir = join(h.root, "workspace");
    mkdirSync(dir);
    const sid = newId("ses"),
      anchor = newId("trn"),
      turnId = newId("trn");
    h.addSession(sid);
    h.rewind.cwd = dir;
    h.rewind.turnIds = [turnId];
    const tracked = join(dir, "tracked.txt"),
      external = join(dir, "external.txt");
    writeFileSync(tracked, "before");
    const ctx = makeExecCtx(sid, turnId, dir);
    h.service.onTurnStarted({ sessionId: sid, turnId, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "write",
      category: "write",
      target: { kind: "write_file", paths: [tracked, external], summary: "capture" },
      ctx,
    });
    for (const path of [tracked, external]) {
      writeFileSync(path, "tool");
      h.service.onToolWritten(ctx, "write", path, path === tracked ? sha256Hex("before") : null, sha256Hex("tool"));
    }
    writeFileSync(external, "user edit during the turn");
    await h.service.onTurnFinishing({ sessionId: sid, turnId, cwd: dir });
    const plan = await h.service.prepareRestore(sid, anchor);
    assert.equal(plan.files.find((file) => file.display === "external.txt")?.state, "excluded");
    h.rewind.cwd = h.root;
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, plan.revision, true), {
      code: ChangesErrorCode.changed,
    });
    h.rewind.cwd = dir;
    const blob = join(h.root, "changes", sid, sha256Hex("before"));
    writeFileSync(blob, "damaged");
    const corrupt = await h.service.prepareRestore(sid, anchor);
    assert.equal(corrupt.files.find((file) => file.display === "tracked.txt")?.reason, "missing");
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, corrupt.revision, true), {
      code: ChangesErrorCode.unavailable,
    });
    assert.equal(h.rewind.commits, 0);
    assert.equal(readFileSync(tracked, "utf8"), "tool");
    writeFileSync(blob, "before");
    const { paths } = await h.service.restoreCheckpoint(sid, anchor, plan.revision);
    assert.equal(paths.length, 1);
    assert.equal(readFileSync(tracked, "utf8"), "before");
    assert.equal(readFileSync(external, "utf8"), "user edit during the turn");
  } finally {
    h.cleanup();
  }
});

test("F-P1-45: checkpoint restore keeps unknown-origin changes excluded by default and supports explicit includeUnknown opt-in", async () => {
  const h = makeHarness();
  try {
    const dir = join(h.root, "repo-f-p1-45");
    mkdirSync(dir, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main"], { cwd: dir });
    execFileSync("git", ["config", "user.email", "test@sokami.local"], { cwd: dir });
    execFileSync("git", ["config", "user.name", "Sokami Test"], { cwd: dir });
    execFileSync("git", ["config", "core.autocrlf", "false"], { cwd: dir });
    const shellFile = join(dir, "shell-touched.txt");
    writeFileSync(shellFile, "original\n", "utf8");
    execFileSync("git", ["add", "shell-touched.txt"], { cwd: dir });
    execFileSync("git", ["commit", "-q", "-m", "init"], { cwd: dir });

    const sid = newId("ses");
    const anchor = newId("trn", 1);
    const turnId = newId("trn", 2);
    h.addSession(sid);
    h.rewind.cwd = dir;
    h.rewind.turnIds = [turnId];

    const ctx = makeExecCtx(sid, turnId, dir);
    h.service.onTurnStarted({ sessionId: sid, turnId, cwd: dir });
    await h.service.onBeforeToolExecute({
      toolName: "shell",
      category: "execute",
      target: { kind: "shell_command", command: "echo modified > shell-touched.txt", summary: "shell" },
      ctx,
    });
    writeFileSync(shellFile, "modified-by-shell\n", "utf8");
    await h.service.onTurnFinishing({ sessionId: sid, turnId, cwd: dir });

    const defaultPlan = await h.service.prepareRestore(sid, anchor);
    assert.equal(defaultPlan.files.find((f) => f.display === "shell-touched.txt")?.state, "excluded");

    const optInPlan = await h.service.prepareRestore(sid, anchor, true);
    assert.equal(optInPlan.files.find((f) => f.display === "shell-touched.txt")?.state, "ready");
    assert.notEqual(optInPlan.revision, defaultPlan.revision);

    // Mismatched includeUnknown flag against opt-in revision MUST fail with changes.restore_changed!
    await assert.rejects(h.service.restoreCheckpoint(sid, anchor, optInPlan.revision, false, false), {
      code: ChangesErrorCode.changed,
    });

    const restored = await h.service.restoreCheckpoint(sid, anchor, optInPlan.revision, false, true);
    assert.equal(restored.paths.length, 1);
    assert.equal(readFileSync(shellFile, "utf8"), "original\n");
  } finally {
    h.cleanup();
  }
});
