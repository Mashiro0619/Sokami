// Settings owned by the desktop plugin `theme`: theme mode and custom fonts.

import { z } from "zod";
import { BASE_COLORS, type BaseColor, type ThemeMode } from "./types.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.theme.mode": ThemeMode;
    "view.theme.baseColor": BaseColor;
    "view.theme.fontCjk": string;
    "view.theme.fontLatin": string;
    "view.theme.fontMono": string;
  }
}

/** The key of the theme mode. */
export const THEME_MODE_KEY = "view.theme.mode";
/** The key of the official shadcn base color palette. */
export const THEME_BASE_COLOR_KEY = "view.theme.baseColor";
/** The key of the custom Chinese (CJK) font family. Empty string means default. */
export const FONT_CJK_KEY = "view.theme.fontCjk";
/** The key of the custom single non-CJK (other languages / Latin) font family. Empty string means default (Geist). */
export const FONT_LATIN_KEY = "view.theme.fontLatin";
/** The key of the custom monospace / code font family. Empty string means default (Geist Mono). */
export const FONT_MONO_KEY = "view.theme.fontMono";

export const themeModeSchema = z.enum(["system", "light", "dark"]);
export const baseColorSchema = z.enum(BASE_COLORS);
export const fontNameSchema = z.string().max(128);
