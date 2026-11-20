// The one setting of the desktop plugin `theme`.

import { z } from "zod";
import type { ThemeMode } from "./types.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.theme.mode": ThemeMode;
  }
}

/** The key of the theme mode. */
export const THEME_MODE_KEY = "view.theme.mode";

export const themeModeSchema = z.enum(["system", "light", "dark"]);
