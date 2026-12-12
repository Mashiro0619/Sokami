// Which of its states the send button shows, and what text a send takes from the text area.

import type { TurnId } from "@sokami/contracts";
import type { MessageKey } from "@sokami/desktop-i18n";
import type { ModelsStatus, ResolvedSelection } from "@sokami/desktop-models";
import type { CurrentState, Target } from "@sokami/desktop-sessions";
import type {} from "./locales/zh-CN.ts";
import type { PlaceState } from "./view-store.ts";

/** What is sent: the text without leading and trailing blank lines and without trailing whitespace. */
export function textToSend(text: string): string {
  return text.replace(/^(?:[^\S\n]*\n)+/, "").trimEnd();
}

/** The turn of the place that is running, as `ctx.sessions` has it; `null` for anything else. */
export function runningTurn(target: Target, state: CurrentState | Pick<CurrentState, "view">): TurnId | null {
  if (target.kind !== "session" || state.view?.sessionId !== target.sessionId) return null;
  const last = state.view.turns.at(-1);
  return last?.status === "running" ? last.id : null;
}

/** Whether the place's content is there: always for a "new session" place, after the subscription for a session. */
export function contentReady(target: Target, state: CurrentState | Pick<CurrentState, "view">): boolean {
  if (target.kind === "new") return true;
  return state.view?.sessionId === target.sessionId && state.view.status === "ready";
}

/** The send button. `reason` is the dictionary key of what pointing at it says. */
export type SendState =
  /** Cannot send; with a reason the button stays focusable so that the reason can be read. */
  | { readonly kind: "unavailable"; readonly reason: MessageKey | null }
  /** "Stop" was pressed and the turn has not ended. */
  | { readonly kind: "stopping" }
  /** A turn is running: the button stops it. */
  | { readonly kind: "stop" }
  /** The send is under way. */
  | { readonly kind: "sending" }
  | { readonly kind: "send" };

export interface SendStateInput {
  /** What the input area holds for the place; `undefined` before it was entered. */
  place:
    | (Pick<PlaceState, "text" | "sending" | "stopping"> & Partial<Pick<PlaceState, "conflict" | "loaded" | "staging">>)
    | undefined;
  connected: boolean;
  /** `runningTurn()` of the place. */
  running: TurnId | null;
  /** `contentReady()` of the place. */
  contentReady: boolean;
  modelsStatus: ModelsStatus;
  selection: ResolvedSelection;
  /** Number of staged attachments on the current place. */
  attachmentsCount?: number;
  /** Number of staged quote chips on the current place. */
  quotesCount?: number;
  overBudget?: boolean;
  /** Whether any staged attachment is an image. */
  hasImageAttachments?: boolean;
  /** True when an existing session is assigned to an external `TurnExecutor` (does not require a Sokami native model). */
  hasExternalExecutor?: boolean;
}

const UNAVAILABLE: SendState = { kind: "unavailable", reason: null };

/** The first row of the table that applies. */
export function sendState(input: SendStateInput): SendState {
  const { place, running } = input;
  if (!input.connected) return { kind: "unavailable", reason: "composer.send.disconnected" };
  if (running !== null) return place?.stopping === running ? { kind: "stopping" } : { kind: "stop" };
  if (place?.sending === true) return { kind: "sending" };
  if (input.overBudget) return { kind: "unavailable", reason: "composer.input.overBudget" };
  if (place?.staging?.length) return { kind: "unavailable", reason: "composer.attach.preparing" };
  // The content of the session is still to come: whether a turn is running there is not known yet.
  if (!input.contentReady || place?.conflict || place?.loaded === false) return UNAVAILABLE;
  if (input.hasExternalExecutor !== true) {
    if (input.modelsStatus === "loading") return UNAVAILABLE;
    if (input.modelsStatus === "error") return { kind: "unavailable", reason: "composer.send.modelsFailed" };
    switch (input.selection.state) {
      case "none":
        return { kind: "unavailable", reason: "composer.send.noModel" };
      case "model_missing":
        return { kind: "unavailable", reason: "composer.send.modelMissing" };
      case "protocol_unsupported":
        return { kind: "unavailable", reason: "composer.send.protocolUnsupported" };
      case "reasoning_unsupported":
        return { kind: "unavailable", reason: "composer.send.reasoningUnsupported" };
    }
    if (input.hasImageAttachments === true && !input.selection.model.input.includes("image")) {
      return { kind: "unavailable", reason: "composer.send.imagesUnsupported" };
    }
  }
  const hasContent =
    place !== undefined &&
    (textToSend(place.text) !== "" || (input.attachmentsCount ?? 0) > 0 || (input.quotesCount ?? 0) > 0);
  if (!hasContent) return UNAVAILABLE;
  return { kind: "send" };
}

/** Whether the user can submit the current text/attachments/quotes as a mid-turn Steer or queued follow-up right now. */
export function canEnqueue(input: SendStateInput): boolean {
  if (
    !input.connected ||
    input.running === null ||
    input.overBudget ||
    input.place?.sending === true ||
    input.place?.staging?.length ||
    input.place?.conflict ||
    input.place?.loaded === false
  )
    return false;
  if (
    input.hasExternalExecutor !== true &&
    input.hasImageAttachments === true &&
    input.selection.state === "ok" &&
    !input.selection.model.input.includes("image")
  ) {
    return false;
  }
  return (
    textToSend(input.place?.text ?? "") !== "" || (input.attachmentsCount ?? 0) > 0 || (input.quotesCount ?? 0) > 0
  );
}
