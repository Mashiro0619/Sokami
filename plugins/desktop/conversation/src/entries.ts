// The props of the registrations of the desktop plugin `conversation`, derived from the slot map and what they inject.

import type { ModelProviderId, ProjectId, ResourceId, SessionId, TurnId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { ProjectsState } from "@sokami/desktop-projects";
import type { CurrentState, ListState, PaneId, PanesState, WorkbenchViewMode } from "@sokami/desktop-sessions";
// Type only: brings in `workbench.main`.
import type {} from "@sokami/desktop-shell";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Project } from "@sokami/host-projects/protocol";
import type { SessionLimits, SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { Outcome } from "./errors.ts";
import type { TurnItems, TurnItemsKey } from "./items-source.ts";
import type { ThinkingDisplayMode } from "./settings.ts";
import type { CHAT_SETTINGS_CHILDREN, MAIN_CHILDREN } from "./slots.ts";
import type { ConversationViewStore } from "./view-store.ts";

/** The longest session title, as the Host limits it; the two ends disagreeing is a type error. */
export const TITLE_MAX_LENGTH: SessionLimits["titleMaxLength"] = 100;

/** What the main area is given. */
export interface MainInjected {
  sources: {
    current: Source<CurrentState>;
    panes: Source<PanesState>;
    viewMode: Source<WorkbenchViewMode>;
    listState: Source<ListState>;
    sessions: Source<readonly SessionSummary[]>;
    projects: Source<readonly Project[]>;
    projectsState: Source<ProjectsState>;
    connection: Source<ConnectionState>;
    /** The items of a turn, by its session and its `itemIds`. */
    items: (key: TurnItemsKey) => Source<TurnItems>;
    /** The states of `sessions.delete` and `sessions.new`: what is not registered is not offered. */
    deleteCommand: Source<CommandState>;
    newCommand: Source<CommandState>;
    showTraceIcons: Source<boolean | undefined>;
    thinkingDisplay: Source<ThinkingDisplayMode | undefined>;
  };
  formatDuration(ms: number): string;
  /** Runs `sessions.new` for a project, or for none: the place changes and the focus goes to the input area. */
  onPickProject(projectId: ProjectId | null): void;
  /** "Add project…" of the project picker. */
  onAddProject(): void;
  /** Sends the rename the title bar confirmed. */
  onSubmitRename(sessionId: SessionId, title: string): Promise<Outcome>;
  /** Runs `sessions.delete` for the session. */
  onDelete(sessionId: SessionId): void;
  /** Runs `sessions.new` without arguments. */
  onNewSession(): void;
  /** Subscribes to the given (or active) session again. */
  onResubscribe(sessionId?: SessionId): void;
  onRetry(sessionId: SessionId, turnId: TurnId): void;
  /** Forks the session after the turn; the new session is opened once it is made. */
  onFork(sessionId: SessionId, turnId: TurnId): void;
  /** Runs `sessions.open` for the session. */
  onOpenSession(sessionId: SessionId): void;
  /** Opens `sessionId` in the secondary side-by-side Split View pane. */
  onOpenInSplit(sessionId: SessionId): void;
  /** Closes the secondary Split View pane. */
  onCloseSplit(): void;
  /** Focuses either the primary or secondary Split View pane. */
  onFocusPane(pane: PaneId): void;
  /** Exits Multi-Session Overview back to chat. */
  onExitOverview(): void;
  /** Stops a running turn from the Overview card. */
  onStopTurn(sessionId: SessionId): void;
  /** Writes to the clipboard; `false` when it failed, which the user has been told. */
  onCopy(text: string): Promise<boolean>;
}

/** What the renderer of user messages is given. */
export interface UserItemInjected {
  sources: {
    connection: Source<ConnectionState>;
  };
  formatRelativeTime(timestamp: number): string;
  onCopy(text: string): Promise<boolean>;
  /**
   * Forks the session before the message of the turn: the new session is opened once it is made, with the
   * text of the message in its input area.
   */
  onRewrite(sessionId: SessionId, turnId: TurnId): void;
  /** Reads a data URL for an attached image resource (optionally downscaled for thumbnails). */
  onReadImageDataUrl(resourceId: ResourceId, maxDimension?: number): Promise<string | null>;
  /** Reads text preview for a large disk-backed paste attachment. */
  onReadResourceText(resourceId: ResourceId): Promise<string | null>;
}

/** What the renderer of assistant messages is given. */
export interface AssistantItemInjected {
  sources: {
    connection: Source<ConnectionState>;
    /** The states of `models.openSettings` and `sessions.new`: what is not registered is not offered. */
    modelSettingsCommand: Source<CommandState>;
    newCommand: Source<CommandState>;
    thinkingDisplay: Source<ThinkingDisplayMode | undefined>;
  };
  formatDuration(ms: number): string;
  onCopy(text: string): Promise<boolean>;
  /** Opens a web address in the system browser. */
  onOpenExternal(url: string): void;
  /** Runs `models.openSettings` for the provider. */
  onOpenModelSettings(providerId: ModelProviderId): void;
  /** Runs `sessions.new` without arguments. */
  onNewSession(): void;
}

/** What the chat settings page is given. */
export interface ChatSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    thinkingDisplay: Source<ThinkingDisplayMode | undefined>;
    showTraceIcons: Source<boolean | undefined>;
  };
  onSelectThinkingDisplay(mode: ThinkingDisplayMode): Promise<void>;
  onToggleTraceIcons(show: boolean): Promise<void>;
}

// biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot contract writes it.
type NoChildren = {};

export type MainProps = SlotComponentProps<"workbench.main", typeof MAIN_CHILDREN, ConversationViewStore, MainInjected>;

export type ChatSettingsPageProps = SlotComponentProps<
  "settings.page",
  typeof CHAT_SETTINGS_CHILDREN,
  undefined,
  ChatSettingsInjected
>;

export type UserItemProps = SlotComponentProps<
  "conversation.item",
  NoChildren,
  ConversationViewStore,
  UserItemInjected
>;

export type AssistantItemProps = SlotComponentProps<
  "conversation.item",
  NoChildren,
  ConversationViewStore,
  AssistantItemInjected
>;
