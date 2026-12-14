// Drafts: loading a place's draft once, saving it debounced and one request at a time, and moving between places.
// No React, no Cordis.

import type { MethodName, ParamsOf, ResultOf, SessionId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import { businessCode } from "@sokami/rpc";
import { isDisconnected, isPlaceGone } from "./errors.ts";
import { type ComposerViewStore, draftChanged, type PlaceKey, placeKey } from "./view-store.ts";

/** How long the text has to rest before it is saved. */
export const DRAFT_DEBOUNCE_MS = 500;

/** What `setTimeout` returns, in the browser and under `node --test` alike. */
export type Timer = ReturnType<typeof setTimeout>;

export interface DraftsOptions {
  /** `ctx.host.request`. */
  request<M extends MethodName>(method: M, params: ParamsOf<M>): Promise<ResultOf<M>>;
  store: ComposerViewStore;
  setTimeout(callback: () => void, ms: number): Timer;
  clearTimeout(timer: Timer): void;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

export interface Drafts {
  updated(sessionId: SessionId, revision: number): void;
  resolve(target: Target, choice: "local" | "remote"): void;
  enter(target: Target, from: Target | null): void;
  /** The text changed; while composing nothing is scheduled. */
  change(target: Target, text: string, composing: boolean): void;
  /**
   * Saves the place's text now when the Host does not have it: on leaving the place, when the text area
   * loses the focus, and after a send was accepted or failed.
   */
  save(target: Target): void;
  /** Saves every place that has unsaved text: the window is going away. */
  saveAll(): void;
  /** A send takes the text over: nothing that was scheduled is sent any more. */
  cancel(target: Target): void;
  /** Called once per connection with all visible panes. */
  connected(...visible: Target[]): void;
  /** The session was deleted: its draft is gone with it. */
  sessionRemoved(sessionId: SessionId): void;
  /** Stops every timer. */
  dispose(): void;
}

/** Creates the draft handling over the view store. Writes use only confirmed revisions and retain both versions on a conflict. */
export function createDrafts(options: DraftsOptions): Drafts {
  const { request, store } = options;
  const actions = store.actions;
  const timers = new Map<PlaceKey, Timer>();
  const loading = new Set<PlaceKey>();
  const pending = new Map<PlaceKey, number>();
  /** Places invalidated on reconnect that have not been loaded yet on this connection. */
  const deferred = new Set<PlaceKey>();
  const writes = new Map<PlaceKey, number>();
  let disposed = false;
  let connection = 0;
  let writeSeq = 0;

  const place = (key: PlaceKey) => store.getSnapshot().places[key];
  const keys = (): PlaceKey[] => Object.keys(store.getSnapshot().places) as PlaceKey[];
  const knownRevision = (state: { revision: number; conflict: { revision: number } | null }) =>
    Math.max(state.revision, state.conflict?.revision ?? 0);

  const unschedule = (key: PlaceKey): void => {
    const timer = timers.get(key);
    if (timer === undefined) return;
    options.clearTimeout(timer);
    timers.delete(key);
  };

  /** Sends `draft/set` when the place's text or attachments differ from what the Host has; one request per place at a time. */
  const save = (key: PlaceKey): void => {
    unschedule(key);
    const snapshot = store.getSnapshot();
    const state = snapshot.places[key];
    if (disposed || state === undefined) return;
    // An in-flight write rechecks the input on completion. A send owns the draft until it is over.
    if (state.saving || state.sending || state.conflict || loading.has(key) || !draftChanged(snapshot, key)) return;
    if (!state.loaded) {
      // A hidden place invalidated on reconnect loads once when edited or cleared; a failed initial read does not loop.
      if (deferred.has(key)) load(state.target, true);
      return;
    }
    const attachments = snapshot.attachmentsByPlace[key] ?? [];
    const savedAttachments = snapshot.savedAttachmentsByPlace[key] ?? [];
    const quotes = snapshot.quotesByPlace[key] ?? [];
    const savedQuotes = snapshot.savedQuotesByPlace[key] ?? [];
    const text = state.text;
    const owner = connection;
    const token = ++writeSeq;
    writes.set(key, token);
    actions.setSaving(key, true);
    const params =
      attachments.length > 0 || savedAttachments.length > 0
        ? { target: state.target, text, attachments: [...attachments] }
        : { target: state.target, text };
    request("draft/set", {
      ...params,
      expectedRevision: state.revision,
      ...(quotes.length || savedQuotes.length ? { quotes: [...quotes] } : {}),
    }).then(
      ({ revision }) => {
        if (disposed || owner !== connection || writes.get(key) !== token || !place(key)?.saving) return;
        writes.delete(key);
        actions.saved(key, text, revision, attachments, quotes);
        if ((pending.get(key) ?? 0) > revision) {
          if (!place(key)?.sending) load(state.target, true);
        } else {
          pending.delete(key);
          save(key);
        }
      },
      (error: unknown) => {
        if (disposed || owner !== connection || writes.get(key) !== token || !place(key)?.saving) return;
        writes.delete(key);
        actions.setSaving(key, false, isDisconnected(error));
        if (businessCode(error) === "draft.conflict") {
          load(state.target, true);
        } else if (isPlaceGone(error)) {
          // The session was deleted or the project removed: there is no place to save to any more.
          loading.delete(key);
          pending.delete(key);
          deferred.delete(key);
          actions.drop(key);
        } else if (!isDisconnected(error)) {
          // The text stays in memory; the next change or leaving the place tries again.
          options.logWarn("draft save failed", { target: state.target, error });
          const current = place(key);
          if (current && !current.sending && (pending.get(key) ?? 0) > knownRevision(current)) load(state.target, true);
        }
      },
    );
  };

  const load = (target: Target, refresh = false): void => {
    const key = placeKey(target);
    const state = place(key);
    if (disposed || !state || (!refresh && state.loaded) || loading.has(key)) return;
    deferred.delete(key);
    const owner = connection;
    loading.add(key);
    request("draft/get", { target }).then(
      (record) => {
        if (disposed || owner !== connection) return;
        loading.delete(key);
        if (!place(key)) return;
        if ((pending.get(key) ?? 0) > record.revision) {
          load(target, true);
          return;
        }
        pending.delete(key);
        if (place(key)?.saving || place(key)?.sending) {
          pending.set(key, record.revision);
          return;
        }
        actions.reconcileDraft(key, record);
        save(key);
      },
      (error: unknown) => {
        if (disposed || owner !== connection) return;
        loading.delete(key);
        if (!isDisconnected(error)) options.logWarn("draft load failed", { target, error });
      },
    );
  };

  return {
    enter(target) {
      actions.ensure(target);
      load(target);
    },

    updated(sessionId, revision) {
      const key = placeKey({ kind: "session", sessionId });
      const here = place(key);
      if (!here || revision <= knownRevision(here)) return;
      pending.set(key, Math.max(revision, pending.get(key) ?? 0));
      if (!here.saving && !here.sending) load(here.target, true);
    },

    resolve(target, choice) {
      const key = placeKey(target);
      const current = place(key)?.conflict;
      if (!current) return;
      actions.reconcileDraft(key, current, choice);
      save(key);
    },

    change(target, text, composing) {
      const key = placeKey(target);
      actions.ensure(target);
      actions.setText(key, text);
      unschedule(key);
      // Unconfirmed input of an input method is not a draft yet: the end of the composition schedules it.
      if (composing) return;
      timers.set(
        key,
        options.setTimeout(() => {
          timers.delete(key);
          save(key);
        }, DRAFT_DEBOUNCE_MS),
      );
    },

    save(target) {
      const key = placeKey(target);
      const here = place(key);
      const revision = pending.get(key);
      if (here && revision !== undefined && (!here.loaded || revision > knownRevision(here))) load(target, true);
      else save(key);
    },

    saveAll() {
      for (const key of keys()) save(key);
    },

    cancel(target) {
      unschedule(placeKey(target));
    },

    connected(...visible) {
      if (disposed) return;
      connection++;
      loading.clear();
      pending.clear();
      deferred.clear();
      writes.clear();
      const shown = new Set(visible.map(placeKey));
      for (const target of visible) actions.ensure(target);
      actions.invalidateDraftConnection();
      const snapshot = store.getSnapshot();
      for (const key of keys()) {
        const state = place(key);
        if (!state) continue;
        // Compare before retrying any dirty or unconfirmed draft. Clean hidden places load on demand.
        if (
          shown.has(key) ||
          state.conflict ||
          state.writeUnconfirmed ||
          (!state.sending && draftChanged(snapshot, key))
        ) {
          load(state.target);
        } else {
          deferred.add(key);
        }
      }
    },

    sessionRemoved(sessionId) {
      const key = placeKey({ kind: "session", sessionId });
      unschedule(key);
      loading.delete(key);
      pending.delete(key);
      deferred.delete(key);
      writes.delete(key);
      actions.drop(key);
    },

    dispose() {
      disposed = true;
      for (const timer of timers.values()) options.clearTimeout(timer);
      timers.clear();
    },
  };
}
