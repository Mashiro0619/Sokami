// The dictionary of the desktop plugin `i18n` itself: the words its format functions use.

import type { Dictionary } from "../types.ts";

export const zhCN = {
  "i18n.time.justNow": "刚刚",
  "i18n.time.yesterday": "昨天",
  "i18n.duration.underSecond": "不到 1 秒",
  "i18n.duration.seconds": "{seconds} 秒",
  "i18n.duration.minutes": "{minutes} 分",
  "i18n.duration.minutesSeconds": "{minutes} 分 {seconds} 秒",
  "i18n.duration.hours": "{hours} 小时",
  "i18n.duration.hoursMinutes": "{hours} 小时 {minutes} 分",
  "i18n.count.thousands": "{value} K",
  "i18n.count.millions": "{value} M",
} satisfies Dictionary<"i18n">;

declare module "../types.ts" {
  interface Messages {
    i18n: typeof zhCN;
  }
}
