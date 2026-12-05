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
  "i18n.markdown.image": "图片：{label}",
  "i18n.markdown.imagePending": "图片…",
  "i18n.markdown.openLink": "在浏览器中打开",
  "i18n.markdown.copyLink": "复制链接地址",
  "i18n.markdown.copyCode": "复制",
  "i18n.markdown.copied": "已复制",
  "i18n.markdown.copyCodeStreaming": "正在生成，完成后可复制",
  "i18n.markdown.wrapCode": "自动换行",
  "i18n.markdown.unwrapCode": "取消换行",
} satisfies Dictionary<"i18n">;

declare module "../types.ts" {
  interface Messages {
    i18n: typeof zhCN;
  }
}
