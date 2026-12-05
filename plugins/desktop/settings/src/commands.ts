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
  /** Checks whether `pageKey` currently holds unsaved changes that require confirmation before leaving. */
  isPageDirty?(pageKey: string): boolean;
  /** Optional hook before opening from closed state (e.g., close sibling top-level overlays; return `false` to abort). */
  beforeOpen?(): boolean;
  logWarn(message: string, fields: Record<string, unknown>): void;
}

export interface SettingsCommands {
  open(args: { page?: string } | undefined): void;
  close(): void;
  /** Only an open settings dialog can be closed. */
  closeEnabled(): boolean;
}

/** Creates the handlers. Both are synchronous and respect registered unsaved-changes guards. */
export function createSettingsCommands({
  store,
  pages,
  isPageDirty,
  beforeOpen,
  logWarn,
}: SettingsCommandsOptions): SettingsCommands {
  const activeKeyOf = (statePage: string | null, allPages: readonly string[]): string | undefined =>
    (statePage !== null && allPages.includes(statePage) ? statePage : allPages[0]) ?? undefined;

  return {
    open(args) {
      const page = args?.page;
      const snapshot = store.getSnapshot();
      const allPages = pages();
      let target: string | null;
      if (page === undefined) {
        if (snapshot.open) return;
        target = null;
      } else if (allPages.includes(page)) {
        target = page;
      } else {
        logWarn("settings page not found", { page });
        target = null;
      }

      if (!snapshot.open) {
        if (beforeOpen?.() === false) return;
        store.actions.open(target);
        return;
      }

      const currentKey = activeKeyOf(snapshot.page, allPages);
      const nextKey = activeKeyOf(target, allPages);
      if (currentKey !== undefined && nextKey === currentKey) {
        store.actions.showPage(target);
        return;
      }
      if (currentKey !== undefined && isPageDirty?.(currentKey) === true) {
        store.actions.requestLeave({ kind: "page", key: target });
        return;
      }
      store.actions.open(target);
    },
    close() {
      const snapshot = store.getSnapshot();
      if (!snapshot.open) return;
      const currentKey = activeKeyOf(snapshot.page, pages());
      if (currentKey !== undefined && isPageDirty?.(currentKey) === true) {
        store.actions.requestLeave({ kind: "close" });
        return;
      }
      store.actions.close();
    },
    closeEnabled: () => store.getSnapshot().open,
  };
}
