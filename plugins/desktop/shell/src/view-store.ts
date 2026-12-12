// The view store of the desktop plugin `shell`: sidebar, right aside, bottom drawer, restart state and about paths.

import type { NativePaths } from "@sokami/desktop-native";
import { defineStore } from "@sokami/store";

/** The sidebar's width in CSS pixels: the range, the default and the step of one key press. */
export const SIDEBAR_WIDTH = { min: 220, max: 360, initial: 260, step: 16 } as const;

/** The right workbench aside's width in CSS pixels. */
export const ASIDE_WIDTH = { min: 360, max: 960, initial: 480, step: 24 } as const;

/** Minimum CSS pixel width reserved for the main conversation column when the aside is docked side-by-side. */
export const MAIN_MIN_WIDTH = 480;

/** The bottom drawer's height in CSS pixels. */
export const BOTTOM_HEIGHT = { min: 140, max: 520, initial: 260, step: 20 } as const;

/** Where the built-in terminal is docked: bottom drawer or right aside tab. */
export type TerminalDock = "bottom" | "aside";

/** Where a restart of the Host the user asked for stands. */
export type RestartState = "idle" | "pending" | "failed";

export type { NativePaths };

export interface ShellViewState {
  /** An integer within `SIDEBAR_WIDTH`. */
  readonly sidebarWidth: number;
  /** The user's choice for a wide window. */
  readonly sidebarCollapsed: boolean;
  /** Whether the sidebar is open as an overlay; only meaningful in a narrow window. */
  readonly overlayOpen: boolean;
  /** An integer within `ASIDE_WIDTH`. */
  readonly asideWidth: number;
  /** Whether the right workbench panel is open when docked in a wide window. */
  readonly asideOpen: boolean;
  /** Whether the right workbench panel is open as a narrow-window sheet overlay; ephemeral (not persisted). */
  readonly asideOverlayOpen: boolean;
  /** An integer within `BOTTOM_HEIGHT`. */
  readonly bottomHeight: number;
  /** Whether the bottom workbench drawer is open. */
  readonly bottomOpen: boolean;
  /** The compact terminal is only shown after a deliberate request, never from saved docked state. */
  readonly bottomOverlay: boolean;
  readonly bottomOverlayOpen: boolean;
  /** Where the terminal prefers to dock. */
  readonly terminalDock: TerminalDock;
  readonly restart: RestartState;
  /** The message of the error `restart()` rejected with; only with `failed`. */
  readonly restartError: string | null;
  readonly paths: NativePaths | null;
}

/** Limits a sidebar width to its allowed range and rounds it. */
export function clampSidebarWidth(width: number): number {
  return Math.min(SIDEBAR_WIDTH.max, Math.max(SIDEBAR_WIDTH.min, Math.round(width)));
}

/** Limits an aside width to `[ASIDE_WIDTH.min, min(ASIDE_WIDTH.max, maxAllowed)]` and rounds it. */
export function clampAsideWidth(width: number, maxAllowed: number = ASIDE_WIDTH.max): number {
  const upper = Math.max(ASIDE_WIDTH.min, Math.min(ASIDE_WIDTH.max, Math.floor(maxAllowed)));
  return Math.min(upper, Math.max(ASIDE_WIDTH.min, Math.round(width)));
}

/** Limits a bottom drawer height to `[BOTTOM_HEIGHT.min, min(BOTTOM_HEIGHT.max, maxAllowed)]` and rounds it. */
export function clampBottomHeight(height: number, maxAllowed: number = BOTTOM_HEIGHT.max): number {
  const upper = Math.max(BOTTOM_HEIGHT.min, Math.min(BOTTOM_HEIGHT.max, Math.floor(maxAllowed)));
  return Math.min(upper, Math.max(BOTTOM_HEIGHT.min, Math.round(height)));
}

/** Creates the store the shell registrations share. Every operation returns the same state when nothing changes. */
export function createShellViewStore() {
  return defineStore({
    init: (): ShellViewState => ({
      sidebarWidth: SIDEBAR_WIDTH.initial,
      sidebarCollapsed: false,
      overlayOpen: false,
      asideWidth: ASIDE_WIDTH.initial,
      asideOpen: false,
      asideOverlayOpen: false,
      bottomHeight: BOTTOM_HEIGHT.initial,
      bottomOpen: false,
      bottomOverlay: false,
      bottomOverlayOpen: false,
      terminalDock: "bottom",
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
      setAsideWidth: (state, width: number) => {
        const asideWidth = clampAsideWidth(width);
        return state.asideWidth === asideWidth ? state : { ...state, asideWidth };
      },
      setAsideOpen: (state, asideOpen: boolean) => (state.asideOpen === asideOpen ? state : { ...state, asideOpen }),
      setAsideOverlayOpen: (state, asideOverlayOpen: boolean) =>
        state.asideOverlayOpen === asideOverlayOpen ? state : { ...state, asideOverlayOpen },
      setBottomHeight: (state, height: number) => {
        const bottomHeight = clampBottomHeight(height);
        return state.bottomHeight === bottomHeight ? state : { ...state, bottomHeight };
      },
      setBottomOverlay: (state, bottomOverlay: boolean) =>
        state.bottomOverlay === bottomOverlay ? state : { ...state, bottomOverlay, bottomOverlayOpen: false },
      setBottomOverlayOpen: (state, bottomOverlayOpen: boolean) =>
        state.bottomOverlayOpen === bottomOverlayOpen ? state : { ...state, bottomOverlayOpen },
      setBottomOpen: (state, bottomOpen: boolean) =>
        state.bottomOpen === bottomOpen ? state : { ...state, bottomOpen },
      setTerminalDock: (state, terminalDock: TerminalDock) =>
        state.terminalDock === terminalDock ? state : { ...state, terminalDock },
      setRestart: (state, restart: RestartState, restartError: string | null) =>
        state.restart === restart && state.restartError === restartError ? state : { ...state, restart, restartError },
      setPaths: (state, paths: NativePaths) => ({ ...state, paths }),
    },
  });
}

/** The store's handle. */
export type ShellViewStore = ReturnType<typeof createShellViewStore>;
