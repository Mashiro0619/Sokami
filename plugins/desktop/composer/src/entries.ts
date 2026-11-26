// The props of the input area's registration, derived from the slot map and what it injects.

import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
// Type only: brings in `conversation.composer`.
import type {} from "@sokami/desktop-conversation";
import type { ModelsState, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionLimits } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { SendKeyMode } from "./settings.ts";
import type { COMPOSER_CHILDREN } from "./slots.ts";
import type { ComposerViewStore } from "./view-store.ts";

/** The longest message, as the Host limits it; the two ends disagreeing is a type error. */
export const INPUT_MAX_LENGTH: SessionLimits["inputTextMaxLength"] = 1048576;

/** What the input area is given. */
export interface ComposerInjected {
  sources: {
    current: Source<CurrentState>;
    connection: Source<ConnectionState>;
    models: Source<ModelsState>;
    /** The model and reasoning level of a place, and whether they can be used. */
    selection: (target: Target) => Source<ResolvedSelection>;
    /** The state of `composer.stop`: its key binding is shown on the button. */
    stopCommand: Source<CommandState>;
    /** User-configured submit key (`Enter` vs `Ctrl+Enter`). */
    sendKey: Source<SendKeyMode | undefined>;
  };
  /** The text of the place changed; `composing` while an input method has unconfirmed input. */
  onChange(target: Target, text: string, composing: boolean): void;
  /** The text area lost the focus: what is unsaved is saved now. */
  onBlur(target: Target): void;
  /** Runs `composer.send`. */
  onSend(): void;
  /** Runs `composer.stop`. */
  onStop(): void;
  onDismissError(target: Target): void;
}

export interface ComposerSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    sendKey: Source<SendKeyMode | undefined>;
  };
  onSelectSendKey(mode: SendKeyMode): Promise<void>;
}

export type ComposerProps = SlotComponentProps<
  "conversation.composer",
  typeof COMPOSER_CHILDREN,
  ComposerViewStore,
  ComposerInjected
>;

export type ComposerSettingsProps = SlotComponentProps<
  "settings.chat.section",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  undefined,
  ComposerSettingsInjected
>;
