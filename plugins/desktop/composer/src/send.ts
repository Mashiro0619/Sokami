// Sending, stopping, mid-turn Steer/Queue management, and moving between places. No React, no Cordis.

import type { MethodName, ModelId, ParamsOf, QueuedMessageId, ResultOf, SessionId, TurnId } from "@sokami/contracts";
import type { ModelsStatus, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, PanesState, SessionView, Target } from "@sokami/desktop-sessions";
import type {
  ModelProtocol as HostModelProtocol,
  ReasoningLevel as HostReasoningLevel,
} from "@sokami/host-models/protocol";
import type { QueueMode as HostQueueMode } from "@sokami/host-sessions/protocol";
import type { Drafts } from "./draft.ts";
import { INPUT_MAX_LENGTH } from "./entries.ts";
import { isDisconnected, isNotRunning, isQueueNotFound, sendError, stopError } from "./errors.ts";
import { canEnqueue, contentReady, runningTurn, type SendState, sendState, textToSend } from "./send-state.ts";
import { composedLength, composeMessageWithQuotes } from "./types.ts";
import { type ComposerViewStore, placeKey, type SubmittedInput, samePlace, submittedInput } from "./view-store.ts";

export interface ComposerFlowOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  store: ComposerViewStore;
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
  /** Awaited after `session/create` for a New Session draft and right before the first `turn/start`. */
  beforeFirstTurn?(input: { target: Extract<Target, { kind: "new" }>; sessionId: SessionId }): Promise<void>;
}

export interface ComposerFlow {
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

  const startTurn = async (sessionId: SessionId, text: string, submitted: SubmittedInput): Promise<void> => {
    const { attachments } = submitted;
    const target: Target = { kind: "session", sessionId };
    const key = placeKey(target);
    try {
      const started = await request("turn/start", {
        sessionId,
        input: attachments.length > 0 ? { text, attachments: [...attachments] } : { text },
      });
      options.followOwnTurn?.(sessionId, started.turnId);
    } catch (error) {
      actions.setSending(key, false);
      if (!isDisconnected(error)) actions.setError(key, sendError(error));
      drafts.save(target);
      return;
    }
    actions.sent(key, submitted);
    drafts.save(target);
  };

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
      const key = placeKey(target);
      const snapshot = store.getSnapshot();
      const submitted = submittedInput(snapshot, key);
      const text = composeMessageWithQuotes(submitted.quotes, submitted.text);
      actions.setSending(key, true);
      actions.setError(key, null);
      drafts.cancel(target);
      if (target.kind === "session") {
        await startTurn(target.sessionId, text, submitted);
        return;
      }

      const selection = options.defaultSelection();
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
      actions.adopt(key, { kind: "session", sessionId }, submitted);
      drafts.save(target);
      const adoptedKey = placeKey({ kind: "session", sessionId });
      try {
        await options.beforeFirstTurn?.({ target, sessionId });
      } catch (error) {
        actions.setSending(adoptedKey, false);
        drafts.save({ kind: "session", sessionId });
        if (!isDisconnected(error)) actions.setError(adoptedKey, sendError(error));
        if (options.openFromTarget !== undefined) {
          options.openFromTarget(target, sessionId);
        } else if (samePlace(options.current().current, target)) {
          options.open(sessionId);
        }
        return;
      }
      if (options.openFromTarget !== undefined) {
        options.openFromTarget(target, sessionId);
      } else if (samePlace(options.current().current, target)) {
        options.open(sessionId);
      }
      await startTurn(sessionId, text, submitted);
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
      const key = placeKey(target);
      const snapshot = store.getSnapshot();
      const submitted = submittedInput(snapshot, key);
      const text = composeMessageWithQuotes(submitted.quotes, submitted.text);
      const { attachments } = submitted;
      const mode = explicitMode ?? options.midTurnSendMode?.() ?? "steer";
      actions.setSending(key, true);
      actions.setError(key, null);
      drafts.cancel(target);
      try {
        await request("turn/enqueue", {
          sessionId: target.sessionId,
          text,
          ...(attachments.length > 0 ? { attachments: [...attachments] } : {}),
          mode,
        });
      } catch (error) {
        // Race: if the active turn finished right as the user clicked send, start a fresh turn cleanly!
        if (isNotRunning(error)) {
          await startTurn(target.sessionId, text, submitted);
          return;
        }
        actions.setSending(key, false);
        if (!isDisconnected(error)) actions.setError(key, sendError(error));
        drafts.save(target);
        return;
      }
      actions.sent(key, submitted);
      drafts.save(target);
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
