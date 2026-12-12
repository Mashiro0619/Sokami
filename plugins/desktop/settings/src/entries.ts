// The props of the components `settings` registers, derived from the slot map and what each registration injects.

import type { CommandState } from "@sokami/desktop-commands";
// Type only: brings in `shell.overlay` and `workbench.sidebar.bottom`.
import type {} from "@sokami/desktop-shell";
import type { SlotComponentProps, SlotEntryInfo } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import type { SettingsStatus } from "./model.ts";
import type { SettingsViewStore } from "./view-store.ts";

/** The slot the settings dialog renders. */
export const VIEW_CHILDREN = { "settings.page": "keyed" } as const;

export interface ViewInjected {
  sources: {
    pages: Source<readonly SlotEntryInfo<"settings.page">[]>;
    status: Source<SettingsStatus>;
    loadError: Source<string | null>;
  };
  isPageDirty(pageKey: string): boolean;
  discardPage(pageKey: string): void;
  returnFocus(): HTMLElement | true;
  onClose(): void;
  onRetry(): void;
}

export interface EntryInjected {
  sources: { open: Source<CommandState> };
  onOpen(): void;
}

export type SettingsViewProps = SlotComponentProps<
  "shell.overlay",
  typeof VIEW_CHILDREN,
  SettingsViewStore,
  ViewInjected
>;
export type SettingsEntryProps = SlotComponentProps<
  "workbench.sidebar.bottom",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  undefined,
  EntryInjected
>;
