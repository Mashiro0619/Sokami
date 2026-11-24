// The operations of the main area that send requests: retrying the last turn, renaming from the title bar,
// adding a project from the picker, and copying. No React, no Cordis.

import type { MethodName, ParamsOf, ProjectId, ResultOf, SessionId, TurnId } from "@sokami/contracts";
import type { CurrentState } from "@sokami/desktop-sessions";
import type { Item } from "@sokami/host-sessions/protocol";
import { addProjectError, isDisconnected, type Outcome, renameError, retryError } from "./errors.ts";
import { isWebUrl } from "./plain-links.ts";
import { lastReplyText } from "./turn-view.ts";
import type { ConversationViewStore } from "./view-store.ts";

export interface ConversationActionsOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  store: ConversationViewStore;
  /** The snapshot of `ctx.sessions.currentSource`. */
  current(): CurrentState;
  getItem(id: Item["id"]): Item | undefined;
  /** `ctx.sessions.rename`. */
  rename(sessionId: SessionId, title: string): Promise<void>;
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
  /** Sends `turn/retry` for the session's last turn. Its state and failure live in the view store. */
  retry(sessionId: SessionId, turnId: TurnId): Promise<void>;
  /** The session got a new turn: a failed retry has nothing left to say. */
  turnsChanged(): void;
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

  const lastReply = (): string | null => {
    const { view } = options.current();
    return view === null ? null : lastReplyText(view.turns, options.getItem);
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
      actions.setRetry(sessionId, { turnId, phase: "pending" });
      try {
        await request("turn/retry", { sessionId, turnId });
      } catch (error) {
        // The connection ended: the button comes back, disabled with the connection. Whether the retry was
        // accepted shows after the next subscription.
        if (isDisconnected(error)) actions.setRetry(sessionId, null);
        else actions.setRetry(sessionId, { turnId, phase: "failed", error: retryError(error) });
        return;
      }
      // The new turn arrived before the response.
      actions.setRetry(sessionId, null);
    },

    turnsChanged() {
      const { view } = options.current();
      if (view === null) return;
      const retry = store.getSnapshot().sessions[view.sessionId]?.retry;
      // The error stays until the next retry or until the session has a turn after the one it is about.
      if (retry?.phase === "failed" && view.turns.at(-1)?.id !== retry.turnId) actions.setRetry(view.sessionId, null);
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
