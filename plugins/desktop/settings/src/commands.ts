// The two commands of the desktop plugin `settings`: their argument types and their handlers.

import type { SettingsViewStore } from "./view-store.ts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "settings.open": { page?: string } | undefined;
    "settings.close": undefined;
  }
}

export interface SettingsCommandsOptions {
  store: SettingsViewStore;
  /** The keys of the registered settings pages. */
  pages(): readonly string[];
  logWarn(message: string, fields: Record<string, unknown>): void;
}

export interface SettingsCommands {
  open(args: { page?: string } | undefined): void;
  close(): void;
  /** Only an open settings dialog can be closed. */
  closeEnabled(): boolean;
}

/** Creates the handlers. Both are synchronous and cannot fail in an expected way. */
export function createSettingsCommands({ store, pages, logWarn }: SettingsCommandsOptions): SettingsCommands {
  return {
    open(args) {
      const page = args?.page;
      const isOpen = store.getSnapshot().open;
      if (page === undefined) {
        // Opened from closed it starts at the first page; already open, nothing changes.
        if (isOpen) return;
        store.actions.open(null);
      } else if (pages().includes(page)) {
        store.actions.open(page);
      } else {
        logWarn("settings page not found", { page });
        store.actions.open(null);
      }
    },
    close: () => store.actions.close(),
    closeEnabled: () => store.getSnapshot().open,
  };
}
