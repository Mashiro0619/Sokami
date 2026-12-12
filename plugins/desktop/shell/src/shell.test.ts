// Tests for the data layer of the desktop plugin `shell`: the sidebar's modes, the views, the banner and the restart.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ConnectionState } from "@sokami/desktop-connection";
import { CONNECTION_CLOSED, RpcError } from "@sokami/rpc";
import { createStore } from "@sokami/store";
import { bannerOf } from "./banner.ts";
import { asideMode, createShellModel, sidebarMode } from "./model.ts";
import { createRestartControl } from "./restart.ts";
import { createSidebarPersistence } from "./settings.ts";
import { clampAsideWidth, clampBottomHeight, clampSidebarWidth, createShellViewStore } from "./view-store.ts";

import { workbenchLayout } from "./workbench-layout.ts";

function setup(narrowAtStart = false) {
  const narrow = createStore(narrowAtStart);
  const store = createShellViewStore();
  const views = createStore([{ key: "extension" }]);
  const model = createShellModel({ views, narrow, store });
  return { narrow, store, model, views };
}

function count(source: { subscribe(listener: () => void): () => void }): { readonly calls: number } {
  const counter = { calls: 0 };
  source.subscribe(() => {
    counter.calls += 1;
  });
  return counter;
}

test("the sidebar's mode: the four rows of the narrow-window table", () => {
  assert.equal(sidebarMode(false, false, false), "docked");
  assert.equal(sidebarMode(false, true, false), "hidden");
  assert.equal(sidebarMode(true, false, false), "hidden");
  assert.equal(sidebarMode(true, true, false), "hidden");
  assert.equal(sidebarMode(true, false, true), "overlay");
  assert.equal(sidebarMode(true, true, true), "overlay");
  // The overlay switch means nothing in a wide window.
  assert.equal(sidebarMode(false, false, true), "docked");
});

test("crossing the threshold closes the overlay and keeps the saved choice", () => {
  const { narrow, store, model } = setup();
  store.actions.setSidebarCollapsed(true);
  narrow.set(true);
  model.toggleSidebar();
  assert.equal(store.getSnapshot().overlayOpen, true);
  narrow.set(false);
  assert.deepEqual(
    { open: store.getSnapshot().overlayOpen, collapsed: store.getSnapshot().sidebarCollapsed },
    { open: false, collapsed: true },
  );
  store.actions.setOverlayOpen(true);
  narrow.set(true);
  assert.equal(store.getSnapshot().overlayOpen, false);
  assert.equal(store.getSnapshot().sidebarCollapsed, true);
});

test("toggleSidebar changes the saved choice in a wide window and only the overlay in a narrow one", () => {
  const { narrow, store, model } = setup();
  model.toggleSidebar();
  assert.deepEqual(
    { collapsed: store.getSnapshot().sidebarCollapsed, open: store.getSnapshot().overlayOpen },
    { collapsed: true, open: false },
  );
  model.toggleSidebar();
  assert.equal(store.getSnapshot().sidebarCollapsed, false);
  narrow.set(true);
  model.toggleSidebar();
  assert.deepEqual(
    { collapsed: store.getSnapshot().sidebarCollapsed, open: store.getSnapshot().overlayOpen },
    { collapsed: false, open: true },
  );
  model.toggleSidebar();
  assert.equal(store.getSnapshot().overlayOpen, false);
});

test("the width is limited to the range and rounded; the same width changes nothing", () => {
  assert.equal(clampSidebarWidth(100), 220);
  assert.equal(clampSidebarWidth(999), 360);
  assert.equal(clampSidebarWidth(300.6), 301);
  const { store } = setup();
  const changes = count(store);
  store.actions.setSidebarWidth(260);
  store.actions.setSidebarWidth(260.2);
  assert.equal(changes.calls, 0);
  store.actions.setSidebarWidth(1000);
  assert.equal(store.getSnapshot().sidebarWidth, 360);
  assert.equal(changes.calls, 1);
});

test("showView: the same view does not notify; leaving the workbench closes the overlay", () => {
  const { narrow, store, model } = setup(true);
  const changes = count(model.view);
  model.showView("workbench");
  assert.equal(changes.calls, 0);
  model.toggleSidebar();
  assert.equal(store.getSnapshot().overlayOpen, true);
  model.showView("extension");
  assert.equal(model.view.getSnapshot(), "extension");
  assert.equal(store.getSnapshot().overlayOpen, false);
  assert.equal(changes.calls, 1);
  model.showView("extension");
  assert.equal(changes.calls, 1);
  model.showView("workbench");
  assert.equal(changes.calls, 2);
  assert.equal(narrow.getSnapshot(), true);
});

test("unregistered names cannot blank the workspace, and unloading the visible view restores it", () => {
  const { views, store, model } = setup(true);
  model.toggleSidebar();
  model.showView("settings");
  assert.equal(model.view.getSnapshot(), "workbench");
  assert.equal(store.getSnapshot().overlayOpen, true);
  model.showView("extension");
  views.set([]);
  assert.equal(model.view.getSnapshot(), "workbench");
  model.dispose();
});

test("dismissSidebar does nothing unless the overlay is open, and is one function", () => {
  const { narrow, store, model } = setup();
  const changes = count(store);
  const dismiss = model.dismissSidebar;
  dismiss();
  assert.equal(changes.calls, 0);
  narrow.set(true);
  dismiss();
  assert.equal(changes.calls, 0);
  model.toggleSidebar();
  dismiss();
  assert.equal(store.getSnapshot().overlayOpen, false);
  assert.equal(changes.calls, 2);
  assert.equal(model.dismissSidebar, dismiss);
});

test("sidebarVisible: the saved choice in a wide window, the overlay in a narrow one; silent when unchanged", () => {
  const { narrow, store, model } = setup();
  const changes = count(model.sidebarVisible);
  assert.equal(model.sidebarVisible.getSnapshot(), true);
  store.actions.setSidebarWidth(300);
  assert.equal(changes.calls, 0);
  store.actions.setSidebarCollapsed(true);
  assert.equal(model.sidebarVisible.getSnapshot(), false);
  narrow.set(true);
  assert.equal(model.sidebarVisible.getSnapshot(), false);
  assert.equal(changes.calls, 1);
  model.toggleSidebar();
  assert.equal(model.sidebarVisible.getSnapshot(), true);
  // The top-level view does not change it, except that leaving the workbench closes the overlay.
  store.actions.setOverlayOpen(false);
  narrow.set(false);
  store.actions.setSidebarCollapsed(false);
  const before = changes.calls;
  model.showView("extension");
  assert.equal(model.sidebarVisible.getSnapshot(), true);
  assert.equal(changes.calls, before);

  model.dispose();
  store.actions.setSidebarCollapsed(true);
  assert.equal(model.sidebarVisible.getSnapshot(), true);
});

const exited: ConnectionState = { state: "disconnected", reason: { kind: "host_exited", code: 1 } };
const startFailed: ConnectionState = {
  state: "disconnected",
  reason: {
    kind: "host_exited",
    code: 3,
    failure: { kind: "assembly", message: "cannot open the log file" },
  },
};

test("the banner: every row of the table", () => {
  assert.equal(bannerOf({ state: "connected" }, "idle", null), null);
  assert.deepEqual(bannerOf(exited, "idle", null), {
    tone: "error",
    title: "shell.connection.hostExitedTitle",
    body: "shell.connection.hostExitedBody",
    detail: null,
    exitCode: 1,
    action: "restart",
    busy: false,
  });
  assert.deepEqual(
    bannerOf({ state: "disconnected", reason: { kind: "host_exited", code: null } }, "idle", null)?.exitCode,
    null,
  );
  assert.deepEqual(bannerOf(startFailed, "idle", null), {
    tone: "error",
    title: "shell.connection.startFailedTitle",
    body: "shell.connection.startFailedBody",
    detail: "cannot open the log file",
    exitCode: 3,
    action: "restart",
    busy: false,
  });
  // Pending: the same row, with the button disabled.
  assert.deepEqual(bannerOf(exited, "pending", null), { ...bannerOf(exited, "idle", null), busy: true });
  assert.deepEqual(bannerOf(startFailed, "pending", null), { ...bannerOf(startFailed, "idle", null), busy: true });
  assert.deepEqual(bannerOf(startFailed, "failed", "spawn failed"), {
    tone: "error",
    title: "shell.connection.restartFailedTitle",
    body: "shell.connection.restartFailedBody",
    detail: "spawn failed",
    exitCode: null,
    action: "restart",
    busy: false,
  });
  for (const restart of ["idle", "pending", "failed"] as const) {
    assert.deepEqual(bannerOf({ state: "reconnecting" }, restart, "x"), {
      tone: "progress",
      title: "shell.connection.reconnecting",
      body: null,
      detail: null,
      exitCode: null,
      action: null,
      busy: false,
    });
  }
  assert.deepEqual(bannerOf({ state: "disconnected", reason: { kind: "connection_closed" } }, "idle", null), {
    tone: "error",
    title: "shell.connection.closedTitle",
    body: "shell.connection.closedBody",
    detail: null,
    exitCode: null,
    action: "reload",
    busy: false,
  });
  const refused: ConnectionState = {
    state: "disconnected",
    reason: { kind: "handshake_failed", code: "protocol.version_mismatch", message: "host is newer" },
  };
  assert.deepEqual(bannerOf(refused, "idle", null), {
    tone: "error",
    title: "shell.connection.handshakeFailedTitle",
    body: "shell.connection.handshakeFailedBody",
    detail: "protocol.version_mismatch\nhost is newer",
    exitCode: null,
    action: "reload",
    busy: false,
  });
  assert.equal(
    bannerOf({ state: "disconnected", reason: { kind: "handshake_failed", message: "no answer" } }, "idle", null)
      ?.detail,
    "no answer",
  );
});

function restartSetup(initial: ConnectionState = exited) {
  const connection = createStore<ConnectionState>(initial);
  const store = createShellViewStore();
  const errors: { message: string; fields: Record<string, unknown> }[] = [];
  const calls: { resolve(): void; reject(error: unknown): void }[] = [];
  const control = createRestartControl({
    store,
    connection,
    restart: () =>
      new Promise<void>((resolve, reject) => {
        calls.push({ resolve, reject });
      }),
    logError: (message, fields) => errors.push({ message, fields }),
  });
  const state = () => ({ restart: store.getSnapshot().restart, error: store.getSnapshot().restartError });
  return { connection, control, calls, errors, state };
}

const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("restart: pending after the click, one call only, failed after a rejection", async () => {
  const { control, calls, errors, state } = restartSetup();
  control.request();
  assert.deepEqual(state(), { restart: "pending", error: null });
  control.request();
  assert.equal(calls.length, 1);
  const error = new Error("spawn failed");
  calls[0]?.reject(error);
  await settle();
  assert.deepEqual(state(), { restart: "failed", error: "spawn failed" });
  assert.deepEqual(errors, [{ message: "host restart failed", fields: { error } }]);
  // Failed is not pending: the button works again.
  control.request();
  assert.equal(calls.length, 2);
  assert.deepEqual(state(), { restart: "pending", error: null });
});

test("restart: a new connection snapshot puts it back to idle; a late rejection is ignored", async () => {
  const { connection, control, calls, errors, state } = restartSetup();
  control.request();
  connection.set({ state: "reconnecting" });
  assert.deepEqual(state(), { restart: "idle", error: null });
  calls[0]?.reject(new Error("late"));
  await settle();
  assert.deepEqual(state(), { restart: "idle", error: null });
  assert.deepEqual(errors, []);

  // A fulfilled restart changes nothing by itself.
  connection.set(exited);
  control.request();
  calls[1]?.resolve();
  await settle();
  assert.deepEqual(state(), { restart: "pending", error: null });

  // A rejection from before the latest snapshot does not touch a newer request.
  connection.set({ ...exited });
  control.request();
  calls[1]?.reject(new Error("older"));
  await settle();
  assert.deepEqual(state(), { restart: "pending", error: null });
});

test("restart: only when the Host has exited", () => {
  for (const snapshot of [
    { state: "connected" },
    { state: "reconnecting" },
    { state: "disconnected", reason: { kind: "connection_closed" } },
    { state: "disconnected", reason: { kind: "handshake_failed", message: "no" } },
  ] satisfies ConnectionState[]) {
    const { control, calls, state } = restartSetup(snapshot);
    control.request();
    assert.equal(calls.length, 0);
    assert.deepEqual(state(), { restart: "idle", error: null });
  }
  const { connection, control, calls } = restartSetup();
  control.dispose();
  control.request();
  connection.set({ state: "reconnecting" });
  assert.equal(calls.length, 1);
});

function persistenceSetup() {
  const store = createShellViewStore();
  const width = createStore<number | undefined>(undefined);
  const collapsed = createStore<boolean | undefined>(undefined);
  const writes: { key: string; value: unknown }[] = [];
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  /** What the next write does; `undefined` fulfils it. */
  const outcome: { error: unknown } = { error: undefined };
  const saved = <T>(key: string, source: typeof width | typeof collapsed) => ({
    key,
    source: source as ReturnType<typeof createStore<T | undefined>>,
    write: (value: T): Promise<void> => {
      writes.push({ key, value });
      return outcome.error === undefined ? Promise.resolve() : Promise.reject(outcome.error);
    },
  });
  const undo = createSidebarPersistence({
    store,
    width: saved<number>("view.shell.sidebarWidth", width),
    collapsed: saved<boolean>("view.shell.sidebarCollapsed", collapsed),
    logWarn: (message, fields) => warnings.push({ message, fields }),
  });
  return { store, width, collapsed, writes, warnings, outcome, undo };
}

test("saved values are applied once when they arrive, without being written back", () => {
  const { store, width, collapsed, writes } = persistenceSetup();
  width.set(320);
  collapsed.set(true);
  assert.deepEqual(
    { width: store.getSnapshot().sidebarWidth, collapsed: store.getSnapshot().sidebarCollapsed },
    { width: 320, collapsed: true },
  );
  assert.deepEqual(writes, []);
  // Later changes of the keys (a reread, the echo of an own write) are not applied.
  width.set(400);
  collapsed.set(false);
  assert.deepEqual(
    { width: store.getSnapshot().sidebarWidth, collapsed: store.getSnapshot().sidebarCollapsed },
    { width: 320, collapsed: true },
  );
});

test("a value already there when the saving starts is applied at once", () => {
  const store = createShellViewStore();
  const writes: unknown[] = [];
  createSidebarPersistence({
    store,
    width: { key: "w", source: createStore<number | undefined>(300), write: async (value) => void writes.push(value) },
    collapsed: {
      key: "c",
      source: createStore<boolean | undefined>(false),
      write: async (value) => void writes.push(value),
    },
    logWarn: () => {},
  });
  assert.equal(store.getSnapshot().sidebarWidth, 300);
  assert.deepEqual(writes, []);
});

test("what the user changed before the saved value arrived is kept and written back", () => {
  const { store, width, collapsed, writes } = persistenceSetup();
  store.actions.setSidebarWidth(280);
  assert.deepEqual(writes, []);
  width.set(320);
  collapsed.set(true);
  assert.equal(store.getSnapshot().sidebarWidth, 280);
  assert.equal(store.getSnapshot().sidebarCollapsed, true);
  assert.deepEqual(writes, [{ key: "view.shell.sidebarWidth", value: 280 }]);
});

test("after the saved values arrived, each change is written once; the same value is not", () => {
  const { store, width, collapsed, writes } = persistenceSetup();
  width.set(260);
  collapsed.set(false);
  store.actions.setSidebarWidth(300);
  store.actions.setSidebarWidth(300);
  store.actions.setSidebarCollapsed(true);
  // Fields that are not saved do not write.
  store.actions.setOverlayOpen(true);
  store.actions.setRestart("pending", null);
  assert.deepEqual(writes, [
    { key: "view.shell.sidebarWidth", value: 300 },
    { key: "view.shell.sidebarCollapsed", value: true },
  ]);
});

test("a failed write keeps the store; connection_closed is silent, anything else is one warning", async () => {
  const { store, width, collapsed, writes, warnings, outcome, undo } = persistenceSetup();
  width.set(260);
  collapsed.set(false);
  outcome.error = new RpcError(-32000, "closed", { code: CONNECTION_CLOSED });
  store.actions.setSidebarWidth(300);
  await settle();
  assert.equal(store.getSnapshot().sidebarWidth, 300);
  assert.deepEqual(warnings, []);
  outcome.error = new RpcError(-32000, "bad", { code: "settings.invalid_value" });
  store.actions.setSidebarCollapsed(true);
  await settle();
  assert.equal(store.getSnapshot().sidebarCollapsed, true);
  assert.deepEqual(warnings, [
    {
      message: "sidebar state not saved",
      fields: { key: "view.shell.sidebarCollapsed", code: "settings.invalid_value" },
    },
  ]);
  // The failed write is not retried; undone, nothing is written any more.
  assert.equal(writes.length, 2);
  undo();
  store.actions.setSidebarWidth(400);
  assert.equal(writes.length, 2);
});

test("workbench aside, bottom drawer, and terminalDock clamp, toggle, and persist cleanly", () => {
  assert.equal(clampAsideWidth(100), 360);
  assert.equal(clampAsideWidth(800, 600), 600);
  assert.equal(clampAsideWidth(1200), 960);
  assert.equal(clampBottomHeight(50), 140);
  assert.equal(clampBottomHeight(400, 300), 300);

  const { store, model } = setup();
  const asideChanges = count(model.asideOpen);
  const bottomChanges = count(model.bottomOpen);
  const dockChanges = count(model.terminalDock);

  assert.equal(model.asideOpen.getSnapshot(), false);
  assert.equal(model.bottomOpen.getSnapshot(), false);
  assert.equal(model.terminalDock.getSnapshot(), "bottom");

  model.toggleAside();
  assert.equal(model.asideOpen.getSnapshot(), true);
  assert.equal(asideChanges.calls, 1);

  model.closeAside();
  assert.equal(model.asideOpen.getSnapshot(), false);
  assert.equal(asideChanges.calls, 2);

  model.toggleBottom();
  assert.equal(model.bottomOpen.getSnapshot(), true);
  assert.equal(bottomChanges.calls, 1);

  model.setTerminalDock("aside");
  assert.equal(model.terminalDock.getSnapshot(), "aside");
  assert.equal(dockChanges.calls, 1);

  const writes: { key: string; value: unknown }[] = [];
  const asideWidthSaved = createStore<number | undefined>(540);
  const asideOpenSaved = createStore<boolean | undefined>(true);
  const bottomHeightSaved = createStore<number | undefined>(220);
  const bottomOpenSaved = createStore<boolean | undefined>(false);
  const terminalDockSaved = createStore<"bottom" | "aside" | undefined>("bottom");

  const undo = createSidebarPersistence({
    store,
    width: { key: "w", source: createStore<number | undefined>(260), write: async () => {} },
    collapsed: { key: "c", source: createStore<boolean | undefined>(false), write: async () => {} },
    asideWidth: {
      key: "view.shell.asideWidth",
      source: asideWidthSaved,
      write: async (value) => void writes.push({ key: "view.shell.asideWidth", value }),
    },
    asideOpen: {
      key: "view.shell.asideOpen",
      source: asideOpenSaved,
      write: async (value) => void writes.push({ key: "view.shell.asideOpen", value }),
    },
    bottomHeight: {
      key: "view.shell.bottomHeight",
      source: bottomHeightSaved,
      write: async (value) => void writes.push({ key: "view.shell.bottomHeight", value }),
    },
    bottomOpen: {
      key: "view.shell.bottomOpen",
      source: bottomOpenSaved,
      write: async (value) => void writes.push({ key: "view.shell.bottomOpen", value }),
    },
    terminalDock: {
      key: "view.shell.terminalDock",
      source: terminalDockSaved,
      write: async (value) => void writes.push({ key: "view.shell.terminalDock", value }),
    },
    logWarn: () => {},
  });

  assert.equal(store.getSnapshot().asideWidth, 540);
  assert.equal(store.getSnapshot().asideOpen, true);
  assert.equal(store.getSnapshot().bottomHeight, 220);
  assert.equal(store.getSnapshot().bottomOpen, false);
  assert.equal(store.getSnapshot().terminalDock, "bottom");

  store.actions.setAsideWidth(620);
  store.actions.setBottomHeight(300);
  store.actions.setTerminalDock("aside");
  assert.deepEqual(writes, [
    { key: "view.shell.asideWidth", value: 620 },
    { key: "view.shell.bottomHeight", value: 300 },
    { key: "view.shell.terminalDock", value: "aside" },
  ]);
  undo();
});

test("asideMode and shell model: narrow asideOverlay hides docked aside without changing saved asideOpen", () => {
  assert.equal(asideMode(false, false, false), "hidden");
  assert.equal(asideMode(false, true, false), "docked");
  assert.equal(asideMode(true, true, false), "hidden");
  assert.equal(asideMode(true, true, true), "overlay");

  const narrow = createStore(false);
  const asideOverlay = createStore(false);
  const store = createShellViewStore();
  const model = createShellModel({ views: createStore([]), narrow, asideOverlay, store });

  model.setAsideOpen(true);
  assert.equal(store.getSnapshot().asideOpen, true);
  assert.equal(model.asideOpen.getSnapshot(), true);

  // Shrinking into overlay mode hides the docked panel silently without overwriting persisted asideOpen.
  asideOverlay.set(true);
  assert.equal(store.getSnapshot().asideOpen, true);
  assert.equal(store.getSnapshot().asideOverlayOpen, false);
  assert.equal(model.asideOpen.getSnapshot(), false);

  // Explicit toggle in overlay mode only flips ephemeral asideOverlayOpen.
  model.toggleAside();
  assert.equal(store.getSnapshot().asideOverlayOpen, true);
  assert.equal(model.asideOpen.getSnapshot(), true);
  model.closeAside();
  assert.equal(store.getSnapshot().asideOverlayOpen, false);
  assert.equal(store.getSnapshot().asideOpen, true);

  // Widening back restores the saved docked state and resets ephemeral overlay flag.
  model.setAsideOpen(true);
  asideOverlay.set(false);
  assert.equal(store.getSnapshot().asideOverlayOpen, false);
  assert.equal(model.asideOpen.getSnapshot(), true);

  model.dispose();
});
test("workspace reserves content, dividers and the minimum reading area before docking", () => {
  const small = workbenchLayout({ width: 720, height: 448 }, true, 0, 365);
  assert.equal(small.asideOverlay, true);
  assert.equal(small.bottomOverlay, true);
  const medium = workbenchLayout({ width: 960, height: 568 }, false, 260, 365);
  assert.equal(medium.asideOverlay, true);
  assert.equal(medium.maxBottomHeight, 201);
  assert.equal(workbenchLayout({ width: 960, height: 568 }, false, 0, 365).maxAsideWidth, 479);
  assert.equal(workbenchLayout({ width: 1200, height: 688 }, false, 360, 365).asideOverlay, true);
  assert.equal(workbenchLayout({ width: 1440, height: 868 }, false, 360, 365).asideOverlay, false);
  assert.equal(workbenchLayout({ width: 1440, height: 868 }, false, 360, 730).bottomOverlay, true);
});
test("too little vertical space never opens an overlay automatically or destroys the dock preference", () => {
  const { store, model } = setup();
  model.setBottomOpen(true);
  store.actions.setBottomOverlay(true);
  assert.equal(model.bottomOpen.getSnapshot(), false);
  model.toggleBottom();
  assert.equal(model.bottomOpen.getSnapshot(), true);
  model.closeBottom();
  assert.equal(store.getSnapshot().bottomOpen, true);
  store.actions.setBottomOverlay(false);
  assert.equal(model.bottomOpen.getSnapshot(), true);
  model.dispose();
});
