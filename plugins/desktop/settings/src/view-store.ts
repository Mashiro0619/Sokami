// The view store of the settings dialog: whether it is open and which page to show.

import { defineStore } from "@sokami/store";

export interface SettingsViewState {
  readonly open: boolean;
  /** The key of the page to show; `null` is the first page of the directory. */
  readonly page: string | null;
}

/** Creates the store the commands and the settings dialog share. It lives for this run only. */
export function createSettingsViewStore() {
  return defineStore({
    init: (): SettingsViewState => ({ open: false, page: null }),
    actions: {
      open: (state, page: string | null) =>
        state.open && state.page === page ? state : { ...state, open: true, page },
      showPage: (state, page: string | null) => (state.page === page ? state : { ...state, page }),
      close: (state) => (state.open ? { ...state, open: false } : state),
    },
  });
}

/** The store's handle. */
export type SettingsViewStore = ReturnType<typeof createSettingsViewStore>;
