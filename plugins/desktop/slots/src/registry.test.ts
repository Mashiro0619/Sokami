// Tests for the slot registry, the status of `root` and the selection cache. No React: components are opaque values.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SokamiError } from "@sokami/contracts";
import { createStore, shallowEqual } from "@sokami/store";
import {
  createRegistry,
  createRootStatus,
  hookName,
  type RawEntry,
  type Registry,
  SlotsErrorCode,
} from "./registry.ts";
import { createSelection } from "./selection.ts";

const Component = (): null => null;
const tick = (): Promise<void> => Promise.resolve();

function sokamiError(fn: () => unknown, code: string): SokamiError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail("expected the call to throw");
}

/** What a slot renders: nothing while it has no declarer. */
function rendered(registry: Registry, slot: string): (string | null)[] {
  const state = registry.source.getSnapshot().get(slot);
  if (state?.declaredBy === undefined) return [];
  return state.entries.map((entry) => entry.id ?? entry.key ?? null);
}

function ids(registry: Registry, slot: string): (string | undefined)[] {
  return registry
    .entries(slot)
    .getSnapshot()
    .map((info) => info.id ?? info.key);
}

/** A registry in which plugin `shell` took `root` and declared one slot of each kind. */
function withShell(): Registry {
  const registry = createRegistry();
  registry.register("shell", { name: "root", children: { one: "single", many: "list", pick: "keyed" } }, Component);
  return registry;
}

test("a list is ordered by order, then by id in code unit order, whatever the order of registration", () => {
  const registry = withShell();
  const entries: RawEntry[] = [
    { name: "many", id: "b", order: 20 },
    { name: "many", id: "z", order: 10 },
    { name: "many", id: "a", order: 20 },
    { name: "many", id: "B", order: 20 },
    { name: "many", id: "none" },
    { name: "many", id: "ä", order: 20 },
  ];
  for (const entry of entries) registry.register("p", entry, Component);
  assert.deepEqual(rendered(registry, "many"), ["none", "z", "B", "a", "b", "ä"]);
  assert.deepEqual(ids(registry, "many"), ["none", "z", "B", "a", "b", "ä"]);
});

test("a single slot takes one entry, a list one entry per id, a keyed slot one per key", () => {
  const registry = withShell();
  registry.register("first", { name: "one" }, Component);
  registry.register("first", { name: "many", id: "a" }, Component);
  registry.register("first", { name: "pick", key: "text" }, Component);
  const before = registry.source.getSnapshot();

  const occupied = sokamiError(
    () => registry.register("second", { name: "one" }, Component),
    SlotsErrorCode.singleOccupied,
  );
  assert.deepEqual(occupied.details, { slot: "one", occupiedBy: "first", plugin: "second" });
  const id = sokamiError(
    () => registry.register("second", { name: "many", id: "a" }, Component),
    SlotsErrorCode.duplicateId,
  );
  assert.deepEqual(id.details, { slot: "many", id: "a", registeredBy: "first", plugin: "second" });
  const key = sokamiError(
    () => registry.register("second", { name: "pick", key: "text", order: 5 }, Component),
    SlotsErrorCode.duplicateKey,
  );
  assert.deepEqual(key.details, { slot: "pick", key: "text", registeredBy: "first", plugin: "second" });
  const root = sokamiError(
    () => registry.register("second", { name: "root" }, Component),
    SlotsErrorCode.singleOccupied,
  );
  assert.deepEqual(root.details, { slot: "root", occupiedBy: "shell", plugin: "second" });
  assert.equal(registry.source.getSnapshot(), before, "a failed registration changes nothing");

  registry.register("second", { name: "many", id: "b" }, Component);
  registry.register("second", { name: "pick", key: "image" }, Component);
  assert.deepEqual(rendered(registry, "many"), ["a", "b"]);
});

test("a slot has one declarer, and root is declared by the renderer", () => {
  const registry = withShell();
  const before = registry.source.getSnapshot();
  const taken = sokamiError(
    () => registry.register("other", { name: "many", id: "x", children: { one: "single" } }, Component),
    SlotsErrorCode.alreadyDeclared,
  );
  assert.deepEqual(taken.details, { slot: "one", declaredBy: "shell", plugin: "other" });
  const root = sokamiError(
    () => registry.register("other", { name: "many", id: "x", children: { root: "single" } }, Component),
    SlotsErrorCode.alreadyDeclared,
  );
  assert.deepEqual(root.details, { slot: "root", declaredBy: "slots", plugin: "other" });
  // The same plugin declaring a slot twice is the same error.
  sokamiError(
    () => registry.register("shell", { name: "many", id: "y", children: { pick: "keyed" } }, Component),
    SlotsErrorCode.alreadyDeclared,
  );
  assert.equal(registry.source.getSnapshot(), before);
});

test("an entry whose shape does not fit the slot is refused in all three places", () => {
  const registry = withShell();
  // Against the declared kind.
  const declared = sokamiError(
    () => registry.register("p", { name: "one", id: "a" }, Component),
    SlotsErrorCode.kindMismatch,
  );
  assert.deepEqual(declared.details, { slot: "one", expected: "single", actual: "list", plugin: "p" });
  sokamiError(() => registry.register("p", { name: "many" }, Component), SlotsErrorCode.kindMismatch);
  sokamiError(() => registry.register("p", { name: "pick", id: "a" }, Component), SlotsErrorCode.kindMismatch);

  // Against the entries already waiting in a slot nobody declares.
  registry.register("p", { name: "later", id: "a" }, Component);
  const waiting = sokamiError(
    () => registry.register("q", { name: "later", key: "k" }, Component),
    SlotsErrorCode.kindMismatch,
  );
  assert.deepEqual(waiting.details, { slot: "later", expected: "list", actual: "keyed", plugin: "q" });
  // Two plugins and an undeclared single slot: the second one fails in its own register().
  registry.register("p", { name: "alone" }, Component);
  sokamiError(() => registry.register("q", { name: "alone" }, Component), SlotsErrorCode.singleOccupied);

  // A declaration against the entries waiting in that slot.
  const declaring = sokamiError(
    () => registry.register("q", { name: "many", id: "d", children: { later: "keyed" } }, Component),
    SlotsErrorCode.kindMismatch,
  );
  assert.deepEqual(declaring.details, { slot: "later", expected: "list", actual: "keyed", plugin: "q" });
  assert.deepEqual(rendered(registry, "many"), []);
});

test("an entry waits for its declarer, and goes back to waiting when the declarer leaves", () => {
  const registry = createRegistry();
  registry.register("sessions", { name: "sidebar", id: "sessions", order: 20 }, Component);
  registry.register("projects", { name: "sidebar", id: "projects", order: 10 }, Component);
  registry.register("theme", { name: "page", key: "appearance" }, Component);
  assert.deepEqual(rendered(registry, "sidebar"), []);
  assert.deepEqual(ids(registry, "sidebar"), ["projects", "sessions"], "entries() includes waiting entries");
  assert.deepEqual(registry.undeclared(), [
    { slot: "page", entry: "appearance", plugin: "theme" },
    { slot: "sidebar", entry: "projects", plugin: "projects" },
    { slot: "sidebar", entry: "sessions", plugin: "sessions" },
  ]);

  const undoShell = registry.register("shell", { name: "root", children: { sidebar: "list" } }, Component);
  assert.deepEqual(rendered(registry, "sidebar"), ["projects", "sessions"]);
  assert.deepEqual(registry.undeclared(), [{ slot: "page", entry: "appearance", plugin: "theme" }]);

  undoShell();
  assert.deepEqual(rendered(registry, "sidebar"), []);
  assert.deepEqual(ids(registry, "sidebar"), ["projects", "sessions"]);
  assert.equal(registry.undeclared().length, 3);
  assert.deepEqual(rendered(registry, "root"), []);

  registry.register("shell", { name: "root", children: { sidebar: "list", page: "keyed" } }, Component);
  assert.deepEqual(rendered(registry, "sidebar"), ["projects", "sessions"]);
  assert.deepEqual(registry.undeclared(), []);
  // A waiting single entry is reported with a null entry.
  registry.register("x", { name: "nowhere" }, Component);
  assert.deepEqual(registry.undeclared(), [{ slot: "nowhere", entry: null, plugin: "x" }]);
});

test("undoing removes the entry and its declarations, and may be called again", () => {
  const registry = withShell();
  const undo = registry.register("p", { name: "many", id: "a", children: { inner: "single" } }, Component);
  registry.register("q", { name: "inner" }, Component);
  assert.deepEqual(rendered(registry, "inner"), [null]);
  undo();
  const after = registry.source.getSnapshot();
  assert.deepEqual(rendered(registry, "many"), []);
  assert.deepEqual(rendered(registry, "inner"), []);
  assert.equal(after.get("inner")?.entries.length, 1, "the entry of the undeclared slot stays");
  undo();
  assert.equal(registry.source.getSnapshot(), after);
  // The id is free again, and so is the declaration.
  registry.register("r", { name: "many", id: "a", children: { inner: "single" } }, Component);
  assert.deepEqual(rendered(registry, "inner"), [null]);
});

test("inject runs once, its values are copied, and a throwing inject registers nothing", () => {
  const registry = withShell();
  let calls = 0;
  const onAdd = (): void => {};
  const projects = createStore<string[]>([]);
  const byId = (_id: string) => projects;
  const returned = { onAdd, label: "x", sources: { projects, item: byId } };
  registry.register(
    "p",
    {
      name: "many",
      id: "a",
      inject: () => {
        calls += 1;
        return returned;
      },
    },
    Component,
  );
  assert.equal(calls, 1);
  returned.label = "changed later";
  const entry = registry.source.getSnapshot().get("many")?.entries[0];
  assert.deepEqual(entry?.props, { onAdd, label: "x" });
  assert.deepEqual(Object.keys(entry?.sources ?? {}), ["projects", "item"]);
  assert.equal(entry?.sources.projects, projects);

  const before = registry.source.getSnapshot();
  const boom = new Error("inject broke");
  assert.throws(
    () =>
      registry.register(
        "q",
        {
          name: "many",
          id: "b",
          children: { fresh: "single" },
          inject: () => {
            throw boom;
          },
        },
        Component,
      ),
    (error) => error === boom,
  );
  assert.equal(registry.source.getSnapshot(), before);
  assert.equal(before.get("fresh"), undefined, "the slots of the failed entry are not declared");
});

test("reserved prop names and invalid sources are refused", () => {
  const registry = withShell();
  const source = createStore(0);
  for (const prop of ["t", "renderSlot", "useStore", "actions", "useProjects"]) {
    const error = sokamiError(
      () =>
        registry.register(
          "p",
          { name: "many", id: "a", inject: () => ({ [prop]: 1, sources: { projects: source } }) },
          Component,
        ),
      SlotsErrorCode.reservedProp,
    );
    assert.deepEqual(error.details, { slot: "many", prop, plugin: "p" });
  }
  for (const value of [1, null, "text", {}, { getSnapshot: () => 0 }, { subscribe: () => () => {} }]) {
    const error = sokamiError(
      () => registry.register("p", { name: "many", id: "a", inject: () => ({ sources: { bad: value } }) }, Component),
      SlotsErrorCode.invalidSource,
    );
    assert.deepEqual(error.details, { slot: "many", source: "bad", plugin: "p" });
  }
  assert.deepEqual(rendered(registry, "many"), []);
  // A prop that merely starts with `use` is fine when no source generates that hook.
  registry.register(
    "p",
    { name: "many", id: "a", inject: () => ({ useful: 1, sources: { projects: source } }) },
    Component,
  );
  assert.equal(hookName("projects"), "useProjects");
  assert.equal(hookName("sessionList"), "useSessionList");
  assert.equal(hookName("item"), "useItem");
});

test("bind runs once per successful registration and its result is kept on the entry", () => {
  const seen: string[] = [];
  const registry = createRegistry({
    bind: (entry) => {
      seen.push(`${entry.slot}:${entry.id ?? ""}`);
      return { tag: entry.serial };
    },
  });
  registry.register("p", { name: "many", id: "a" }, Component);
  sokamiError(() => registry.register("p", { name: "many", id: "a" }, Component), SlotsErrorCode.duplicateId);
  registry.register("p", { name: "many", id: "b" }, Component);
  assert.deepEqual(seen, ["many:a", "many:b"]);
  const entries = registry.source.getSnapshot().get("many")?.entries ?? [];
  assert.deepEqual(
    entries.map((entry) => entry.bound),
    entries.map((entry) => ({ tag: entry.serial })),
  );
  assert.notEqual(entries[0]?.serial, entries[1]?.serial);
});

test("entries() is ordered, stable by reference, and the same source for the same name", () => {
  const registry = withShell();
  const source = registry.entries("pick");
  assert.equal(registry.entries("pick"), source);
  const empty = source.getSnapshot();
  assert.deepEqual(empty, []);
  registry.register("theme", { name: "pick", key: "appearance", order: 10, meta: { title: "外观" } }, Component);
  const undoAbout = registry.register(
    "shell",
    { name: "pick", key: "about", order: 90, meta: { title: "关于" } },
    Component,
  );
  const two = source.getSnapshot();
  assert.deepEqual(two, [
    { order: 10, meta: { title: "外观" }, plugin: "theme", key: "appearance" },
    { order: 90, meta: { title: "关于" }, plugin: "shell", key: "about" },
  ]);
  assert.equal(source.getSnapshot(), two);
  // A change of another slot leaves this snapshot alone.
  registry.register("p", { name: "many", id: "a" }, Component);
  assert.equal(source.getSnapshot(), two);
  // An entry that did not change keeps its summary.
  registry.register("models", { name: "pick", key: "models", order: 50, meta: { title: "模型" } }, Component);
  const three = source.getSnapshot();
  assert.deepEqual(
    three.map((info) => info.key),
    ["appearance", "models", "about"],
  );
  assert.equal(three[0], two[0]);
  assert.equal(three[2], two[1]);
  undoAbout();
  assert.equal(source.getSnapshot()[0], two[0]);
  // A single entry has order 0 and neither id nor key; a slot without meta reports undefined.
  registry.register("p", { name: "one" }, Component);
  assert.deepEqual(registry.entries("one").getSnapshot(), [{ order: 0, meta: undefined, plugin: "p" }]);
  assert.equal(registry.entries("nothing").getSnapshot(), empty);
});

test("several changes within one microtask notify once, and entries() only for its own slot", async () => {
  const registry = withShell();
  await tick();
  let all = 0;
  let many = 0;
  let pick = 0;
  registry.source.subscribe(() => {
    all += 1;
  });
  registry.entries("many").subscribe(() => {
    many += 1;
  });
  registry.entries("pick").subscribe(() => {
    pick += 1;
  });
  const undo = registry.register("p", { name: "many", id: "a" }, Component);
  registry.register("p", { name: "many", id: "b" }, Component);
  registry.register("p", { name: "one" }, Component);
  assert.equal(all, 0, "the notification is deferred");
  assert.deepEqual(rendered(registry, "many"), ["a", "b"], "the snapshot is not");
  await tick();
  assert.deepEqual([all, many, pick], [1, 1, 0]);
  undo();
  undo();
  await tick();
  assert.deepEqual([all, many, pick], [2, 2, 0]);
});

test("the status of root follows the entry, the first commit and failures", () => {
  const status = createRootStatus();
  const seen: string[] = [];
  status.source.subscribe(() => void seen.push(status.source.getSnapshot().state));
  const empty = status.source.getSnapshot();
  assert.deepEqual(empty, { state: "empty" });
  status.entryChanged(false);
  status.mounted();
  assert.equal(status.source.getSnapshot(), empty, "nothing mounts without an entry");
  status.entryChanged(true);
  const pending = status.source.getSnapshot();
  status.entryChanged(true);
  assert.equal(status.source.getSnapshot(), pending);
  status.mounted();
  status.mounted();
  status.entryChanged(true);
  assert.deepEqual(status.source.getSnapshot(), { state: "mounted" });
  const boom = new Error("render broke");
  status.failed(boom);
  assert.deepEqual(status.source.getSnapshot(), { state: "failed", error: boom });
  status.mounted();
  status.entryChanged(true);
  assert.equal(status.source.getSnapshot().state, "failed", "a failed root stays failed until its entry goes");
  status.entryChanged(false);
  status.entryChanged(true);
  assert.deepEqual(seen, ["pending", "mounted", "failed", "empty", "pending"]);
});

test("a selection keeps its reference while the snapshot and selector are the same, or the result is equal", () => {
  const select = createSelection<{ items: number[]; other: number }>();
  let calls = 0;
  const even = (state: { items: number[] }): number[] => {
    calls += 1;
    return state.items.filter((n) => n % 2 === 0);
  };
  const first = { items: [1, 2, 3, 4], other: 0 };
  const a = select(first, even, shallowEqual);
  assert.deepEqual(a, [2, 4]);
  assert.equal(select(first, even, shallowEqual), a);
  assert.equal(calls, 1, "same snapshot, same selector: the selector is not called again");

  // A new snapshot with an equal result keeps the old reference.
  const b = select({ items: [1, 2, 3, 4], other: 1 }, even, shallowEqual);
  assert.equal(b, a);
  assert.equal(calls, 2);
  // A new selector function on every render, with an equal result, keeps it as well.
  assert.equal(
    select(first, (state) => state.items.filter((n) => n % 2 === 0), shallowEqual),
    a,
  );
  // Without an equality function a new array is a new result.
  assert.notEqual(
    select(first, (state) => state.items.filter((n) => n % 2 === 0)),
    a,
  );
  // A different result replaces it.
  const c = select({ items: [2], other: 1 }, even, shallowEqual);
  assert.deepEqual(c, [2]);
  assert.notEqual(c, a);

  // The identity selector returns the snapshot itself.
  const whole = createSelection<{ n: number }>();
  const snapshot = { n: 1 };
  const identity = <T>(value: T): T => value;
  assert.equal(whole(snapshot, identity), snapshot);
  assert.equal(whole(snapshot, identity), snapshot);
});

test("assertDeclared authorizes only slots declared by the calling plugin with matching kind", () => {
  const registry = withShell();

  // Declaring plugin (`shell`) succeeds for its own declared slots.
  assert.deepEqual(registry.assertDeclared("shell", { one: "single", many: "list" }), { one: true, many: true });

  // Another plugin cannot authorize slots declared by `shell`.
  sokamiError(() => registry.assertDeclared("other", { one: "single" }), SlotsErrorCode.notDeclared);
  // Kind mismatch is also rejected.
  sokamiError(() => registry.assertDeclared("shell", { one: "list" }), SlotsErrorCode.notDeclared);
  // Undeclared slots are rejected.
  sokamiError(() => registry.assertDeclared("shell", { missing: "single" }), SlotsErrorCode.notDeclared);
});
