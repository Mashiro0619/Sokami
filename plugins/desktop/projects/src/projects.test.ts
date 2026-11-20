// Tests for the data layer of the desktop plugin `projects`: the model, the view store, the saved collapse state,
// the commands and the error words. The Host, the native dialogs and the settings are fakes.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type ProjectId } from "@sokami/contracts";
import type { Project } from "@sokami/host-projects/protocol";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { createStore } from "@sokami/store";
import { createProjectsCommands } from "./commands.ts";
import { addError, relocateError, removeError, renameError } from "./errors.ts";
import { createProjectsModel, FOCUS_RELOAD_MIN_INTERVAL_MS } from "./model.ts";
import { createCollapsedPersistence } from "./settings.ts";
import { createProjectsViewStore } from "./view-store.ts";

let clock = 1000;
function project(name: string, change: Partial<Project> = {}): Project {
  clock += 1;
  return {
    id: newId("prj", clock),
    name,
    path: `D:\\work\\${name}`,
    folderStatus: "available",
    createdAt: clock,
    updatedAt: clock,
    ...change,
  };
}

function failure(code: string, details?: Record<string, string>): RpcError {
  return new RpcError(
    RPC_CODE.application,
    `failed with ${code}`,
    details === undefined ? { code } : { code, details },
  );
}
const closed = (): RpcError => failure(CONNECTION_CLOSED);

interface Pending {
  method: string;
  params: unknown;
  resolve(value: unknown): void;
  reject(error: unknown): void;
}

function setup() {
  /** Requests that were sent and not answered yet, oldest first. */
  const pending: Pending[] = [];
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  const env = { connected: true, now: 0, picked: "D:\\work\\picked" as string | null, picks: 0 };
  let releasePick: (() => void) | undefined;
  const model = createProjectsModel({
    request: (method, params) =>
      env.connected
        ? new Promise((resolve, reject) => {
            pending.push({ method, params, resolve: resolve as (value: unknown) => void, reject });
          })
        : Promise.reject(closed()),
    connected: () => env.connected,
    pickFolder: () => {
      env.picks += 1;
      return new Promise((resolve) => {
        releasePick = () => resolve(env.picked);
      });
    },
    now: () => env.now,
    logWarn: (message, fields) => warnings.push({ message, fields }),
  });
  /** Answers the oldest request of `method`. */
  const answer = async (method: string, result: unknown): Promise<void> => {
    const index = pending.findIndex((item) => item.method === method);
    assert.notEqual(index, -1, `no pending ${method}`);
    pending.splice(index, 1)[0]?.resolve(result);
    await settle();
  };
  const refuse = async (method: string, error: unknown): Promise<void> => {
    const index = pending.findIndex((item) => item.method === method);
    assert.notEqual(index, -1, `no pending ${method}`);
    pending.splice(index, 1)[0]?.reject(error);
    await settle();
  };
  const pick = async (): Promise<void> => {
    releasePick?.();
    await settle();
  };
  return { model, pending, warnings, env, answer, refuse, pick };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function count(source: { subscribe(listener: () => void): () => void }): { calls: number } {
  const counter = { calls: 0 };
  source.subscribe(() => {
    counter.calls += 1;
  });
  return counter;
}

test("reading: loading, ready, and an error before the first success", async () => {
  const { model, answer, refuse } = setup();
  assert.deepEqual(model.stateSource.getSnapshot(), { status: "loading", error: null, adding: false });
  const first = model.reload();
  const error = failure("something.else");
  await refuse("project/list", error);
  await first;
  assert.deepEqual(model.stateSource.getSnapshot(), { status: "error", error, adding: false });
  // Trying again goes back to loading.
  void model.reload();
  assert.deepEqual(model.stateSource.getSnapshot(), { status: "loading", error: null, adding: false });
  const a = project("a");
  const b = project("b");
  // Whatever order the Host answers in, the list is oldest first.
  await answer("project/list", { projects: [b, a] });
  assert.equal(model.stateSource.getSnapshot().status, "ready");
  assert.deepEqual(model.list(), [a, b]);
  assert.equal(model.get(a.id), a);
  assert.equal(model.get(newId("prj")), undefined);
});

test("reading again once ready: the status stays, a failure keeps the list and is logged", async () => {
  const { model, warnings, answer, refuse } = setup();
  const a = project("a");
  void model.reload();
  await answer("project/list", { projects: [a] });
  const states = count(model.stateSource);
  const lists = count(model.listSource);
  void model.reload();
  assert.equal(model.stateSource.getSnapshot().status, "ready");
  await refuse("project/list", failure("something.else"));
  assert.deepEqual(model.list(), [a]);
  assert.deepEqual(warnings, [{ message: "project list reload failed", fields: { code: "something.else" } }]);
  // The same list again: the same objects, nobody is notified.
  void model.reload();
  await answer("project/list", { projects: [{ ...a }] });
  assert.equal(model.list()[0], a);
  assert.deepEqual([states.calls, lists.calls], [0, 0]);
});

test("the connection ending during a read changes nothing; an earlier read that arrives late is dropped", async () => {
  const { model, pending, warnings, refuse } = setup();
  void model.reload();
  await refuse("project/list", closed());
  assert.deepEqual(model.stateSource.getSnapshot(), { status: "loading", error: null, adding: false });
  const a = project("a");
  const b = project("b");
  void model.reload();
  void model.reload();
  assert.equal(pending.length, 2);
  const [early, late] = pending.splice(0, 2);
  late?.resolve({ projects: [a] });
  await settle();
  early?.resolve({ projects: [a, b] });
  await settle();
  assert.deepEqual(model.list(), [a]);
  // A late failure of an earlier read is dropped as well.
  void model.reload();
  void model.reload();
  const [failing, good] = pending.splice(0, 2);
  good?.resolve({ projects: [a, b] });
  await settle();
  failing?.reject(failure("something.else"));
  await settle();
  assert.deepEqual(model.list(), [a, b]);
  assert.deepEqual(warnings, []);
});

test("notifications: insert, replace and remove; unchanged projects keep their object", async () => {
  const { model, answer } = setup();
  const a = project("a");
  const b = project("b");
  void model.reload();
  await answer("project/list", { projects: [a, b] });
  const lists = count(model.listSource);
  const c = project("c");
  model.applyUpdated(c);
  assert.deepEqual(model.list(), [a, b, c]);
  const renamed = { ...b, name: "B" };
  model.applyUpdated(renamed);
  assert.deepEqual(model.list(), [a, renamed, c]);
  assert.equal(model.list()[0], a);
  assert.equal(model.list()[2], c);
  assert.equal(lists.calls, 2);
  // The same content again is no change.
  model.applyUpdated({ ...renamed });
  assert.equal(model.list()[1], renamed);
  model.applyRemoved(a.id);
  assert.deepEqual(model.list(), [renamed, c]);
  model.applyRemoved(a.id);
  assert.equal(lists.calls, 3);
});

test("a response and its notification in either order give one project", async () => {
  const { model, answer } = setup();
  void model.reload();
  await answer("project/list", { projects: [] });
  const a = project("a");
  // The notification comes before the response, as the Host sends them.
  const added = model.add(a.path);
  model.applyUpdated(a);
  await answer("project/add", { project: { ...a }, created: true });
  assert.deepEqual(await added, { project: { ...a }, created: true });
  assert.deepEqual(model.list(), [a]);
  assert.equal(model.list()[0], a);
  // And the other way round.
  const b = project("b");
  const second = model.add(b.path);
  await answer("project/add", { project: b, created: true });
  await second;
  model.applyUpdated({ ...b });
  assert.deepEqual(model.list(), [a, b]);
  // An existing folder: the project that is already there.
  const again = model.add(a.path);
  await answer("project/add", { project: { ...a }, created: false });
  assert.equal((await again).created, false);
  assert.equal(model.list().length, 2);
});

test("pickAndAdd: cancelled, shared while it runs, and the adding flag", async () => {
  const { model, pending, env, answer, pick } = setup();
  env.picked = null;
  const cancelled = model.pickAndAdd();
  assert.equal(model.stateSource.getSnapshot().adding, true);
  await pick();
  assert.equal(await cancelled, null);
  assert.equal(pending.length, 0);
  assert.equal(model.stateSource.getSnapshot().adding, false);

  env.picked = "D:\\work\\x";
  const first = model.pickAndAdd();
  const second = model.pickAndAdd();
  assert.equal(first, second);
  assert.equal(env.picks, 2);
  await pick();
  assert.deepEqual(pending[0]?.params, { path: "D:\\work\\x" });
  assert.equal(model.stateSource.getSnapshot().adding, true);
  const x = project("x");
  await answer("project/add", { project: x, created: true });
  assert.deepEqual(await first, { project: x, created: true });
  assert.equal(model.stateSource.getSnapshot().adding, false);
  assert.deepEqual(model.list(), [x]);

  // A failed add rejects with the request's error and ends the flag.
  const failing = model.pickAndAdd();
  await pick();
  const error = failure("project.path_not_found");
  failing.catch(() => {});
  pending.shift()?.reject(error);
  await settle();
  await assert.rejects(failing, (thrown) => thrown === error);
  assert.equal(model.stateSource.getSnapshot().adding, false);
});

test("write methods: the response is merged; a failure rejects with the same error and changes nothing", async () => {
  const { model, pending, env, answer, refuse } = setup();
  const a = project("a");
  void model.reload();
  await answer("project/list", { projects: [a] });
  const renaming = model.rename(a.id, "A");
  assert.deepEqual(pending[0]?.params, { projectId: a.id, name: "A" });
  // Not optimistic: nothing changes before the response.
  assert.equal(model.get(a.id)?.name, "a");
  await answer("project/rename", { project: { ...a, name: "A" } });
  await renaming;
  assert.equal(model.get(a.id)?.name, "A");
  const moving = model.relocate(a.id, "E:\\elsewhere");
  await answer("project/relocate", { project: { ...a, name: "A", path: "E:\\elsewhere" } });
  await moving;
  assert.equal(model.get(a.id)?.path, "E:\\elsewhere");

  const before = model.list();
  const error = failure("project.not_found");
  for (const [method, run] of [
    ["project/rename", () => model.rename(a.id, "x")],
    ["project/relocate", () => model.relocate(a.id, "x")],
    ["project/remove", () => model.remove(a.id)],
    ["project/add", () => model.add("x")],
  ] as const) {
    const promise = run();
    promise.catch(() => {});
    await refuse(method, error);
    await assert.rejects(promise, (thrown) => thrown === error);
  }
  assert.equal(model.list(), before);

  const removing = model.remove(a.id);
  await answer("project/remove", {});
  await removing;
  assert.deepEqual(model.list(), []);
  // Without a connection a request is refused at once and nothing is sent.
  env.connected = false;
  await assert.rejects(model.rename(a.id, "x"), (thrown) => thrown instanceof RpcError);
  assert.equal(pending.length, 0);
});

test("reloadIfStale: not within the interval, not without a connection", async () => {
  const { model, pending, env, answer } = setup();
  env.now = 10_000;
  void model.reload();
  await answer("project/list", { projects: [] });
  env.now += FOCUS_RELOAD_MIN_INTERVAL_MS - 1;
  model.reloadIfStale();
  assert.equal(pending.length, 0);
  env.now += 1;
  env.connected = false;
  model.reloadIfStale();
  assert.equal(pending.length, 0);
  env.connected = true;
  model.reloadIfStale();
  assert.equal(pending.length, 1);
  // The interval counts from when the request was sent, not from when it was answered.
  env.now += FOCUS_RELOAD_MIN_INTERVAL_MS - 1;
  model.reloadIfStale();
  assert.equal(pending.length, 1);
});

test("the view store: every operation, and no notification when nothing changes", () => {
  const store = createProjectsViewStore();
  const { actions } = store;
  const calls = count(store);
  const a = newId("prj");
  const b = newId("prj");
  const step = (run: () => void, changes: boolean): void => {
    const before = calls.calls;
    run();
    assert.equal(calls.calls - before, changes ? 1 : 0);
  };
  step(() => actions.setCollapsed(a, true), true);
  step(() => actions.setCollapsed(a, true), false);
  step(() => actions.setCollapsed(b, false), false);
  assert.deepEqual(store.getSnapshot().collapsed, [a]);
  assert.equal(store.getSnapshot().collapsedLoaded, false);
  step(() => actions.markCollapsedLoaded(), true);
  step(() => actions.markCollapsedLoaded(), false);
  step(() => actions.replaceCollapsed([a]), false);
  step(() => actions.replaceCollapsed([b, b, a]), true);
  assert.deepEqual(store.getSnapshot().collapsed, [b, a]);
  step(() => actions.setFocusedProject(a), true);
  step(() => actions.setFocusedProject(a), false);
  step(() => actions.startRename(a), true);
  step(() => actions.startRename(a), false);
  step(() => actions.endRename(), true);
  step(() => actions.endRename(), false);
  step(() => actions.askRemove(a), true);
  step(() => actions.askRemove(a), false);
  step(() => actions.closeRemove(), true);
  step(() => actions.closeRemove(), false);
  step(() => actions.setRelocating(a), true);
  step(() => actions.setRelocating(a), false);
  step(() => actions.setRelocating(null), true);
  const error = { message: "projects.add.failed", details: "x" } as const;
  step(() => actions.setRowError("add", error), true);
  step(() => actions.setRowError("add", { ...error }), false);
  // A new error at the same place replaces the old one.
  step(() => actions.setRowError("add", { message: "projects.add.notFound", details: null }), true);
  assert.deepEqual(store.getSnapshot().rowErrors, { add: { message: "projects.add.notFound", details: null } });
  step(() => actions.clearRowError("add"), true);
  step(() => actions.clearRowError("add"), false);
  step(() => actions.requestReveal(a, true), true);
  step(() => actions.requestReveal(a, true), false);
  step(() => actions.requestReveal(a, false), true);
  step(() => actions.consumeReveal(), true);
  step(() => actions.consumeReveal(), false);
});

test("the view store: replaceCollapsed marks the state as loaded even when it is empty", () => {
  const store = createProjectsViewStore();
  store.actions.replaceCollapsed([]);
  assert.deepEqual(
    { collapsed: store.getSnapshot().collapsed, loaded: store.getSnapshot().collapsedLoaded },
    { collapsed: [], loaded: true },
  );
});

test("the view store: dropProject forgets everything about the project and nothing else", () => {
  const store = createProjectsViewStore();
  const { actions } = store;
  const a = newId("prj");
  const b = newId("prj");
  actions.replaceCollapsed([a, b]);
  actions.setFocusedProject(a);
  actions.startRename(a);
  actions.askRemove(a);
  actions.setRelocating(a);
  actions.setRowError(a, { message: "projects.reveal.failed", details: null });
  actions.setRowError(b, { message: "projects.reveal.failed", details: null });
  actions.setRowError("add", { message: "projects.add.failed", details: null });
  actions.requestReveal(a, true);
  const calls = count(store);
  actions.dropProject(a);
  assert.equal(calls.calls, 1);
  assert.deepEqual(store.getSnapshot(), {
    collapsed: [b],
    collapsedLoaded: true,
    focusedProjectId: null,
    renamingId: null,
    removingId: null,
    relocatingId: null,
    rowErrors: {
      [b]: { message: "projects.reveal.failed", details: null },
      add: { message: "projects.add.failed", details: null },
    },
    pendingReveal: null,
  });
  actions.dropProject(a);
  actions.dropProject(newId("prj"));
  assert.equal(calls.calls, 1);
});

function persistence(registered: readonly ProjectId[] | null = null) {
  const store = createProjectsViewStore();
  const saved = createStore<ProjectId[] | undefined>(undefined);
  const settingsStatus = createStore<"loading" | "ready" | "failed">("loading");
  const writes: ProjectId[][] = [];
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  const env = { registered, reject: undefined as unknown };
  const undo = createCollapsedPersistence({
    store,
    saved,
    settingsStatus,
    write: (ids) => {
      writes.push(ids);
      return env.reject === undefined ? Promise.resolve() : Promise.reject(env.reject);
    },
    registered: () => env.registered,
    logWarn: (message, fields) => warnings.push({ message, fields }),
  });
  return { store, saved, settingsStatus, writes, warnings, env, undo };
}

test("collapse state: the saved value is applied once and not written back", () => {
  const { store, saved, writes } = persistence();
  const a = newId("prj");
  const b = newId("prj");
  assert.equal(store.getSnapshot().collapsedLoaded, false);
  saved.set([a]);
  assert.deepEqual(store.getSnapshot().collapsed, [a]);
  assert.equal(store.getSnapshot().collapsedLoaded, true);
  assert.deepEqual(writes, []);
  // From now on the view store leads: a later change of the setting is not applied.
  saved.set([a, b]);
  assert.deepEqual(store.getSnapshot().collapsed, [a]);
  store.actions.setCollapsed(b, true);
  store.actions.setCollapsed(a, false);
  assert.deepEqual(writes, [[a, b], [b]]);
});

test("collapse state: settings that cannot be read show everything expanded; what the user did then stands", () => {
  const { store, saved, settingsStatus, writes } = persistence();
  const a = newId("prj");
  const b = newId("prj");
  settingsStatus.set("failed");
  assert.equal(store.getSnapshot().collapsedLoaded, true);
  assert.deepEqual(store.getSnapshot().collapsed, []);
  store.actions.setCollapsed(a, true);
  // Nothing to write to yet.
  assert.deepEqual(writes, []);
  saved.set([b]);
  assert.deepEqual(store.getSnapshot().collapsed, [a]);
  assert.deepEqual(writes, [[a]]);
});

test("collapse state: untouched when the settings arrive late, the saved value is applied", () => {
  const { store, saved, settingsStatus, writes } = persistence();
  const a = newId("prj");
  settingsStatus.set("failed");
  saved.set([a]);
  assert.deepEqual(store.getSnapshot().collapsed, [a]);
  assert.deepEqual(writes, []);
});

test("collapse state: a write leaves out projects that are not registered, once the list is known", () => {
  const a = newId("prj");
  const gone = newId("prj");
  const { store, saved, writes, env } = persistence(null);
  saved.set([gone]);
  store.actions.setCollapsed(a, true);
  // The list has not been read: nothing is known to be gone.
  assert.deepEqual(writes, [[gone, a]]);
  env.registered = [a];
  store.actions.setCollapsed(a, false);
  store.actions.setCollapsed(a, true);
  assert.deepEqual(writes.slice(1), [[], [a]]);
});

test("collapse state: a rejected write keeps the store; only a closed connection is not logged", async () => {
  const { store, saved, writes, warnings, env, undo } = persistence();
  const a = newId("prj");
  saved.set([]);
  env.reject = closed();
  store.actions.setCollapsed(a, true);
  await settle();
  assert.deepEqual(warnings, []);
  env.reject = failure("settings.invalid_value");
  store.actions.setCollapsed(a, false);
  await settle();
  assert.deepEqual(store.getSnapshot().collapsed, []);
  assert.deepEqual(warnings, [
    { message: "project collapse state not saved", fields: { code: "settings.invalid_value" } },
  ]);
  // Not retried: two changes, two writes.
  assert.equal(writes.length, 2);
  undo();
  store.actions.setCollapsed(a, true);
  assert.equal(writes.length, 2);
});

function commandSetup(projects: Project[] = []) {
  const base = setup();
  const store = createProjectsViewStore();
  const calls: string[] = [];
  const env = {
    relocation: "E:\\new" as string | null,
    revealFails: false,
    add: undefined as (() => Promise<{ project: { id: ProjectId }; created: boolean } | null>) | undefined,
  };
  const commands = createProjectsCommands({
    model: base.model,
    store,
    connected: () => base.env.connected,
    pickAndAdd: () => (env.add === undefined ? Promise.resolve(null) : env.add()),
    showInSidebar: (id, options) => calls.push(`show ${id} ${options?.focus === true ? "focus" : "no focus"}`),
    pickRelocation: (name) => {
      calls.push(`pick relocation of ${name}`);
      return Promise.resolve(env.relocation);
    },
    showItemInFolder: (path) => {
      calls.push(`reveal ${path}`);
      return env.revealFails ? Promise.reject(new Error("shell refused")) : Promise.resolve();
    },
    notifyExists: () => calls.push("toast exists"),
  });
  for (const item of projects) base.model.applyUpdated(item);
  return { ...base, store, calls, commands, cmdEnv: env };
}

test("commands: when each one is available", () => {
  const a = project("a");
  const lost = project("lost", { folderStatus: "missing" });
  const { commands, store, env, model } = commandSetup([a, lost]);
  assert.equal(commands.addEnabled(), true);
  assert.equal(commands.connectedEnabled(), true);
  // Without an argument, rename needs the focus on a project row.
  assert.equal(commands.renameEnabled(undefined), false);
  assert.equal(commands.renameEnabled({}), false);
  assert.equal(commands.renameEnabled({ projectId: a.id }), true);
  store.actions.setFocusedProject(a.id);
  assert.equal(commands.renameEnabled(undefined), true);
  assert.equal(commands.revealEnabled({ projectId: a.id }), true);
  assert.equal(commands.revealEnabled({ projectId: lost.id }), false);
  assert.equal(commands.revealEnabled({ projectId: newId("prj") }), false);
  void model.pickAndAdd();
  assert.equal(commands.addEnabled(), false);
  env.connected = false;
  assert.equal(commands.addEnabled(), false);
  assert.equal(commands.connectedEnabled(), false);
  assert.equal(commands.renameEnabled({ projectId: a.id }), false);
  // Showing a folder does not need the Host.
  assert.equal(commands.revealEnabled({ projectId: a.id }), true);
});

test("projects.add: a new project, an existing one, a failure, a cancel, a closed connection", async () => {
  const a = project("a");
  const { commands, store, calls, cmdEnv } = commandSetup([a]);
  store.actions.setRowError("add", { message: "projects.add.failed", details: "old" });
  cmdEnv.add = () => Promise.resolve(null);
  await commands.add();
  // Cancelled: nothing happens, the old error stays.
  assert.deepEqual(calls, []);
  assert.notEqual(store.getSnapshot().rowErrors.add, undefined);

  cmdEnv.add = () => Promise.resolve({ project: a, created: true });
  await commands.add();
  assert.deepEqual(calls, [`show ${a.id} focus`]);
  assert.deepEqual(store.getSnapshot().rowErrors, {});

  calls.length = 0;
  cmdEnv.add = () => Promise.resolve({ project: a, created: false });
  await commands.add();
  assert.deepEqual(calls, [`show ${a.id} focus`, "toast exists"]);

  calls.length = 0;
  cmdEnv.add = () => Promise.reject(failure("project.path_not_found"));
  await commands.add();
  assert.deepEqual(calls, []);
  assert.deepEqual(store.getSnapshot().rowErrors, { add: { message: "projects.add.notFound", details: null } });

  store.actions.clearRowError("add");
  cmdEnv.add = () => Promise.reject(closed());
  await commands.add();
  assert.deepEqual(store.getSnapshot().rowErrors, {});
});

test("projects.rename and projects.remove write the view store; unknown projects are ignored", () => {
  const a = project("a");
  const { commands, store } = commandSetup([a]);
  commands.rename(undefined);
  assert.equal(store.getSnapshot().renamingId, null);
  store.actions.setFocusedProject(a.id);
  commands.rename(undefined);
  assert.equal(store.getSnapshot().renamingId, a.id);
  store.actions.endRename();
  commands.rename({ projectId: a.id });
  assert.equal(store.getSnapshot().renamingId, a.id);
  store.actions.endRename();
  commands.rename({ projectId: newId("prj") });
  assert.equal(store.getSnapshot().renamingId, null);
  commands.remove({ projectId: newId("prj") });
  assert.equal(store.getSnapshot().removingId, null);
  commands.remove({ projectId: a.id });
  assert.equal(store.getSnapshot().removingId, a.id);
});

test("projects.reveal: the folder is shown and the list read again; a refusal is shown below the row", async () => {
  const a = project("a");
  const { commands, store, calls, pending, cmdEnv } = commandSetup([a]);
  await commands.reveal({ projectId: a.id });
  assert.deepEqual(calls, [`reveal ${a.path}`]);
  assert.deepEqual(
    pending.map((item) => item.method),
    ["project/list"],
  );
  assert.deepEqual(store.getSnapshot().rowErrors, {});
  cmdEnv.revealFails = true;
  await commands.reveal({ projectId: a.id });
  assert.deepEqual(store.getSnapshot().rowErrors, {
    [a.id]: { message: "projects.reveal.failed", details: "shell refused" },
  });
  assert.equal(pending.length, 2);
});

test("projects.relocate: success reveals the row with focus; a failure stays below it; the flag always ends", async () => {
  const a = project("a");
  const b = project("b");
  const { commands, store, calls, pending, answer, refuse, cmdEnv } = commandSetup([a, b]);
  cmdEnv.relocation = null;
  await commands.relocate({ projectId: a.id });
  assert.deepEqual(calls, ["pick relocation of a"]);
  assert.equal(pending.length, 0);

  cmdEnv.relocation = "E:\\new";
  const failing = commands.relocate({ projectId: a.id });
  await settle();
  assert.equal(store.getSnapshot().relocatingId, a.id);
  assert.deepEqual(pending[0]?.params, { projectId: a.id, path: "E:\\new" });
  await refuse("project/relocate", failure("project.path_in_use", { projectId: b.id }));
  await failing;
  assert.equal(store.getSnapshot().relocatingId, null);
  assert.deepEqual(store.getSnapshot().rowErrors, {
    [a.id]: { message: "projects.relocate.inUse", params: { name: "b" }, details: null },
  });
  assert.equal(store.getSnapshot().pendingReveal, null);

  const closing = commands.relocate({ projectId: a.id });
  await settle();
  await refuse("project/relocate", closed());
  await closing;
  // The connection ended: the flag ends, nothing new is shown.
  assert.equal(store.getSnapshot().relocatingId, null);
  assert.equal(store.getSnapshot().rowErrors[a.id]?.message, "projects.relocate.inUse");

  const working = commands.relocate({ projectId: a.id });
  await settle();
  await answer("project/relocate", { project: { ...a, path: "E:\\new" } });
  await working;
  assert.deepEqual(store.getSnapshot().rowErrors, {});
  assert.deepEqual(store.getSnapshot().pendingReveal, { target: a.id, focus: true });
  assert.equal(store.getSnapshot().relocatingId, null);
});

test("removal: the focus moves to the next row, the previous one, or the add row", async () => {
  const a = project("a");
  const b = project("b");
  const c = project("c");
  const { commands, store, model, answer, refuse } = commandSetup([a, b, c]);
  store.actions.askRemove(b.id);
  const first = commands.confirmRemove(b.id);
  await answer("project/remove", {});
  assert.equal(await first, null);
  assert.equal(store.getSnapshot().removingId, null);
  assert.deepEqual(store.getSnapshot().pendingReveal, { target: c.id, focus: true });
  assert.deepEqual(model.list(), [a, c]);

  // The last one: the row before it.
  const second = commands.confirmRemove(c.id);
  await answer("project/remove", {});
  await second;
  assert.deepEqual(store.getSnapshot().pendingReveal, { target: a.id, focus: true });

  // A failure keeps the dialog open and says so.
  store.actions.askRemove(a.id);
  const failing = commands.confirmRemove(a.id);
  await refuse("project/remove", failure("storage.failed"));
  assert.deepEqual(await failing, {
    message: "projects.remove.failed",
    details: "storage.failed: failed with storage.failed",
  });
  assert.equal(store.getSnapshot().removingId, a.id);
  const closing = commands.confirmRemove(a.id);
  await refuse("project/remove", closed());
  assert.equal(await closing, "disconnected");
  assert.equal(store.getSnapshot().removingId, a.id);
  // Already removed elsewhere: the same as success. Nothing is left: the add row.
  const gone = commands.confirmRemove(a.id);
  await refuse("project/remove", failure("project.not_found"));
  assert.equal(await gone, null);
  assert.equal(store.getSnapshot().removingId, null);
  assert.deepEqual(store.getSnapshot().pendingReveal, { target: "add", focus: true });
  assert.deepEqual(model.list(), []);
});

test("a confirmed rename: success, the words of a failure, a closed connection", async () => {
  const a = project("a");
  const { commands, answer, refuse } = commandSetup([a]);
  const working = commands.submitRename(a.id, "A");
  await answer("project/rename", { project: { ...a, name: "A" } });
  assert.equal(await working, null);
  const failing = commands.submitRename(a.id, "B");
  await refuse("project/rename", failure("project.not_found"));
  assert.deepEqual(await failing, { message: "projects.error.notFound", details: null });
  const closing = commands.submitRename(a.id, "B");
  await refuse("project/rename", closed());
  assert.equal(await closing, "disconnected");
});

test("error words: every row of the three tables", () => {
  const text = (code: string): string => `${code}: failed with ${code}`;
  // Adding.
  for (const code of ["project.path_not_found", "project.path_not_directory"]) {
    assert.deepEqual(addError(failure(code)), { message: "projects.add.notFound", details: null });
  }
  assert.deepEqual(addError(failure("project.path_inaccessible")), {
    message: "projects.add.inaccessible",
    details: text("project.path_inaccessible"),
  });
  for (const code of ["project.path_invalid", "something.else"]) {
    assert.deepEqual(addError(failure(code)), { message: "projects.add.failed", details: text(code) });
  }
  assert.deepEqual(addError(new Error("plain")), { message: "projects.add.failed", details: "plain" });
  // Renaming.
  assert.deepEqual(renameError(failure("project.not_found")), { message: "projects.error.notFound", details: null });
  assert.deepEqual(renameError(failure("something.else")), {
    message: "projects.rename.failed",
    details: text("something.else"),
  });
  // Relocating.
  const owner = newId("prj");
  const names = (id: ProjectId): string | undefined => (id === owner ? "占用者" : undefined);
  assert.deepEqual(relocateError(failure("project.path_in_use", { projectId: owner }), names), {
    message: "projects.relocate.inUse",
    params: { name: "占用者" },
    details: null,
  });
  assert.deepEqual(relocateError(failure("project.path_in_use", { projectId: newId("prj") }), names), {
    message: "projects.relocate.inUseUnknown",
    details: null,
  });
  assert.deepEqual(relocateError(failure("project.path_in_use"), names), {
    message: "projects.relocate.inUseUnknown",
    details: null,
  });
  for (const code of [
    "project.path_not_found",
    "project.path_not_directory",
    "project.path_inaccessible",
    "project.path_invalid",
  ]) {
    assert.deepEqual(relocateError(failure(code), names), {
      message: "projects.relocate.pathFailed",
      details: text(code),
    });
  }
  assert.deepEqual(relocateError(failure("project.not_found"), names), {
    message: "projects.error.notFound",
    details: null,
  });
  assert.deepEqual(relocateError(failure("something.else"), names), {
    message: "projects.relocate.failed",
    details: text("something.else"),
  });
  // Removing: an already removed project is not a failure.
  assert.equal(removeError(failure("project.not_found")), null);
  assert.deepEqual(removeError(failure("something.else")), {
    message: "projects.remove.failed",
    details: text("something.else"),
  });
});
