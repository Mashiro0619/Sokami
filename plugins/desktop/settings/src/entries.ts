// The props of the components `settings` registers, derived from the slot map and what each registration injects.

import type { CommandState } from "@sokami/desktop-commands";
import type { SlotComponentProps, SlotEntryInfo } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import type { SettingsStatus } from "./model.ts";
import type { SettingsViewStore } from "./view-store.ts";

/** The slot the settings view renders. */
export const VIEW_CHILDREN = { "settings.page": "keyed" } as const;

export interface ViewInjected {
  sources: {
    pages: Source<readonly SlotEntryInfo<"settings.page">[]>;
    status: Source<SettingsStatus>;
    loadError: Source<string | null>;
    close: Source<CommandState>;
  };
  onClose(): void;
  onRetry(): void;
}

export interface EntryInjected {
  sources: { open: Source<CommandState> };
  onOpen(): void;
}

export type SettingsViewProps = SlotComponentProps<"shell.view", typeof VIEW_CHILDREN, SettingsViewStore, ViewInjected>;
export type SettingsEntryProps = SlotComponentProps<
  "workbench.sidebar.bottom",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  undefined,
  EntryInjected
>;
