// The dictionary of the desktop plugin `settings`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "settings.sidebar.open": "设置",
  "settings.command.open": "打开设置",
  "settings.command.close": "关闭设置",
  "settings.view.label": "设置",
  "settings.view.search": "搜索设置…",
  "settings.view.clearSearch": "清除搜索",
  "settings.view.noMatch": "无匹配项",
  "settings.view.commandHint": "{title}（{key}）",
  "settings.view.loading": "正在读取设置…",
  "settings.view.loadFailed": "无法读取设置。",
  "settings.view.retry": "重试",
  "settings.view.empty": "没有可用的设置页。",
} satisfies Dictionary<"settings">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    settings: typeof zhCN;
  }
}
