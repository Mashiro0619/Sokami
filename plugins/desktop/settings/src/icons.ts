// The icons a settings page can have in the directory: an explicit table, so only these enter the bundle.

import { Box, FileText, Info, MessageSquare, Palette, PanelRight, Shield } from "lucide-react";

export const pageIcons = { Box, FileText, Info, MessageSquare, Palette, PanelRight, Shield } as const;

/** The name of an icon in the table. */
export type SettingsPageIcon = keyof typeof pageIcons;
