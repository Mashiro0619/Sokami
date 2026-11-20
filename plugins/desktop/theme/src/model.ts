// Resolving light or dark from the theme mode and the system, and keeping the window in step. No React, no DOM.

import type { Source } from "@sokami/store";
import type { ResolvedTheme, ThemeMode } from "./types.ts";

/** The tokens the system buttons' area takes its two colours from. */
export const TITLE_BAR_TOKENS = { color: "--sidebar", symbolColor: "--sidebar-foreground" } as const;

/** Light or dark for a mode; `undefined` while the mode is not known. */
export function resolveTheme(mode: ThemeMode | undefined, system: ResolvedTheme): ResolvedTheme | undefined {
  if (mode === undefined) return undefined;
  return mode === "system" ? system : mode;
}

export interface ThemeModelOptions {
  /** The theme mode; `undefined` until the settings have been read. */
  mode: Source<ThemeMode | undefined>;
  systemTheme: Source<ResolvedTheme>;
  /** What the root element shows when the plugin starts. */
  current: ResolvedTheme;
  /** Adds or removes the `dark` class on the root element. */
  setDark(dark: boolean): void;
  /** The value of a colour token as `#rrggbb`, read after the class changed. Throws when it is not an opaque colour. */
  readToken(name: `--${string}`): string;
  remember(resolved: ResolvedTheme): Promise<void>;
  setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;
  logError(message: string, fields: Record<string, unknown>): void;
}

/** Resolves now and whenever the mode or the system changes. Returns the undo; the class stays as it is. */
export function createThemeModel(options: ThemeModelOptions): () => void {
  let current = options.current;

  const titleBarColors = (): { color: string; symbolColor: string } | undefined => {
    let token: `--${string}` = TITLE_BAR_TOKENS.color;
    try {
      const color = options.readToken(token);
      token = TITLE_BAR_TOKENS.symbolColor;
      return { color, symbolColor: options.readToken(token) };
    } catch (error) {
      options.logError("title bar color unavailable", { token, error });
      return undefined;
    }
  };

  const recompute = (): void => {
    const resolved = resolveTheme(options.mode.getSnapshot(), options.systemTheme.getSnapshot());
    if (resolved === undefined || resolved === current) return;
    options.setDark(resolved === "dark");
    current = resolved;
    // A rejection of either call is a defect in the code: the class stays, the user is not told.
    options.remember(resolved).catch((error: unknown) => options.logError("theme remember failed", { error }));
    const colors = titleBarColors();
    if (colors === undefined) return;
    options
      .setTitleBarOverlay(colors)
      .catch((error: unknown) => options.logError("title bar overlay failed", { error }));
  };

  const offMode = options.mode.subscribe(recompute);
  const offSystem = options.systemTheme.subscribe(recompute);
  recompute();
  return () => {
    offMode();
    offSystem();
  };
}
