// The two slots the main area declares, and what their entries are given.

import type { SessionId, TurnId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type { Item, TurnStatus } from "@sokami/host-sessions/protocol";
import type { ReactNode } from "react";

/** What the renderer of one item type is given on each render. */
export interface ConversationItemProps {
  /** The session the item belongs to: the key of what the interface remembers about it. */
  readonly sessionId: SessionId;
  readonly item: Item;
  readonly turn: {
    readonly id: TurnId;
    readonly status: TurnStatus;
    /** The turn was retried: its content is history, without actions. */
    readonly superseded: boolean;
    /** The turn is the last of the session. */
    readonly last: boolean;
    /** Present when this turn was executed by an external `TurnExecutor` (disables native in-place edit). */
    readonly executor?: { readonly kind: string; readonly id: string; readonly name?: string };
  };
  /** The item is still being generated: it has no `completedAt`. */
  readonly streaming: boolean;
  /** Whether completed trace rows show leading semantic icons. */
  readonly showTraceIcons: boolean;
  /** Optional slice mode when an assistant message's leading thinking blocks are folded into the preceding trace. */
  readonly renderMode?: "all" | "leadingThinkingOnly" | "withoutLeadingThinking";
}

/** What the turn-footer slot entries are given for each finished turn. */
export interface ConversationTurnFooterProps {
  readonly sessionId: SessionId;
  readonly turn: {
    readonly id: TurnId;
    readonly status: TurnStatus;
    readonly superseded: boolean;
    readonly last: boolean;
    readonly executor?: { readonly kind: string; readonly id: string; readonly name?: string };
  };
}

/** What the input area is given. */
export interface ConversationComposerProps {
  readonly target: Target;
  /** `hero` in the new-session view, `docked` below a conversation. */
  readonly layout: "hero" | "docked";
  /** Context controls attached to the top shelf of the input card. */
  readonly header?: ReactNode;
  /** True when this composer belongs to the currently active pane in Split View (defaults to `true`). */
  readonly active?: boolean;
}

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "conversation.item": { kind: "keyed"; props: ConversationItemProps };
    "conversation.turn.footer": { kind: "list"; props: ConversationTurnFooterProps };
    "conversation.new.attention": { kind: "list"; props: { onOpenSession(sessionId: SessionId): void } };
    "conversation.composer": { kind: "single"; props: ConversationComposerProps };
    // biome-ignore lint/complexity/noBannedTypes: `{}` means the section takes no parent props.
    "settings.chat.section": { kind: "list"; props: {} };
  }
}

/** The slots the main area renders. */
export const MAIN_CHILDREN = {
  "conversation.item": "keyed",
  "conversation.turn.footer": "list",
  "conversation.composer": "single",
  "conversation.new.attention": "list",
  "workbench.main.actions": "list",
} as const;

/** The child slot rendered by the chat settings page. */
export const CHAT_SETTINGS_CHILDREN = {
  "settings.chat.section": "list",
} as const;
