// The three commands of the desktop plugin `composer`, entered in the command map.

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "composer.send": undefined;
    "composer.stop": undefined;
    "composer.focus": undefined;
  }
}

/** The key the text area sends with. A fixed entry of the key table, not a binding of `composer.send`. */
export const SEND_KEY = "Enter";
