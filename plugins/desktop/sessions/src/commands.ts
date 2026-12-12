// The four commands of the desktop plugin `sessions`: their argument types, their conditions and their handlers.

import type { ProjectId, SessionId } from "@sokami/contracts";
import type { SessionDeletionChoice } from "@sokami/host-sessions/protocol";
import { isDisconnected, type Outcome, removeError, renameError } from "./errors.ts";
import type { SessionsModel } from "./model.ts";
import { filterActiveSessions, focusAfterRemoval, listKey } from "./rows.ts";
import type { SessionsViewStore } from "./view-store.ts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "sessions.new": { projectId?: ProjectId | null } | undefined;
    "sessions.open": { sessionId: SessionId };
    "sessions.openInSplit": { sessionId: SessionId };
    "sessions.closeSplit": undefined;
    "sessions.toggleOverview": undefined;
    "sessions.editTags": { sessionId: SessionId };
    "sessions.exportMarkdown": { sessionId: SessionId };
    "sessions.toggleArchive": { sessionId: SessionId; archived: boolean };
    "sessions.rename": { sessionId?: SessionId } | undefined;
    "sessions.delete": { sessionId?: SessionId } | undefined;
  }
}

export interface SessionsCommandsOptions {
  model: SessionsModel;
  store: SessionsViewStore;
  connected(): boolean;
  /** The snapshot of `ctx.shell.sidebarVisible`. */
  sidebarVisible(): boolean;
  /** `ctx.shell.showView("workbench")`: does nothing when the workbench is on display already. */
  showWorkbench(): void;
  /** `ctx.projects.showInSidebar`: expands the project so that its sessions are drawn. */
  showProject(projectId: ProjectId): void;
  /** Moves the focus into the input area, when there is one. */
  focusComposer(): void;
}

/** The handlers and conditions of the commands, and the two operations the components await themselves. */
export interface SessionsCommands {
  openNew(args: { projectId?: ProjectId | null } | undefined): void;
  open(args: { sessionId: SessionId }): void;
  openEnabled(args: { sessionId: SessionId }): boolean;
  rename(args: { sessionId?: SessionId } | undefined): void;
  renameEnabled(args: { sessionId?: SessionId } | undefined): boolean;
  remove(args: { sessionId?: SessionId } | undefined): void;
  removeEnabled(args: { sessionId?: SessionId } | undefined): boolean;
  /** Sends the rename the row confirmed. The row keeps the request's state itself. */
  submitRename(id: SessionId, title: string): Promise<Outcome>;
  /** Sends the deletion the dialog confirmed. On success the dialog is closed and the focus moves on. */
  confirmRemove(id: SessionId, workspace?: SessionDeletionChoice): Promise<Outcome>;
}

/** Creates the handlers. What they want the interface to do goes through the view store. */
export function createSessionsCommands(options: SessionsCommandsOptions): SessionsCommands {
  const { model, store, connected } = options;
  const actions = store.actions;

  const currentSessionId = (): SessionId | null => {
    const { current } = model.currentSource.getSnapshot();
    return current?.kind === "session" ? current.sessionId : null;
  };

  return {
    openNew(args) {
      options.showWorkbench();
      const { current } = model.currentSource.getSnapshot();
      let projectId: ProjectId | null = null;
      if (args?.projectId !== undefined) projectId = args.projectId;
      else if (current?.kind === "session") projectId = model.get(current.sessionId)?.projectId ?? null;
      else if (current?.kind === "new") projectId = current.projectId;
      model.openNew(projectId);
      options.focusComposer();
    },

    open({ sessionId }) {
      if (model.get(sessionId) === undefined) return;
      options.showWorkbench();
      // Already open in chat view: all that is left to do is to take the user to where they type.
      if (model.viewModeSource.getSnapshot() === "chat" && currentSessionId() === sessionId) options.focusComposer();
      else model.open(sessionId);
    },
    openEnabled: (args) => args !== undefined && model.get(args.sessionId) !== undefined,

    rename(args) {
      const id = args?.sessionId ?? store.getSnapshot().focusedSessionId;
      const session = id === null ? undefined : model.get(id);
      if (session === undefined) return;
      if (args?.sessionId !== undefined) {
        // Asked for from elsewhere: the row has to be drawn to be edited.
        if (session.projectId !== null) options.showProject(session.projectId);
        actions.setExpanded(listKey(session.projectId), true);
      }
      actions.startRename(session.id);
    },
    renameEnabled: (args) =>
      connected() &&
      options.sidebarVisible() &&
      (args?.sessionId !== undefined || store.getSnapshot().focusedSessionId !== null),

    remove(args) {
      const id = args?.sessionId ?? store.getSnapshot().focusedSessionId;
      if (id !== null && model.get(id) !== undefined) actions.askRemove(id);
    },
    removeEnabled: (args) =>
      connected() && (args?.sessionId !== undefined || store.getSnapshot().focusedSessionId !== null),

    async submitRename(id, title) {
      try {
        await model.rename(id, title);
      } catch (error) {
        return isDisconnected(error) ? "disconnected" : renameError(error);
      }
      return null;
    },

    async confirmRemove(id, workspace) {
      // Where the focus goes afterwards is decided while the session is still in its list.
      const view = store.getSnapshot();
      const refocus = view.removing?.id === id && view.removing.refocus;
      const session = model.get(id);
      const next =
        session === undefined
          ? "new"
          : focusAfterRemoval(
              filterActiveSessions(model.listByProject(session.projectId)),
              id,
              view.expanded.includes(listKey(session.projectId)),
              [currentSessionId(), view.renamingId],
            );
      try {
        if (!(await model.remove(id, workspace))) {
          actions.closeRemove();
          return null;
        }
      } catch (error) {
        if (isDisconnected(error)) return "disconnected";
        const failure = removeError(error);
        if (failure !== null) return failure;
        // Already deleted elsewhere: the same as success.
        model.applySessionRemoved({ sessionId: id });
      }
      actions.closeRemove();
      if (refocus) actions.requestFocus(next);
      return null;
    },
  };
}
