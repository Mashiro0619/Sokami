// English (`en-US`) dictionary for `@sokami/desktop-slots`.

import type { Dictionary } from "@sokami/desktop-i18n";
import type { zhCN } from "./zh-CN.ts";

export const enUS: Record<keyof typeof zhCN, string> & Dictionary<"slots"> = {
  "slots.error.title": "Something went wrong in this section",
  "slots.error.details": "Details",
  "slots.error.copy": "Copy error details",
  "slots.error.copied": "Copied",
  "slots.error.retry": "Retry",
  "slots.error.source": "Plugin {plugin}, slot {slot}",
  "slots.error.sourceWithEntry": "Plugin {plugin}, slot {slot}, entry {entry}",
};
