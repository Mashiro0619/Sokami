// The public types of the desktop plugin `theme`.

/** What the user chose: follow the system, or one of the two. */
export type ThemeMode = "system" | "light" | "dark";

/** What the application is right now. */
export type ResolvedTheme = "light" | "dark";

/** Official shadcn/ui base color palettes exposed by `@sokami/ui-desktop`. */
export const BASE_COLORS = ["neutral", "stone", "zinc", "mauve", "olive", "mist", "taupe"] as const;

export type BaseColor = (typeof BASE_COLORS)[number];
