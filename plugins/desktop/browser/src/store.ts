// Reactive view store for `@sokami/desktop-browser` (`@sokami/store` 3-layer separation).

import type { BrowserDiagnosticsResult, BrowserTabSummary, BrowserTabsState } from "@sokami/host-browser/protocol";
import { createStore, type Source } from "@sokami/store";

export interface BrowserViewState {
  readonly tabs: readonly BrowserTabSummary[];
  readonly activeTabId: string | null;
  readonly available: boolean;
  readonly loaded: boolean;
  readonly diagnosticsOpen: boolean;
  readonly diagnostics: BrowserDiagnosticsResult | null;
  readonly diagnosticsLoading: boolean;
  readonly snapshots: Readonly<Record<string, string>>;
  readonly busy: boolean;
}

const INITIAL_STATE: BrowserViewState = {
  tabs: [],
  activeTabId: null,
  available: true,
  loaded: false,
  diagnosticsOpen: false,
  diagnostics: null,
  diagnosticsLoading: false,
  snapshots: {},
  busy: false,
};

export interface BrowserViewStore {
  readonly source: Source<BrowserViewState>;
  get(): BrowserViewState;
  setTabs(next: BrowserTabsState): void;
  setUnavailable(): void;
  setBusy(busy: boolean): void;
  setDiagnosticsOpen(open: boolean): void;
  setDiagnosticsLoading(loading: boolean): void;
  setDiagnostics(diag: BrowserDiagnosticsResult | null): void;
  setSnapshot(tabId: string, dataUrl: string): void;
  reset(): void;
}

export function createBrowserViewStore(): BrowserViewStore {
  const store = createStore<BrowserViewState>(INITIAL_STATE);

  return {
    source: store,
    get: () => store.getSnapshot(),
    setTabs(next) {
      store.update((prev) => {
        const prevUrlById = new Map(prev.tabs.map((t) => [t.id, t.url]));
        const nextUrlById = new Map(next.tabs.map((t) => [t.id, t.url]));
        const nextSnapshots: Record<string, string> = {};
        for (const [id, dataUrl] of Object.entries(prev.snapshots)) {
          const nextUrl = nextUrlById.get(id);
          // Drop snapshot when tab closed or navigated to a different URL (prevents cross-origin flash).
          if (nextUrl !== undefined && nextUrl === prevUrlById.get(id)) {
            nextSnapshots[id] = dataUrl;
          }
        }
        const diagStillValid = prev.diagnostics !== null && prev.diagnostics.tabId === next.activeTabId;
        return {
          ...prev,
          tabs: next.tabs,
          activeTabId: next.activeTabId,
          available: true,
          loaded: true,
          snapshots: nextSnapshots,
          diagnostics: diagStillValid ? prev.diagnostics : null,
        };
      });
    },
    setUnavailable() {
      store.update((prev) => ({
        ...prev,
        available: false,
        loaded: true,
        tabs: [],
        activeTabId: null,
        snapshots: {},
      }));
    },
    setBusy(busy) {
      store.update((prev) => (prev.busy === busy ? prev : { ...prev, busy }));
    },
    setDiagnosticsOpen(open) {
      store.update((prev) => (prev.diagnosticsOpen === open ? prev : { ...prev, diagnosticsOpen: open }));
    },
    setDiagnosticsLoading(loading) {
      store.update((prev) => (prev.diagnosticsLoading === loading ? prev : { ...prev, diagnosticsLoading: loading }));
    },
    setDiagnostics(diag) {
      store.update((prev) => ({ ...prev, diagnostics: diag, diagnosticsLoading: false }));
    },
    setSnapshot(tabId, dataUrl) {
      store.update((prev) => {
        // Ignore late snapshots arriving after tab closure.
        if (!prev.tabs.some((t) => t.id === tabId)) return prev;
        return {
          ...prev,
          snapshots: { ...prev.snapshots, [tabId]: dataUrl },
        };
      });
    },
    reset() {
      store.set(INITIAL_STATE);
    },
  };
}
