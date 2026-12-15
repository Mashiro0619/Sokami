// The props of the input area's registration, derived from the slot map and what it injects.

import type { QueuedMessageId, ResourceId, SessionId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
// Type only: brings in `conversation.composer`.
import type {} from "@sokami/desktop-conversation";
import type { ModelsState, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, PanesState, Target } from "@sokami/desktop-sessions";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type {
  QueuedMessage,
  QueueMode,
  SessionLimits,
  SessionSummary,
  UserAttachment,
} from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { ReadTextPage } from "@sokami/ui-desktop/lib/text-pages";
import type { MentionResults } from "./components/mention-popover.tsx";
import type { MidTurnSendMode, SendKeyMode } from "./settings.ts";
import type { COMPOSER_CHILDREN } from "./slots.ts";
import type { SlashCommandItem } from "./types.ts";
import type { ComposerViewStore } from "./view-store.ts";

/** The longest message, as the Host limits it; the two ends disagreeing is a type error. */
export const INPUT_MAX_LENGTH: SessionLimits["inputTextMaxLength"] = 1048576;
export const MAX_ATTACHMENTS_PER_PLACE = 20;

/** What the input area is given. */
export interface ComposerInjected {
  sources: {
    current: Source<CurrentState>;
    panes: Source<PanesState>;
    sessions: Source<readonly SessionSummary[]>;
    connection: Source<ConnectionState>;
    models: Source<ModelsState>;
    selection: (target: Target) => Source<ResolvedSelection>;
    stopCommand: Source<CommandState>;
    sendKey: Source<SendKeyMode | undefined>;
    midTurnSendMode: Source<MidTurnSendMode | undefined>;
    largePasteChars: Source<number | undefined>;
    largePasteLines: Source<number | undefined>;
  };
  onChange(target: Target, text: string, composing: boolean): void;
  onBlur(target: Target): void;
  onResolveDraft(target: Target, choice: "local" | "remote"): void;
  onSend(target: Target): void;
  onEnqueue(target: Target, mode?: QueueMode): void;
  onUpdateQueued(sessionId: SessionId, messageId: QueuedMessageId, text: string): Promise<boolean>;
  onRemoveQueued(sessionId: SessionId, messageId: QueuedMessageId): void;
  onRestoreQueued(message: QueuedMessage): Promise<void>;
  onPromoteQueued(sessionId: SessionId, messageId: QueuedMessageId, mode?: QueueMode): void;
  onStop(target: Target): void;
  onDismissError(target: Target): void;
  onAttachFiles(target: Target, files: readonly File[]): Promise<void>;
  onPickFiles(target: Target): Promise<void>;
  onPasteLargeText(target: Target, text: string): Promise<void>;
  onRemoveAttachment(target: Target, resourceId: ResourceId): void;
  onRemoveQuote(target: Target, quoteId: string): void;
  onClearQuotes(target: Target): void;
  onAttachQuotes(target: Target): Promise<void>;
  onReadResourceText: ReadTextPage<ResourceId>;
  getFreshDraft?(target: Target): { text: string; sending: boolean; attachments: readonly UserAttachment[] };
  onQueryMentions(input: {
    target: Target;
    query: string;
    dirPrefix?: string;
    refresh: boolean;
    signal: AbortSignal;
    preview(results: MentionResults): void;
  }): Promise<MentionResults>;
  onQuerySlash(input: { target: Target; query: string }): Promise<SlashCommandItem[]>;
  onOpenModelSettings?(): void;
}

export interface ComposerSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    sendKey: Source<SendKeyMode | undefined>;
    midTurnSendMode: Source<MidTurnSendMode | undefined>;
    largePasteChars: Source<number | undefined>;
    largePasteLines: Source<number | undefined>;
  };
  onSelectSendKey(mode: SendKeyMode): Promise<void>;
  onSelectMidTurnSendMode(mode: MidTurnSendMode): Promise<void>;
  onSetLargePasteChars(chars: number): Promise<void>;
  onSetLargePasteLines(lines: number): Promise<void>;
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
