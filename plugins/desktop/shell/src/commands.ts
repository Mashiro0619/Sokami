// The commands of the desktop plugin `shell`, registered in the command map.

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "shell.toggleSidebar": undefined;
    "shell.toggleAside": undefined;
    "shell.toggleBottom": undefined;
    "shell.newWindow": undefined;
  }
}

/** Toggle the left navigation sidebar (`Ctrl+B`). */
export const TOGGLE_SIDEBAR = "shell.toggleSidebar";
/** Toggle the right workbench aside panel (`Ctrl+Shift+B`). */
export const TOGGLE_ASIDE = "shell.toggleAside";
/** Toggle the bottom workbench drawer (`Ctrl+\``). */
export const TOGGLE_BOTTOM = "shell.toggleBottom";
/** Open a new desktop window sharing the same Host process (`Ctrl+Shift+N`). */
export const NEW_WINDOW = "shell.newWindow";
