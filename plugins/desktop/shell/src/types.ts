// The public types of the desktop plugin `shell`: the top-level views, workbench regions and the service.

import type { Source } from "@sokami/store";
import type { TerminalDock } from "./view-store.ts";

export type { TerminalDock };

/** The top-level views; the keys of the `shell.view` slot. */
export type ShellView = "workbench" | (string & {});

/** `ctx.shell`. All sources stay the same objects for as long as the plugin is loaded. */
export interface ShellService {
  /** The view on display. `"workbench"` when the application starts; not saved. */
  readonly view: Source<ShellView>;
  /** Whether the sidebar is on display: docked, or open as an overlay. Does not follow the top-level view. */
  readonly sidebarVisible: Source<boolean>;
  /** Whether the right workbench panel (`workbench.aside`) is open. */
  readonly asideOpen: Source<boolean>;
  /** Whether the bottom workbench drawer (`workbench.bottom`) is open. */
  readonly bottomOpen: Source<boolean>;
  /** Whether the built-in terminal prefers the bottom drawer or the right aside panel. */
  readonly terminalDock: Source<TerminalDock>;
  /** Switches the view at once. The same view again does nothing. Leaving the workbench closes the sidebar overlay. */
  showView(view: ShellView): void;
  /** Opens or closes the right workbench panel. */
  setAsideOpen(open: boolean): void;
  /** Toggles the right workbench panel. */
  toggleAside(): void;
  /** Opens or closes the bottom workbench drawer. */
  setBottomOpen(open: boolean): void;
  /** Toggles the bottom workbench drawer. */
  toggleBottom(): void;
  /** Changes where the built-in terminal docks (`"bottom"` or `"aside"`). */
  setTerminalDock(dock: TerminalDock): void;
  /** Registers the toggle handler invoked by `Ctrl+\`` when the terminal is docked in the right aside panel. */
  registerAsideTerminalToggle(handler: () => void): () => void;
  /** Updates whether the terminal tab is currently the active tab inside the right aside panel. */
  setAsideTerminalActive(active: boolean): void;
}
