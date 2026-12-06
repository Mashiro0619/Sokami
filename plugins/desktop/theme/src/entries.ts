// The props of the appearance page, derived from the slot map and what its registration injects.

import type { ConnectionState } from "@sokami/desktop-connection";
import type { SystemFont } from "@sokami/desktop-native";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { Source } from "@sokami/store";
import type { FontSlotKind } from "./fonts.ts";
import type { BaseColor, ResolvedTheme, ThemeMode } from "./types.ts";

export interface AppearanceInjected {
  sources: {
    /** `undefined` until the settings have been read; the settings view only renders the page after that. */
    mode: Source<ThemeMode | undefined>;
    baseColor: Source<BaseColor | undefined>;
    fontCjk: Source<string | undefined>;
    fontLatin: Source<string | undefined>;
    fontMono: Source<string | undefined>;
    systemTheme: Source<ResolvedTheme>;
    connection: Source<ConnectionState>;
  };
  /** Writes the theme mode setting. Rejects with the request's error. */
  onSelectMode(mode: ThemeMode): Promise<void>;
  /** Writes the shadcn base color palette setting. Rejects with the request's error. */
  onSelectBaseColor(color: BaseColor): Promise<void>;
  /** Writes one of the three custom font settings (`""` resets to default). */
  onSelectFont(kind: FontSlotKind, family: string): Promise<void>;
  /** Resets all three custom font settings back to built-in defaults. */
  onResetFonts(): Promise<void>;
  /** Enumerates font families installed on the host OS. */
  listFonts(): Promise<readonly SystemFont[]>;
}

export type AppearancePageProps = SlotComponentProps<
  "settings.page",
  // biome-ignore lint/complexity/noBannedTypes: `{}` is "declares no slots", as the slot types write it.
  {},
  undefined,
  AppearanceInjected
>;
