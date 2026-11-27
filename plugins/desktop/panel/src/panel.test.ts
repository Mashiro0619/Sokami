// Tests for `@sokami/desktop-panel`: per-project scopes, tab lifecycle, close guards, layout persistence, and pruning.

import assert from "node:assert/strict";
import { test } from "node:test";
import type { ProjectId } from "@sokami/contracts";
import { MAX_TAB_PARAMS_BYTES, type PersistedPanelLayout, sanitizePersistedParams } from "./settings.ts";
import { createPanelModel, panelTabId, parsePanelTabId } from "./store.ts";
import type { PanelKindDefinition, PanelScope } from "./types.ts";

const PRJ_A = "prj_01aaaaaaaaaaaaaaaaaaaaaaaaaa" as ProjectId;
const PRJ_B = "prj_01bbbbbbbbbbbbbbbbbbbbbbbbbb" as ProjectId;

const SCOPE_A: PanelScope = {
  scopeId: PRJ_A,
  projectId: PRJ_A,
  projectPath: "D:\\work\\alpha",
  projectName: "alpha",
};

const SCOPE_B: PanelScope = {
  scopeId: PRJ_B,
  projectId: PRJ_B,
  projectPath: "D:\\work\\beta",
  projectName: "beta",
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
