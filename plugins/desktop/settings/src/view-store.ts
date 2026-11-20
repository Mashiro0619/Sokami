// The view store of the settings view: which page to show.

import { defineStore } from "@sokami/store";

export interface SettingsViewState {
  /** The key of the page to show; `null` is the first page of the directory. */
  readonly page: string | null;
}

/** Creates the store the commands and the settings view share. It lives for this run only. */
export function createSettingsViewStore() {
  return defineStore({
    init: (): SettingsViewState => ({ page: null }),
    actions: {
      showPage: (state, page: string | null) => (state.page === page ? state : { ...state, page }),
    },
  });
}

/** The store's handle. */
export type SettingsViewStore = ReturnType<typeof createSettingsViewStore>;
