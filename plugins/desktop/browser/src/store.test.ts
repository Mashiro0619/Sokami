import assert from "node:assert/strict";
import { it } from "node:test";
import type { BrowserDiagnosticsResult, BrowserTabSummary } from "@sokami/host-browser/protocol";
import { createBrowserViewStore } from "./store.ts";

const first: BrowserTabSummary = {
  id: "alpha",
  navigationRevision: 2,
  url: "http://localhost:5000/",
  title: "demo",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  ephemeral: false,
  lastError: null,
  errorCount: 1,
  warningCount: 0,
  createdAt: 5,
};
const second: BrowserTabSummary = { ...first, id: "beta" };
const diag: BrowserDiagnosticsResult = {
  tabId: first.id,
  navigationRevision: 2,
  url: first.url,
  consoleLogs: [],
  networkErrors: [],
  pageErrors: [],
  summary: { consoleErrors: 1, consoleWarnings: 0, networkErrors: 0, pageErrors: 0 },
};

it("rejects older tab list responses and clears unavailable state on reconnect", () => {
  const store = createBrowserViewStore();
  assert.equal(store.setTabs({ revision: 5, activeTabId: first.id, tabs: [first] }), true);
  assert.equal(store.setTabs({ revision: 4, activeTabId: second.id, tabs: [first, second] }), false);
  assert.equal(store.get().activeTabId, first.id);
  store.setTabsError("disconnected");
  assert.equal(store.get().tabsError, "disconnected");
  assert.equal(store.setTabs({ revision: 6, activeTabId: first.id, tabs: [first] }), true);
  assert.equal(store.get().tabsError, null);
  store.setUnavailable();
  assert.equal(store.get().available, false);
  store.reset();
  assert.equal(store.setTabs({ revision: 1, activeTabId: second.id, tabs: [second] }), true);
  assert.equal(store.get().activeTabId, second.id);
});

it("invalidates stale diagnostics and screenshots across reload of the same URL, tab switch, close and repeated notifications", () => {
  const store = createBrowserViewStore();
  store.setTabs({ revision: 1, activeTabId: first.id, tabs: [first] });
  store.setDiagnosticsOpen(true);
  store.setDiagnostics(diag);
  store.setSnapshot(first.id, 2, "frame");
  store.setDiagnosticsLoading(true);
  store.setDiagnosticsError("offline");
  assert.equal(store.get().diagnostics, diag);
  assert.equal(store.get().diagnosticsError, "offline");
  assert.equal(store.get().diagnosticsLoading, false);
  store.setTabs({ revision: 2, activeTabId: first.id, tabs: [{ ...first, title: "change" }] });
  assert.equal(store.get().snapshot, "frame");
  store.setDiagnostics(diag);
  assert.equal(store.get().diagnosticsError, null);

  const reload = { ...first, navigationRevision: 3 };
  store.setTabs({ revision: 3, activeTabId: first.id, tabs: [reload] });
  store.setDiagnostics(diag);
  store.setSnapshot(first.id, 2, "old");
  assert.equal(store.get().diagnostics, null);
  assert.equal(store.get().snapshot, null);
  store.setSnapshot(first.id, 3, "current");
  assert.equal(store.get().snapshot, "current");
  store.setTabs({ revision: 4, activeTabId: second.id, tabs: [reload, second] });
  store.setSnapshot(first.id, 3, "late");
  assert.equal(store.get().snapshot, null);
  store.setTabs({ revision: 5, activeTabId: null, tabs: [] });
  store.setSnapshot(second.id, 2, "closed");
  assert.equal(store.get().snapshot, null);
});
