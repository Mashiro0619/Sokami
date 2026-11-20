// The icons a settings page can have in the directory: an explicit table, so only these enter the bundle.

import { Box, Info, Palette } from "lucide-react";

export const pageIcons = { Box, Info, Palette } as const;

/** The name of an icon in the table. */
export type SettingsPageIcon = keyof typeof pageIcons;
