// The view store of the desktop plugin `composer`: per place, the text, its draft's state, attachments, and sending and stopping.

import type { ResourceId, SessionId, TurnId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type { DraftRecord, QueuedMessage, UserAttachment } from "@sokami/host-sessions/protocol";
import { defineStore } from "@sokami/store";
import type { ShownError } from "./errors.ts";
import type { ComposerQuote } from "./types.ts";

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

/** Whether two attachment arrays hold the exact same resource IDs in order. */
export function sameAttachments(a: readonly UserAttachment[], b: readonly UserAttachment[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i]?.resourceId !== b[i]?.resourceId) return false;
  }
  return true;
}

/** What the input area holds for one place. */
export interface PlaceState {
  readonly target: Target;
  /** What the text area shows: also the draft to save. */
  readonly text: string;
  /** The draft as the Host has it, as far as this run knows; empty until it was loaded. */
  readonly saved: string;
  readonly revision: number;
  readonly conflict: DraftRecord | null;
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
  /** Staged attachments per place (kept separate from `PlaceState` so text-only draft state stays compact). */
  readonly attachmentsByPlace: Readonly<Partial<Record<PlaceKey, readonly UserAttachment[]>>>;
  /** Last attachment list confirmed saved to Host per place. */
  readonly savedAttachmentsByPlace: Readonly<Partial<Record<PlaceKey, readonly UserAttachment[]>>>;
  /** Staged quote chips per place (serialized verbatim into `user.message` on send). */
  readonly quotesByPlace: Readonly<Partial<Record<PlaceKey, readonly ComposerQuote[]>>>;
  /** Cached thumbnail data URLs keyed by `ResourceId`. */
  readonly thumbnails: Readonly<Record<string, string>>;
  /** Counts the requests to move the focus into the text area. */
  readonly focusRequests: number;
  /** Live pending Steer/Queue messages per session mirrored from Host. */
  readonly queues: Readonly<Partial<Record<SessionId, readonly QueuedMessage[]>>>;
}

function fresh(target: Target): PlaceState {
  return {
    target,
    text: "",
    saved: "",
    revision: 0,
    conflict: null,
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
    init: (): ComposerViewState => ({
      places: {},
      attachmentsByPlace: {},
      savedAttachmentsByPlace: {},
      quotesByPlace: {},
      thumbnails: {},
      focusRequests: 0,
      queues: {},
    }),
    actions: {
      /** Makes sure the place has an entry. */
      ensure: (state, target: Target) => {
        const key = placeKey(target);
        return key in state.places ? state : { ...state, places: { ...state.places, [key]: fresh(target) } };
      },
      setText: (state, key: PlaceKey, text: string) =>
        withPlace(state, key, (place) => (place.text === text ? place : { ...place, text })),
      reconcileDraft: (state, key: PlaceKey, record: DraftRecord, choice?: "local" | "remote") => {
        const place = state.places[key];
        if (!place || record.revision < place.revision) return state;
        const local = state.attachmentsByPlace[key] ?? [];
        const remote = record.attachments ?? [];
        const dirty = place.text !== place.saved || !sameAttachments(local, state.savedAttachmentsByPlace[key] ?? []);
        const different = place.text !== record.text || !sameAttachments(local, remote);
        const conflict =
          !choice &&
          dirty &&
          different &&
          (place.loaded ? record.revision !== place.revision : !!record.text || remote.length > 0);
        if (conflict) return withPlace(state, key, (prev) => ({ ...prev, loaded: true, conflict: record }));
        const useRemote = choice === "remote" || (!choice && !dirty);
        return {
          ...state,
          places: {
            ...state.places,
            [key]: {
              ...place,
              text: useRemote ? record.text : place.text,
              loaded: true,
              saved: record.text,
              revision: record.revision,
              conflict: null,
            },
          },
          attachmentsByPlace: useRemote ? { ...state.attachmentsByPlace, [key]: remote } : state.attachmentsByPlace,
          savedAttachmentsByPlace: { ...state.savedAttachmentsByPlace, [key]: remote },
        };
      },
      setSaving: (state, key: PlaceKey, saving: boolean) =>
        withPlace(state, key, (place) => (place.saving === saving ? place : { ...place, saving })),
      /** A `draft/set` was accepted: the Host has this text now. */
      saved: (state, key: PlaceKey, text: string, revision?: number) =>
        withPlace(state, key, (place) => ({
          ...place,
          revision: revision ?? place.revision,
          saving: false,
          saved: text,
        })),
      addAttachment: (state, key: PlaceKey, attachment: UserAttachment) => {
        const existing = state.attachmentsByPlace[key] ?? [];
        if (existing.some((item) => item.resourceId === attachment.resourceId)) return state;
        return {
          ...state,
          attachmentsByPlace: { ...state.attachmentsByPlace, [key]: [...existing, attachment] },
        };
      },
      removeAttachment: (state, key: PlaceKey, resourceId: ResourceId) => {
        const existing = state.attachmentsByPlace[key];
        if (existing === undefined) return state;
        const next = existing.filter((item) => item.resourceId !== resourceId);
        if (next.length === existing.length) return state;
        if (next.length === 0) {
          const { [key]: _removed, ...rest } = state.attachmentsByPlace;
          return { ...state, attachmentsByPlace: rest };
        }
        return { ...state, attachmentsByPlace: { ...state.attachmentsByPlace, [key]: next } };
      },
      setAttachments: (state, key: PlaceKey, attachments: readonly UserAttachment[]) => {
        const prev = state.attachmentsByPlace[key] ?? [];
        if (sameAttachments(prev, attachments)) return state;
        if (attachments.length === 0) {
          const { [key]: _removed, ...rest } = state.attachmentsByPlace;
          return { ...state, attachmentsByPlace: rest };
        }
        return { ...state, attachmentsByPlace: { ...state.attachmentsByPlace, [key]: attachments } };
      },
      attachmentsLoaded: (state, key: PlaceKey, loaded: readonly UserAttachment[]) => {
        const current = state.attachmentsByPlace[key] ?? [];
        const merged: UserAttachment[] = [...loaded];
        for (const item of current) {
          if (!merged.some((m) => m.resourceId === item.resourceId)) merged.push(item);
        }
        return {
          ...state,
          attachmentsByPlace:
            merged.length === 0 ? state.attachmentsByPlace : { ...state.attachmentsByPlace, [key]: merged },
          savedAttachmentsByPlace:
            loaded.length === 0 ? state.savedAttachmentsByPlace : { ...state.savedAttachmentsByPlace, [key]: loaded },
        };
      },
      attachmentsSaved: (state, key: PlaceKey, saved: readonly UserAttachment[]) => {
        if (!(key in state.places)) return state;
        const prev = state.savedAttachmentsByPlace[key] ?? [];
        if (sameAttachments(prev, saved)) return state;
        if (saved.length === 0) {
          const { [key]: _removed, ...rest } = state.savedAttachmentsByPlace;
          return { ...state, savedAttachmentsByPlace: rest };
        }
        return { ...state, savedAttachmentsByPlace: { ...state.savedAttachmentsByPlace, [key]: saved } };
      },
      setThumbnail: (state, resourceId: ResourceId, dataUrl: string) =>
        state.thumbnails[resourceId] === dataUrl
          ? state
          : { ...state, thumbnails: { ...state.thumbnails, [resourceId]: dataUrl } },
      addQuote: (state, key: PlaceKey, quote: ComposerQuote) => {
        const existing = state.quotesByPlace[key] ?? [];
        const index = existing.findIndex((item) => item.id === quote.id);
        const next = index === -1 ? [...existing, quote] : existing.map((item, idx) => (idx === index ? quote : item));
        return {
          ...state,
          quotesByPlace: { ...state.quotesByPlace, [key]: next },
        };
      },
      removeQuote: (state, key: PlaceKey, quoteId: string) => {
        const existing = state.quotesByPlace[key];
        if (existing === undefined) return state;
        const next = existing.filter((item) => item.id !== quoteId);
        if (next.length === existing.length) return state;
        if (next.length === 0) {
          const { [key]: _removed, ...quotesByPlace } = state.quotesByPlace;
          return { ...state, quotesByPlace };
        }
        return { ...state, quotesByPlace: { ...state.quotesByPlace, [key]: next } };
      },
      clearQuotes: (state, key: PlaceKey) => {
        if (!(key in state.quotesByPlace)) return state;
        const { [key]: _removed, ...quotesByPlace } = state.quotesByPlace;
        return { ...state, quotesByPlace };
      },
      setSending: (state, key: PlaceKey, sending: boolean) =>
        withPlace(state, key, (place) => (place.sending === sending ? place : { ...place, sending })),
      setStopping: (state, key: PlaceKey, stopping: TurnId | null) =>
        withPlace(state, key, (place) => (place.stopping === stopping ? place : { ...place, stopping })),
      setError: (state, key: PlaceKey, error: ShownError | null) =>
        withPlace(state, key, (place) => (sameError(place.error, error) ? place : { ...place, error })),
      /**
       * The session a "new session" place created takes over what was being sent: the text, attachments, and the send
       * under way. It has no draft to load. The place it came from is left empty.
       */
      adopt: (state, from: PlaceKey, session: Target) => {
        const origin = state.places[from];
        if (origin === undefined) return state;
        const sessionKey = placeKey(session);
        const adopted: PlaceState = { ...fresh(session), text: origin.text, loaded: true, sending: true };
        const originAttachments = state.attachmentsByPlace[from];
        let attachmentsByPlace = state.attachmentsByPlace;
        if (originAttachments !== undefined && originAttachments.length > 0) {
          const { [from]: _moved, ...rest } = state.attachmentsByPlace;
          attachmentsByPlace = { ...rest, [sessionKey]: originAttachments };
        }
        const originQuotes = state.quotesByPlace[from];
        let quotesByPlace = state.quotesByPlace;
        if (originQuotes !== undefined && originQuotes.length > 0) {
          const { [from]: _movedQuotes, ...restQuotes } = state.quotesByPlace;
          quotesByPlace = { ...restQuotes, [sessionKey]: originQuotes };
        }
        return {
          ...state,
          places: {
            ...state.places,
            [from]: { ...origin, text: "", sending: false },
            [sessionKey]: adopted,
          },
          attachmentsByPlace,
          quotesByPlace,
        };
      },
      /** The message was accepted: the text, staged attachments, and staged quotes are gone and the send is over. */
      sent: (state, key: PlaceKey) => {
        let next = withPlace(state, key, (place) => ({ ...place, text: "", sending: false }));
        if (key in next.attachmentsByPlace) {
          const { [key]: _cleared, ...attachmentsByPlace } = next.attachmentsByPlace;
          next = { ...next, attachmentsByPlace };
        }
        if (key in next.quotesByPlace) {
          const { [key]: _clearedQuotes, ...quotesByPlace } = next.quotesByPlace;
          next = { ...next, quotesByPlace };
        }
        return next;
      },
      /** Forgets a place whose session or project no longer exists. */
      drop: (state, key: PlaceKey) => {
        if (!(key in state.places) && !(key in state.attachmentsByPlace) && !(key in state.quotesByPlace)) return state;
        const { [key]: _dropped, ...places } = state.places;
        const { [key]: _droppedAtt, ...attachmentsByPlace } = state.attachmentsByPlace;
        const { [key]: _droppedSavedAtt, ...savedAttachmentsByPlace } = state.savedAttachmentsByPlace;
        const { [key]: _droppedQuotes, ...quotesByPlace } = state.quotesByPlace;
        return { ...state, places, attachmentsByPlace, savedAttachmentsByPlace, quotesByPlace };
      },
      requestFocus: (state) => ({ ...state, focusRequests: state.focusRequests + 1 }),
      setSessionQueue: (state, sessionId: SessionId, messages: readonly QueuedMessage[]) => ({
        ...state,
        queues: { ...state.queues, [sessionId]: messages },
      }),
      dropSessionQueue: (state, sessionId: SessionId) => {
        if (!(sessionId in state.queues)) return state;
        const { [sessionId]: _removed, ...queues } = state.queues;
        return { ...state, queues };
      },
    },
  });
}

/** The store's handle. */
export type ComposerViewStore = ReturnType<typeof createComposerViewStore>;
