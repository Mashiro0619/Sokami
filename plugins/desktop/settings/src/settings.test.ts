// Tests for the desktop plugin `settings`: the mirror of the Host's settings, the view store and the two commands.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { JsonValue } from "@sokami/contracts";
import { CONNECTION_CLOSED, RpcError } from "@sokami/rpc";
import { z } from "zod";
import { createSettingsCommands } from "./commands.ts";
import { scoreSetting, searchSettings, settingsDirectory } from "./directory.ts";
import { createPageGuardRegistry } from "./guards.ts";
import { createSettingsModel } from "./model.ts";
import { createSettingsViewStore } from "./view-store.ts";

interface Pending {
  resolve(values: Record<string, JsonValue>): void;
  reject(error: unknown): void;
}

function setup() {
  const reads: Pending[] = [];
  const writes: { key: string; value: JsonValue; resolve(): void; reject(error: unknown): void }[] = [];
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  const errors: { message: string; fields: Record<string, unknown> }[] = [];
  const model = createSettingsModel({
    read: () => new Promise((resolve, reject) => reads.push({ resolve, reject })),
    write: (key, value) => new Promise<void>((resolve, reject) => writes.push({ key, value, resolve, reject })),
    logWarn: (message, fields) => warnings.push({ message, fields }),
    logError: (message, fields) => errors.push({ message, fields }),
  });
  /** Starts a read and answers it. */
  const loadWith = async (values: Record<string, JsonValue>): Promise<void> => {
    const done = model.load();
    reads.at(-1)?.resolve(values);
    await done;
  };
  return { model, reads, writes, warnings, errors, loadWith };
}

/** Counts a source's notifications; they arrive in a microtask. */
function count(source: { subscribe(listener: () => void): () => void }): { readonly calls: number } {
  const counter = { calls: 0 };
  source.subscribe(() => {
    counter.calls += 1;
  });
  return counter;
}

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const mode = { schema: z.enum(["system", "light", "dark"]), default: "system" };

test("reading: loading until the first read arrives, then ready; Host keys as given", async () => {
  const { model, loadWith } = setup();
  assert.equal(model.status.getSnapshot(), "loading");
  assert.equal(model.get("models.defaultModel"), undefined);
  const source = model.source("models.defaultModel");
  assert.equal(source.getSnapshot(), undefined);
  const value = { provider: "p", model: "m" };
  await loadWith({ "models.defaultModel": value });
  assert.equal(model.status.getSnapshot(), "ready");
  assert.equal(model.get("models.defaultModel"), value);
  assert.equal(source.getSnapshot(), value);
  // A key the Host did not give: its Host plugin is not running.
  assert.equal(model.get("models.defaultReasoning"), undefined);
  assert.equal(model.source("models.defaultModel"), source);
});

test("define: the three failures, undo, and use without a declaration", () => {
  const { model } = setup();
  for (const key of ["view.shell.mode", "theme.mode", "view.theme", "view.theme.Mode", "view.theme.a.b"]) {
    assert.throws(() => model.define("theme", key, mode), /must be defined by plugin/, key);
  }
  assert.throws(
    () => model.define("theme", "view.shell.mode", mode),
    /^Error: setting "view.shell.mode" must be defined by plugin "shell"$/,
  );
  assert.throws(
    () => model.define("theme", `view.theme.${"a".repeat(120)}`, mode),
    /must be defined by plugin "theme"/,
  );
  const undo = model.define("theme", "view.theme.mode", mode);
  assert.throws(
    () => model.define("theme", "view.theme.mode", mode),
    /^Error: setting "view.theme.mode" is already defined$/,
  );
  assert.throws(
    () => model.define("theme", "view.theme.other", { schema: z.number(), default: "x" }),
    /^Error: default of setting "view.theme.other" does not match its schema$/,
  );
  const source = model.source("view.theme.mode");
  undo();
  undo();
  for (const use of [
    () => model.get("view.theme.mode"),
    () => model.source("view.theme.mode"),
    () => model.set("view.theme.mode", "dark"),
  ]) {
    assert.throws(use, /^Error: setting "view.theme.mode" is not defined$/);
  }
  assert.equal(source.getSnapshot(), undefined);
  // Undone, the key can be declared again.
  model.define("theme", "view.theme.mode", mode);
});

test("view keys: the default when nothing is stored or the stored value is invalid; validated once per raw value", async () => {
  const { model, warnings, loadWith } = setup();
  let validations = 0;
  const list = {
    schema: z.array(z.string()).transform((items) => {
      validations += 1;
      return items;
    }),
    default: [] as string[],
  };
  model.define("projects", "view.projects.collapsed", list);
  validations = 0;
  model.define("theme", "view.theme.mode", mode);
  // Declared while loading: not known yet.
  assert.equal(model.get("view.theme.mode"), undefined);
  await loadWith({ "view.theme.mode": "sepia", "view.projects.collapsed": ["a", "b"] });
  assert.equal(model.get("view.theme.mode"), "system");
  assert.equal(model.get("view.theme.mode"), "system");
  assert.deepEqual(warnings, [
    {
      message: "stored view setting is invalid",
      fields: { key: "view.theme.mode", reason: warnings[0]?.fields.reason },
    },
  ]);
  assert.equal(typeof warnings[0]?.fields.reason, "string");
  assert.equal(JSON.stringify(warnings).includes("sepia"), false);

  const first = model.get("view.projects.collapsed");
  assert.deepEqual(first, ["a", "b"]);
  assert.equal(model.get("view.projects.collapsed"), first);
  assert.equal(model.source("view.projects.collapsed").getSnapshot(), first);
  assert.equal(validations, 1);

  // Nothing stored: the default. Declared after the read: the mirror already has the value.
  model.define("shell", "view.shell.sidebarWidth", { schema: z.number(), default: 260 });
  assert.equal(model.get("view.shell.sidebarWidth"), 260);
  model.applyChanges({ "view.sessions.lastOpened": "ses_1" });
  model.define("sessions", "view.sessions.lastOpened", { schema: z.string().nullable(), default: null });
  assert.equal(model.get("view.sessions.lastOpened"), "ses_1");
});

test("settings/changed: only that key's source notifies", async () => {
  const { model, loadWith } = setup();
  model.define("theme", "view.theme.mode", mode);
  model.define("projects", "view.projects.collapsed", { schema: z.array(z.string()), default: [] });
  await loadWith({ "view.projects.collapsed": ["a"], "models.defaultModel": { id: 1 } });
  const themeChanges = count(model.source("view.theme.mode"));
  const projectChanges = count(model.source("view.projects.collapsed"));
  const hostChanges = count(model.source("models.defaultModel"));
  const projects = model.get("view.projects.collapsed");
  const host = model.get("models.defaultModel");
  model.applyChanges({ "view.theme.mode": "dark" });
  await tick();
  assert.equal(model.get("view.theme.mode"), "dark");
  assert.deepEqual([themeChanges.calls, projectChanges.calls, hostChanges.calls], [1, 0, 0]);
  assert.equal(model.get("view.projects.collapsed"), projects);
  assert.equal(model.get("models.defaultModel"), host);
  // The same value again is not a change.
  model.applyChanges({ "view.theme.mode": "dark" });
  await tick();
  assert.equal(themeChanges.calls, 1);
});

test("reading again: unchanged keys keep their reference; changed, new and gone keys notify once", async () => {
  const { model, loadWith } = setup();
  await loadWith({ "a.same": { n: 1 }, "a.changed": 1, "a.gone": true });
  const same = model.get("a.same");
  const changes = ["a.same", "a.changed", "a.gone", "a.new"].map((key) => count(model.source(key)));
  await loadWith({ "a.same": { n: 1 }, "a.changed": 2, "a.new": "x" });
  await tick();
  assert.deepEqual(
    changes.map((counter) => counter.calls),
    [0, 1, 1, 1],
  );
  assert.equal(model.get("a.same"), same);
  assert.equal(model.get("a.changed"), 2);
  assert.equal(model.get("a.gone"), undefined);
  assert.equal(model.get("a.new"), "x");
  assert.equal(model.status.getSnapshot(), "ready");
});

test("set: the request's arguments; the notification arrives before the response; a failure leaves the mirror", async () => {
  const { model, writes, loadWith } = setup();
  model.define("theme", "view.theme.mode", mode);
  await loadWith({});
  const pending = model.set("view.theme.mode", "dark");
  assert.deepEqual({ key: writes[0]?.key, value: writes[0]?.value }, { key: "view.theme.mode", value: "dark" });
  // Not optimistic.
  assert.equal(model.get("view.theme.mode"), "system");
  model.applyChanges({ "view.theme.mode": "dark" });
  writes[0]?.resolve();
  await pending;
  assert.equal(model.get("view.theme.mode"), "dark");

  const failure = new RpcError(-32000, "unknown key", { code: "settings.unknown_key" });
  const failing = model.set("models.defaultModel", null);
  writes[1]?.reject(failure);
  await assert.rejects(failing, (error) => error === failure);
  assert.equal(model.get("models.defaultModel"), undefined);

  // Not connected: the request layer rejects at once, and so does set.
  const closed = new RpcError(-32000, "closed", { code: CONNECTION_CLOSED });
  const offline = model.set("view.theme.mode", "light");
  writes[2]?.reject(closed);
  await assert.rejects(offline, (error) => error === closed);
  assert.equal(model.get("view.theme.mode"), "dark");
  assert.throws(() => model.set("view.nobody.key", 1), /is not defined/);
  assert.equal(writes.length, 3);
});

test("a failed read: connection_closed changes nothing; anything else is failed, and a later read recovers", async () => {
  const { model, reads, errors } = setup();
  const first = model.load();
  reads[0]?.reject(new RpcError(-32000, "closed", { code: CONNECTION_CLOSED }));
  await first;
  assert.equal(model.status.getSnapshot(), "loading");
  assert.deepEqual(errors, []);

  const boom = new Error("storage is broken");
  const second = model.load();
  reads[1]?.reject(boom);
  await second;
  assert.equal(model.status.getSnapshot(), "failed");
  assert.equal(model.loadError.getSnapshot(), "storage is broken");
  assert.deepEqual(errors, [{ message: "settings load failed", fields: { error: boom } }]);

  // The retry: loading again, then ready.
  const third = model.load();
  assert.equal(model.status.getSnapshot(), "loading");
  assert.equal(model.loadError.getSnapshot(), null);
  reads[2]?.resolve({ "a.key": 1 });
  await third;
  assert.equal(model.status.getSnapshot(), "ready");

  // Once ready, a failed read keeps the values and the status.
  const fourth = model.load();
  assert.equal(model.status.getSnapshot(), "ready");
  reads[3]?.reject(boom);
  await fourth;
  assert.equal(model.status.getSnapshot(), "ready");
  assert.equal(model.get("a.key"), 1);
  assert.equal(model.loadError.getSnapshot(), null);
  assert.equal(errors.length, 2);
});

test("only the latest read is used", async () => {
  const { model, reads } = setup();
  const early = model.load();
  const late = model.load();
  reads[1]?.resolve({ "a.key": "late" });
  await late;
  reads[0]?.resolve({ "a.key": "early" });
  await early;
  assert.equal(model.get("a.key"), "late");

  // A notification before the first read is kept until the read replaces it.
  const other = setup();
  other.model.applyChanges({ "a.key": "notified" });
  assert.equal(other.model.get("a.key"), undefined);
  await other.loadWith({ "a.key": "read" });
  assert.equal(other.model.get("a.key"), "read");
});

test("the view store: open, showPage, close, and redundant calls are no-ops", () => {
  const store = createSettingsViewStore();
  const changes = count(store);
  assert.deepEqual(store.getSnapshot(), { open: false, page: null, pendingLeave: null });
  store.actions.showPage(null);
  store.actions.close();
  assert.equal(changes.calls, 0);
  store.actions.open("models");
  store.actions.open("models");
  assert.deepEqual([store.getSnapshot(), changes.calls], [{ open: true, page: "models", pendingLeave: null }, 1]);
  store.actions.showPage("about");
  store.actions.showPage("about");
  assert.deepEqual([store.getSnapshot(), changes.calls], [{ open: true, page: "about", pendingLeave: null }, 2]);
  store.actions.requestLeave({ kind: "close" });
  store.actions.requestLeave({ kind: "close" });
  assert.deepEqual(
    [store.getSnapshot(), changes.calls],
    [{ open: true, page: "about", pendingLeave: { kind: "close" } }, 3],
  );
  store.actions.clearPendingLeave();
  store.actions.clearPendingLeave();
  assert.deepEqual([store.getSnapshot(), changes.calls], [{ open: true, page: "about", pendingLeave: null }, 4]);
  store.actions.close();
  store.actions.close();
  assert.deepEqual([store.getSnapshot(), changes.calls], [{ open: false, page: "about", pendingLeave: null }, 5]);
});

function commandSetup(
  initialOpen: boolean,
  options?: { isPageDirty?: (key: string) => boolean; beforeOpen?: () => boolean },
) {
  const warnings: { message: string; fields: Record<string, unknown> }[] = [];
  const store = createSettingsViewStore();
  if (initialOpen) store.actions.open(null);
  const commands = createSettingsCommands({
    store,
    pages: () => ["appearance", "models", "about"],
    ...(options?.isPageDirty === undefined ? {} : { isPageDirty: options.isPageDirty }),
    ...(options?.beforeOpen === undefined ? {} : { beforeOpen: options.beforeOpen }),
    logWarn: (message, fields) => warnings.push({ message, fields }),
  });
  return { commands, store, warnings };
}

test("settings.open: the four cases of open state and page", () => {
  const fromClosed = commandSetup(false);
  fromClosed.store.actions.showPage("about");
  fromClosed.commands.open(undefined);
  assert.deepEqual(fromClosed.store.getSnapshot(), { open: true, page: null, pendingLeave: null });

  const withPage = commandSetup(false);
  withPage.commands.open({ page: "models" });
  assert.deepEqual(withPage.store.getSnapshot(), { open: true, page: "models", pendingLeave: null });

  const alreadyOpen = commandSetup(true);
  alreadyOpen.store.actions.showPage("about");
  alreadyOpen.commands.open(undefined);
  alreadyOpen.commands.open({});
  assert.deepEqual(alreadyOpen.store.getSnapshot(), { open: true, page: "about", pendingLeave: null });
  alreadyOpen.commands.open({ page: "models" });
  assert.deepEqual(alreadyOpen.store.getSnapshot(), { open: true, page: "models", pendingLeave: null });

  const unknown = commandSetup(false);
  unknown.store.actions.showPage("about");
  unknown.commands.open({ page: "nope" });
  assert.deepEqual(unknown.store.getSnapshot(), { open: true, page: null, pendingLeave: null });
  assert.deepEqual(unknown.warnings, [{ message: "settings page not found", fields: { page: "nope" } }]);
});

test("settings.close is only available while the dialog is open", () => {
  const closed = commandSetup(false);
  assert.equal(closed.commands.closeEnabled(), false);
  const open = commandSetup(true);
  assert.equal(open.commands.closeEnabled(), true);
  open.commands.close();
  assert.equal(open.store.getSnapshot().open, false);
  assert.equal(open.commands.closeEnabled(), false);
});

test("page guards block dirty settings.open/close commands and respect beforeOpen", () => {
  const blocked = commandSetup(false, { beforeOpen: () => false });
  blocked.commands.open({ page: "models" });
  assert.equal(blocked.store.getSnapshot().open, false);

  let dirty = true;
  const guarded = commandSetup(true, { isPageDirty: (key) => key === "models" && dirty });
  guarded.store.actions.showPage("models");
  // Same-page open does not trigger confirmation.
  guarded.commands.open({ page: "models" });
  assert.equal(guarded.store.getSnapshot().pendingLeave, null);
  // Switching to another page requests confirmation instead of silently switching.
  guarded.commands.open({ page: "about" });
  assert.deepEqual(guarded.store.getSnapshot(), {
    open: true,
    page: "models",
    pendingLeave: { kind: "page", key: "about" },
  });
  // Closing requests confirmation and leaves the dialog open (`closeEnabled()` stays true).
  guarded.commands.close();
  assert.deepEqual(guarded.store.getSnapshot(), {
    open: true,
    page: "models",
    pendingLeave: { kind: "close" },
  });
  assert.equal(guarded.commands.closeEnabled(), true);

  dirty = false;
  guarded.commands.close();
  assert.deepEqual(guarded.store.getSnapshot(), { open: false, page: "models", pendingLeave: null });
});

test("createPageGuardRegistry isolates duplicate registrations and discards only dirty guards", () => {
  const registry = createPageGuardRegistry();
  let discardedClean = 0;
  let discardedDirty = 0;
  const shared = {
    isDirty: () => true,
    discard: () => {
      discardedDirty += 1;
    },
  };
  const offFirst = registry.register("prompts", shared);
  const offSecond = registry.register("prompts", shared);
  const offClean = registry.register("prompts", {
    isDirty: () => false,
    discard: () => {
      discardedClean += 1;
    },
  });
  // Disposing the first registration must not remove the second registration of the same guard object.
  offFirst();
  assert.equal(registry.isDirty("prompts"), true);
  registry.discard("prompts");
  assert.equal(discardedDirty, 1);
  assert.equal(discardedClean, 0);

  offSecond();
  assert.equal(registry.isDirty("prompts"), false);
  offClean();
});

test("the complete default selection is visible from the first key notification", async () => {
  const { model, loadWith } = setup();
  await loadWith({ "models.defaultModel": "before", "models.defaultProtocol": null, "models.defaultReasoning": "off" });
  const changes: unknown[] = [];
  const unsubscribe = model.source("models.defaultModel").subscribe(() => {
    changes.push([
      model.get("models.defaultModel"),
      model.get("models.defaultProtocol"),
      model.get("models.defaultReasoning"),
    ]);
  });
  model.applyChanges({
    "models.defaultModel": "after",
    "models.defaultProtocol": "openai-responses",
    "models.defaultReasoning": "high",
  });
  await Promise.resolve();
  assert.deepEqual(changes, [["after", "openai-responses", "high"]]);
  unsubscribe();
});

test("settings organize contributions by task, rank page names and locate matching rows", () => {
  const page = (key: string) => ({
    key,
    plugin: "test",
    order: 1,
    meta: { icon: "Puzzle" as const, title: "settings.view.label" as const, keywords: "settings.view.search" as const },
  });
  const t = (key: string) =>
    key === "settings.view.search" ? "profile Shell terminal" : key === "settings.view.group.access" ? "Access" : key;
  const groups = settingsDirectory(["extra-B", "permissions", "workbench", "remote", "hooks", "extra-A"].map(page), t);
  assert.deepEqual(
    groups.map((g) => [g.id, g.items.map((i) => i.key)]),
    [
      ["workspace", ["workbench"]],
      ["access", ["permissions", "remote"]],
      ["extensions", ["hooks", "extra-B", "extra-A"]],
    ],
  );
  assert.deepEqual(
    searchSettings(groups, "ＡＣＣＥＳＳ", t).map((i) => i.page.key),
    ["permissions", "remote"],
  );
  assert.deepEqual(
    searchSettings(groups, "workbench sHEll", t).map((i) => i.page.key),
    ["workbench"],
  );
  assert.equal(searchSettings(groups, "remote", t)[0]?.page.key, "remote");
  assert.equal(searchSettings(groups, "no match", t).length, 0);
  assert.ok(
    scoreSetting("终端 Shell", "交互终端默认 Shell", "内置终端", "") >
      scoreSetting("终端 Shell", "停靠位置", "内置终端", ""),
  );
  assert.ok(scoreSetting("Ctrl+Enter", "Send", "Input", "Press Ctrl+Enter to send") > 0);
});
