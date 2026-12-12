// The slots the desktop plugin `shell` declares, registered in the slot map.

import type { ShellView } from "./types.ts";

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "shell.view": { kind: "keyed"; props: { narrow: boolean } };
    "shell.overlay": { kind: "list"; props: { narrow: boolean } };
    "shell.titlebar.start": { kind: "list"; props: { view: ShellView; narrow: boolean } };
    "shell.titlebar.end": { kind: "list"; props: { view: ShellView; narrow: boolean } };
    "workbench.sidebar.top": { kind: "list"; props: { dismissSidebar: () => void } };
    "workbench.sidebar.section": { kind: "list"; props: { dismissSidebar: () => void } };
    "workbench.sidebar.bottom": { kind: "list"; props: { dismissSidebar: () => void } };
    "workbench.main": {
      kind: "single";
      props: { minPaneWidth: number; availableHeight: number; onMinHeightChange(height: number): void };
    };
    "workbench.main.actions": { kind: "list"; props: { group?: "session" | "window" } };
    "workbench.aside": {
      kind: "single";
      props: {
        narrow: boolean;
        closeAside: () => void;
        expanded: boolean;
        onExpandedChange: (expanded: boolean) => void;
      };
    };
    "workbench.bottom": { kind: "single"; props: { closeBottom: () => void } };
    // biome-ignore lint/complexity/noBannedTypes: `{}` is "no props from the parent", as the slot contract writes it.
    "about.section": { kind: "list"; props: {} };
  }
}
