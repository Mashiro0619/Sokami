import type { ReadCompaction } from "./read-compaction.ts";
// The props of the registrations of the desktop plugin `conversation`, derived from the slot map and what they inject.

import type { ItemId, ModelProviderId, ProjectId, ResourceId, SessionId, TurnId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { ProjectsState } from "@sokami/desktop-projects";
import type {
  CurrentState,
  HistoryAction,
  ListState,
  PaneId,
  PanesState,
  ReplyObservation,
  WorkbenchViewMode,
} from "@sokami/desktop-sessions";
// Type only: brings in `workbench.main`.
import type {} from "@sokami/desktop-shell";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { ModelProvider } from "@sokami/host-models/protocol";
import type { Project } from "@sokami/host-projects/protocol";
import type {
  ExecutionStopReceipt,
  SessionLimits,
  SessionSummary,
  UserAttachment,
} from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { ArtifactDescriptor } from "@sokami/ui-desktop/composed/markdown";
import type { ReadTextPage } from "@sokami/ui-desktop/lib/text-pages";
import type { Outcome } from "./errors.ts";
import type { TurnItems, TurnItemsKey } from "./items-source.ts";
import type { EditMessageMode, PerformanceUsageMode, ThinkingDisplayMode } from "./settings.ts";
import type { CHAT_SETTINGS_CHILDREN, MAIN_CHILDREN } from "./slots.ts";
import type { ConversationViewStore } from "./view-store.ts";

/** The longest session title, as the Host limits it; the two ends disagreeing is a type error. */
export const TITLE_MAX_LENGTH: SessionLimits["titleMaxLength"] = 100;
/** The longest user message text, as the Host limits it; the two ends disagreeing is a type error. */
export const INPUT_MAX_LENGTH: SessionLimits["inputTextMaxLength"] = 1048576;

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
    providers: Source<readonly ModelProvider[]>;
    modelSetup: Source<"provider" | "model" | null>;
    connection: Source<ConnectionState>;
    /** The items of a turn, by its session and its `itemIds`. */
    items: (key: TurnItemsKey) => Source<TurnItems>;
    /** The states of `sessions.delete` and `sessions.new`: what is not registered is not offered. */
    deleteCommand: Source<CommandState>;
    newCommand: Source<CommandState>;
    showTraceIcons: Source<boolean | undefined>;
    thinkingDisplay: Source<ThinkingDisplayMode | undefined>;
    performanceUsage: Source<PerformanceUsageMode | undefined>;
    canInsertSuggestion: Source<boolean>;
  };
  formatDuration(ms: number): string;
  /** Runs `sessions.new` for a project, or for none: the place changes and the focus goes to the input area. */
  onPickProject(projectId: ProjectId | null): void;
  /** Formats a timestamp as a localized relative age string. */
  formatRelativeTime(timestamp: number, now?: number): string;
  onSetupModel(): void;
  /** "Add project…" of the project picker. */
  onAddProject(): void;
  /** Sends the rename the title bar confirmed. */
  onSubmitRename(sessionId: SessionId, title: string): Promise<Outcome>;
  /** Runs `sessions.delete` for the session. */
  onDelete(sessionId: SessionId): void;
  /** Runs `sessions.new` without arguments. */
  onNewSession(): void;
  /** Reloads the session list after an error. */
  onReloadSessions(): void;
  /** Subscribes to the given (or active) session again. */
  onReadCompaction: ReadCompaction;
  onReadOlder(sessionId: SessionId): void;
  onReadWindow(sessionId: SessionId, target: HistoryAction): void;
  onReadItem(sessionId: SessionId, turnId: TurnId, itemId: ItemId): Promise<void>;
  onResubscribe(sessionId?: SessionId): void;
  onRetry(sessionId: SessionId, turnId: TurnId): void;
  /** Forks the session after the turn; the new session is opened once it is made. */
  onFork(sessionId: SessionId, turnId: TurnId): void;
  /** Opens a session's parent turn source URL in the system browser. */
  onOpenExternal(url: string): void;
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
  /** Clears the unread badge of one session. */
  onMarkRead(sessionId: SessionId): void;
  /** Clears all unread badges. */
  onMarkAllRead(): void;
  /** Pins or unpins a session from the Overview card. */
  onTogglePin(sessionId: SessionId, pinned: boolean): Promise<void>;
  /** Opens the shared tags editor dialog for the session. */
  onEditTags(sessionId: SessionId): void;
  /** Exports the session transcript to Markdown. */
  onExportMarkdown(sessionId: SessionId): void;
  /** Archives or restores a session (with undo toast handled by `desktop-sessions`). */
  onToggleArchive(sessionId: SessionId, archived: boolean): void;
  /** Stops a running turn (or running descendant subagents) from the Overview card. */
  onStopTurn(sessionId: SessionId): Promise<Outcome>;
  /** Batch-stops all currently running sessions from the Overview toolbar. */
  onStopAllTurns(): Promise<ExecutionStopReceipt>;
  /** Writes to the clipboard; `false` when it failed, which the user has been told. */
  onCopy(text: string): Promise<boolean>;
  /** Inserts a starter suggestion prompt into the new-session composer and focuses it. */
  onInsertSuggestion(projectId: ProjectId | null, text: string): void;
}

/** What the renderer of user messages is given. */
export interface UserItemInjected {
  sources: {
    connection: Source<ConnectionState>;
    sessions: Source<readonly SessionSummary[]>;
    editMessageMode: Source<EditMessageMode | undefined>;
  };
  formatRelativeTime(timestamp: number): string;
  onCopy(text: string): Promise<boolean>;
  /** Edits this turn's message in-place via `turn/edit` (rewinds subsequent turns and starts a fresh reply). */
  onEdit(
    sessionId: SessionId,
    turnId: TurnId,
    itemId: ItemId,
    text: string,
    attachments?: readonly UserAttachment[],
  ): Promise<Outcome>;
  /**
   * Forks the session before the message of the turn: the new session is opened once it is made, with the
   * text of the message in its input area.
   */
  onRewrite(sessionId: SessionId, turnId: TurnId): void;
  /** Reads a data URL for an attached image resource (optionally downscaled for thumbnails). */
  onReadImageDataUrl(resourceId: ResourceId, maxDimension?: number, signal?: AbortSignal): Promise<string | null>;
  /** Reads text preview for a large disk-backed paste attachment. */
  onReadResourceText: ReadTextPage<ResourceId>;
}

/** What the renderer of assistant messages is given. */
export interface AssistantItemInjected {
  observeReply(sessionId: SessionId, turnId: TurnId): ReplyObservation | undefined;
  sources: {
    connection: Source<ConnectionState>;
    /** The states of optional commands: what is not registered is not offered. */
    modelSettingsCommand: Source<CommandState>;
    newCommand: Source<CommandState>;
    openArtifactCommand: Source<CommandState>;
    openInBrowserCommand: Source<CommandState>;
    thinkingDisplay: Source<ThinkingDisplayMode | undefined>;
  };
  formatDuration(ms: number): string;
  onCopy(text: string): Promise<boolean>;
  /** Opens a web address in the system browser. */
  onOpenExternal(url: string): void;
  /** Opens a web address inside Sokami's isolated built-in browser panel. */
  onOpenInBrowser(url: string): void;
  /** Docks an HTML/SVG artifact into the right workbench panel. */
  onOpenArtifact(artifact: ArtifactDescriptor): void;
  /** Saves an HTML/SVG artifact or Mermaid diagram via the native save dialog. */
  onDownloadArtifact(filename: string, content: string, mime: string): void;
  /** Runs `models.openSettings` for the provider. */
  onOpenModelSettings(providerId: ModelProviderId): void;
  /** Compacts the current session context (e.g. after `model.context_overflow`). */
  onCompactSession?(sessionId: SessionId): Promise<void>;
  /** Runs `sessions.new` without arguments. */
  onNewSession(): void;
}

/** What the chat settings page is given. */
export interface ChatSettingsInjected {
  sources: {
    connection: Source<ConnectionState>;
    editMessageMode: Source<EditMessageMode | undefined>;
    thinkingDisplay: Source<ThinkingDisplayMode | undefined>;
    showTraceIcons: Source<boolean | undefined>;
    performanceUsage: Source<PerformanceUsageMode | undefined>;
  };
  onSelectEditMessageMode(mode: EditMessageMode): Promise<void>;
  onSelectThinkingDisplay(mode: ThinkingDisplayMode): Promise<void>;
  onToggleTraceIcons(show: boolean): Promise<void>;
  onSelectPerformanceUsage(mode: PerformanceUsageMode): Promise<void>;
}

/** What the composer header telemetry row is given. */
export interface ComposerHeaderStatInjected {
  sources: {
    panes: Source<PanesState>;
    performanceUsage: Source<PerformanceUsageMode | undefined>;
  };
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

export type ComposerHeaderStatProps = SlotComponentProps<
  "composer.header",
  NoChildren,
  undefined,
  ComposerHeaderStatInjected
>;
