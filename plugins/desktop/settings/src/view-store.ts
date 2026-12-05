// The view store of the settings dialog: open state, requested page key, and guarded pending leave confirmation.

import { defineStore } from "@sokami/store";

export type SettingsPendingLeave = { readonly kind: "page"; readonly key: string | null } | { readonly kind: "close" };

export interface SettingsViewState {
  readonly open: boolean;
  /** The key of the page to show; `null` is the first page of the directory. */
  readonly page: string | null;
  /** Pending tab switch or close awaiting confirmation because the active page has unsaved changes. */
  readonly pendingLeave: SettingsPendingLeave | null;
}

function samePendingLeave(a: SettingsPendingLeave | null, b: SettingsPendingLeave | null): boolean {
  if (a === b) return true;
  if (a === null || b === null || a.kind !== b.kind) return false;
  return a.kind === "close" || (b.kind === "page" && a.key === b.key);
}

/** Creates the store the commands and the settings dialog share. It lives for this run only. */
export function createSettingsViewStore() {
  return defineStore({
    init: (): SettingsViewState => ({ open: false, page: null, pendingLeave: null }),
    actions: {
      open: (state, page: string | null) =>
        state.open && state.page === page && state.pendingLeave === null
          ? state
          : { open: true, page, pendingLeave: null },
      showPage: (state, page: string | null) =>
        state.page === page && state.pendingLeave === null ? state : { ...state, page, pendingLeave: null },
      requestLeave: (state, pendingLeave: SettingsPendingLeave) =>
        samePendingLeave(state.pendingLeave, pendingLeave) ? state : { ...state, pendingLeave },
      clearPendingLeave: (state) => (state.pendingLeave === null ? state : { ...state, pendingLeave: null }),
      close: (state) =>
        state.open || state.pendingLeave !== null ? { ...state, open: false, pendingLeave: null } : state,
    },
  });
}

/** The store's handle. */
export type SettingsViewStore = ReturnType<typeof createSettingsViewStore>;
