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
  bus.emit(t1, "hello ");
  bus.emit(t2, "ignored");
  bus.emit(t1, "world");
  off();
  bus.emit(t1, "after-unsub");

  assert.deepEqual(received, ["hello ", "world"]);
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
