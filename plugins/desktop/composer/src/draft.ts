// Drafts: loading a place's draft once, saving it debounced and one request at a time, and moving between places.
// No React, no Cordis.

import type { MethodName, ParamsOf, ResultOf, SessionId } from "@sokami/contracts";
import type { Target } from "@sokami/desktop-sessions";
import type { UserAttachment } from "@sokami/host-sessions/protocol";
import { isDisconnected, isPlaceGone } from "./errors.ts";
import { type ComposerViewStore, type PlaceKey, placeKey, sameAttachments } from "./view-store.ts";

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
  /** Optional hook invoked when draft attachments are restored from Host (e.g. to load image thumbnails). */
  onDraftAttachmentsLoaded?(attachments: readonly UserAttachment[]): void;
}

export interface Drafts {
  /**
   * The input area is at a place now. The first time its draft is read. Coming from another "new session"
   * place (`from`), the text follows when the place has no draft of its own.
   */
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
  /** Connected (again): unsaved drafts are sent, and a draft that could not be loaded is loaded. */
  connected(current: Target | null): void;
  /** The session was deleted: its draft is gone with it. */
  sessionRemoved(sessionId: SessionId): void;
  /** Stops every timer. */
  dispose(): void;
}

/** Creates the draft handling over the view store. The copy in memory is never reconciled with the Host again. */
export function createDrafts(options: DraftsOptions): Drafts {
  const { request, store } = options;
  const actions = store.actions;
  const timers = new Map<PlaceKey, Timer>();
  /** The places whose `draft/get` is under way, with what waits for it. */
  const loading = new Map<PlaceKey, (() => void)[]>();
  let disposed = false;

  const place = (key: PlaceKey) => store.getSnapshot().places[key];
  const keys = (): PlaceKey[] => Object.keys(store.getSnapshot().places) as PlaceKey[];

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
    const attachments = snapshot.attachmentsByPlace[key] ?? [];
    const savedAttachments = snapshot.savedAttachmentsByPlace[key] ?? [];
    const sameAtts = sameAttachments(attachments, savedAttachments);
    // A request under way looks again when it returns: the Host ends up with the latest text. A send owns
    // the text until it is over. Before the draft has arrived there is nothing to compare with.
    if (state.saving || state.sending || !state.loaded || (state.text === state.saved && sameAtts)) return;
    const text = state.text;
    actions.setSaving(key, true);
    const params =
      attachments.length > 0 || savedAttachments.length > 0
        ? { target: state.target, text, attachments: [...attachments] }
        : { target: state.target, text };
    request("draft/set", params).then(
      () => {
        actions.saved(key, text);
        actions.attachmentsSaved(key, attachments);
        save(key);
      },
      (error: unknown) => {
        actions.setSaving(key, false);
        if (isPlaceGone(error)) {
          // The session was deleted or the project removed: there is no place to save to any more.
          actions.drop(key);
        } else if (!isDisconnected(error)) {
          // The text stays in memory; the next change or leaving the place tries again.
          options.logWarn("draft save failed", { target: state.target, error });
        }
      },
    );
  };

  /** Reads the place's draft unless it has been read; `after` runs once it is there. */
  const load = (target: Target, after?: () => void): void => {
    const key = placeKey(target);
    if (place(key)?.loaded !== false) {
      after?.();
      return;
    }
    const waiting = loading.get(key);
    if (waiting !== undefined) {
      if (after !== undefined) waiting.push(after);
      return;
    }
    const callbacks = after === undefined ? [] : [after];
    loading.set(key, callbacks);
    request("draft/get", { target }).then(
      ({ text, attachments }) => {
        loading.delete(key);
        actions.draftLoaded(key, text);
        if (attachments !== undefined && attachments.length > 0) {
          actions.attachmentsLoaded(key, attachments);
          options.onDraftAttachmentsLoaded?.(attachments);
        }
        for (const callback of callbacks) callback();
        // What was typed before the draft arrived is unsaved text now.
        save(key);
      },
      (error: unknown) => {
        loading.delete(key);
        // The place counts as not loaded: the text area starts empty, and connecting again reads once more.
        if (!isDisconnected(error)) options.logWarn("draft load failed", { target, error });
      },
    );
  };

  return {
    enter(target, from) {
      const key = placeKey(target);
      actions.ensure(target);
      const origin = from !== null && from.kind === "new" && target.kind === "new" ? placeKey(from) : null;
      if (origin === null || origin === key) {
        load(target);
        return;
      }
      // Taken along now: the place it was written at may be gone (its project removed) by the time the
      // draft of this one arrives. Nothing else writes to a place the input area has left.
      const snap = store.getSnapshot();
      const carried = snap.places[origin]?.text ?? "";
      const carriedAttachments = snap.attachmentsByPlace[origin] ?? [];
      load(target, () => {
        const curSnap = store.getSnapshot();
        const here = curSnap.places[key];
        const hereAttachments = curSnap.attachmentsByPlace[key] ?? [];
        // The text/attachments follow only into a place without a draft; otherwise they stay where written.
        if (
          here === undefined ||
          here.text !== "" ||
          hereAttachments.length > 0 ||
          (carried === "" && carriedAttachments.length === 0)
        ) {
          return;
        }
        if (carried !== "") {
          actions.setText(key, carried);
          actions.setText(origin, "");
        }
        if (carriedAttachments.length > 0) {
          actions.setAttachments(key, carriedAttachments);
          actions.setAttachments(origin, []);
        }
        save(key);
        save(origin);
      });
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
      save(placeKey(target));
    },

    saveAll() {
      for (const key of keys()) save(key);
    },

    cancel(target) {
      unschedule(placeKey(target));
    },

    connected(current) {
      for (const key of keys()) save(key);
      if (current === null) return;
      actions.ensure(current);
      load(current);
    },

    sessionRemoved(sessionId) {
      const key = placeKey({ kind: "session", sessionId });
      unschedule(key);
      loading.delete(key);
      actions.drop(key);
    },

    dispose() {
      disposed = true;
      for (const timer of timers.values()) options.clearTimeout(timer);
      timers.clear();
    },
  };
}
