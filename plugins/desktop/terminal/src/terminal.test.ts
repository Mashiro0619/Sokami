// Unit tests for `@sokami/desktop-terminal` view store and zero-re-render PTY data bus.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type ProjectId, type SessionId, type TerminalId } from "@sokami/contracts";
import type { TerminalInfo } from "@sokami/host-terminals/protocol";
import type { BackgroundJobInfo } from "@sokami/host-tool-shell/protocol";
import {
  createTerminalDataBus,
  createTerminalStore,
  filterBarBackgroundJobs,
  isJobInProject,
  terminalScopeKey,
} from "./store.ts";
import { createTerminalStream, createTerminalWriter, terminalSize } from "./stream.ts";

function makeTerm(id: TerminalId, projectId: ProjectId | null): TerminalInfo {
  return {
    id,
    projectId,
    title: "PowerShell #1",
    shell: "powershell",
    shellLabel: "Windows PowerShell",
    cwd: "D:/repo",
    cols: 100,
    rows: 24,
    pid: 1234,
    status: "running",
    exitCode: null,
    createdAt: 1,
    exitedAt: null,
  };
}

test("terminal list failure retains tabs and blocks automatic creation until retry succeeds", () => {
  const store = createTerminalStore();
  const terminal = makeTerm(newId("trm"), null);
  store.actions.setTerminals([terminal]);
  store.actions.loadingTerminals();
  store.actions.failTerminals("missing reply");
  assert.equal(store.getSnapshot().terminalsReady, false);
  assert.equal(store.getSnapshot().listError, "missing reply");
  assert.deepEqual(store.getSnapshot().terminals, [terminal]);
  store.actions.loadingTerminals();
  assert.equal(store.getSnapshot().listError, null);
  assert.equal(store.getSnapshot().terminalsReady, false);
  store.actions.setTerminals([]);
  assert.equal(store.getSnapshot().terminalsReady, true);
});

test("terminal store manages per-scope active tabs and promotes next tab on close", () => {
  const store = createTerminalStore();
  const projectId: ProjectId = newId("prj");
  const scope = terminalScopeKey(projectId);
  const t1: TerminalId = newId("trm");
  const t2: TerminalId = newId("trm");

  store.actions.upsertTerminal(makeTerm(t1, projectId));
  store.actions.upsertTerminal(makeTerm(t2, projectId));
  store.actions.setActive(scope, { kind: "pty", id: t1 });
  assert.deepEqual(store.getSnapshot().activeByScope[scope], { kind: "pty", id: t1 });

  store.actions.removeTerminal(t1);
  assert.deepEqual(store.getSnapshot().activeByScope[scope], { kind: "pty", id: t2 });
});

test("terminal data bus delivers live chunks strictly to subscribed terminal id and unsubscribes cleanly", () => {
  const bus = createTerminalDataBus();
  const t1: TerminalId = newId("trm");
  const t2: TerminalId = newId("trm");
  const received: string[] = [];

  const off = bus.subscribe(t1, (chunk) => received.push(chunk));
  bus.emit(t1, "hello ", 1);
  bus.emit(t2, "ignored", 1);
  bus.emit(t1, "world", 2);
  off();
  bus.emit(t1, "after-unsub", 3);

  assert.deepEqual(received, ["hello ", "world"]);
});

test("attach ignores frames covered by the snapshot and stops at gaps or buffer overflow", () => {
  const text: string[] = [];
  const stream = createTerminalStream(
    (data) => text.push(data),
    () => text.push("gap"),
  );
  stream.receive("duplicate", 3);
  stream.receive("b", 4);
  stream.start("a", 3);
  stream.receive("c", 5);
  stream.receive("lost", 7);
  stream.receive("after", 8);
  assert.deepEqual(text, ["a", "b", "c", "gap"]);
  const overflow = createTerminalStream(
    (data) => text.push(data),
    () => text.push("overflow"),
  );
  overflow.receive("a".repeat(256 * 1024 + 1), 1);
  overflow.start("ignore", 0);
  assert.equal(text.at(-1), "overflow");
});

test("large paste is Unicode-safe, ordered before Enter, and bounded to Host limits", async () => {
  assert.deepEqual(terminalSize(500, 4), { cols: 400, rows: 5 });
  assert.deepEqual(terminalSize(5, 200), { cols: 20, rows: 120 });
  const id = newId("trm");
  const received: string[] = [];
  const write = createTerminalWriter(async (_, chunk) => {
    assert.ok(chunk.length <= 65536);
    assert.ok(chunk.isWellFormed());
    received.push(chunk);
  });
  const paste = "a".repeat(65535) + "😀终端".repeat(50000);
  await Promise.all([write(id, paste), write(id, "\r")]);
  assert.equal(received.join(""), `${paste}\r`);
  assert.equal(received.at(-1), "\r");
});

test("a failed paste cancels queued Enter instead of executing a partial command", async () => {
  const id = newId("trm");
  const received: string[] = [];
  const write = createTerminalWriter(async (_, chunk) => {
    if (chunk === "x") throw new Error("write failed");
    received.push(chunk);
  });
  const results = await Promise.allSettled([write(id, "x".repeat(65_537)), write(id, "\r")]);
  assert.deepEqual(
    results.map(({ status }) => status),
    ["rejected", "rejected"],
  );
  await write(id, "after");
  assert.deepEqual(received, ["x".repeat(65536), "after"]);
});

test("isJobInProject handles Windows drive roots, trailing slashes, and rejects sibling prefix collisions", () => {
  assert.equal(isJobInProject("D:\\", "D:\\"), true);
  assert.equal(isJobInProject("D:\\Projects\\App", "D:\\"), true);
  assert.equal(isJobInProject("d:/repo/sub", "D:\\repo\\"), true);
  assert.equal(isJobInProject("D:\\repo-other", "D:\\repo"), false);
  assert.equal(isJobInProject("C:\\Users\\demo", "D:\\repo"), false);
});

test("filterBarBackgroundJobs isolates jobs per active session and avoids global leakage on no-project views", () => {
  const sesA: SessionId = newId("ses");
  const sesB: SessionId = newId("ses");
  const projId: ProjectId = newId("prj");
  const makeJob = (
    sessionId: SessionId,
    cwd: string,
    status: BackgroundJobInfo["status"] = "running",
  ): BackgroundJobInfo => ({
    id: newId("job"),
    sessionId,
    command: "npm run dev",
    cwd,
    shell: "powershell",
    status,
    exitCode: null,
    startedAt: 1000,
    endedAt: null,
    outputTail: "",
    exitSignal: null,
    retainedBytes: 0,
    outputBytes: 0,
  });

  const jobA = makeJob(sesA, "D:\\repo");
  const jobB = makeJob(sesB, "D:\\other");
  const jobDone = makeJob(sesA, "D:\\repo", "exited");
  const jobs = [jobA, jobB, jobDone];

  // Open session A -> ONLY session A's running job (never session B's or exited jobs).
  assert.deepEqual(
    filterBarBackgroundJobs(jobs, { kind: "session", sessionId: sesA }, null).map((j) => j.id),
    [jobA.id],
  );
  // New session with project `D:\repo` -> running jobs inside `D:\repo`.
  assert.deepEqual(
    filterBarBackgroundJobs(jobs, { kind: "new", projectId: projId }, "D:\\repo").map((j) => j.id),
    [jobA.id],
  );
  // New session with NO project -> never leaks other projects' jobs!
  assert.deepEqual(filterBarBackgroundJobs(jobs, { kind: "new", projectId: null }, null), []);
});
