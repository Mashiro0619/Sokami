// The icons a settings page can have in the directory: an explicit table, so only these enter the bundle.

import {
  Archive,
  Bell,
  Bot,
  Box,
  Brain,
  FileText,
  Globe,
  Info,
  Keyboard,
  MessageSquare,
  Monitor,
  Palette,
  PanelRight,
  Plug,
  Puzzle,
  Shield,
  Sparkles,
  Webhook,
} from "lucide-react";

export const pageIcons = {
  Archive,
  Bell,
  Bot,
  Box,
  Brain,
  FileText,
  Globe,
  Info,
  Keyboard,
  MessageSquare,
  Monitor,
  Palette,
  PanelRight,
  Plug,
  Puzzle,
  Shield,
  Sparkles,
  Webhook,
} as const;

/** The name of an icon in the table. */
export type SettingsPageIcon = keyof typeof pageIcons;
