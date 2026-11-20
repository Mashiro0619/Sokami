// The data layer of the desktop plugin `shell`: the top-level view, how the sidebar is shown, and what changes them.

import { createStore, type Source } from "@sokami/store";
import type { ShellView } from "./types.ts";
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
  showView(view: ShellView): void;
  /** The handler of `shell.toggleSidebar`: the saved choice in a wide window, the overlay in a narrow one. */
  toggleSidebar(): void;
  /** Closes the sidebar overlay; nothing happens when it is not open. The same function for the model's lifetime. */
  readonly dismissSidebar: () => void;
  /** Undoes the model's subscriptions. */
  dispose(): void;
}

/** Creates the three sources' logic over the view store. */
export function createShellModel({ narrow, store }: ShellModelOptions): ShellModel {
  const view = createStore<ShellView>("workbench");
  const visibleNow = (): boolean => {
    const { sidebarCollapsed, overlayOpen } = store.getSnapshot();
    return sidebarMode(narrow.getSnapshot(), sidebarCollapsed, overlayOpen) !== "hidden";
  };
  const sidebarVisible = createStore(visibleNow());
  const refresh = (): void => sidebarVisible.set(visibleNow());

  const offNarrow = narrow.subscribe(() => {
    // Crossing the threshold in either direction closes the overlay; the saved choice is not touched.
    store.actions.setOverlayOpen(false);
    refresh();
  });
  const offStore = store.subscribe(refresh);

  return {
    view,
    sidebarVisible,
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
    dispose() {
      offNarrow();
      offStore();
    },
  };
}
