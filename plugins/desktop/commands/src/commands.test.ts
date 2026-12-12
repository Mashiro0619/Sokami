// Tests for the desktop plugin `commands`: key bindings, the dispatch decision, and the registry without the DOM.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SokamiError } from "@sokami/contracts";
import { createStore } from "@sokami/store";
import { shortcutLabel } from "@sokami/ui-desktop/lib/keyboard";
import { type CoreOptions, createCore, type StoredCommand } from "./core.ts";
import { type DispatchInput, decideDispatch } from "./dispatch.ts";
import { isPlainKey, isReservedKey, type KeyEventLike, keyFromEvent, parseKey } from "./keys.ts";

function keyEvent(fields: Partial<Omit<KeyEventLike, "getModifierState">> & { altGraph?: boolean }): KeyEventLike {
  const { altGraph = false, ...rest } = fields;
  return {
    key: "",
    code: "",
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    metaKey: false,
    ...rest,
    getModifierState: (name) => name === "AltGraph" && altGraph,
  };
}

test("parseKey accepts the canonical form only", () => {
  for (const key of ["Ctrl+N", "Ctrl+Shift+C", "F2", "Esc", "Delete", "Ctrl+,", "Ctrl+Alt+Shift+=", "Alt+`", "9"]) {
    assert.notEqual(parseKey(key), null, key);
  }
  assert.deepEqual(parseKey("Ctrl+Shift+C"), { ctrl: true, alt: false, shift: true, name: "C" });
  for (const key of [
    "ctrl+n",
    "Ctrl+n",
    "Shift+Ctrl+C",
    "Escape",
    "Ctrl+<",
    "Ctrl+Ctrl+N",
    "Meta+N",
    "Ctrl+",
    "+",
    "",
  ]) {
    assert.equal(parseKey(key), null, key);
  }
});

test("reserved keys: what controls, the system and the application menu use", () => {
  for (const key of [
    "Tab",
    "Shift+Tab",
    "Enter",
    "Shift+Enter",
    "Space",
    "Up",
    "Shift+Left",
    "Ctrl+C",
    "Ctrl+Shift+Z",
  ]) {
    assert.equal(isReservedKey(key), true, key);
  }
  for (const key of ["Alt+F4", "Ctrl+R", "Ctrl+Shift+I", "F12"]) assert.equal(isReservedKey(key), true, key);
  for (const key of ["Ctrl+Enter", "Alt+Up", "Ctrl+Tab", "Esc", "Delete", "F2", "Ctrl+N", "Ctrl+Shift+C", "Ctrl+,"]) {
    assert.equal(isReservedKey(key), false, key);
  }
});

test("plain keys are the ones an editable control keeps", () => {
  for (const key of ["A", "Shift+A", "1", "Backspace", "Delete", "Home", "Shift+End", ","]) {
    assert.equal(isPlainKey(key), true, key);
  }
  for (const key of ["Esc", "F2", "Shift+F2", "Ctrl+N", "Alt+A", "Ctrl+Delete"])
    assert.equal(isPlainKey(key), false, key);
});

test("keyFromEvent: character keys by code, named keys by key", () => {
  // Shift changes event.key of a character key; the code stays.
  assert.equal(keyFromEvent(keyEvent({ key: "<", code: "Comma", ctrlKey: true, shiftKey: true })), "Ctrl+Shift+,");
  assert.equal(keyFromEvent(keyEvent({ key: ",", code: "Comma", ctrlKey: true })), "Ctrl+,");
  assert.equal(keyFromEvent(keyEvent({ key: "C", code: "KeyC", ctrlKey: true, shiftKey: true })), "Ctrl+Shift+C");
  // Another layout: the key is not a Latin letter, the code is.
  assert.equal(keyFromEvent(keyEvent({ key: "т", code: "KeyN", ctrlKey: true })), "Ctrl+N");
  assert.equal(keyFromEvent(keyEvent({ key: " ", code: "Space", ctrlKey: true })), "Ctrl+Space");
  assert.equal(keyFromEvent(keyEvent({ key: "Escape", code: "Escape" })), "Esc");
  assert.equal(keyFromEvent(keyEvent({ key: "ArrowUp", code: "ArrowUp", altKey: true })), "Alt+Up");
  assert.equal(keyFromEvent(keyEvent({ key: "F2", code: "F2" })), "F2");
  // The numeric keypad: Enter, navigation keys with NumLock off, and Numpad codes with NumLock on.
  assert.equal(keyFromEvent(keyEvent({ key: "Enter", code: "NumpadEnter", ctrlKey: true })), "Ctrl+Enter");
  assert.equal(keyFromEvent(keyEvent({ key: "Home", code: "Numpad7" })), "Home");
  assert.equal(keyFromEvent(keyEvent({ key: "Delete", code: "NumpadDecimal" })), "Delete");
  assert.equal(keyFromEvent(keyEvent({ key: "7", code: "Numpad7" })), "Numpad7");
  assert.equal(keyFromEvent(keyEvent({ key: "+", code: "NumpadAdd", ctrlKey: true })), "Ctrl+NumpadAdd");
});

test("keyFromEvent: no binding for modifiers alone, dead keys, Meta and AltGr", () => {
  assert.equal(keyFromEvent(keyEvent({ key: "Control", code: "ControlLeft", ctrlKey: true })), null);
  assert.equal(keyFromEvent(keyEvent({ key: "Shift", code: "ShiftRight", shiftKey: true })), null);
  assert.equal(keyFromEvent(keyEvent({ key: "Dead", code: "IntlBackslash" })), null);
  assert.equal(keyFromEvent(keyEvent({ key: "n", code: "KeyN", metaKey: true })), null);
  assert.equal(keyFromEvent(keyEvent({ key: "@", code: "KeyQ", ctrlKey: true, altKey: true, altGraph: true })), null);
});

function dispatch(
  fields: Partial<DispatchInput>,
  candidates: { id: string; enabled: boolean; allowInModal?: boolean }[] = [],
) {
  let asked = 0;
  const decision = decideDispatch({
    defaultPrevented: false,
    composing: false,
    modalOpen: false,
    key: "Ctrl+N",
    editable: false,
    repeat: false,
    candidates: () => {
      asked += 1;
      return candidates;
    },
    ...fields,
  });
  return { decision, asked };
}

test("dispatch: every step that ends it leaves the event alone and does not ask the commands", () => {
  const one = [{ id: "a.run", enabled: true }];
  for (const fields of [
    { defaultPrevented: true },
    { composing: true },
    { key: null },
    { editable: true, key: "Delete" },
    { editable: true, key: "Shift+A" },
    { editable: true, key: "Numpad7" },
  ]) {
    assert.deepEqual(dispatch(fields, one), { decision: { action: "pass" }, asked: 0 }, JSON.stringify(fields));
  }
});

test("dispatch: when a modal is open, only allowInModal commands run", () => {
  assert.deepEqual(dispatch({ modalOpen: true }, [{ id: "a.run", enabled: true }]).decision, { action: "pass" });
  assert.deepEqual(
    dispatch({ modalOpen: true, key: "Ctrl+K" }, [
      { id: "a.normal", enabled: true },
      { id: "b.modal", enabled: true, allowInModal: true },
    ]).decision,
    { action: "run", key: "Ctrl+K", command: "b.modal", enabled: ["b.modal"] },
  );
});

test("dispatch: no command, or none enabled, leaves the event alone", () => {
  assert.deepEqual(dispatch({}, []).decision, { action: "pass" });
  assert.deepEqual(dispatch({}, [{ id: "a.run", enabled: false }]).decision, { action: "pass" });
});

test("dispatch: an enabled command runs, also from an editable control when the key is not a plain one", () => {
  const one = [{ id: "a.run", enabled: true }];
  const run = { action: "run", key: "Ctrl+N", command: "a.run", enabled: ["a.run"] };
  assert.deepEqual(dispatch({}, one).decision, run);
  assert.deepEqual(dispatch({ editable: true }, one).decision, run);
  assert.deepEqual(dispatch({ editable: true, key: "Esc" }, one).decision, { ...run, key: "Esc" });
  assert.deepEqual(dispatch({ editable: true, key: "F2" }, one).decision, { ...run, key: "F2" });
  // A plain key outside an editable control is a command key like any other.
  assert.deepEqual(dispatch({ key: "Delete" }, one).decision, { ...run, key: "Delete" });
});

test("dispatch: a repeated key is prevented and not run; the first enabled command wins a conflict", () => {
  assert.deepEqual(dispatch({ repeat: true }, [{ id: "a.run", enabled: true }]).decision, { action: "prevent" });
  assert.deepEqual(dispatch({ repeat: true }, [{ id: "a.run", enabled: false }]).decision, { action: "pass" });
  assert.deepEqual(
    dispatch({ key: "Esc" }, [
      { id: "a.stop", enabled: false },
      { id: "b.close", enabled: true },
      { id: "c.close", enabled: true },
    ]).decision,
    { action: "run", key: "Esc", command: "b.close", enabled: ["b.close", "c.close"] },
  );
});

function setup() {
  const errors: { message: string; fields: Record<string, unknown> }[] = [];
  const locale = createStore("zh-CN", { notify: "sync" });
  const titles = new Map<string, string>([["a.command.run", "运行"]]);
  const options: CoreOptions = {
    t: (key) => titles.get(key) ?? key,
    locale,
    logError: (message, fields) => errors.push({ message, fields }),
  };
  return { core: createCore(options), errors, locale, titles };
}

function command(fields: Partial<StoredCommand> = {}): StoredCommand {
  return { id: "a.run", title: "a.command.run", run: () => {}, ...fields };
}

function codeOf(action: () => unknown): { code: string; details: unknown } {
  try {
    action();
  } catch (error) {
    assert.ok(error instanceof SokamiError);
    return { code: error.code, details: error.details };
  }
  throw new Error("did not throw");
}

test("register: a duplicate id, an invalid key and a reserved key throw and change nothing", async () => {
  const { core } = setup();
  const undo = core.register("alpha", command());
  assert.deepEqual(
    codeOf(() => core.register("beta", command())),
    { code: "commands.duplicate_id", details: { id: "a.run", registeredBy: "alpha", plugin: "beta" } },
  );
  for (const key of ["ctrl+n", "Escape", "Shift+Ctrl+C"]) {
    assert.deepEqual(
      codeOf(() => core.register("beta", command({ id: "b.run", keys: ["Ctrl+N", key] }))),
      { code: "commands.invalid_key", details: { id: "b.run", key } },
    );
  }
  assert.deepEqual(
    codeOf(() => core.register("beta", command({ id: "b.run", keys: ["F2", "F2"] }))),
    { code: "commands.invalid_key", details: { id: "b.run", key: "F2" } },
  );
  assert.deepEqual(
    codeOf(() => core.register("beta", command({ id: "b.run", keys: ["Ctrl+C"] }))),
    { code: "commands.reserved_key", details: { id: "b.run", key: "Ctrl+C" } },
  );
  assert.equal(await core.run("b.run", undefined), "missing");
  assert.deepEqual(core.candidates("Ctrl+N"), []);

  // Undone, the id is free again; undoing twice does not remove the new registration.
  undo();
  core.register("beta", command());
  undo();
  assert.equal(await core.run("a.run", undefined), "done");
});

test("run: the four results; the handler is called before run returns", async () => {
  const { core, errors } = setup();
  const calls: unknown[] = [];
  core.register("alpha", command({ run: (args) => void calls.push(args) }));
  const pending = core.run("a.run", { n: 1 });
  // A copy: assert.deepEqual narrows the type of the variable it is given.
  assert.deepEqual([...calls], [{ n: 1 }]);
  assert.equal(await pending, "done");
  assert.equal(await core.run("nope.run", undefined), "missing");

  let allowed = false;
  core.register("alpha", command({ id: "a.gated", enabled: () => allowed, run: () => void calls.push("gated") }));
  assert.equal(await core.run("a.gated", undefined), "disabled");
  allowed = true;
  assert.equal(await core.run("a.gated", undefined), "done");
  assert.deepEqual(calls, [{ n: 1 }, "gated"]);
  assert.deepEqual(errors, []);

  const boom = new Error("boom");
  core.register(
    "alpha",
    command({
      id: "a.throws",
      run: () => {
        throw boom;
      },
    }),
  );
  core.register("alpha", command({ id: "a.rejects", run: () => Promise.reject(boom) }));
  core.register(
    "alpha",
    command({
      id: "a.badCondition",
      enabled: () => {
        throw boom;
      },
    }),
  );
  assert.equal(await core.run("a.throws", undefined), "failed");
  assert.equal(await core.run("a.rejects", undefined), "failed");
  assert.equal(await core.run("a.badCondition", undefined), "failed");
  assert.deepEqual(errors, [
    { message: "command failed", fields: { command: "a.throws", phase: "run", error: boom } },
    { message: "command failed", fields: { command: "a.rejects", phase: "run", error: boom } },
    { message: "command failed", fields: { command: "a.badCondition", phase: "enabled", error: boom } },
  ]);
});

test("run: the promise settles after the handler's promise", async () => {
  const { core } = setup();
  let finish: () => void = () => {};
  core.register(
    "alpha",
    command({
      run: () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    }),
  );
  let settled = false;
  const pending = core.run("a.run", undefined).then((result) => {
    settled = true;
    return result;
  });
  await Promise.resolve();
  await Promise.resolve();
  assert.equal(settled, false);
  finish();
  assert.equal(await pending, "done");
});

test("state: follows registration, watch and the locale; the reference stays while nothing changed", () => {
  const { core, locale, titles } = setup();
  const flag = createStore(false, { notify: "sync" });
  const state = core.state("a.run", undefined);
  assert.deepEqual(state.getSnapshot(), { registered: false, enabled: false, title: null, keys: [] });

  let notified = 0;
  const off = state.subscribe(() => {
    notified += 1;
  });
  const undo = core.register(
    "alpha",
    command({ keys: ["Ctrl+N", "F2"], enabled: () => flag.getSnapshot(), watch: [flag] }),
  );
  assert.equal(notified, 1);
  const first = state.getSnapshot();
  assert.deepEqual(first, { registered: true, enabled: false, title: "运行", keys: ["Ctrl+N", "F2"] });

  flag.set(true);
  assert.equal(notified, 2);
  assert.equal(state.getSnapshot().enabled, true);
  const second = state.getSnapshot();
  assert.equal(state.getSnapshot(), second);

  // The locale notifies: the title is read again; nothing else changed, so one notification for the new title only.
  titles.set("a.command.run", "Run");
  locale.set("en");
  assert.equal(notified, 3);
  assert.equal(state.getSnapshot().title, "Run");
  locale.set("zh-CN");
  assert.equal(notified, 3);

  // Undone and registered again: the same source goes on, and watches the new registration's sources.
  undo();
  assert.equal(notified, 4);
  assert.equal(state.getSnapshot().registered, false);
  flag.set(false);
  assert.equal(notified, 4);
  const other = createStore(true, { notify: "sync" });
  core.register("alpha", command({ enabled: () => other.getSnapshot(), watch: [other] }));
  assert.equal(notified, 5);
  assert.deepEqual(state.getSnapshot(), { registered: true, enabled: true, title: "Run", keys: [] });
  other.set(false);
  assert.equal(notified, 6);
  off();
  other.set(true);
  assert.equal(notified, 6);
});

test("state: without subscribers nothing is subscribed and the snapshot is computed on demand", () => {
  const { core, errors } = setup();
  let subscriptions = 0;
  let value = false;
  const watched = {
    getSnapshot: () => value,
    subscribe: () => {
      subscriptions += 1;
      return () => {
        subscriptions -= 1;
      };
    },
  };
  core.register("alpha", command({ enabled: () => value, watch: [watched] }));
  const state = core.state("a.run", undefined);
  const before = state.getSnapshot();
  assert.equal(before.enabled, false);
  assert.equal(state.getSnapshot(), before);
  assert.equal(subscriptions, 0);
  value = true;
  assert.equal(state.getSnapshot().enabled, true);

  const off = state.subscribe(() => {});
  assert.equal(subscriptions, 1);
  off();
  off();
  assert.equal(subscriptions, 0);

  // The arguments given to state() reach the condition; a condition that throws is not enabled, and logged.
  core.register("alpha", command({ id: "a.byArgs", enabled: (args) => args === "yes" }));
  assert.equal(core.state("a.byArgs", "yes").getSnapshot().enabled, true);
  assert.equal(core.state("a.byArgs", "no").getSnapshot().enabled, false);
  core.register(
    "alpha",
    command({
      id: "a.bad",
      enabled: () => {
        throw new Error("bad");
      },
    }),
  );
  assert.equal(core.state("a.bad", undefined).getSnapshot().enabled, false);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]?.fields.phase, "enabled");
});

test("candidates: the commands on a key in the order of registration, evaluated without arguments", () => {
  const { core } = setup();
  core.register("alpha", command({ id: "a.stop", keys: ["Esc"], enabled: (args) => args === undefined }));
  core.register("beta", command({ id: "b.close", keys: ["Esc", "F2"], enabled: () => false }));
  core.register("beta", command({ id: "b.other", keys: ["Ctrl+N"] }));
  assert.deepEqual(core.candidates("Esc"), [
    { id: "a.stop", enabled: true },
    { id: "b.close", enabled: false },
  ]);
  assert.deepEqual(core.candidates("F2"), [{ id: "b.close", enabled: false }]);
  assert.deepEqual(core.candidates("Ctrl+B"), []);
});

test("Cmd is the macOS primary modifier, keeping conflict detection and storage canonical", () => {
  const cmd = keyEvent({ key: "k", code: "KeyK", metaKey: true });
  const ctrl = keyEvent({ key: "k", code: "KeyK", ctrlKey: true });
  assert.equal(keyFromEvent(cmd, true), "Ctrl+K");
  assert.equal(keyFromEvent(cmd, false), null);
  assert.equal(keyFromEvent(ctrl, true), null);
  assert.equal(keyFromEvent(ctrl, false), "Ctrl+K");
  assert.equal(keyFromEvent({ ...cmd, ctrlKey: true }, true), null);
  assert.equal(keyFromEvent({ ...cmd, key: "c", code: "KeyC" }, true), "Ctrl+C");
  assert.equal(keyFromEvent({ ...cmd, getModifierState: () => true }, true), null);
  assert.equal(shortcutLabel("Ctrl+Alt+Shift+K", true), "Cmd+Option+Shift+K");
  assert.equal(shortcutLabel("Ctrl+Alt+Shift+K", false), "Ctrl+Alt+Shift+K");
});
