// The public types of the desktop plugin `shell`: the top-level views and the service.

import type { Source } from "@sokami/store";

/** The top-level views; the keys of the `shell.view` slot. */
export type ShellView = "workbench" | (string & {});

/** `ctx.shell`. Both sources stay the same objects for as long as the plugin is loaded. */
export interface ShellService {
  /** The view on display. `"workbench"` when the application starts; not saved. */
  readonly view: Source<ShellView>;
  /** Whether the sidebar is on display: docked, or open as an overlay. Does not follow the top-level view. */
  readonly sidebarVisible: Source<boolean>;
  /** Switches the view at once. The same view again does nothing. Leaving the workbench closes the sidebar overlay. */
  showView(view: ShellView): void;
}
