// The props of the appearance page, derived from the slot map and what its registration injects.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import type { ResolvedTheme, ThemeMode } from "./types.ts";

export interface AppearanceInjected {
  sources: {
    /** `undefined` until the settings have been read; the settings view only renders the page after that. */
    mode: Source<ThemeMode | undefined>;
    systemTheme: Source<ResolvedTheme>;
    connection: Source<ConnectionState>;
  };
  /** Writes the setting. Rejects with the request's error. */
  onSelectMode(mode: ThemeMode): Promise<void>;
}

export type AppearancePageProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  undefined,
  AppearanceInjected
>;
