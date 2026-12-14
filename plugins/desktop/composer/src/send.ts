// Sending, stopping, mid-turn Steer/Queue management, and moving between places. No React, no Cordis.

import {
  isId,
  type MethodName,
  type ModelId,
  type ParamsOf,
  type QueuedMessageId,
  type ResultOf,
  type SessionId,
  type TurnId,
} from "@sokami/contracts";
import type { ModelsStatus, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, PanesState, ReplyWait, SessionView, Target } from "@sokami/desktop-sessions";
import type {
  ModelProtocol as HostModelProtocol,
  ReasoningLevel as HostReasoningLevel,
} from "@sokami/host-models/protocol";
import type { QueueMode as HostQueueMode } from "@sokami/host-sessions/protocol";
import { createDelivery, SendUnconfirmed } from "./delivery.ts";
import type { Drafts } from "./draft.ts";
import { INPUT_MAX_LENGTH } from "./entries.ts";
import { isDisconnected, isNotRunning, isQueueNotFound, sendError, stopError } from "./errors.ts";
import { canEnqueue, contentReady, runningTurn, type SendState, sendState, textToSend } from "./send-state.ts";
import { composedLength, composeMessageWithQuotes, type FirstTurnModeReader } from "./types.ts";
import {
  type ComposerViewStore,
  placeKey,
  type SubmittedInput,
  sameAttachments,
  samePlace,
  sameQuotes,
  submittedInput,
} from "./view-store.ts";

export interface ComposerFlowOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  store: ComposerViewStore;
  beginReply?(target: Target): ReplyWait | undefined;
  followOwnTurn?(sessionId: SessionId, turnId: TurnId): void;
  drafts: Pick<Drafts, "enter" | "save" | "cancel">;
  /** The snapshot of `ctx.sessions.currentSource`. */
  current(): CurrentState;
  /** Optional snapshot of `ctx.sessions.panesSource` so inactive Split View panes resolve their own view. */
  panes?(): PanesState;
  /** Optional target resolved from the currently focused composer/subagent panel (used by `Esc` stop). */
  focusedTarget?(): Target | null;
  /** `ctx.sessions.open`. */
  open(sessionId: SessionId): void;
  /** Optional pane-aware opener when a new-session send finishes from a specific pane. */
  openFromTarget?(from: Target, sessionId: SessionId): void;
  connected(): boolean;
  /** The snapshot of `ctx.shell.view` is the workbench. */
  inWorkbench(): boolean;
  /** `ctx.models.status`. */
  modelsStatus(): ModelsStatus;
  /** `ctx.models.selectionFor`. */
  selectionFor(target: Target): ResolvedSelection;
  /** `ctx.models.defaultSelection`. */
  defaultSelection(): { modelId: ModelId; protocol?: HostModelProtocol | null; reasoning: HostReasoningLevel } | null;
  /** Configured default mid-turn send mode (`view.composer.midTurnSendMode`, defaults to `"steer"`). */
  midTurnSendMode?(): HostQueueMode;
  /** Returns true when `target` is a session currently assigned to an external `TurnExecutor`. */
  hasExternalExecutor?(target: Target): boolean;
  firstTurnMode?: FirstTurnModeReader;
  operationStorage?: Pick<Storage, "getItem" | "setItem" | "removeItem">;
}

export interface ComposerFlow {
  reconnect(): Promise<void>;
  stateOf(target: Target): SendState;
  send(target?: Target): Promise<void>;
  sendEnabled(): boolean;
  enqueue(mode?: HostQueueMode, target?: Target): Promise<void>;
  refreshQueue(sessionId: SessionId): Promise<void>;
  updateQueued(sessionId: SessionId, messageId: QueuedMessageId, text: string): Promise<boolean>;
  removeQueued(sessionId: SessionId, messageId: QueuedMessageId): Promise<void>;
  promoteQueued(sessionId: SessionId, messageId: QueuedMessageId, mode?: HostQueueMode): Promise<void>;
  stop(target?: Target): Promise<void>;
  stopEnabled(): boolean;
  focus(): void;
  focusEnabled(): boolean;
  dismissError(target: Target): void;
  placeChanged(from: Target | null, to: Target | null): void;
}

/** Creates the flows. Whether a turn runs is always read from `ctx.sessions`, never assumed here. */
export function createComposerFlow(options: ComposerFlowOptions): ComposerFlow {
  const { request, store, drafts } = options;
  const actions = store.actions;

  const viewFor = (target: Target): SessionView | null => {
    if (target.kind !== "session") return null;
    if (options.panes !== undefined) {
      const panes = options.panes();
      if (panes.primary.view?.sessionId === target.sessionId) return panes.primary.view;
      if (panes.secondary?.view?.sessionId === target.sessionId) return panes.secondary.view;
      if (panes.aside?.view?.sessionId === target.sessionId) return panes.aside.view;
    }
    const currentView = options.current().view;
    return currentView?.sessionId === target.sessionId ? currentView : null;
  };

  const stateInputOf = (target: Target) => {
    const view = viewFor(target);
    const snapshot = store.getSnapshot();
    const key = placeKey(target);
    const attachments = snapshot.attachmentsByPlace[key] ?? [];
    const quotes = snapshot.quotesByPlace[key] ?? [];
    return {
      place: snapshot.places[key],
      connected: options.connected(),
      running: runningTurn(target, { view }),
      contentReady: contentReady(target, { view }),
      modelsStatus: options.modelsStatus(),
      selection: options.selectionFor(target),
      attachmentsCount: attachments.length,
      quotesCount: quotes.length,
      overBudget: composedLength(quotes, snapshot.places[key]?.text ?? "") > INPUT_MAX_LENGTH,
      hasImageAttachments: attachments.some((item) => item.kind === "image"),
      ...(options.hasExternalExecutor?.(target) === true ? { hasExternalExecutor: true } : {}),
    };
  };

  const stateOf = (target: Target): SendState => sendState(stateInputOf(target));

  const { deliver, reconnect } = createDelivery(options);

  // A recovered receipt can beat the new connection's draft/get, including for a hidden pane.
  // Re-read before consuming anything. A failed read leaves the draft intact until the next sync.
  function recoverInput(target: Target, submitted: SubmittedInput, revision: number | null) {
    const key = placeKey(target);
    const consume = () => {
      const snapshot = store.getSnapshot();
      const place = snapshot.places[key];
      if (!place) return;
      const current = submittedInput(snapshot, key);
      if (
        place.conflict ||
        place.revision !== revision ||
        current.text !== submitted.text ||
        !sameAttachments(current.attachments, submitted.attachments) ||
        !sameQuotes(current.quotes, submitted.quotes)
      ) {
        actions.setSending(key, false);
        actions.setError(key, { message: "composer.error.previousDraftAccepted", details: null });
        return;
      }
      // A reload replaces quote objects even for the same revision.
      actions.sent(key, current);
      actions.setError(key, null);
      drafts.save(target);
    };
    if (store.getSnapshot().places[key]?.loaded !== false) return consume();
    actions.setSending(key, false);
    const unsubscribe = store.subscribe(() => {
      if (store.getSnapshot().places[key]?.loaded === false) return;
      unsubscribe();
      consume();
    });
    drafts.enter(target, null);
  }

  async function submit(target: Target, queueMode?: HostQueueMode, queuedInput?: SubmittedInput) {
    // A queue that drains while submitting can fall through to turn/start. It is still a queued action.
    const wait = queueMode || queuedInput ? undefined : options.beginReply?.(target);
    const key = placeKey(target);
    const submitted = queuedInput ?? submittedInput(store.getSnapshot(), key);
    const text = composeMessageWithQuotes(submitted.quotes, submitted.text);
    const message = { text, ...(submitted.attachments.length ? { attachments: [...submitted.attachments] } : {}) };
    const selection = target.kind === "new" ? options.defaultSelection() : null;
    if (target.kind === "new" && selection === null) return wait?.cancel();
    const override = target.kind === "new" ? options.firstTurnMode?.(target) : undefined;
    actions.setSending(key, true);
    actions.setError(key, null);
    drafts.cancel(target);
    try {
      await deliver(
        key,
        submitted,
        async (operationId) => {
          if (target.kind === "new") {
            if (!selection) throw new Error("Missing model selection");
            const result = await request("session/start", {
              operationId,
              projectId: target.projectId,
              ...selection,
              ...(override && { mode: override.mode }),
              input: message,
            });
            if (!isId("ses", result?.session?.id) || !isId("trn", result.turnId)) throw new SendUnconfirmed();
            return { sessionId: result.session.id, turnId: result.turnId };
          }
          const { sessionId } = target;
          if (queueMode) {
            const queued = await request("turn/enqueue", { operationId, sessionId, ...message, mode: queueMode });
            if (queued?.message?.sessionId !== sessionId || !isId("que", queued.message.id))
              throw new SendUnconfirmed();
            return { sessionId };
          }
          const started = await request("turn/start", { operationId, sessionId, input: message });
          if (!isId("trn", started?.turnId)) throw new SendUnconfirmed();
          return { sessionId, turnId: started.turnId };
        },
        ({ sessionId, turnId }, fresh, revision) => {
          if (fresh && turnId) wait?.confirm(sessionId, turnId);
          else wait?.cancel();
          if (fresh && store.getSnapshot().places[key]?.loaded) {
            actions.sent(key, submitted);
            drafts.save(target);
          } else {
            recoverInput(target, submitted, revision);
          }
          override?.accepted();
          if (target.kind === "new") {
            if (options.openFromTarget) options.openFromTarget(target, sessionId);
            else if (samePlace(options.current().current, target)) options.open(sessionId);
          }
          if (turnId) options.followOwnTurn?.(sessionId, turnId);
        },
      );
    } catch (error) {
      wait?.cancel();
      if (queueMode && isNotRunning(error)) {
        await submit(target, undefined, submitted);
        return;
      }
      actions.setSending(key, false);
      if (error instanceof SendUnconfirmed || isDisconnected(error))
        actions.setError(key, { message: "composer.error.unconfirmed", details: null });
      else actions.setError(key, sendError(error));
      drafts.save(target);
    }
  }

  const refreshQueue = async (sessionId: SessionId): Promise<void> => {
    if (!options.connected()) return;
    try {
      const res = await request("turn/queueList", { sessionId });
      actions.setSessionQueue(sessionId, res.messages);
    } catch {
      // Ignored if session vanished or connection closed.
    }
  };

  return {
    reconnect,
    stateOf,

    async send(explicitTarget) {
      const target = explicitTarget ?? options.current().current;
      if (target === null) return;
      const input = stateInputOf(target);
      if (canEnqueue(input) && target.kind === "session") {
        await this.enqueue(undefined, target);
        return;
      }
      if (sendState(input).kind !== "send") return;
      await submit(target);
    },

    sendEnabled() {
      const target = options.current().current;
      if (target === null) return false;
      const input = stateInputOf(target);
      return sendState(input).kind === "send" || (target.kind === "session" && canEnqueue(input));
    },

    async enqueue(explicitMode, explicitTarget) {
      const target = explicitTarget ?? options.current().current;
      if (target === null || target.kind !== "session") return;
      const input = stateInputOf(target);
      if (!canEnqueue(input)) return;
      await submit(target, explicitMode ?? options.midTurnSendMode?.() ?? "steer");
    },

    refreshQueue,

    async updateQueued(sessionId, messageId, text) {
      const clean = textToSend(text);
      const existing = store.getSnapshot().queues[sessionId]?.find((m) => m.id === messageId);
      const hasAttachments = (existing?.attachments?.length ?? 0) > 0;
      if ((clean === "" && !hasAttachments) || clean.length > INPUT_MAX_LENGTH) return false;
      const key = placeKey({ kind: "session", sessionId });
      try {
        await request("turn/queueUpdate", { sessionId, messageId, text: clean });
        return true;
      } catch (error) {
        actions.setError(key, sendError(error));
        return false;
      }
    },

    async removeQueued(sessionId, messageId) {
      try {
        await request("turn/queueRemove", { sessionId, messageId });
      } catch (error) {
        if (isQueueNotFound(error)) await refreshQueue(sessionId);
        else actions.setError(placeKey({ kind: "session", sessionId }), sendError(error));
      }
    },

    async promoteQueued(sessionId, messageId, mode) {
      const target: Target = { kind: "session", sessionId };
      const key = placeKey(target);
      actions.setError(key, null);
      const selection = options.selectionFor(target);
      const isExternal = options.hasExternalExecutor?.(target) === true;
      if (!isExternal && selection.state !== "ok" && runningTurn(target, { view: viewFor(target) }) === null) {
        const message =
          selection.state === "none"
            ? "composer.send.noModel"
            : selection.state === "model_missing"
              ? "composer.error.modelUnavailable"
              : selection.state === "protocol_unsupported"
                ? "composer.error.protocolUnsupported"
                : selection.state === "reasoning_unsupported"
                  ? "composer.error.reasoningUnsupported"
                  : "composer.error.failed";
        actions.setError(key, { message, details: null });
        return;
      }
      try {
        await request("turn/queuePromote", {
          sessionId,
          messageId,
          ...(mode === undefined ? {} : { mode }),
        });
      } catch (error) {
        if (!isDisconnected(error) && !isQueueNotFound(error)) {
          actions.setError(key, sendError(error));
        }
      }
    },

    async stop(explicitTarget) {
      const target = explicitTarget ?? options.focusedTarget?.() ?? options.current().current;
      if (target === null || target.kind !== "session" || stateOf(target).kind !== "stop") return;
      const turnId = runningTurn(target, { view: viewFor(target) });
      if (turnId === null) return;
      const key = placeKey(target);
      actions.ensure(target);
      actions.setStopping(key, turnId);
      actions.setError(key, null);
      try {
        await request("turn/interrupt", { sessionId: target.sessionId, turnId });
      } catch (error) {
        if (isNotRunning(error)) return;
        actions.setStopping(key, null);
        if (!isDisconnected(error)) actions.setError(key, stopError(error));
      }
    },
    stopEnabled() {
      const target = options.focusedTarget?.() ?? options.current().current;
      return target !== null && options.inWorkbench() && stateOf(target).kind === "stop";
    },

    focus() {
      actions.requestFocus();
    },
    focusEnabled() {
      const { current, view } = options.current();
      return options.inWorkbench() && current !== null && view?.status !== "error";
    },

    dismissError(target) {
      actions.setError(placeKey(target), null);
    },

    placeChanged(from, to) {
      if (samePlace(from, to)) return;
      if (from !== null) {
        actions.setError(placeKey(from), null);
        drafts.save(from);
      }
      if (to !== null) {
        drafts.enter(to, from);
        if (to.kind === "session") void refreshQueue(to.sessionId);
      }
    },
  };
}
