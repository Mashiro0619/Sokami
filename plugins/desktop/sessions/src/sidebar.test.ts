// Tests for what the sidebar of the desktop plugin `sessions` does without React: the rows of a list, the view
// store, the commands and the wording of errors.

import assert from "node:assert/strict";
import { test } from "node:test";
import { type ModelId, newId, type ProjectId, type SessionId } from "@sokami/contracts";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createSessionsCommands } from "./commands.ts";
import { errorText, removeError, renameError } from "./errors.ts";
import { createSessionsModel } from "./model.ts";
import {
  compactAge,
  countRunningRootSessions,
  DEFAULT_ROWS,
  filterActiveSessions,
  focusAfterRemoval,
  listArchivedSessions,
  listKey,
  rowStatus,
  visibleRows,
} from "./rows.ts";
import { createSessionsViewStore } from "./view-store.ts";

const MODEL_ID: ModelId = newId("mdl");
let clock = 5000;

/** A summary; each one is older than the one made before it, so they sort in the order they are made. */
function summary(title: string, change: Partial<SessionSummary> = {}): SessionSummary {
  clock -= 1;
  return {
    id: newId("ses", clock),
    projectId: null,
    removedProject: null,
    title,
    modelId: MODEL_ID,
    protocol: null,
    reasoning: "off",
    createdAt: clock,
    lastActivityAt: clock,
    lastTurn: null,
    ...change,
  };
}

function lastTurn(status: "running" | "completed" | "failed"): NonNullable<SessionSummary["lastTurn"]> {
  return { id: newId("trn"), status };
}

function failure(code: string): RpcError {
  return new RpcError(RPC_CODE.application, `failed with ${code}`, { code });
}

function many(count: number, change: Partial<SessionSummary> = {}): SessionSummary[] {
  return Array.from({ length: count }, (_, index) => summary(`s${index}`, change));
}

function ids(sessions: readonly SessionSummary[]): SessionId[] {
  return sessions.map((session) => session.id);
}

test("the status of a row is the first that holds", () => {
  const stopped = { id: newId("trn"), status: "interrupted", interruptReason: "user" } as const;
  const cut = { id: newId("trn"), status: "interrupted", interruptReason: "host_restarted" } as const;
  assert.equal(rowStatus(summary("a", { lastTurn: lastTurn("running") }), true), "running");
  assert.equal(rowStatus(summary("a", { lastTurn: lastTurn("failed") }), true), "failed");
  assert.equal(rowStatus(summary("a", { lastTurn: cut }), true), "interrupted");
  assert.equal(
    rowStatus(summary("a", { lastTurn: { ...cut, interruptReason: "host_shutdown" } }), false),
    "interrupted",
  );
  // Stopped by the user: nothing, unless a reply is unread.
  assert.equal(rowStatus(summary("a", { lastTurn: stopped }), false), null);
  assert.equal(rowStatus(summary("a", { lastTurn: lastTurn("completed") }), true), "unread");
  assert.equal(rowStatus(summary("a", { lastTurn: lastTurn("completed") }), false), null);
  assert.equal(rowStatus(summary("a"), false), null);
});

test("compactAge formats relative ages across now, minutes, hours and days", () => {
  const now = 10_000_000_000;
  assert.deepEqual(compactAge(now + 5_000, now), { unit: "now" });
  assert.deepEqual(compactAge(now - 59_999, now), { unit: "now" });
  assert.deepEqual(compactAge(now - 60_000, now), { unit: "m", value: 1 });
  assert.deepEqual(compactAge(now - 59 * 60_000, now), { unit: "m", value: 59 });
  assert.deepEqual(compactAge(now - 60 * 60_000, now), { unit: "h", value: 1 });
  assert.deepEqual(compactAge(now - 23 * 3_600_000, now), { unit: "h", value: 23 });
  assert.deepEqual(compactAge(now - 24 * 3_600_000, now), { unit: "d", value: 1 });
  assert.deepEqual(compactAge(now - 13 * 86_400_000, now), { unit: "d", value: 13 });
});

test("a list shows five rows, plus the running and the pinned ones, until it is expanded", () => {
  const few = many(DEFAULT_ROWS);
  assert.deepEqual(visibleRows(few, false, []), { rows: few, toggle: null });
  // Nothing to collapse either.
  assert.deepEqual(visibleRows(few, true, []), { rows: few, toggle: null });

  const list = many(9);
  const collapsed = visibleRows(list, false, [null]);
  assert.deepEqual(ids(collapsed.rows), ids(list.slice(0, 5)));
  assert.deepEqual(collapsed.toggle, { kind: "expand", hidden: 4 });
  assert.deepEqual(visibleRows(list, true, []), { rows: list, toggle: { kind: "collapse" } });

  // The current session and a running one show where they stand in the order.
  const running = { ...(list[6] as SessionSummary), lastTurn: lastTurn("running") };
  const withRunning = list.map((session) => (session.id === running.id ? running : session));
  const current = list[8] as SessionSummary;
  const pinned = visibleRows(withRunning, false, [current.id]);
  assert.deepEqual(ids(pinned.rows), [...ids(list.slice(0, 5)), running.id, current.id]);
  assert.deepEqual(pinned.toggle, { kind: "expand", hidden: 2 });

  // Everything beyond the fifth row shows anyway: no toggle.
  const six = many(6);
  assert.deepEqual(visibleRows(six, false, [(six[5] as SessionSummary).id]), { rows: six, toggle: null });
  assert.equal(listKey(null), "none");
});

test("after a removal the focus goes to the next row shown, else the one before, else the new-session button", () => {
  const list = many(8);
  const at = (index: number): SessionId => (list[index] as SessionSummary).id;
  assert.equal(focusAfterRemoval(list, at(1), false, []), at(2));
  // The fifth row goes: the sixth moves up into view.
  assert.equal(focusAfterRemoval(list, at(4), false, []), at(5));
  // The last row of an expanded list: the one before.
  assert.equal(focusAfterRemoval(list, at(7), true, []), at(6));
  // Collapsed, a pinned row beyond the fifth goes: what follows is hidden, so the last of the five shown.
  assert.equal(focusAfterRemoval(list, at(6), false, [at(6)]), at(4));
  const [only] = many(1);
  assert.ok(only !== undefined);
  assert.equal(focusAfterRemoval([only], only.id, false, []), "new");
  assert.equal(focusAfterRemoval(list, newId("ses"), false, []), "new");
});

test("the view store changes only what an operation is about, and tells nobody when nothing changes", () => {
  const store = createSessionsViewStore();
  const { actions } = store;
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });
  const a = newId("ses");
  const b = newId("ses");
  const projectId = newId("prj");

  actions.setExpanded(projectId, true);
  actions.setExpanded("none", true);
  actions.setExpanded("none", true);
  assert.deepEqual(store.getSnapshot().expanded, [projectId, "none"]);
  actions.setExpanded(projectId, false);
  actions.setExpanded(projectId, false);
  assert.deepEqual(store.getSnapshot().expanded, ["none"]);
  assert.equal(notified, 3);

  actions.focusSession(a);
  actions.focusSession(a);
  // The focus left another row: not this one's business.
  actions.blurSession(b);
  assert.equal(store.getSnapshot().focusedSessionId, a);
  assert.equal(notified, 4);

  // Asked for from the focused row: the focus belongs there again afterwards.
  actions.askRemove(a);
  actions.askRemove(a);
  assert.deepEqual(store.getSnapshot().removing, { id: a, refocus: true });
  actions.closeRemove();
  actions.closeRemove();
  actions.askRemove(b);
  assert.deepEqual(store.getSnapshot().removing, { id: b, refocus: false });
  actions.closeRemove();
  assert.equal(notified, 8);

  actions.startRename(a);
  actions.startRename(a);
  assert.equal(store.getSnapshot().renamingId, a);
  actions.endRename();
  actions.endRename();
  assert.equal(notified, 10);

  actions.requestFocus("new");
  actions.requestFocus("new");
  actions.consumeFocus();
  actions.consumeFocus();
  assert.equal(notified, 12);
  // A focus still asked for is overtaken when the user moves into a row.
  actions.requestFocus(b);
  actions.focusSession(a);
  assert.equal(store.getSnapshot().pendingFocus, null);
  actions.blurSession(a);
  assert.equal(store.getSnapshot().focusedSessionId, null);
});

test("a session that is gone takes everything the view store knew about it", () => {
  const store = createSessionsViewStore();
  const { actions } = store;
  const gone = newId("ses");
  const other = newId("ses");
  actions.setExpanded("none", true);
  actions.focusSession(gone);
  actions.startRename(gone);
  actions.askRemove(gone);
  actions.openEditTags(gone);
  actions.requestFocus(gone);
  let notified = 0;
  store.subscribe(() => {
    notified += 1;
  });

  actions.dropSession(other);
  assert.equal(notified, 0);
  actions.dropSession(gone);
  assert.deepEqual(store.getSnapshot(), {
    expanded: ["none"],
    focusedSessionId: null,
    renamingId: null,
    removing: null,
    editingTagsId: null,
    pendingFocus: null,
  });
  assert.equal(notified, 1);
});

interface Pending {
  method: string;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function setup(sessions: SessionSummary[] = []) {
  const pending: Pending[] = [];
  /** What the commands did besides the model and the store, in order. */
  const calls: string[] = [];
  const env = { connected: true, sidebarVisible: true };
  const model = createSessionsModel({
    request: (method) =>
      new Promise((resolve, reject) => {
        calls.push(method);
        pending.push({ method, resolve: resolve as (value: unknown) => void, reject });
      }),
    projects: { status: () => "ready", registered: () => true },
    settings: { status: () => "ready", lastOpened: () => null, saveLastOpened: () => Promise.resolve() },
    frame: () => {},
    logWarn: () => {},
  });
  for (const session of sessions) model.applySessionUpdated({ session });
  const store = createSessionsViewStore();
  // What the plugin wires up: the view store forgets a session that leaves the list.
  let known = new Set(model.list().map((session) => session.id));
  model.listSource.subscribe(() => {
    const now = new Set(model.list().map((session) => session.id));
    for (const id of known) if (!now.has(id)) store.actions.dropSession(id);
    known = now;
  });
  const commands = createSessionsCommands({
    model,
    store,
    connected: () => env.connected,
    sidebarVisible: () => env.sidebarVisible,
    showWorkbench: () => void calls.push("showWorkbench"),
    showProject: (projectId) => void calls.push(`showProject ${projectId}`),
    focusComposer: () => void calls.push("focusComposer"),
  });
  const answer = (method: string): Pending => {
    const index = pending.findIndex((request) => request.method === method);
    assert.ok(index !== -1, `no pending ${method}`);
    const [request] = pending.splice(index, 1);
    assert.ok(request !== undefined);
    return request;
  };
  return { model, store, commands, calls, env, answer, current: () => model.currentSource.getSnapshot().current };
}

test("sessions.new takes the project from its argument, else from the current place", () => {
  const projectId = newId("prj");
  const other: ProjectId = newId("prj");
  const inProject = summary("in", { projectId });
  const without = summary("without");
  const h = setup([inProject, without]);

  // Nothing is open yet: no project.
  h.commands.openNew(undefined);
  assert.deepEqual(h.current(), { kind: "new", projectId: null });
  // Back to the workbench first, the input area last.
  assert.deepEqual(h.calls, ["showWorkbench", "focusComposer"]);

  h.commands.openNew({ projectId: other });
  assert.deepEqual(h.current(), { kind: "new", projectId: other });
  // A new-session place keeps its project.
  h.commands.openNew(undefined);
  assert.deepEqual(h.current(), { kind: "new", projectId: other });
  // `null` is an answer of its own: no project.
  h.commands.openNew({ projectId: null });
  assert.deepEqual(h.current(), { kind: "new", projectId: null });

  h.model.open(inProject.id);
  h.commands.openNew(undefined);
  assert.deepEqual(h.current(), { kind: "new", projectId });
  h.model.open(without.id);
  h.commands.openNew(undefined);
  assert.deepEqual(h.current(), { kind: "new", projectId: null });
});

test("sessions.open goes to a session in the list; for the open one it only moves to the input area", () => {
  const session = summary("a");
  const h = setup([session]);
  assert.equal(h.commands.openEnabled({ sessionId: session.id }), true);
  assert.equal(h.commands.openEnabled({ sessionId: newId("ses") }), false);

  h.commands.open({ sessionId: session.id });
  assert.deepEqual(h.current(), { kind: "session", sessionId: session.id });
  assert.deepEqual(h.calls, ["showWorkbench", "session/subscribe"]);

  h.calls.length = 0;
  h.commands.open({ sessionId: session.id });
  assert.deepEqual(h.calls, ["showWorkbench", "focusComposer"]);

  h.calls.length = 0;
  h.commands.open({ sessionId: newId("ses") });
  assert.deepEqual(h.calls, []);
});

test("sessions.rename and sessions.delete need the connection and a session: the argument's or the focused row's", () => {
  const session = summary("a");
  const h = setup([session]);
  const args = { sessionId: session.id };
  assert.equal(h.commands.renameEnabled(undefined), false);
  assert.equal(h.commands.removeEnabled(undefined), false);
  assert.equal(h.commands.renameEnabled(args), true);
  assert.equal(h.commands.removeEnabled(args), true);

  h.store.actions.focusSession(session.id);
  assert.equal(h.commands.renameEnabled(undefined), true);
  assert.equal(h.commands.removeEnabled(undefined), true);

  // Renaming happens in the sidebar; the confirmation of a deletion does not.
  h.env.sidebarVisible = false;
  assert.equal(h.commands.renameEnabled(args), false);
  assert.equal(h.commands.removeEnabled(args), true);
  h.env.sidebarVisible = true;
  h.env.connected = false;
  assert.equal(h.commands.renameEnabled(args), false);
  assert.equal(h.commands.removeEnabled(args), false);
});

test("sessions.rename edits the focused row; with an argument it first makes the row show", () => {
  const projectId = newId("prj");
  const inProject = summary("in", { projectId });
  const without = summary("without");
  const h = setup([inProject, without]);

  h.commands.rename(undefined);
  assert.equal(h.store.getSnapshot().renamingId, null);

  h.store.actions.focusSession(without.id);
  h.commands.rename(undefined);
  assert.equal(h.store.getSnapshot().renamingId, without.id);
  // The row is there already: nothing is expanded.
  assert.deepEqual(h.store.getSnapshot().expanded, []);
  assert.deepEqual(h.calls, []);

  h.commands.rename({ sessionId: inProject.id });
  assert.equal(h.store.getSnapshot().renamingId, inProject.id);
  assert.deepEqual(h.store.getSnapshot().expanded, [projectId]);
  assert.deepEqual(h.calls, [`showProject ${projectId}`]);

  h.calls.length = 0;
  h.commands.rename({ sessionId: without.id });
  assert.deepEqual(h.store.getSnapshot().expanded, [projectId, "none"]);
  assert.deepEqual(h.calls, []);
  h.commands.rename({ sessionId: newId("ses") });
  assert.equal(h.store.getSnapshot().renamingId, without.id);
});

test("sessions.delete opens the confirmation and remembers whether it came from the row", () => {
  const session = summary("a");
  const other = summary("b");
  const h = setup([session, other]);
  h.commands.remove({ sessionId: newId("ses") });
  assert.equal(h.store.getSnapshot().removing, null);

  h.commands.remove({ sessionId: session.id });
  assert.deepEqual(h.store.getSnapshot().removing, { id: session.id, refocus: false });
  h.store.actions.closeRemove();

  h.store.actions.focusSession(other.id);
  h.commands.remove(undefined);
  assert.deepEqual(h.store.getSnapshot().removing, { id: other.id, refocus: true });
  // Nothing was sent: the dialog confirms first.
  assert.deepEqual(h.calls, []);
});

test("a rename ends as success, as the error to show, or as a lost connection", async () => {
  const session = summary("a");
  const h = setup([session]);
  const done = h.commands.submitRename(session.id, "b");
  h.answer("session/rename").resolve({ session: { ...session, title: "b" } });
  assert.equal(await done, null);
  assert.equal(h.model.get(session.id)?.title, "b");

  const failed = h.commands.submitRename(session.id, "c");
  h.answer("session/rename").reject(failure("storage.busy"));
  assert.deepEqual(await failed, {
    message: "sessions.rename.failed",
    details: "storage.busy: failed with storage.busy",
  });

  const gone = h.commands.submitRename(session.id, "c");
  h.answer("session/rename").reject(failure("session.not_found"));
  assert.deepEqual(await gone, { message: "sessions.error.notFound", details: null });

  const cut = h.commands.submitRename(session.id, "c");
  h.answer("session/rename").reject(failure(CONNECTION_CLOSED));
  assert.equal(await cut, "disconnected");
  assert.equal(h.model.get(session.id)?.title, "b");
});

test("a confirmed deletion closes the dialog and moves the focus on when it came from the row", async () => {
  const [first, second, third] = many(3);
  assert.ok(first !== undefined && second !== undefined && third !== undefined);
  const h = setup([first, second, third]);
  h.store.actions.focusSession(second.id);
  h.commands.remove(undefined);
  const removing = h.commands.confirmRemove(second.id);
  // Nothing changes before the Host answers.
  assert.equal(h.store.getSnapshot().removing?.id, second.id);
  assert.equal(h.model.get(second.id), second);
  h.answer("session/delete").resolve({});
  assert.equal(await removing, null);
  assert.equal(h.model.get(second.id), undefined);
  assert.equal(h.store.getSnapshot().removing, null);
  assert.equal(h.store.getSnapshot().pendingFocus, third.id);

  // Asked for from elsewhere: the focus is left where it is.
  h.store.actions.consumeFocus();
  h.commands.remove({ sessionId: third.id });
  const elsewhere = h.commands.confirmRemove(third.id);
  h.answer("session/delete").resolve({});
  assert.equal(await elsewhere, null);
  assert.equal(h.store.getSnapshot().pendingFocus, null);

  // The last row of its list: the new-session button. Deleting the open session leaves it for a new one.
  h.model.open(first.id);
  h.store.actions.focusSession(first.id);
  h.commands.remove(undefined);
  const last = h.commands.confirmRemove(first.id);
  h.answer("session/delete").resolve({});
  assert.equal(await last, null);
  assert.equal(h.store.getSnapshot().pendingFocus, "new");
  assert.deepEqual(h.current(), { kind: "new", projectId: null });
});

test("a failed deletion keeps the dialog; a session that is gone already counts as deleted", async () => {
  const session = summary("a");
  const other = summary("b");
  const h = setup([session, other]);
  h.store.actions.focusSession(session.id);
  h.commands.remove(undefined);

  const failed = h.commands.confirmRemove(session.id);
  h.answer("session/delete").reject(failure("storage.busy"));
  assert.deepEqual(await failed, {
    message: "sessions.delete.failed",
    details: "storage.busy: failed with storage.busy",
  });
  assert.equal(h.store.getSnapshot().removing?.id, session.id);
  assert.equal(h.model.get(session.id), session);

  const occupied = h.commands.confirmRemove(session.id);
  h.answer("session/delete").reject(failure("session.workspace_in_use"));
  assert.deepEqual(await occupied, { message: "sessions.delete.occupied", details: null });
  assert.equal(h.store.getSnapshot().removing?.id, session.id);
  assert.equal(h.model.get(session.id), session);

  const cut = h.commands.confirmRemove(session.id);
  h.answer("session/delete").reject(failure(CONNECTION_CLOSED));
  assert.equal(await cut, "disconnected");
  assert.equal(h.store.getSnapshot().removing?.id, session.id);

  const gone = h.commands.confirmRemove(session.id);
  h.answer("session/delete").reject(failure("session.not_found"));
  assert.equal(await gone, null);
  assert.equal(h.model.get(session.id), undefined);
  assert.equal(h.store.getSnapshot().removing, null);
  assert.equal(h.store.getSnapshot().pendingFocus, other.id);
});

test("the wording of errors: a code of its own, or the general text with details", () => {
  assert.deepEqual(renameError(failure("session.not_found")), { message: "sessions.error.notFound", details: null });
  assert.deepEqual(renameError(new Error("boom")), { message: "sessions.rename.failed", details: "boom" });
  assert.equal(removeError(failure("session.not_found")), null);
  assert.deepEqual(removeError(failure("protocol.internal")), {
    message: "sessions.delete.failed",
    details: "protocol.internal: failed with protocol.internal",
  });
  assert.equal(errorText("plain"), "plain");
});

test("filterActiveSessions excludes archived sessions and all subagents; listArchivedSessions sorts by archivedAt desc", () => {
  const activeRoot = summary("active root");
  const activeChild = summary("active child", { kind: "subagent", parentSessionId: activeRoot.id });
  const detachedChild = summary("detached child", { kind: "subagent" });
  const archivedOld = summary("archived old", { archivedAt: 1000 });
  const archivedNew = summary("archived new", { archivedAt: 3000 });
  const archivedParentChild = summary("orphan child of archived parent", {
    kind: "subagent",
    parentSessionId: archivedNew.id,
  });
  const archivedGrandChild = summary("grandchild of archived parent", {
    kind: "subagent",
    parentSessionId: archivedParentChild.id,
  });
  const archivedSubagent = summary("archived subagent", {
    kind: "subagent",
    parentSessionId: activeRoot.id,
    archivedAt: 4000,
  });

  const all = [
    activeRoot,
    activeChild,
    detachedChild,
    archivedOld,
    archivedNew,
    archivedParentChild,
    archivedGrandChild,
    archivedSubagent,
  ];
  assert.deepEqual(ids(filterActiveSessions(all)), [activeRoot.id]);
  assert.deepEqual(ids(listArchivedSessions(all)), [archivedNew.id, archivedOld.id]);
});

test("confirmRemove skips archived sessions when picking next focus, and restore skips an archived lastOpened session", async () => {
  const first = summary("first");
  const archivedMid = summary("archived mid", { archivedAt: 9000 });
  const last = summary("last");
  const h = setup([first, archivedMid, last]);

  h.store.actions.focusSession(first.id);
  h.commands.remove(undefined);
  const removing = h.commands.confirmRemove(first.id);
  h.answer("session/delete").resolve({});
  assert.equal(await removing, null);
  assert.equal(h.store.getSnapshot().pendingFocus, last.id);

  const archivedSaved = summary("archived saved", { archivedAt: 9500 });
  const model = createSessionsModel({
    request: async (method) => {
      if (method === "session/list") return { sessions: [archivedSaved] } as never;
      return {} as never;
    },
    projects: { status: () => "ready", registered: () => true },
    settings: { status: () => "ready", lastOpened: () => archivedSaved.id, saveLastOpened: async () => {} },
    frame: (flush) => flush(),
    logWarn: () => {},
  });
  await model.reload();
  assert.deepEqual(model.currentSource.getSnapshot().current, { kind: "new", projectId: null });
  model.dispose();
});

test("countRunningRootSessions counts active root sessions running directly or via nested subagents", () => {
  const directRunning = summary("direct", { lastTurn: lastTurn("running") });
  const idleParent = summary("idle parent");
  const childRunning = summary("child", {
    kind: "subagent",
    parentSessionId: idleParent.id,
    lastTurn: lastTurn("running"),
  });
  const grandParent = summary("grand parent");
  const midChild = summary("mid", { kind: "subagent", parentSessionId: grandParent.id });
  const grandChildRunning = summary("grandchild", {
    kind: "subagent",
    parentSessionId: midChild.id,
    lastTurn: lastTurn("running"),
  });
  const archivedRunning = summary("archived", { archivedAt: 1234, lastTurn: lastTurn("running") });
  const cycleAId = newId("ses", 9991);
  const cycleBId = newId("ses", 9992);
  const cycleA = summary("cycleA", {
    id: cycleAId,
    kind: "subagent",
    parentSessionId: cycleBId,
    lastTurn: lastTurn("running"),
  });
  const cycleB = summary("cycleB", {
    id: cycleBId,
    kind: "subagent",
    parentSessionId: cycleAId,
    lastTurn: lastTurn("running"),
  });

  assert.equal(
    countRunningRootSessions([
      directRunning,
      idleParent,
      childRunning,
      grandParent,
      midChild,
      grandChildRunning,
      archivedRunning,
      cycleA,
      cycleB,
    ]),
    3,
  );
});
