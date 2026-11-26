// Sending, stopping and moving between places: the flows behind the three commands. No React, no Cordis.

import type { MethodName, ModelId, ParamsOf, ResultOf, SessionId } from "@sokami/contracts";
import type { ModelsStatus, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type { ModelProtocol, ReasoningLevel } from "@sokami/host-models/protocol";
import type { Drafts } from "./draft.ts";
import { isDisconnected, isNotRunning, sendError, stopError } from "./errors.ts";
import { contentReady, runningTurn, type SendState, sendState, textToSend } from "./send-state.ts";
import { type ComposerViewStore, placeKey, samePlace } from "./view-store.ts";

export interface ComposerFlowOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  store: ComposerViewStore;
  drafts: Pick<Drafts, "enter" | "save" | "cancel">;
  /** The snapshot of `ctx.sessions.currentSource`. */
  current(): CurrentState;
  /** `ctx.sessions.open`. */
  open(sessionId: SessionId): void;
  connected(): boolean;
  /** The snapshot of `ctx.shell.view` is the workbench. */
  inWorkbench(): boolean;
  /** `ctx.models.status`. */
  modelsStatus(): ModelsStatus;
  /** `ctx.models.selectionFor`. */
  selectionFor(target: Target): ResolvedSelection;
  /** `ctx.models.defaultSelection`. */
  defaultSelection(): { modelId: ModelId; protocol?: ModelProtocol | null; reasoning: ReasoningLevel } | null;
}

export interface ComposerFlow {
  /** The state of the send button at a place. */
  stateOf(target: Target): SendState;
  /** `composer.send`: sends the text of the current place. Its outcome is recorded at the place it started from. */
  send(): Promise<void>;
  sendEnabled(): boolean;
  /** `composer.stop`: stops the running turn of the current session. */
  stop(): Promise<void>;
  stopEnabled(): boolean;
  /** `composer.focus`: asks the text area to take the focus. */
  focus(): void;
  focusEnabled(): boolean;
  /** The alert's close button. */
  dismissError(target: Target): void;
  /** The current place changed: the one that was left is saved and loses its error, the new one is entered. */
  placeChanged(from: Target | null, to: Target | null): void;
}

/** Creates the flows. Whether a turn runs is always read from `ctx.sessions`, never assumed here. */
export function createComposerFlow(options: ComposerFlowOptions): ComposerFlow {
  const { request, store, drafts } = options;
  const actions = store.actions;

  const stateOf = (target: Target): SendState => {
    const current = options.current();
    return sendState({
      place: store.getSnapshot().places[placeKey(target)],
      connected: options.connected(),
      running: runningTurn(target, current),
      contentReady: contentReady(target, current),
      modelsStatus: options.modelsStatus(),
      selection: options.selectionFor(target),
    });
  };

  /** `turn/start` for a session whose place holds `text` and is marked as sending. */
  const startTurn = async (sessionId: SessionId, text: string): Promise<void> => {
    const target: Target = { kind: "session", sessionId };
    const key = placeKey(target);
    try {
      await request("turn/start", { sessionId, input: { text } });
    } catch (error) {
      // The text stays, editable again, and becomes the place's draft.
      actions.setSending(key, false);
      // A lost connection is told by the button and the banner. The Host may have accepted the message.
      if (!isDisconnected(error)) actions.setError(key, sendError(error));
      drafts.save(target);
      return;
    }
    // The new turn is in `ctx.sessions` already: its notification came before this response.
    actions.sent(key);
    drafts.save(target);
  };

  return {
    stateOf,

    async send() {
      const target = options.current().current;
      if (target === null || stateOf(target).kind !== "send") return;
      const key = placeKey(target);
      const text = textToSend(store.getSnapshot().places[key]?.text ?? "");
      actions.setSending(key, true);
      actions.setError(key, null);
      // The send owns the text now: what was waiting to be saved is not sent any more.
      drafts.cancel(target);
      if (target.kind === "session") {
        await startTurn(target.sessionId, text);
        return;
      }

      const selection = options.defaultSelection();
      // The button is unavailable without a model; the configuration changed in between.
      if (selection === null) {
        actions.setSending(key, false);
        return;
      }
      let sessionId: SessionId;
      try {
        const created = await request("session/create", { projectId: target.projectId, ...selection });
        sessionId = created.session.id;
      } catch (error) {
        actions.setSending(key, false);
        if (!isDisconnected(error)) actions.setError(key, sendError(error));
        drafts.save(target);
        return;
      }
      // The session takes the text and the send over; the place it came from is empty from here on,
      // however the message fares.
      actions.adopt(key, { kind: "session", sessionId });
      drafts.save(target);
      // The user is still where the send started: the new session becomes the current place. The input area
      // stays mounted, and the session's place counts as loaded, so no draft is read for it. Anyone who
      // went elsewhere stays there; the message is sent all the same.
      if (samePlace(options.current().current, target)) options.open(sessionId);
      await startTurn(sessionId, text);
    },
    sendEnabled() {
      const target = options.current().current;
      return target !== null && stateOf(target).kind === "send";
    },

    async stop() {
      const current = options.current();
      const target = current.current;
      if (target === null || target.kind !== "session" || stateOf(target).kind !== "stop") return;
      const turnId = runningTurn(target, current);
      if (turnId === null) return;
      const key = placeKey(target);
      actions.ensure(target);
      actions.setStopping(key, turnId);
      actions.setError(key, null);
      try {
        // Answers once the turn has really ended. The button follows `ctx.sessions`, not this response.
        await request("turn/interrupt", { sessionId: target.sessionId, turnId });
      } catch (error) {
        // The reply had ended by itself: the conversation shows how.
        if (isNotRunning(error)) return;
        // Back to "stop", which can be pressed again.
        actions.setStopping(key, null);
        if (!isDisconnected(error)) actions.setError(key, stopError(error));
      }
    },
    stopEnabled() {
      const target = options.current().current;
      return target !== null && options.inWorkbench() && stateOf(target).kind === "stop";
    },

    focus() {
      actions.requestFocus();
    },
    focusEnabled() {
      const { current, view } = options.current();
      // The main area draws no input area for a session that failed to load.
      return options.inWorkbench() && current !== null && view?.status !== "error";
    },

    dismissError(target) {
      actions.setError(placeKey(target), null);
    },

    placeChanged(from, to) {
      if (samePlace(from, to)) return;
      if (from !== null) {
        // An error is shown at its place until the place is left; one that arrives later waits there.
        actions.setError(placeKey(from), null);
        drafts.save(from);
      }
      if (to !== null) drafts.enter(to, from);
    },
  };
}
