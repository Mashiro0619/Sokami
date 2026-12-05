// Tests for `@sokami/desktop-panel`: per-project scopes, tab lifecycle, close guards, layout persistence, and pruning.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectId } from "@sokami/contracts";
import { MAX_TAB_PARAMS_BYTES, type PersistedPanelLayout, sanitizePersistedParams } from "./settings.ts";
import { createPanelModel, NEW_TAB_KEY, NEW_TAB_KIND, panelTabId, parsePanelTabId } from "./store.ts";
import type { PanelKindDefinition, PanelScope } from "./types.ts";

const PRJ_A = "prj_01aaaaaaaaaaaaaaaaaaaaaaaaaa" as ProjectId;
const PRJ_B = "prj_01bbbbbbbbbbbbbbbbbbbbbbbbbb" as ProjectId;

const SCOPE_A: PanelScope = {
  scopeId: PRJ_A,
  projectId: PRJ_A,
  projectPath: "D:\\work\\alpha",
  projectName: "alpha",
  workspacePath: "D:\\work\\alpha",
  sessionId: null,
};

const SCOPE_B: PanelScope = {
  scopeId: PRJ_B,
  projectId: PRJ_B,
  projectPath: "D:\\work\\beta",
  projectName: "beta",
  workspacePath: "D:\\work\\beta",
  sessionId: null,
};

const FAKE_KIND: PanelKindDefinition = {
  kind: "files.editor",
  icon: "FileCode2",
  title: (params) => String(params.name ?? "file"),
  component: () => null,
};

test("panelTabId and parsePanelTabId preserve Windows paths containing colons and backslashes", () => {
  const id = panelTabId("files.editor", "D:\\Project\\Sokami\\src\\index.ts");
  assert.deepEqual(parsePanelTabId(id), {
    kind: "files.editor",
    key: "D:\\Project\\Sokami\\src\\index.ts",
  });
});

test("tabs are isolated per project scope and switching scopes swaps tabs and active tab", () => {
  let reveals = 0;
  const model = createPanelModel({
    onReveal: () => {
      reveals += 1;
    },
  });
  model.registerKind(FAKE_KIND);
  model.setScope(SCOPE_A);

  model.open({ kind: "files.editor", key: "D:\\work\\alpha\\a.ts", params: { name: "a.ts" } });
  model.open({ kind: "files.editor", key: "D:\\work\\alpha\\b.ts", params: { name: "b.ts" } });
  assert.equal(reveals, 2);
  assert.equal(model.tabsSource.getSnapshot().length, 2);
  assert.equal(model.activeTabSource.getSnapshot()?.key, "D:\\work\\alpha\\b.ts");

  // Re-opening an existing tab activates it instead of duplicating it.
  model.open({ kind: "files.editor", key: "D:\\work\\alpha\\a.ts" });
  assert.equal(model.tabsSource.getSnapshot().length, 2);
  assert.equal(model.activeTabSource.getSnapshot()?.key, "D:\\work\\alpha\\a.ts");

  // Switching to project B shows project B's own tabs (initially empty).
  model.setScope(SCOPE_B);
  assert.equal(model.tabsSource.getSnapshot().length, 0);
  assert.equal(model.activeTabSource.getSnapshot(), null);
  model.open({ kind: "files.editor", key: "D:\\work\\beta\\c.ts", params: { name: "c.ts" } });
  assert.equal(model.tabsSource.getSnapshot().length, 1);

  // Switching back restores project A's tabs and active selection.
  model.setScope(SCOPE_A);
  assert.equal(model.tabsSource.getSnapshot().length, 2);
  assert.equal(model.activeTabSource.getSnapshot()?.key, "D:\\work\\alpha\\a.ts");
});

test("beforeClose guards can asynchronously cancel closing a dirty tab and allow once cleared", async () => {
  const model = createPanelModel();
  model.setScope(SCOPE_A);
  model.open({ kind: "files.editor", key: "D:\\work\\alpha\\dirty.ts" });
  model.updateTab("files.editor", "D:\\work\\alpha\\dirty.ts", { dirty: true });

  let allowClose = false;
  const unregister = model.registerBeforeClose("files.editor", async (tab) => {
    if (tab.dirty && !allowClose) return false;
    return true;
  });

  assert.equal(await model.close("files.editor", "D:\\work\\alpha\\dirty.ts"), false);
  assert.equal(model.tabsSource.getSnapshot().length, 1);

  allowClose = true;
  assert.equal(await model.close("files.editor", "D:\\work\\alpha\\dirty.ts"), true);
  assert.equal(model.tabsSource.getSnapshot().length, 0);
  unregister();
});

test("closing the last tab in the active scope triggers onDismiss, while non-last, cancelled, or background closes do not", async () => {
  let dismissals = 0;
  const model = createPanelModel({
    onDismiss: () => {
      dismissals += 1;
    },
  });
  model.setScope(SCOPE_A);
  model.open({ kind: "files.editor", key: "D:\\work\\alpha\\a.ts" });
  model.open({ kind: "files.editor", key: "D:\\work\\alpha\\b.ts" });
  // Open a tab in background scope B as well.
  model.open({ kind: "files.editor", key: "D:\\work\\beta\\bg.ts", scopeId: PRJ_B, reveal: false });

  // Closing the only tab of an inactive scope must not dismiss the active panel.
  assert.equal(await model.close("files.editor", "D:\\work\\beta\\bg.ts", PRJ_B), true);
  assert.equal(dismissals, 0);

  // Closing one of two tabs in the active scope keeps the panel open.
  assert.equal(await model.close("files.editor", "D:\\work\\alpha\\b.ts"), true);
  assert.equal(dismissals, 0);
  assert.equal(model.tabsSource.getSnapshot().length, 1);
  assert.equal(model.activeTabSource.getSnapshot()?.key, "D:\\work\\alpha\\a.ts");

  // Guard rejecting the last tab's close must not dismiss the panel.
  let allowClose = false;
  const unregister = model.registerBeforeClose("files.editor", () => allowClose);
  assert.equal(await model.close("files.editor", "D:\\work\\alpha\\a.ts"), false);
  assert.equal(dismissals, 0);
  assert.equal(model.tabsSource.getSnapshot().length, 1);

  // Once allowed, closing the last tab in the active scope dismisses the panel.
  allowClose = true;
  assert.equal(await model.close("files.editor", "D:\\work\\alpha\\a.ts"), true);
  assert.equal(dismissals, 1);
  assert.equal(model.tabsSource.getSnapshot().length, 0);
  assert.equal(model.activeTabSource.getSnapshot(), null);
  unregister();
});

test("new-tab page replaces itself in-place on launch, cleans up when focusing an existing tab, and is never persisted", () => {
  const savedLayouts: PersistedPanelLayout[] = [];
  const model = createPanelModel({
    onLayoutChanged: (layout) => savedLayouts.push(layout),
  });
  model.hydrateLayout({});
  model.setScope(SCOPE_A);

  model.open({ kind: "files.editor", key: "a.ts", params: { name: "a.ts" } });
  const savesAfterA = savedLayouts.length;

  // Opening New Tab adds a singleton ephemeral tab without persisting it.
  model.open({ kind: NEW_TAB_KIND, key: NEW_TAB_KEY });
  model.open({ kind: NEW_TAB_KIND, key: NEW_TAB_KEY });
  assert.deepEqual(
    model.tabsSource.getSnapshot().map((t) => `${t.kind}:${t.key}`),
    ["files.editor:a.ts", `${NEW_TAB_KIND}:${NEW_TAB_KEY}`],
  );
  assert.equal(model.activeTabSource.getSnapshot()?.kind, NEW_TAB_KIND);
  assert.equal(savedLayouts.length, savesAfterA);
  // Trigger a fresh layout save from SCOPE_B while NEW_TAB_KIND stays open in PRJ_A so `serializePanelLayout` runs over PRJ_A.
  model.setScope(SCOPE_B);
  model.open({ kind: "files.editor", key: "other.ts", params: { name: "other.ts" } });
  assert.ok(savedLayouts.length > savesAfterA);
  assert.deepEqual(
    savedLayouts.at(-1)?.[PRJ_A]?.tabs.map((t) => t.key),
    ["a.ts"],
  );
  model.setScope(SCOPE_A);

  // Launching a new view from the active New Tab replaces it in-place.
  model.open({ kind: "files.editor", key: "b.ts", params: { name: "b.ts" } });
  assert.deepEqual(
    model.tabsSource.getSnapshot().map((t) => `${t.kind}:${t.key}`),
    ["files.editor:a.ts", "files.editor:b.ts"],
  );
  assert.equal(model.activeTabSource.getSnapshot()?.key, "b.ts");

  // Re-opening New Tab then focusing an already-open tab removes New Tab and preserves existing params.
  model.open({ kind: NEW_TAB_KIND, key: NEW_TAB_KEY });
  model.open({ kind: "files.editor", key: "a.ts" });
  assert.deepEqual(
    model.tabsSource.getSnapshot().map((t) => `${t.kind}:${t.key}`),
    ["files.editor:a.ts", "files.editor:b.ts"],
  );
  assert.equal(model.activeTabSource.getSnapshot()?.key, "a.ts");
  assert.deepEqual(model.activeTabSource.getSnapshot()?.params, { name: "a.ts" });
});

test("layout persistence clamps oversized params (> 2 KiB), hydrates once, and prunes removed projects", () => {
  const savedLayouts: PersistedPanelLayout[] = [];
  const model = createPanelModel({
    onLayoutChanged: (layout) => savedLayouts.push(layout),
  });

  model.hydrateLayout({
    [PRJ_A]: {
      tabs: [{ kind: "files.editor", key: "a.ts", params: { path: "a.ts" } }],
      active: { kind: "files.editor", key: "a.ts" },
    },
    [PRJ_B]: {
      tabs: [{ kind: "files.editor", key: "b.ts", params: { path: "b.ts" } }],
      active: { kind: "files.editor", key: "b.ts" },
    },
  });
  assert.equal(savedLayouts.length, 0);

  model.setScope(SCOPE_A);
  assert.equal(model.tabsSource.getSnapshot().length, 1);
  assert.equal(model.activeTabSource.getSnapshot()?.key, "a.ts");

  // Oversized params are stripped during serialization.
  const huge = "x".repeat(MAX_TAB_PARAMS_BYTES + 100);
  assert.deepEqual(sanitizePersistedParams({ blob: huge }), {});
  model.open({ kind: "files.editor", key: "huge.ts", params: { blob: huge } });
  const latest = savedLayouts.at(-1);
  assert.ok(latest !== undefined);
  assert.deepEqual(latest[PRJ_A]?.tabs[1]?.params, {});

  // Pruning removed project B drops its tab group and persists.
  model.pruneProjects(new Set([PRJ_A]));
  const afterPrune = savedLayouts.at(-1);
  assert.ok(afterPrune !== undefined);
  assert.equal(afterPrune[PRJ_B], undefined);
  assert.ok(afterPrune[PRJ_A] !== undefined);
});
