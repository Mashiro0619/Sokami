// The five commands of the desktop plugin `projects`: their argument types, their conditions and their handlers.

import type { ProjectId } from "@sokami/contracts";
import { addError, isDisconnected, type Outcome, relocateError, removeError, renameError } from "./errors.ts";
import type { ProjectsModel } from "./model.ts";
import type { ProjectsViewStore } from "./view-store.ts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "projects.add": undefined;
    "projects.rename": { projectId?: ProjectId } | undefined;
    "projects.reveal": { projectId: ProjectId };
    "projects.relocate": { projectId: ProjectId };
    "projects.remove": { projectId: ProjectId };
  }
}

export interface ProjectsCommandsOptions {
  model: ProjectsModel;
  store: ProjectsViewStore;
  connected(): boolean;
  /** `pickAndAdd()` of the service: the model's, followed by showing the project in the sidebar. */
  pickAndAdd(): Promise<{ project: { id: ProjectId }; created: boolean } | null>;
  /** Expands the project and asks the interface to scroll to it. */
  showInSidebar(id: ProjectId, options?: { focus?: boolean }): void;
  /** Opens the folder dialog for a new location; `null` when the user cancels. */
  pickRelocation(projectName: string): Promise<string | null>;
  showItemInFolder(path: string): Promise<void>;
  /** Tells the user that the folder is a project already. */
  notifyExists(): void;
}

/** The handlers and conditions of the commands, and the two operations the components await themselves. */
export interface ProjectsCommands {
  add(): Promise<void>;
  addEnabled(): boolean;
  rename(args: { projectId?: ProjectId } | undefined): void;
  renameEnabled(args: { projectId?: ProjectId } | undefined): boolean;
  reveal(args: { projectId: ProjectId }): Promise<void>;
  revealEnabled(args: { projectId: ProjectId }): boolean;
  relocate(args: { projectId: ProjectId }): Promise<void>;
  remove(args: { projectId: ProjectId }): void;
  /** `relocate` and `remove` only need the connection. */
  connectedEnabled(): boolean;
  /** Sends the rename the row confirmed. The row keeps the request's state itself. */
  submitRename(id: ProjectId, name: string): Promise<Outcome>;
  /** Sends the removal the dialog confirmed. On success the dialog is closed and the focus moves on. */
  confirmRemove(id: ProjectId): Promise<Outcome>;
}

/** Creates the handlers. What they want the interface to do goes through the view store. */
export function createProjectsCommands(options: ProjectsCommandsOptions): ProjectsCommands {
  const { model, store, connected } = options;
  const actions = store.actions;

  return {
    async add() {
      let result: { project: { id: ProjectId }; created: boolean } | null;
      try {
        result = await options.pickAndAdd();
      } catch (error) {
        if (!isDisconnected(error)) actions.setRowError("add", addError(error));
        return;
      }
      if (result === null) return;
      actions.clearRowError("add");
      options.showInSidebar(result.project.id, { focus: true });
      if (!result.created) options.notifyExists();
    },
    addEnabled: () => connected() && !model.stateSource.getSnapshot().adding,

    rename(args) {
      const id = args?.projectId ?? store.getSnapshot().focusedProjectId;
      if (id === null || model.get(id) === undefined) return;
      // The row has to be there to be edited: a collapsed group still shows its row, so nothing to expand.
      actions.startRename(id);
    },
    renameEnabled: (args) =>
      connected() && (args?.projectId !== undefined || store.getSnapshot().focusedProjectId !== null),

    async reveal({ projectId }) {
      const project = model.get(projectId);
      if (project === undefined) return;
      try {
        await options.showItemInFolder(project.path);
      } catch (error) {
        actions.setRowError(projectId, {
          message: "projects.reveal.failed",
          details: error instanceof Error ? error.message : String(error),
        });
      }
      // The folder may have just been moved away: the system then opens nothing, and this read shows the warning.
      void model.reload();
    },
    revealEnabled: ({ projectId }) => {
      const project = model.get(projectId);
      return project !== undefined && project.folderStatus !== "missing";
    },

    async relocate({ projectId }) {
      const project = model.get(projectId);
      if (project === undefined) return;
      const path = await options.pickRelocation(project.name);
      if (path === null) return;
      actions.setRelocating(projectId);
      try {
        await model.relocate(projectId, path);
      } catch (error) {
        if (!isDisconnected(error)) {
          actions.setRowError(
            projectId,
            relocateError(error, (id) => model.get(id)?.name),
          );
        }
        return;
      } finally {
        if (store.getSnapshot().relocatingId === projectId) actions.setRelocating(null);
      }
      actions.clearRowError(projectId);
      actions.requestReveal(projectId, true);
    },

    remove({ projectId }) {
      if (model.get(projectId) !== undefined) actions.askRemove(projectId);
    },
    connectedEnabled: connected,

    async submitRename(id, name) {
      try {
        await model.rename(id, name);
      } catch (error) {
        return isDisconnected(error) ? "disconnected" : renameError(error);
      }
      return null;
    },

    async confirmRemove(id) {
      // Where the focus goes afterwards is decided while the project is still in the list.
      const before = model.list();
      const index = before.findIndex((project) => project.id === id);
      const next = index === -1 ? undefined : (before[index + 1] ?? before[index - 1]);
      try {
        if (!(await model.remove(id))) {
          actions.closeRemove();
          return null;
        }
      } catch (error) {
        if (isDisconnected(error)) return "disconnected";
        const failure = removeError(error);
        if (failure !== null) return failure;
        // Already removed elsewhere: the same as success.
        model.applyRemoved(id);
      }
      actions.closeRemove();
      actions.requestReveal(next?.id ?? "add", true);
      return null;
    },
  };
}
