// The commands of the desktop plugin `shell`, registered in the command map.

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "shell.toggleSidebar": undefined;
  }
}

/** The id of the one command. */
export const TOGGLE_SIDEBAR = "shell.toggleSidebar";
