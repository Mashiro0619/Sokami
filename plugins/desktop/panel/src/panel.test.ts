// Tests for `@sokami/desktop-panel`: per-project scopes, tab lifecycle, close guards, layout persistence, and pruning.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId, type ProjectId, type SessionId } from "@sokami/contracts";
import { claimSlot, normalizeWorktreeEditors, splitLegacyLayout } from "./layouts.ts";
import { MAX_TAB_PARAMS_BYTES, type PersistedScopeLayout, panelLayoutSchema } from "./settings.ts";
import { createPanelModel, NEW_TAB_KEY, NEW_TAB_KIND, panelScopeId, panelTabId, parsePanelTabId } from "./store.ts";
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
  const savedLayouts: { id: string; layout: PersistedScopeLayout | null }[] = [];
  const model = createPanelModel({
    onLayoutChanged: (id, layout) => savedLayouts.push({ id, layout }),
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
  // Changing B writes only B. The transient new tab in A stays out of storage.
  model.setScope(SCOPE_B);
  model.open({ kind: "files.editor", key: "other.ts", params: { name: "other.ts" } });
  assert.ok(savedLayouts.length > savesAfterA);
  assert.equal(savedLayouts.at(-1)?.id, PRJ_B);
  assert.deepEqual(
    savedLayouts.at(-2)?.layout?.tabs.map((t) => t.key),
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

test("layout persistence skips invalid entries only, hydrates once and prunes removed projects", () => {
  const savedLayouts: { id: string; layout: PersistedScopeLayout | null }[] = [];
  const model = createPanelModel({
    onLayoutChanged: (id, layout) => savedLayouts.push({ id, layout }),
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
  model.open({ kind: "files.editor", key: "huge.ts", params: { blob: huge } });
  const latest = savedLayouts.at(-1);
  assert.ok(latest !== undefined);
  assert.equal(latest.id, PRJ_A);
  assert.deepEqual(
    latest.layout?.tabs.map((tab) => tab.key),
    ["a.ts"],
  );

  // Pruning removed project B drops its tab group and persists.
  model.pruneProjects(new Set([PRJ_A]));
  const afterPrune = savedLayouts.at(-1);
  assert.ok(afterPrune !== undefined);
  assert.deepEqual(afterPrune, { id: PRJ_B, layout: null });
});

test("long Unicode paths and a hundred editor tabs preserve the active document even past the former settings budget", () => {
  const saved: PersistedScopeLayout[] = [];
  const model = createPanelModel({
    onLayoutChanged: (_id, layout) => {
      if (layout) saved.push(layout);
    },
  });
  model.hydrateLayout({});
  model.setScope(SCOPE_A);
  for (let i = 0; i < 100; i++) {
    const key = `dir/${"长".repeat(1200)}/${i}.ts`;
    model.open({ kind: "files.editor", key, params: { relPath: key } });
  }
  const last = saved.at(-1);
  assert.ok(last);
  assert.equal(last.tabs.length, 100);
  assert.equal(last.active?.key, last.tabs[99]?.key);
  assert.ok(JSON.stringify(last).length > 65536);
  const result = panelLayoutSchema.parse({
    [PRJ_A]: { ...last, tabs: [...last.tabs, { kind: "x", key: "a".repeat(10000), params: {} }] },
  });
  assert.equal(result[PRJ_A]?.tabs.length, 100);
  const restored = createPanelModel();
  restored.hydrateLayout(result);
  restored.setScope(SCOPE_A);
  assert.equal(restored.activeTabSource.getSnapshot()?.key, last.active?.key);
});

test("shared worktrees share a group, separate roots and standalone sessions do not", () => {
  const session = newId("ses"),
    borrower = newId("ses"),
    wt = newId("wkt");
  const id = panelScopeId(PRJ_A, session, wt);
  assert.equal(panelScopeId(PRJ_A, borrower, wt), id);
  assert.notEqual(panelScopeId(PRJ_A, borrower, newId("wkt")), id);
  assert.equal(panelScopeId(PRJ_A, session), PRJ_A);
  assert.notEqual(panelScopeId(null, session), panelScopeId(null, borrower));
  const project = newId("prj");
  const migrated = splitLegacyLayout(
    {
      [project]: {
        tabs: [{ kind: "files.editor", key: "old", params: { sessionId: session } }],
        active: { kind: "files.editor", key: "old" },
      },
    },
    (projectId, sessionId) => panelScopeId(projectId, sessionId, wt),
  );
  assert.equal(migrated[panelScopeId(project, session, wt)]?.active?.key, "old");
  const model = createPanelModel();
  model.hydrateLayout({});
  model.setScope({ ...SCOPE_A, scopeId: id, sessionId: session });
  model.open({ kind: "files.editor", key: "worktree" });
  model.setScope(SCOPE_A);
  assert.equal(model.tabsSource.getSnapshot().length, 0);
  model.pruneProjects(new Set([PRJ_A]));
  model.setScope({ ...SCOPE_A, scopeId: id, sessionId: borrower });
  assert.equal(model.activeTabSource.getSnapshot()?.key, "worktree");
  model.pruneProjects(new Set());
  assert.equal(model.tabsSource.getSnapshot().length, 0);
});

test("legacy tabs for a missing session or a malformed binding cannot fall back to a project", () => {
  const project = newId("prj");
  const tabs = [
    { kind: "file", key: "normal", params: {} },
    { kind: "file", key: "moved", params: { sessionId: newId("ses") } },
    { kind: "file", key: "invalid", params: { sessionId: "invalid" } },
  ];
  const migrated = splitLegacyLayout({ [project]: { tabs, active: { kind: "file", key: "invalid" } } }, () => null);
  assert.deepEqual(migrated[project], { tabs: [tabs[0]], active: null });
});

test("simultaneous windows cannot claim the same slot, and a released slot is reusable", async () => {
  const occupied = new Set<string>();
  const locks = {
    request: async (name: string, _options: unknown, run: (lock: unknown) => Promise<void> | undefined) => {
      if (occupied.has(name)) return run(null);
      occupied.add(name);
      try {
        await run({ name });
      } finally {
        occupied.delete(name);
      }
    },
  } as unknown as Pick<LockManager, "request">;
  const primary = Promise.withResolvers<void>();
  const secondary = Promise.withResolvers<void>();
  const ids = await Promise.all([claimSlot(locks, primary.promise, 0), claimSlot(locks, secondary.promise, 0)]);
  assert.deepEqual(ids, [0, 1]);
  primary.resolve();
  await Promise.resolve();
  assert.equal(await claimSlot(locks, Promise.resolve()), 0);
  secondary.resolve();
});

test("initial restoration preserves concurrent opens and closes and ignores stale active identifiers", async () => {
  const model = createPanelModel();
  model.setScope(SCOPE_A);
  model.open({ kind: "files.editor", key: "closed.ts" });
  await model.close("files.editor", "closed.ts");
  model.open({ kind: "files.editor", key: "new.ts" });
  model.hydrateLayout({
    [PRJ_A]: {
      tabs: ["old.ts", "closed.ts", "old.ts", "new.ts"].map((key) => ({ kind: "files.editor", key, params: {} })),
      active: { kind: "files.editor", key: "closed.ts" },
    },
  });
  assert.deepEqual(
    model.tabsSource.getSnapshot().map((tab) => tab.key),
    ["old.ts", "new.ts"],
  );
  assert.equal(model.activeTabSource.getSnapshot()?.key, "new.ts");
});

test("worktree hydration merges old editor aliases and keeps the active document", () => {
  const projectId = newId("prj");
  const scopeId = panelScopeId(projectId, undefined, newId("wkt"));
  const make = (sessionId: SessionId, relPath: string) => ({
    kind: "files.editor",
    key: `ses:${sessionId}\0${relPath}`,
    params: { projectId, sessionId, relPath },
  });
  const owner = newId("ses");
  const borrower = newId("ses");
  const old = make(borrower, "src/index.ts");
  const layout = { tabs: [make(owner, "a.ts"), make(owner, "src/index.ts"), old], active: old };
  const restored = normalizeWorktreeEditors(scopeId, layout);
  assert.equal(normalizeWorktreeEditors(projectId, layout), layout);
  const model = createPanelModel();
  model.setScope({ ...SCOPE_A, projectId, scopeId, sessionId: owner });
  model.hydrateLayout({ [scopeId]: restored });
  assert.equal(model.tabsSource.getSnapshot().length, 2);
  assert.equal(model.activeTabSource.getSnapshot()?.key, `${scopeId}\0src/index.ts`);
  assert.equal(model.activeTabSource.getSnapshot()?.params.sessionId, owner);
});

test("activating an existing tab and no-op updateTab patches keep tabsSource referentially stable", () => {
  const model = createPanelModel();
  model.setScope(SCOPE_A);
  model.open({ kind: "files.editor", key: "a.ts", title: "a.ts" });
  model.open({ kind: "files.editor", key: "b.ts", title: "b.ts" });

  let tabsNotifications = 0;
  let activeNotifications = 0;
  const offTabs = model.tabsSource.subscribe(() => {
    tabsNotifications += 1;
  });
  const offActive = model.activeTabSource.subscribe(() => {
    activeNotifications += 1;
  });

  const beforeTabs = model.tabsSource.getSnapshot();
  model.activate("files.editor", "a.ts");
  assert.equal(model.activeTabSource.getSnapshot()?.key, "a.ts");
  assert.equal(model.tabsSource.getSnapshot(), beforeTabs);
  assert.equal(tabsNotifications, 0);
  assert.equal(activeNotifications, 1);

  // Re-opening an already open tab without changing params/title keeps tabsSource stable too.
  model.open({ kind: "files.editor", key: "b.ts", title: "b.ts" });
  assert.equal(model.activeTabSource.getSnapshot()?.key, "b.ts");
  assert.equal(tabsNotifications, 0);
  assert.equal(activeNotifications, 2);

  // No-op dirty=false patch on a clean tab emits zero store notifications.
  model.updateTab("files.editor", "b.ts", { dirty: false });
  assert.equal(tabsNotifications, 0);

  // Actual dirty transition updates tabsSource once; repeating dirty=true is a no-op.
  model.updateTab("files.editor", "b.ts", { dirty: true });
  assert.equal(tabsNotifications, 1);
  model.updateTab("files.editor", "b.ts", { dirty: true });
  assert.equal(tabsNotifications, 1);

  offTabs();
  offActive();
});
