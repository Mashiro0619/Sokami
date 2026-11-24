// The view store of the desktop plugin `composer`: per place, the text, its draft's state, and sending and stopping.

import type { TurnId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import { defineStore } from "@sokami/store";
import type { ShownError } from "./errors.ts";

/** The key of a place: sessions by id, "new session" places by project. */
export type PlaceKey = `session:${string}` | `new:${string}`;

/** The key under which a place keeps its state. */
export function placeKey(target: Target): PlaceKey {
  return target.kind === "session" ? `session:${target.sessionId}` : `new:${target.projectId ?? ""}`;
}

/** Whether two places are the same one. */
export function samePlace(a: Target | null, b: Target | null): boolean {
  return a === null || b === null ? a === b : placeKey(a) === placeKey(b);
}

/** What the input area holds for one place. */
export interface PlaceState {
  readonly target: Target;
  /** What the text area shows: also the draft to save. */
  readonly text: string;
  /** The draft as the Host has it, as far as this run knows; empty until it was loaded. */
  readonly saved: string;
  /** `draft/get` has answered, or the place started here and has no draft to load. */
  readonly loaded: boolean;
  /** A `draft/set` is under way. */
  readonly saving: boolean;
  /** A send is under way: the text area is read-only. */
  readonly sending: boolean;
  /** The turn "stop" was pressed for; means "stopping" only while that turn is still running. */
  readonly stopping: TurnId | null;
  /** The last error of sending or stopping. */
  readonly error: ShownError | null;
}

export interface ComposerViewState {
  readonly places: Readonly<Partial<Record<PlaceKey, PlaceState>>>;
  /** Counts the requests to move the focus into the text area. */
  readonly focusRequests: number;
}

function fresh(target: Target): PlaceState {
  return {
    target,
    text: "",
    saved: "",
    loaded: false,
    saving: false,
    sending: false,
    stopping: null,
    error: null,
  };
}

function sameError(a: ShownError | null, b: ShownError | null): boolean {
  return a === b || (a !== null && b !== null && a.message === b.message && a.details === b.details);
}

/** Changes a place that exists; one that does not is left alone. */
function withPlace(
  state: ComposerViewState,
  key: PlaceKey,
  change: (place: PlaceState) => PlaceState,
): ComposerViewState {
  const before = state.places[key];
  if (before === undefined) return state;
  const after = change(before);
  return after === before ? state : { ...state, places: { ...state.places, [key]: after } };
}

/** Creates the store. Every operation returns the same state when nothing changes. */
export function createComposerViewStore() {
  return defineStore({
    init: (): ComposerViewState => ({ places: {}, focusRequests: 0 }),
    actions: {
      /** Makes sure the place has an entry. */
      ensure: (state, target: Target) => {
        const key = placeKey(target);
        return key in state.places ? state : { ...state, places: { ...state.places, [key]: fresh(target) } };
      },
      setText: (state, key: PlaceKey, text: string) =>
        withPlace(state, key, (place) => (place.text === text ? place : { ...place, text })),
      /** The draft arrived: it goes before whatever was typed meanwhile, and nothing is lost. */
      draftLoaded: (state, key: PlaceKey, draft: string) =>
        withPlace(state, key, (place) =>
          place.loaded ? place : { ...place, loaded: true, saved: draft, text: draft + place.text },
        ),
      setSaving: (state, key: PlaceKey, saving: boolean) =>
        withPlace(state, key, (place) => (place.saving === saving ? place : { ...place, saving })),
      /** A `draft/set` was accepted: the Host has this text now. */
      saved: (state, key: PlaceKey, text: string) =>
        withPlace(state, key, (place) => ({ ...place, saving: false, saved: text })),
      setSending: (state, key: PlaceKey, sending: boolean) =>
        withPlace(state, key, (place) => (place.sending === sending ? place : { ...place, sending })),
      setStopping: (state, key: PlaceKey, stopping: TurnId | null) =>
        withPlace(state, key, (place) => (place.stopping === stopping ? place : { ...place, stopping })),
      setError: (state, key: PlaceKey, error: ShownError | null) =>
        withPlace(state, key, (place) => (sameError(place.error, error) ? place : { ...place, error })),
      /**
       * The session a "new session" place created takes over what was being sent: the text and the send
       * under way. It has no draft to load. The place it came from is left empty.
       */
      adopt: (state, from: PlaceKey, session: Target) => {
        const origin = state.places[from];
        if (origin === undefined) return state;
        const adopted: PlaceState = { ...fresh(session), text: origin.text, loaded: true, sending: true };
        return {
          ...state,
          places: {
            ...state.places,
            [from]: { ...origin, text: "", sending: false },
            [placeKey(session)]: adopted,
          },
        };
      },
      /** The message was accepted: the text is gone and the send is over. */
      sent: (state, key: PlaceKey) => withPlace(state, key, (place) => ({ ...place, text: "", sending: false })),
      /** Forgets a place whose session or project no longer exists. */
      drop: (state, key: PlaceKey) => {
        if (!(key in state.places)) return state;
        const { [key]: _dropped, ...places } = state.places;
        return { ...state, places };
      },
      requestFocus: (state) => ({ ...state, focusRequests: state.focusRequests + 1 }),
    },
  });
}

/** The store's handle. */
export type ComposerViewStore = ReturnType<typeof createComposerViewStore>;
