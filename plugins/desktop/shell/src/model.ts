// The data layer of the desktop plugin `shell`: the top-level view, sidebar modes, workbench aside/bottom state.

import { createStore, type Source } from "@sokami/store";
import type { ShellView, TerminalDock } from "./types.ts";
import type { ShellViewStore } from "./view-store.ts";

/** How the sidebar or right aside is on display. */
export type SidebarMode = "docked" | "hidden" | "overlay";

/** A wide window follows the saved choice; a narrow one only shows the sidebar as an overlay. */
export function sidebarMode(narrow: boolean, collapsed: boolean, overlayOpen: boolean): SidebarMode {
  if (narrow) return overlayOpen ? "overlay" : "hidden";
  return collapsed ? "hidden" : "docked";
}

/** A wide workspace follows the saved docked choice; a narrow one only shows the aside when explicitly opened as an overlay. */
export function asideMode(overlay: boolean, asideOpen: boolean, asideOverlayOpen: boolean): SidebarMode {
  if (overlay) return asideOverlayOpen ? "overlay" : "hidden";
  return asideOpen ? "docked" : "hidden";
}

export interface ShellModelOptions {
  /** Registered top-level views. Overlays such as settings have no entry here. */
  views: Source<readonly { key: string }[]>;
  /** Whether the window is narrower than the threshold right now. */
  narrow: Source<boolean>;
  /** Whether the right workbench aside cannot dock side-by-side right now. Defaults to `narrow`. */
  asideOverlay?: Source<boolean>;
  store: ShellViewStore;
}

export interface ShellModel {
  readonly view: Source<ShellView>;
  readonly sidebarVisible: Source<boolean>;
  readonly asideOpen: Source<boolean>;
  readonly bottomOpen: Source<boolean>;
  readonly terminalDock: Source<TerminalDock>;
  showView(view: ShellView): void;
  /** The handler of `shell.toggleSidebar`: the saved choice in a wide window, the overlay in a narrow one. */
  toggleSidebar(): void;
  /** Closes the sidebar overlay; nothing happens when it is not open. The same function for the model's lifetime. */
  readonly dismissSidebar: () => void;
  setAsideOpen(open: boolean): void;
  toggleAside(): void;
  readonly closeAside: () => void;
  setBottomOpen(open: boolean): void;
  toggleBottom(): void;
  readonly closeBottom: () => void;
  setTerminalDock(dock: TerminalDock): void;
  /** Undoes the model's subscriptions. */
  dispose(): void;
}

/** Creates the reactive sources' logic over the view store. */
export function createShellModel({ views, narrow, asideOverlay = narrow, store }: ShellModelOptions): ShellModel {
  const view = createStore<ShellView>("workbench");
  const registered = (key: ShellView): boolean =>
    key === "workbench" || views.getSnapshot().some((entry) => entry.key === key);
  const offViews = views.subscribe(() => {
    if (!registered(view.getSnapshot())) view.set("workbench");
  });
  const visibleNow = (): boolean => {
    const { sidebarCollapsed, overlayOpen } = store.getSnapshot();
    return sidebarMode(narrow.getSnapshot(), sidebarCollapsed, overlayOpen) !== "hidden";
  };
  const asideVisibleNow = (): boolean => {
    const { asideOpen: dockedOpen, asideOverlayOpen } = store.getSnapshot();
    return asideMode(asideOverlay.getSnapshot(), dockedOpen, asideOverlayOpen) !== "hidden";
  };
  const sidebarVisible = createStore(visibleNow());
  const asideOpen = createStore(asideVisibleNow());
  const bottomOpen = createStore(store.getSnapshot().bottomOpen);
  const terminalDock = createStore<TerminalDock>(store.getSnapshot().terminalDock);

  const refresh = (): void => {
    const snapshot = store.getSnapshot();
    sidebarVisible.set(visibleNow());
    asideOpen.set(asideVisibleNow());
    bottomOpen.set(snapshot.bottomOpen);
    terminalDock.set(snapshot.terminalDock);
  };

  const offNarrow = narrow.subscribe(() => {
    // Crossing the threshold in either direction closes the overlay; the saved choice is not touched.
    store.actions.setOverlayOpen(false);
    refresh();
  });
  const offAsideOverlay = asideOverlay.subscribe(() => {
    store.actions.setAsideOverlayOpen(false);
    refresh();
  });
  const offStore = store.subscribe(refresh);

  return {
    view,
    sidebarVisible,
    asideOpen,
    bottomOpen,
    terminalDock,
    showView(next) {
      if (view.getSnapshot() === next || !registered(next)) return;
      if (next !== "workbench") {
        store.actions.setOverlayOpen(false);
        store.actions.setAsideOverlayOpen(false);
      }
      view.set(next);
    },
    toggleSidebar() {
      const { sidebarCollapsed, overlayOpen } = store.getSnapshot();
      if (narrow.getSnapshot()) store.actions.setOverlayOpen(!overlayOpen);
      else store.actions.setSidebarCollapsed(!sidebarCollapsed);
    },
    dismissSidebar: () => store.actions.setOverlayOpen(false),
    setAsideOpen(open) {
      if (asideOverlay.getSnapshot()) store.actions.setAsideOverlayOpen(open);
      else store.actions.setAsideOpen(open);
    },
    toggleAside() {
      const snapshot = store.getSnapshot();
      if (asideOverlay.getSnapshot()) store.actions.setAsideOverlayOpen(!snapshot.asideOverlayOpen);
      else store.actions.setAsideOpen(!snapshot.asideOpen);
    },
    closeAside: () => {
      if (asideOverlay.getSnapshot()) store.actions.setAsideOverlayOpen(false);
      else store.actions.setAsideOpen(false);
    },
    setBottomOpen(open) {
      store.actions.setBottomOpen(open);
    },
    toggleBottom() {
      store.actions.setBottomOpen(!store.getSnapshot().bottomOpen);
    },
    closeBottom: () => store.actions.setBottomOpen(false),
    setTerminalDock(dock) {
      store.actions.setTerminalDock(dock);
    },
    dispose() {
      offViews();
      offNarrow();
      offAsideOverlay();
      offStore();
    },
  };
}
