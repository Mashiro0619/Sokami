// Reactive view store for `@sokami/desktop-browser` (`@sokami/store` 3-layer separation).

import type { BrowserDiagnosticsResult, BrowserTabSummary, BrowserTabsState } from "@sokami/host-browser/protocol";
import { createStore, type Source } from "@sokami/store";

export interface BrowserViewState {
  readonly tabs: readonly BrowserTabSummary[];
  readonly tabsRevision: number;
  readonly tabsError: string | null;
  readonly activeTabId: string | null;
  readonly available: boolean;
  readonly loaded: boolean;
  readonly diagnosticsOpen: boolean;
  readonly diagnostics: BrowserDiagnosticsResult | null;
  readonly diagnosticsLoading: boolean;
  readonly diagnosticsError: string | null;
  /** Only the active page can show an overlay. Do not retain full images for background tabs. */
  readonly snapshot: string | null;
}

const INITIAL_STATE: BrowserViewState = {
  tabs: [],
  tabsRevision: 0,
  tabsError: null,
  activeTabId: null,
  available: true,
  loaded: false,
  diagnosticsOpen: false,
  diagnostics: null,
  diagnosticsLoading: false,
  diagnosticsError: null,
  snapshot: null,
};

export function activePage(state: BrowserViewState): BrowserTabSummary | undefined {
  return state.tabs.find((t) => t.id === state.activeTabId);
}

export interface BrowserViewStore {
  readonly source: Source<BrowserViewState>;
  get(): BrowserViewState;
  setTabs(next: BrowserTabsState): boolean;
  setTabsError(error: string): void;
  setUnavailable(): void;
  setDiagnosticsOpen(open: boolean): void;
  setDiagnosticsLoading(loading: boolean): void;
  setDiagnostics(diag: BrowserDiagnosticsResult | null): void;
  setDiagnosticsError(error: string): void;
  setSnapshot(tabId: string, navigationRevision: number, dataUrl: string): void;
  reset(): void;
}

export function createBrowserViewStore(): BrowserViewStore {
  const store = createStore<BrowserViewState>(INITIAL_STATE);
  return {
    source: store,
    get: () => store.getSnapshot(),
    setTabs(next) {
      const prev = store.getSnapshot();
      if (next.revision <= prev.tabsRevision) return false;
      const before = activePage(prev);
      const after = next.tabs.find((tab) => tab.id === next.activeTabId);
      const samePage =
        !!before &&
        !!after &&
        before.id === after.id &&
        before.navigationRevision === after.navigationRevision &&
        before.url === after.url;
      store.set({
        ...prev,
        tabs: next.tabs,
        activeTabId: next.activeTabId,
        tabsRevision: next.revision,
        tabsError: null,
        available: true,
        loaded: true,
        snapshot: samePage && !after.loading ? prev.snapshot : null,
        diagnostics: samePage ? prev.diagnostics : null,
        diagnosticsLoading: samePage && prev.diagnosticsLoading,
        diagnosticsError: samePage ? prev.diagnosticsError : null,
      });
      return true;
    },
    setTabsError(error) {
      store.update((prev) => ({ ...prev, loaded: true, tabsError: error }));
    },
    setUnavailable() {
      store.update((prev) => ({ ...INITIAL_STATE, tabsRevision: prev.tabsRevision, available: false, loaded: true }));
    },
    setDiagnosticsOpen(open) {
      store.update((prev) => ({
        ...prev,
        diagnosticsOpen: open,
        diagnosticsLoading: false,
        diagnostics: null,
        diagnosticsError: null,
      }));
    },
    setDiagnosticsLoading(loading) {
      store.update((prev) => (prev.diagnosticsLoading === loading ? prev : { ...prev, diagnosticsLoading: loading }));
    },
    setDiagnostics(diag) {
      store.update((prev) => {
        const tab = activePage(prev);
        if (
          diag &&
          (!prev.diagnosticsOpen || tab?.id !== diag.tabId || tab.navigationRevision !== diag.navigationRevision)
        )
          return prev;
        return { ...prev, diagnostics: diag, diagnosticsLoading: false, diagnosticsError: null };
      });
    },
    setDiagnosticsError(error) {
      store.update((prev) => ({ ...prev, diagnosticsError: error, diagnosticsLoading: false }));
    },
    setSnapshot(tabId, navigationRevision, dataUrl) {
      store.update((prev) => {
        const tab = activePage(prev);
        if (tab?.id !== tabId || tab.navigationRevision !== navigationRevision || tab.loading) return prev;
        return { ...prev, snapshot: dataUrl };
      });
    },
    reset() {
      store.set(INITIAL_STATE);
    },
  };
}
