// English (`en-US`) dictionary for `@sokami/desktop-settings`.

import type { Dictionary } from "@sokami/desktop-i18n";
import type { zhCN } from "./zh-CN.ts";

export const enUS: Record<keyof typeof zhCN, string> & Dictionary<"settings"> = {
  "settings.sidebar.open": "Settings",
  "settings.command.open": "Open Settings",
  "settings.command.close": "Close Settings",
  "settings.view.label": "Settings",
  "settings.view.search": "Search settings…",
  "settings.view.clearSearch": "Clear search",
  "settings.view.toggleNav": "Toggle settings sidebar",
  "settings.view.noMatch": "No matches",
  "settings.view.noMatchTitle": "No matching settings page",
  "settings.view.noMatchDescription": "Try another keyword or clear search to see all settings.",
  "settings.view.loading": "Loading settings…",
  "settings.view.loadFailed": "Could not load settings.",
  "settings.view.retry": "Retry",
  "settings.view.empty": "No settings pages available.",
  "settings.view.unsavedTitle": "Discard unsaved changes?",
  "settings.view.unsavedDescription": "This settings page has unsaved changes that will be lost.",
  "settings.view.unsavedStay": "Keep Editing",
  "settings.view.unsavedLeave": "Discard & Switch",
  "settings.view.unsavedClose": "Discard & Close",
  "settings.view.group.general": "General",
  "settings.view.group.conversation": "Chat & Models",
  "settings.view.group.workspace": "Workbench & Extensions",
  "settings.view.group.extensions": "Extensions",
  "settings.view.group.system": "Data & About",
};
