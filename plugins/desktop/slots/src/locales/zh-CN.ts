// The dictionary of the desktop plugin `slots`: the words of the error placeholder.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "slots.error.title": "这部分界面出错了",
  "slots.error.details": "详情",
  "slots.error.copy": "复制错误信息",
  "slots.error.copied": "已复制",
  "slots.error.retry": "重试",
  "slots.error.source": "插件 {plugin}，插槽 {slot}",
  "slots.error.sourceWithEntry": "插件 {plugin}，插槽 {slot}，条目 {entry}",
} satisfies Dictionary<"slots">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    slots: typeof zhCN;
  }
}
