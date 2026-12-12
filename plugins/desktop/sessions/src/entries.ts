// The props of the registrations of the desktop plugin `sessions`, derived from the slot map and what they inject.

import type { SessionId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
// Type only: brings in `projects.group.sessions`, `settings.page`, and with them the sidebar slots of the shell.
import type { ProjectsClient } from "@sokami/desktop-projects";
import type {} from "@sokami/desktop-settings";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionDeletionPreview, SessionLimits, SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { Outcome } from "./errors.ts";
import type { CurrentState, ListState, PanesState, WorkbenchViewMode } from "./types.ts";
import type { SessionsViewStore } from "./view-store.ts";

/** The longest session title, as the Host limits it; the two ends disagreeing is a type error. */
export const TITLE_MAX_LENGTH: SessionLimits["titleMaxLength"] = 100;

export type WorkspaceDecision = { action: "keep" | "export" | "discard"; version: string };

/** What the "new session" button is given. */
export interface NewSessionInjected {
  sources: {
    current: Source<CurrentState>;
    viewMode: Source<WorkbenchViewMode>;
    /** The state of `sessions.new`: its key binding is shown on the button. */
    command: Source<CommandState>;
  };
  /** Runs `sessions.new`. */
  onNew(): void;
}

/** What the "multi-session overview" sidebar button is given. */
export interface OverviewButtonInjected {
  sources: {
    viewMode: Source<WorkbenchViewMode>;
    sessions: Source<readonly SessionSummary[]>;
    listState: Source<ListState>;
    /** The state of `sessions.toggleOverview`: its key binding is shown on hover/focus. */
    command: Source<CommandState>;
  };
  onToggleOverview(): void;
}

/** What a session list is given, in the "sessions" group and below a project alike. */
export interface ListInjected {
  sources: {
    sessions: Source<readonly SessionSummary[]>;
    listState: Source<ListState>;
    current: Source<CurrentState>;
    panes: Source<PanesState>;
    viewMode: Source<WorkbenchViewMode>;
    connection: Source<ConnectionState>;
    renameCommand: Source<CommandState>;
    deleteCommand: Source<CommandState>;
  };
  /** Formats a timestamp as a localized relative age string. */
  formatRelativeTime(timestamp: number, now?: number): string;
  /** Each runs the command of the same name. */
  onOpen(id: SessionId): void;
  onOpenInSplit(id: SessionId): void;
  onRename(id: SessionId): void;
  onDelete(id: SessionId): void;
  onTogglePin(id: SessionId, pinned: boolean): void;
  onToggleArchive(id: SessionId, archived: boolean): void;
  onEditTags(id: SessionId): void;
  onSaveTags(id: SessionId, tags: string[]): Promise<void>;
  onExportMarkdown(id: SessionId): void;
  /** Sends the rename the row confirmed. */
  onSubmitRename(id: SessionId, title: string): Promise<Outcome>;
  /** Sends the deletion the dialog confirmed. */
  onPrepareDelete(id: SessionId, signal: AbortSignal): Promise<SessionDeletionPreview | null>;
  onConfirmDelete(id: SessionId, decision?: WorkspaceDecision): Promise<Outcome>;
  /** Reads the list again. */
  onRetry(): void;
}

// biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot contract writes it.
type NoChildren = {};

export type NewSessionProps = SlotComponentProps<
  "workbench.sidebar.top",
  NoChildren,
  SessionsViewStore,
  NewSessionInjected
>;

export type OverviewButtonProps = SlotComponentProps<
  "workbench.sidebar.top",
  NoChildren,
  undefined,
  OverviewButtonInjected
>;

export type SectionProps = SlotComponentProps<"workbench.sidebar.section", NoChildren, SessionsViewStore, ListInjected>;

export type ProjectSessionsProps = SlotComponentProps<
  "projects.group.sessions",
  NoChildren,
  SessionsViewStore,
  ListInjected
>;

/** What the Settings "Archived Sessions" page is given. */
export interface ArchivedPageInjected {
  sources: {
    sessions: Source<readonly SessionSummary[]>;
    listState: Source<ListState>;
    projects: ProjectsClient["listSource"];
    connection: Source<ConnectionState>;
  };
  /** Closes settings and opens the archived session in the workbench. */
  onOpen(id: SessionId): void;
  /** Restores the archived session back to the sidebar. */
  onUnarchive(id: SessionId): Promise<void>;
  /** Permanently deletes the archived session after confirmation. */
  onPrepareDelete(id: SessionId, signal: AbortSignal): Promise<SessionDeletionPreview | null>;
  onConfirmDelete(id: SessionId, decision?: WorkspaceDecision): Promise<Outcome>;
  /** Retries loading the session list after an error. */
  onRetry(): void;
}

export type ArchivedPageProps = SlotComponentProps<"settings.page", NoChildren, undefined, ArchivedPageInjected>;
