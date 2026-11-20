// The two commands of the desktop plugin `settings`: their argument types and their handlers.

import type { ShellService } from "@sokami/desktop-shell";
import type { SettingsViewStore } from "./view-store.ts";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "settings.open": { page?: string } | undefined;
    "settings.close": undefined;
  }
}

export interface SettingsCommandsOptions {
  shell: Pick<ShellService, "view" | "showView">;
  store: SettingsViewStore;
  /** The keys of the registered settings pages. */
  pages(): readonly string[];
  logWarn(message: string, fields: Record<string, unknown>): void;
}

export interface SettingsCommands {
  open(args: { page?: string } | undefined): void;
  close(): void;
  /** Only the settings view can be closed. */
  closeEnabled(): boolean;
}

/** Creates the handlers. Both are synchronous and cannot fail in an expected way. */
export function createSettingsCommands({ shell, store, pages, logWarn }: SettingsCommandsOptions): SettingsCommands {
  return {
    open(args) {
      const page = args?.page;
      const inSettings = shell.view.getSnapshot() === "settings";
      if (page === undefined) {
        // Opened from the workbench it starts at the first page; already open, nothing changes.
        if (inSettings) return;
        store.actions.showPage(null);
      } else if (pages().includes(page)) {
        store.actions.showPage(page);
      } else {
        logWarn("settings page not found", { page });
        store.actions.showPage(null);
      }
      shell.showView("settings");
    },
    close: () => shell.showView("workbench"),
    closeEnabled: () => shell.view.getSnapshot() === "settings",
  };
}
