// The data layer of the desktop plugin `shell`: the top-level view, sidebar modes, workbench aside/bottom state.

import { createStore, type Source } from "@sokami/store";
import type { ShellView, TerminalDock } from "./types.ts";
import type { ShellViewStore } from "./view-store.ts";

/** How the sidebar is on display. */
export type SidebarMode = "docked" | "hidden" | "overlay";

/** A wide window follows the saved choice; a narrow one only shows the sidebar as an overlay. */
export function sidebarMode(narrow: boolean, collapsed: boolean, overlayOpen: boolean): SidebarMode {
  if (narrow) return overlayOpen ? "overlay" : "hidden";
  return collapsed ? "hidden" : "docked";
}

export interface ShellModelOptions {
  /** Whether the window is narrower than the threshold right now. */
  narrow: Source<boolean>;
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
export function createShellModel({ narrow, store }: ShellModelOptions): ShellModel {
  const view = createStore<ShellView>("workbench");
  const visibleNow = (): boolean => {
    const { sidebarCollapsed, overlayOpen } = store.getSnapshot();
    return sidebarMode(narrow.getSnapshot(), sidebarCollapsed, overlayOpen) !== "hidden";
  };
  const sidebarVisible = createStore(visibleNow());
  const asideOpen = createStore(store.getSnapshot().asideOpen);
  const bottomOpen = createStore(store.getSnapshot().bottomOpen);
  const terminalDock = createStore<TerminalDock>(store.getSnapshot().terminalDock);

  const refresh = (): void => {
    const snapshot = store.getSnapshot();
    sidebarVisible.set(visibleNow());
    asideOpen.set(snapshot.asideOpen);
    bottomOpen.set(snapshot.bottomOpen);
    terminalDock.set(snapshot.terminalDock);
  };

  const offNarrow = narrow.subscribe(() => {
    // Crossing the threshold in either direction closes the overlay; the saved choice is not touched.
    store.actions.setOverlayOpen(false);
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
      if (view.getSnapshot() === next) return;
      if (next !== "workbench") store.actions.setOverlayOpen(false);
      view.set(next);
    },
    toggleSidebar() {
      const { sidebarCollapsed, overlayOpen } = store.getSnapshot();
      if (narrow.getSnapshot()) store.actions.setOverlayOpen(!overlayOpen);
      else store.actions.setSidebarCollapsed(!sidebarCollapsed);
    },
    dismissSidebar: () => store.actions.setOverlayOpen(false),
    setAsideOpen(open) {
      store.actions.setAsideOpen(open);
    },
    toggleAside() {
      store.actions.setAsideOpen(!store.getSnapshot().asideOpen);
    },
    closeAside: () => store.actions.setAsideOpen(false),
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
      offNarrow();
      offStore();
    },
  };
}
