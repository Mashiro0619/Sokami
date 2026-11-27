// Tests for `@sokami/host-changes`: hardened Git splitIndex zero-pollution, dual-track capture, BOM/CRLF undo/redo,
// conflict detection + forced-undo pre-override backup + reversible redo, oversized files, and session cleanup.

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { newId, type SessionId, type StepId, type TurnId } from "@sokami/contracts";
import { sha256Hex } from "@sokami/text-io";
import { initial } from "./migrations/0001-initial.ts";
import { ChangesErrorCode } from "./protocol.ts";
import { ChangesService, canonicalChangePath } from "./service.ts";
import { createChangesStore } from "./store.ts";

function makeHarness(opts?: { maxFileBytes?: number }) {
  const root = mkdtempSync(join(tmpdir(), "sokami-changes-test-"));
  const db = new DatabaseSync(":memory:");
  db.exec(initial.sql);

  const storage = {
    prepare: (sql: string) => db.prepare(sql),
    transaction<T>(fn: () => T): T {
      db.exec("BEGIN");
      try {
        const res = fn();
        db.exec("COMMIT");
        return res;
      } catch (err) {
        db.exec("ROLLBACK");
        throw err;
      }
    },
  };

  const notifications: { method: string; payload: unknown }[] = [];
  const contextMessages: { sessionId: SessionId; source: string; text: string }[] = [];
  let runningSession: SessionId | null = null;
  const knownSessions = new Set<SessionId>();

  const store = createChangesStore({
    storage,
    changesRootDir: join(root, "changes"),
    ...(opts?.maxFileBytes === undefined ? {} : { maxFileBytes: opts.maxFileBytes }),
  });

  const ctx = new Context();
  const service = new ChangesService(ctx, {
    store,
    sessions: {
      getSummary: (id) => (knownSessions.has(id) ? ({ id } as never) : undefined),
      isRunning: (id) => runningSession === id,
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
      rmSync(root, { recursive: true, force: true });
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
