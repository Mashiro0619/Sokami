// The command of the desktop plugin `conversation`, entered in the command map.

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "conversation.copyLastReply": undefined;
  }
}

/** The command's id; the key binding is `Ctrl+Shift+C`. */
export const COPY_LAST_REPLY = "conversation.copyLastReply";
