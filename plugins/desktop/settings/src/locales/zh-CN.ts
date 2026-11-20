// The dictionary of the desktop plugin `settings`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "settings.sidebar.open": "设置",
  "settings.command.open": "打开设置",
  "settings.command.close": "返回工作台",
  "settings.view.label": "设置",
  "settings.view.back": "返回",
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
