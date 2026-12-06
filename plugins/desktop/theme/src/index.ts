// Desktop plugin `theme`: decides light or dark, applies custom font preferences, and registers the appearance page.

import type { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
import { AppearancePage } from "./components/appearance-page.tsx";
import type { AppearanceInjected } from "./entries.ts";
import { createFontModel, type FontSlotKind } from "./fonts.ts";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createThemeModel } from "./model.ts";
import {
  baseColorSchema,
  FONT_CJK_KEY,
  FONT_LATIN_KEY,
  FONT_MONO_KEY,
  fontNameSchema,
  THEME_BASE_COLOR_KEY,
  THEME_MODE_KEY,
  themeModeSchema,
} from "./settings.ts";
import { readTokenColor } from "./token-color.ts";
import type { BaseColor } from "./types.ts";

export type { BaseColor, ResolvedTheme, ThemeMode } from "./types.ts";

export const name = "theme";
export const inject = ["settings", "native", "host", "slots", "i18n"];

export const Config = z.strictObject({});

const CUSTOM_FONT_STYLE_ID = "sokami-custom-fonts";

function syncFontStyleTag(css: string): void {
  const existing = document.getElementById(CUSTOM_FONT_STYLE_ID);
  if (css === "") {
    existing?.remove();
    return;
  }
  if (existing !== null) {
    existing.textContent = css;
    return;
  }
  const style = document.createElement("style");
  style.id = CUSTOM_FONT_STYLE_ID;
  style.textContent = css;
  document.head.appendChild(style);
}

/** Declares theme & font settings, starts resolving, and registers the appearance page. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const settings = ctx.settings;
  const native = ctx.native;
  const host = ctx.host;
  ctx.i18n.register("zh-CN", zhCN);
  ctx.i18n.register("en-US", enUS);

  settings.define(THEME_MODE_KEY, { schema: themeModeSchema, default: "system" });
  settings.define(THEME_BASE_COLOR_KEY, { schema: baseColorSchema, default: "neutral" });
  settings.define(FONT_CJK_KEY, { schema: fontNameSchema, default: "" });
  settings.define(FONT_LATIN_KEY, { schema: fontNameSchema, default: "" });
  settings.define(FONT_MONO_KEY, { schema: fontNameSchema, default: "" });

  const mode = settings.source(THEME_MODE_KEY);
  const baseColor = settings.source(THEME_BASE_COLOR_KEY);
  const fontCjk = settings.source(FONT_CJK_KEY);
  const fontLatin = settings.source(FONT_LATIN_KEY);
  const fontMono = settings.source(FONT_MONO_KEY);

  const root = document.documentElement;
  const parsedBase = baseColorSchema.safeParse(root.dataset.baseColor);
  const currentBaseColor: BaseColor = parsedBase.success ? parsedBase.data : "neutral";
  const stopTheme = createThemeModel({
    mode,
    baseColor,
    systemTheme: native.systemTheme,
    // The renderer entry set the class from the main process's cache before any plugin ran.
    current: root.classList.contains("dark") ? "dark" : "light",
    currentBaseColor,
    setDark: (dark) => {
      root.classList.toggle("dark", dark);
    },
    setBaseColor: (next) => {
      if (next === "neutral") delete root.dataset.baseColor;
      else root.dataset.baseColor = next;
      try {
        sessionStorage.setItem("sokami:baseColor", next);
      } catch {
        // Ignore sessionStorage unavailability in restricted contexts.
      }
    },
    readToken: readTokenColor,
    remember: (resolved) => native.theme.remember(resolved, baseColor.getSnapshot() ?? currentBaseColor),
    rememberBaseColor: (resolved, next) => native.theme.remember(resolved, next),
    setTitleBarOverlay: (colors) => native.window.setTitleBarOverlay(colors),
    logError: (message, fields) => logger.error(message, fields),
  });
  ctx.effect(() => stopTheme);

  const stopFonts = createFontModel({
    cjk: fontCjk,
    latin: fontLatin,
    mono: fontMono,
    listFonts: () => native.fonts.list(),
    setVar: (varName, value) => {
      if (value === null) root.style.removeProperty(varName);
      else root.style.setProperty(varName, value);
    },
    setFontFaceCss: syncFontStyleTag,
    logError: (message, fields) => logger.error(message, fields),
  });
  ctx.effect(() => stopFonts);

  const fontKey = (kind: FontSlotKind) =>
    kind === "cjk" ? FONT_CJK_KEY : kind === "latin" ? FONT_LATIN_KEY : FONT_MONO_KEY;

  ctx.slots.register(
    {
      name: "settings.page",
      key: "appearance",
      order: 10,
      meta: { title: "theme.appearance.title", icon: "Palette", keywords: "theme.appearance.keywords" },
      inject: (): AppearanceInjected => ({
        sources: {
          mode,
          baseColor,
          fontCjk,
          fontLatin,
          fontMono,
          systemTheme: native.systemTheme,
          connection: host.connection,
        },
        onSelectMode: (next) => settings.set(THEME_MODE_KEY, next),
        onSelectBaseColor: (next) => settings.set(THEME_BASE_COLOR_KEY, next),
        onSelectFont: (kind, family) => settings.set(fontKey(kind), family),
        onResetFonts: async () => {
          await Promise.all([
            settings.set(FONT_CJK_KEY, ""),
            settings.set(FONT_LATIN_KEY, ""),
            settings.set(FONT_MONO_KEY, ""),
          ]);
        },
        listFonts: () => native.fonts.list(),
      }),
    },
    AppearancePage,
  );
}
