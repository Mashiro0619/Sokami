// Desktop plugin `theme`: decides light or dark, keeps the root element's class and the window in step with it.

import type { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
import { AppearancePage } from "./components/appearance-page.tsx";
import type { AppearanceInjected } from "./entries.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { createThemeModel } from "./model.ts";
import { THEME_MODE_KEY, themeModeSchema } from "./settings.ts";
import { readTokenColor } from "./token-color.ts";

export type { ResolvedTheme, ThemeMode } from "./types.ts";

export const name = "theme";
export const inject = ["settings", "native", "host", "slots", "i18n"];

export const Config = z.strictObject({});

/** Declares the setting, starts resolving, and registers the appearance page. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const settings = ctx.settings;
  const native = ctx.native;
  const host = ctx.host;
  ctx.i18n.register("zh-CN", zhCN);

  settings.define(THEME_MODE_KEY, { schema: themeModeSchema, default: "system" });
  const mode = settings.source(THEME_MODE_KEY);

  const root = document.documentElement;
  const stop = createThemeModel({
    mode,
    systemTheme: native.systemTheme,
    // The renderer entry set the class from the main process's cache before any plugin ran.
    current: root.classList.contains("dark") ? "dark" : "light",
    setDark: (dark) => {
      root.classList.toggle("dark", dark);
    },
    readToken: readTokenColor,
    remember: (resolved) => native.theme.remember(resolved),
    setTitleBarOverlay: (colors) => native.window.setTitleBarOverlay(colors),
    logError: (message, fields) => logger.error(message, fields),
  });
  ctx.effect(() => stop);

  ctx.slots.register(
    {
      name: "settings.page",
      key: "appearance",
      order: 10,
      meta: { title: "theme.appearance.title", icon: "Palette" },
      inject: (): AppearanceInjected => ({
        sources: { mode, systemTheme: native.systemTheme, connection: host.connection },
        onSelectMode: (next) => settings.set(THEME_MODE_KEY, next),
      }),
    },
    AppearancePage,
  );
}
