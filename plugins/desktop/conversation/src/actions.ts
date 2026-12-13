// The operations of the main area that send requests: retrying the last turn, forking at a turn, renaming from
// the title bar, adding a project from the picker, and copying. No React, no Cordis.

import type { MethodName, ParamsOf, ProjectId, ResultOf, SessionId, TurnId } from "@sokami/contracts";
import type { CurrentState, PanesState, ReplyWait, Target } from "@sokami/desktop-sessions";
import type { ForkCut, Item, UserAttachment } from "@sokami/host-sessions/protocol";
import { isWebUrl } from "@sokami/ui-desktop/lib/plain-links";
import {
  addProjectError,
  editError,
  forkError,
  isDisconnected,
  type Outcome,
  renameError,
  retryError,
} from "./errors.ts";
import { lastReplyText } from "./turn-view.ts";
import type { ConversationViewStore } from "./view-store.ts";

export interface ConversationActionsOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  store: ConversationViewStore;
  beginReply?(target: Target): ReplyWait | undefined;
  followOwnTurn?(sessionId: SessionId, turnId: TurnId): void;
  /** The snapshot of `ctx.sessions.currentSource`. */
  current(): CurrentState;
  /** Optional snapshot of `ctx.sessions.panesSource` so retries/forks in split & aside panes stay synced. */
  panes?(): PanesState;
  /** `ctx.sessions.getItem`. */
  getItem(sessionId: SessionId, id: Item["id"]): Item | undefined;
  /** `ctx.sessions.rename`. */
  rename(sessionId: SessionId, title: string): Promise<void>;
  /** `ctx.sessions.fork`: resolves with the id of the new session once it is in the list. */
  fork(sessionId: SessionId, turnId: TurnId, cut: ForkCut): Promise<SessionId | null>;
  /** Runs `sessions.open` for a session of the list. */
  open(sessionId: SessionId): void;
  /** `ctx.sessions.openNew`. */
  openNew(projectId: ProjectId | null): void;
  /** `ctx.projects.pickAndAdd`; `null` when the user cancels. */
  pickAndAddProject(): Promise<{ project: { id: ProjectId } } | null>;
  /** The snapshot of `ctx.shell.view` is the workbench. */
  inWorkbench(): boolean;
  writeClipboard(text: string): Promise<void>;
  /** Tells the user something that has no place of its own on screen. */
  notify(message: "conversation.copy.done" | "conversation.copy.failed" | "conversation.markdown.openFailed"): void;
  /** `ctx.native.shell.openExternal`. */
  openExternal(url: string): Promise<void>;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

export interface ConversationActions {
  /** Retries an eligible turn, opening a branch when the Host creates one. */
  retry(sessionId: SessionId, turnId: TurnId): Promise<void>;
  /** Edits a specific user message in a new branch, preserving the complete source. */
  edit(
    sessionId: SessionId,
    turnId: TurnId,
    itemId: Item["id"],
    text: string,
    attachments?: readonly UserAttachment[],
  ): Promise<Outcome>;
  /** The session got a new turn: a failed retry has nothing left to say. */
  turnsChanged(): void;
  /**
   * Forks the session at a turn and opens the new session, unless the user has gone elsewhere meanwhile. Its
   * state and failure live in the view store.
   */
  fork(sessionId: SessionId, turnId: TurnId, cut: ForkCut): Promise<void>;
  /** Sends the rename the title bar confirmed. The input keeps the request's state itself. */
  submitRename(sessionId: SessionId, title: string): Promise<Outcome>;
  /** "Add project…" of the project picker: on success the new-session place moves to the project. */
  addProject(): Promise<void>;
  /** Writes to the clipboard; `false` when it failed, which the user is told. */
  copy(text: string): Promise<boolean>;
  /** Opens a web address in the system browser; anything else is refused here as it is in the main process. */
  openLink(url: string): Promise<void>;
  /** The handler of `conversation.copyLastReply`. */
  copyLastReply(): Promise<void>;
  copyLastReplyEnabled(): boolean;
}

/** Creates the operations. */
export function createConversationActions(options: ConversationActionsOptions): ConversationActions {
  const { request, store } = options;
  const actions = store.actions;

  function openBranch(sessionId: SessionId, forked: SessionId): void {
    if (forked === sessionId) return;
    // Only while the session it was asked in is still open in any visible pane: the user may have gone elsewhere.
    const isStillOpen = (): boolean => {
      if (options.panes !== undefined) {
        const panes = options.panes();
        return (
          (panes.primary.target?.kind === "session" && panes.primary.target.sessionId === sessionId) ||
          (panes.secondary?.target?.kind === "session" && panes.secondary.target.sessionId === sessionId) ||
          (panes.aside?.target?.kind === "session" && panes.aside.target.sessionId === sessionId)
        );
      }
      const { current } = options.current();
      return current?.kind === "session" && current.sessionId === sessionId;
    };
    if (isStillOpen()) options.open(forked);
  }

  const lastReply = (): string | null => {
    const { view } = options.current();
    return view === null ? null : lastReplyText(view.turns, (id) => options.getItem(view.sessionId, id));
  };

  const copy = async (text: string): Promise<boolean> => {
    try {
      await options.writeClipboard(text);
    } catch {
      // The reason is the system's and nothing the user can act on: the sentence is all there is to say.
      options.notify("conversation.copy.failed");
      return false;
    }
    return true;
  };

  return {
    async retry(sessionId, turnId) {
      if (store.getSnapshot().sessions[sessionId]?.retry?.phase === "pending") return;
      const wait = options.beginReply?.({ kind: "session", sessionId });
      actions.setRetry(sessionId, { turnId, phase: "pending" });
      try {
        const started = await request("turn/retry", { sessionId, turnId });
        wait?.confirm(started.sessionId, started.turnId);
        openBranch(sessionId, started.sessionId);
        options.followOwnTurn?.(started.sessionId, started.turnId);
      } catch (error) {
        wait?.cancel();
        // The connection ended: the button comes back, disabled with the connection. Whether the retry was
        // accepted shows after the next subscription.
        if (isDisconnected(error)) actions.setRetry(sessionId, null);
        else {
          const panes = options.panes?.();
          const tail = [panes?.primary.view, panes?.secondary?.view, panes?.aside?.view, options.current().view]
            .find((view) => view?.sessionId === sessionId)
            ?.turns.at(-1)?.id;
          actions.setRetry(sessionId, {
            turnId,
            phase: "failed",
            error: retryError(error),
            ...(tail === undefined || tail === turnId ? {} : { tailAtFailure: tail }),
          });
        }
        return;
      }
      // The new turn arrived before the response.
      actions.setRetry(sessionId, null);
    },

    async edit(sessionId, turnId, itemId, text, attachments) {
      const wait = options.beginReply?.({ kind: "session", sessionId });
      try {
        const started = await request("turn/edit", {
          sessionId,
          turnId,
          itemId,
          input: { text, ...(attachments === undefined ? {} : { attachments: [...attachments] }) },
        });
        wait?.confirm(started.sessionId, started.turnId);
        openBranch(sessionId, started.sessionId);
        options.followOwnTurn?.(started.sessionId, started.turnId);
      } catch (error) {
        wait?.cancel();
        return isDisconnected(error) ? "disconnected" : editError(error);
      }
      return null;
    },

    turnsChanged() {
      const views = [];
      if (options.panes !== undefined) {
        const panes = options.panes();
        if (panes.primary.view !== null) views.push(panes.primary.view);
        if (panes.secondary?.view !== null && panes.secondary?.view !== undefined) views.push(panes.secondary.view);
        if (panes.aside?.view !== null && panes.aside?.view !== undefined) views.push(panes.aside.view);
      } else {
        const { view } = options.current();
        if (view !== null) views.push(view);
      }
      const sessionsState = store.getSnapshot().sessions;
      for (const view of views) {
        const retry = sessionsState[view.sessionId]?.retry;
        // The error stays until the next retry or until the session has a turn after the one it is about.
        if (retry?.phase === "failed" && view.turns.at(-1)?.id !== (retry.tailAtFailure ?? retry.turnId))
          actions.setRetry(view.sessionId, null);
      }
    },

    async fork(sessionId, turnId, cut) {
      if (store.getSnapshot().sessions[sessionId]?.fork?.phase === "pending") return;
      actions.setFork(sessionId, { turnId, cut, phase: "pending" });
      let forked: SessionId | null;
      try {
        forked = await options.fork(sessionId, turnId, cut);
      } catch (error) {
        // The connection ended: the button comes back, disabled with the connection. Whether the fork was
        // made shows in the list that is read on connecting again.
        if (isDisconnected(error)) actions.setFork(sessionId, null);
        else actions.setFork(sessionId, { turnId, cut, phase: "failed", error: forkError(error) });
        return;
      }
      actions.setFork(sessionId, null);
      if (forked === null) return;
      openBranch(sessionId, forked);
    },

    async submitRename(sessionId, title) {
      try {
        await options.rename(sessionId, title);
      } catch (error) {
        return isDisconnected(error) ? "disconnected" : renameError(error);
      }
      return null;
    },

    async addProject() {
      actions.setAddProjectError(null);
      let result: { project: { id: ProjectId } } | null;
      try {
        result = await options.pickAndAddProject();
      } catch (error) {
        if (!isDisconnected(error)) actions.setAddProjectError(addProjectError(error));
        return;
      }
      // Cancelled: nothing changes. A folder that is a project already is chosen like a new one.
      if (result === null) return;
      // Only while the new-session view is still what is open: the user may have gone elsewhere meanwhile.
      if (options.current().current?.kind === "new") options.openNew(result.project.id);
    },

    copy,

    async openLink(url) {
      if (!isWebUrl(url)) return;
      try {
        await options.openExternal(url);
      } catch (error) {
        options.logWarn("opening a link failed", { error });
        options.notify("conversation.markdown.openFailed");
      }
    },

    async copyLastReply() {
      const text = lastReply();
      if (text === null) return;
      // There is no button to turn into a check mark: a toast says it worked.
      if (await copy(text)) options.notify("conversation.copy.done");
    },
    copyLastReplyEnabled: () => options.inWorkbench() && lastReply() !== null,
  };
}
