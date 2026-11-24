// The props of the project group, derived from the slot map and what its registration injects.

import type { ProjectId } from "@sokami/contracts";
import type { CommandState } from "@sokami/desktop-commands";
import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Project, ProjectLimits } from "@sokami/host-projects/protocol";
import type { Source } from "@sokami/store";
import type { Outcome } from "./errors.ts";
import type { ProjectsState } from "./model.ts";
import type {} from "./slots.ts";
import type { ProjectsViewStore, RowTarget } from "./view-store.ts";

/** The longest project name, as the Host limits it; the two ends disagreeing is a type error. */
export const NAME_MAX_LENGTH: ProjectLimits["nameMaxLength"] = 100;

/** The slot the project group renders. */
export const SECTION_CHILDREN = { "projects.group.sessions": "single" } as const;

export interface SectionInjected {
  sources: {
    projects: Source<readonly Project[]>;
    /** The model's own state: whether the list is read, and whether an add is under way. */
    model: Source<ProjectsState>;
    connection: Source<ConnectionState>;
    /** The state of `sessions.new`, a command of the desktop plugin `sessions`: there only with that plugin. */
    newSessionCommand: Source<CommandState>;
  };
  /** Runs `sessions.new` for the project. */
  onNewSession(id: ProjectId): void;
  /** Each runs the command of the same name. */
  onAdd(): void;
  onRename(id: ProjectId): void;
  onReveal(id: ProjectId): void;
  onRelocate(id: ProjectId): void;
  onRemove(id: ProjectId): void;
  /** Sends the rename the row confirmed. */
  onSubmitRename(id: ProjectId, name: string): Promise<Outcome>;
  /** Sends the removal the dialog confirmed. */
  onConfirmRemove(id: ProjectId): Promise<Outcome>;
  onRetry(): void;
  onDismissError(target: RowTarget): void;
}

export type SectionProps = SlotComponentProps<
  "workbench.sidebar.section",
  typeof SECTION_CHILDREN,
  ProjectsViewStore,
  SectionInjected
>;
