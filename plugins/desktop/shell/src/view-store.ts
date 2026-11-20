// The view store of the desktop plugin `shell`: the sidebar, the restart state and the paths of the about page.

import { defineStore } from "@sokami/store";

/** The sidebar's width in CSS pixels: the range, the default and the step of one key press. */
export const SIDEBAR_WIDTH = { min: 200, max: 420, initial: 260, step: 16 } as const;

/** Where a restart of the Host the user asked for stands. */
export type RestartState = "idle" | "pending" | "failed";

/** The data and log directories. */
export interface NativePaths {
  readonly data: string;
  readonly logs: string;
}

export interface ShellViewState {
  /** An integer within `SIDEBAR_WIDTH`. */
  readonly sidebarWidth: number;
  /** The user's choice for a wide window. */
  readonly sidebarCollapsed: boolean;
  /** Whether the sidebar is open as an overlay; only meaningful in a narrow window. */
  readonly overlayOpen: boolean;
  readonly restart: RestartState;
  /** The message of the error `restart()` rejected with; only with `failed`. */
  readonly restartError: string | null;
  readonly paths: NativePaths | null;
}

/** Limits a width to the range and rounds it. */
export function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
}

/** Creates the store the four registrations share. Every operation returns the same state when nothing changes. */
export function createShellViewStore() {
  return defineStore({
    init: (): ShellViewState => ({
      sidebarWidth: SIDEBAR_WIDTH.initial,
      sidebarCollapsed: false,
      overlayOpen: false,
      restart: "idle",
      restartError: null,
      paths: null,
    }),
    actions: {
      setSidebarWidth: (state, width: number) => {
        const sidebarWidth = clampSidebarWidth(width);
        return state.sidebarWidth === sidebarWidth ? state : { ...state, sidebarWidth };
      },
      setSidebarCollapsed: (state, sidebarCollapsed: boolean) =>
        state.sidebarCollapsed === sidebarCollapsed ? state : { ...state, sidebarCollapsed },
      setOverlayOpen: (state, overlayOpen: boolean) =>
        state.overlayOpen === overlayOpen ? state : { ...state, overlayOpen },
      setRestart: (state, restart: RestartState, restartError: string | null) =>
        state.restart === restart && state.restartError === restartError ? state : { ...state, restart, restartError },
      setPaths: (state, paths: NativePaths) => ({ ...state, paths }),
    },
  });
}

/** The store's handle. */
export type ShellViewStore = ReturnType<typeof createShellViewStore>;
