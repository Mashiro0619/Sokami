// The view store of the desktop plugin `sessions`: what the sidebar shows beyond the sessions themselves.

import type { SessionId } from "@sokami/contracts";
import { defineStore } from "@sokami/store";
import type { ListKey } from "./rows.ts";

/** What the keyboard focus is asked to go to: a session row, or the "new session" button. */
export type FocusTarget = SessionId | "new";

export interface SessionsViewState {
  /** The lists that show all their rows. */
  readonly expanded: readonly ListKey[];
  /** The session row the keyboard focus is in. */
  readonly focusedSessionId: SessionId | null;
  readonly renamingId: SessionId | null;
  /**
   * The session the delete confirmation is open for. `refocus`: it was asked for from the session's row, so
   * the focus belongs in the list again when the dialog is gone.
   */
  readonly removing: { readonly id: SessionId; readonly refocus: boolean } | null;
  /** The session whose tags dialog is open. */
  readonly editingTagsId: SessionId | null;
  /** One focus the interface still has to carry out, once the element is in the document. */
  readonly pendingFocus: FocusTarget | null;
}

/** Creates the store the registrations and the commands share. Every operation returns the same state when nothing changes. */
export function createSessionsViewStore() {
  return defineStore({
    init: (): SessionsViewState => ({
      expanded: [],
      focusedSessionId: null,
      renamingId: null,
      removing: null,
      editingTagsId: null,
      pendingFocus: null,
    }),
    actions: {
      setExpanded: (state, key: ListKey, expanded: boolean) => {
        if (state.expanded.includes(key) === expanded) return state;
        return {
          ...state,
          expanded: expanded ? [...state.expanded, key] : state.expanded.filter((item) => item !== key),
        };
      },
      /** The focus entered a session row. A focus that was still asked for is overtaken by it. */
      focusSession: (state, id: SessionId) =>
        state.focusedSessionId === id && state.pendingFocus === null
          ? state
          : { ...state, focusedSessionId: id, pendingFocus: null },
      /** The focus left the row of `id`. */
      blurSession: (state, id: SessionId) =>
        state.focusedSessionId === id ? { ...state, focusedSessionId: null } : state,
      startRename: (state, id: SessionId) => (state.renamingId === id ? state : { ...state, renamingId: id }),
      endRename: (state) => (state.renamingId === null ? state : { ...state, renamingId: null }),
      askRemove: (state, id: SessionId) =>
        state.removing?.id === id ? state : { ...state, removing: { id, refocus: state.focusedSessionId === id } },
      closeRemove: (state) => (state.removing === null ? state : { ...state, removing: null }),
      openEditTags: (state, id: SessionId) => (state.editingTagsId === id ? state : { ...state, editingTagsId: id }),
      closeEditTags: (state) => (state.editingTagsId === null ? state : { ...state, editingTagsId: null }),
      requestFocus: (state, target: FocusTarget) =>
        state.pendingFocus === target ? state : { ...state, pendingFocus: target },
      consumeFocus: (state) => (state.pendingFocus === null ? state : { ...state, pendingFocus: null }),
      /** Forgets everything about a session that no longer exists. */
      dropSession: (state, id: SessionId) => {
        const touched =
          state.focusedSessionId === id ||
          state.renamingId === id ||
          state.removing?.id === id ||
          state.editingTagsId === id ||
          state.pendingFocus === id;
        if (!touched) return state;
        return {
          ...state,
          focusedSessionId: state.focusedSessionId === id ? null : state.focusedSessionId,
          renamingId: state.renamingId === id ? null : state.renamingId,
          removing: state.removing?.id === id ? null : state.removing,
          editingTagsId: state.editingTagsId === id ? null : state.editingTagsId,
          pendingFocus: state.pendingFocus === id ? null : state.pendingFocus,
        };
      },
    },
  });
}

/** The store's handle. */
export type SessionsViewStore = ReturnType<typeof createSessionsViewStore>;
