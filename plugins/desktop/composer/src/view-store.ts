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

export function sameQuotes(a: readonly ComposerQuote[], b: readonly ComposerQuote[]) {
  return (
    a === b ||
    (a.length === b.length &&
      a.every((q, i) => {
        const p = b[i];
        return (
          q === p ||
          (!!p &&
            q.id === p.id &&
            q.kind === p.kind &&
            q.label === p.label &&
            q.detail === p.detail &&
            q.markdown === p.markdown &&
            q.filePath === p.filePath &&
            q.startLine === p.startLine &&
            q.endLine === p.endLine &&
            q.review?.sessionId === p.review?.sessionId &&
            q.review?.turnId === p.review?.turnId &&
            q.review?.display === p.review?.display &&
            q.review?.side === p.review?.side &&
            q.review?.commentOffset === p.review?.commentOffset)
        );
      }))
  );
}

export interface PendingAttachment {
  readonly id: string;
  readonly name: string;
}
export interface SubmittedInput {
  readonly text: string;
  readonly attachments: readonly UserAttachment[];
  readonly quotes: readonly ComposerQuote[];
}

export function submittedInput(state: ComposerViewState, key: PlaceKey): SubmittedInput {
  return {
    text: state.places[key]?.text ?? "",
    attachments: state.attachmentsByPlace[key] ?? [],
    quotes: state.quotesByPlace[key] ?? [],
  };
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
  /** A lost write may have changed the Host even if the user reverted to the old local baseline. */
  readonly writeUnconfirmed: boolean;
  /** A send is under way: the text area is read-only. */
  readonly sending: boolean;
  readonly staging?: readonly PendingAttachment[];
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
  readonly savedQuotesByPlace: ComposerViewState["quotesByPlace"];
  /** Cached thumbnail data URLs keyed by `ResourceId`. */
  readonly thumbnails: Readonly<Record<string, string>>;
  /** Counts the requests to move the focus into the text area. */
  readonly focusRequests: number;
  /** Live pending Steer/Queue messages per session mirrored from Host. */
  readonly queues: Readonly<Partial<Record<SessionId, readonly QueuedMessage[]>>>;
}

export function draftChanged(state: ComposerViewState, key: PlaceKey): boolean {
  const draft = state.places[key];
  return (
    !!draft &&
    (draft.text !== draft.saved ||
      !sameAttachments(state.attachmentsByPlace[key] ?? [], state.savedAttachmentsByPlace[key] ?? []) ||
      !sameQuotes(state.quotesByPlace[key] ?? [], state.savedQuotesByPlace[key] ?? []))
  );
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
    writeUnconfirmed: false,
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

function consume(state: ComposerViewState, key: PlaceKey, submitted: SubmittedInput) {
  const next = withPlace(state, key, (place) => ({
    ...place,
    sending: false,
    text: place.text === submitted.text ? "" : place.text,
  }));
  const ids = new Set(submitted.attachments.map((a) => a.resourceId));
  const quotes = new Set(submitted.quotes);
  const { [key]: previousAttachments, ...attachmentsByPlace } = next.attachmentsByPlace;
  const { [key]: previousQuotes, ...quotesByPlace } = next.quotesByPlace;
  const retainedAttachments = previousAttachments?.filter((a) => !ids.has(a.resourceId));
  const retainedQuotes = previousQuotes?.filter((q) => !quotes.has(q));
  return {
    ...next,
    attachmentsByPlace: retainedAttachments?.length
      ? { ...attachmentsByPlace, [key]: retainedAttachments }
      : attachmentsByPlace,
    quotesByPlace: retainedQuotes?.length ? { ...quotesByPlace, [key]: retainedQuotes } : quotesByPlace,
  };
}

const THUMBNAIL_BYTES = 8 * 1024 * 1024;
function trimThumbnails(state: ComposerViewState, add?: [ResourceId, string]) {
  const referenced = new Set<string>();
  for (const attachments of Object.values(state.attachmentsByPlace)) {
    if (attachments) for (const item of attachments) if (item.kind === "image") referenced.add(item.resourceId);
  }
  const thumbnails = { ...state.thumbnails };
  if (add && referenced.has(add[0])) thumbnails[add[0]] = add[1];
  let bytes = 0,
    count = 0;
  let changed = Boolean(add && thumbnails[add[0]] !== state.thumbnails[add[0]]);
  for (const [id, url] of Object.entries(thumbnails).reverse()) {
    if (!referenced.has(id) || count >= 128 || bytes + url.length * 2 > THUMBNAIL_BYTES) {
      delete thumbnails[id];
      changed = true;
    } else {
      bytes += url.length * 2;
      count++;
    }
  }
  return changed ? { ...state, thumbnails } : state;
}

/** Creates the store. Every operation returns the same state when nothing changes. */
export function createComposerViewStore() {
  return defineStore({
    init: (): ComposerViewState => ({
      places: {},
      attachmentsByPlace: {},
      savedAttachmentsByPlace: {},
      quotesByPlace: {},
      savedQuotesByPlace: {},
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
      invalidateDraftConnection: (state) => {
        let places: Partial<Record<PlaceKey, PlaceState>> | undefined;
        for (const key of Object.keys(state.places) as PlaceKey[]) {
          const place = state.places[key];
          if (!place) continue;
          // Clean cached sessions can miss updates while disconnected. Invalidate in
          // one store change, retaining their baseline for edits made during refresh.
          if (
            place.saving ||
            ((place.target.kind === "session" || place.writeUnconfirmed) &&
              place.loaded &&
              !place.sending &&
              !draftChanged(state, key))
          ) {
            places ??= { ...state.places };
            places[key] = {
              ...place,
              saving: false,
              loaded: false,
              writeUnconfirmed: place.writeUnconfirmed || place.saving,
            };
          }
        }
        return places ? { ...state, places } : state;
      },
      reconcileDraft: (state, key: PlaceKey, record: DraftRecord, choice?: "local" | "remote") => {
        const place = state.places[key];
        if (!place || record.revision < (place.conflict?.revision ?? place.revision)) return state;
        const local = state.attachmentsByPlace[key] ?? [];
        const remote = record.attachments ?? [];
        const quotes = state.quotesByPlace[key] ?? [];
        const incoming = record.quotes ?? [];
        const dirty = place.writeUnconfirmed || draftChanged(state, key);
        const different =
          !sameQuotes(quotes, incoming) || place.text !== record.text || !sameAttachments(local, remote);
        // Empty text at a higher revision is an explicit remote clear. Never treat
        // it as permission to publish input typed before the initial read.
        const initialContent =
          !place.loaded && place.revision === 0 && (!!record.text || remote.length > 0 || incoming.length > 0);
        const conflict = !choice && dirty && different && (record.revision !== place.revision || initialContent);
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
              writeUnconfirmed: false,
              revision: record.revision,
              conflict: null,
            },
          },
          attachmentsByPlace: useRemote ? { ...state.attachmentsByPlace, [key]: remote } : state.attachmentsByPlace,
          savedAttachmentsByPlace: { ...state.savedAttachmentsByPlace, [key]: remote },
          quotesByPlace: useRemote ? { ...state.quotesByPlace, [key]: incoming } : state.quotesByPlace,
          savedQuotesByPlace: { ...state.savedQuotesByPlace, [key]: incoming },
        };
      },
      setSaving: (state, key: PlaceKey, saving: boolean, lostReply = false) =>
        withPlace(state, key, (place) => {
          const writeUnconfirmed = place.writeUnconfirmed || lostReply;
          return place.saving === saving && place.writeUnconfirmed === writeUnconfirmed
            ? place
            : { ...place, saving, writeUnconfirmed };
        }),
      /** A `draft/set` was accepted: the Host has this text now. */
      saved: (state, key: PlaceKey, text: string, revision?: number) =>
        withPlace(state, key, (place) => ({
          ...place,
          revision: revision ?? place.revision,
          saving: false,
          writeUnconfirmed: false,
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
      quotesSaved: (state, key: PlaceKey, quotes: readonly ComposerQuote[]) =>
        !state.places[key] || sameQuotes(state.savedQuotesByPlace[key] ?? [], quotes)
          ? state
          : { ...state, savedQuotesByPlace: { ...state.savedQuotesByPlace, [key]: quotes } },
      beginStaging: (state, key: PlaceKey, items: readonly PendingAttachment[]) =>
        withPlace(state, key, (place) => ({ ...place, staging: [...(place.staging ?? []), ...items] })),
      finishStaging: (state, key: PlaceKey, id: string) =>
        withPlace(state, key, (place) => {
          const { staging, ...rest } = place;
          const remaining = staging?.filter((item) => item.id !== id);
          return remaining?.length ? { ...rest, staging: remaining } : rest;
        }),
      setThumbnail: (state, resourceId: ResourceId, dataUrl: string) => trimThumbnails(state, [resourceId, dataUrl]),
      trimThumbnails: (state) => trimThumbnails(state),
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
      sent: (state, key: PlaceKey, submitted: SubmittedInput) => consume(state, key, submitted),
      /** Forgets a place whose session or project no longer exists. */
      drop: (state, key: PlaceKey) => {
        if (!(key in state.places) && !(key in state.attachmentsByPlace) && !(key in state.quotesByPlace)) return state;
        const { [key]: _dropped, ...places } = state.places;
        const { [key]: _droppedAtt, ...attachmentsByPlace } = state.attachmentsByPlace;
        const { [key]: _droppedSavedAtt, ...savedAttachmentsByPlace } = state.savedAttachmentsByPlace;
        const { [key]: _droppedQuotes, ...quotesByPlace } = state.quotesByPlace;
        const { [key]: _droppedSavedQuotes, ...savedQuotesByPlace } = state.savedQuotesByPlace;
        return { ...state, places, attachmentsByPlace, savedAttachmentsByPlace, quotesByPlace, savedQuotesByPlace };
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
