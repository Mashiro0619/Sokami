// The slot the desktop plugin `settings` declares: one entry per settings page.

import type { MessageKey } from "@sokami/desktop-i18n";
import type { SettingsPageIcon } from "./icons.ts";

/** The framework gives a page no data. */
// biome-ignore lint/complexity/noBannedTypes: `{}` is "no props from the parent", as the slot contract writes it.
export type SettingsPageProps = {};

/** What the directory reads about a page. */
export interface SettingsPageMeta {
  /** The dictionary key of the directory item and the page title. */
  title: MessageKey;
  /** A name from the icon table. */
  icon: SettingsPageIcon;
  /** Optional dictionary key holding space-separated search terms matching settings inside this page. */
  keywords?: MessageKey;
}

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "settings.page": { kind: "keyed"; props: SettingsPageProps; meta: SettingsPageMeta };
  }
}
