// The props of the three registrations of the desktop plugin `sessions`, derived from the slot map and what they inject.

import type { SessionId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
// Type only: brings in `projects.group.sessions`, and with it the sidebar slots of the shell.
import type {} from "@sokami/desktop-projects";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionLimits, SessionSummary } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import type { Outcome } from "./errors.ts";
import type { CurrentState, ListState } from "./types.ts";
import type { SessionsViewStore } from "./view-store.ts";

/** The longest session title, as the Host limits it; the two ends disagreeing is a type error. */
export const TITLE_MAX_LENGTH: SessionLimits["titleMaxLength"] = 100;

/** What the "new session" button is given. */
export interface NewSessionInjected {
  sources: {
    current: Source<CurrentState>;
    /** The state of `sessions.new`: its key binding is shown on the button. */
    command: Source<CommandState>;
  };
  /** Runs `sessions.new`. */
  onNew(): void;
}

/** What a session list is given, in the "sessions" group and below a project alike. */
export interface ListInjected {
  sources: {
    sessions: Source<readonly SessionSummary[]>;
    listState: Source<ListState>;
    current: Source<CurrentState>;
    connection: Source<ConnectionState>;
  };
  /** Each runs the command of the same name. */
  onOpen(id: SessionId): void;
  onRename(id: SessionId): void;
  onDelete(id: SessionId): void;
  /** Sends the rename the row confirmed. */
  onSubmitRename(id: SessionId, title: string): Promise<Outcome>;
  /** Sends the deletion the dialog confirmed. */
  onConfirmDelete(id: SessionId): Promise<Outcome>;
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

export type SectionProps = SlotComponentProps<"workbench.sidebar.section", NoChildren, SessionsViewStore, ListInjected>;

export type ProjectSessionsProps = SlotComponentProps<
  "projects.group.sessions",
  NoChildren,
  SessionsViewStore,
  ListInjected
>;
