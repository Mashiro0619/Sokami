// The commands of the desktop plugin `conversation`, entered in the command map.

import type { SessionId, TurnId } from "@sokami/contracts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "conversation.copyLastReply": undefined;
    "conversation.revealTurn": { sessionId: SessionId; turnId: TurnId; expandTraces?: boolean };
  }
}

/** The command's id; the key binding is `Ctrl+Shift+C`. */
export const COPY_LAST_REPLY = "conversation.copyLastReply";
/** Scrolls the target session's transcript to a specific turn and briefly highlights it. */
export const REVEAL_TURN = "conversation.revealTurn";
