// The dictionary of the desktop plugin `theme`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "theme.appearance.title": "外观",
  "theme.appearance.mode": "主题",
  "theme.appearance.modeSystem": "跟随系统",
  "theme.appearance.modeLight": "浅色",
  "theme.appearance.modeDark": "深色",
  "theme.appearance.systemLight": "系统现在是浅色。",
  "theme.appearance.systemDark": "系统现在是深色。",
  "theme.appearance.disconnected": "与后台进程的连接已断开，暂时不能修改。",
  "theme.appearance.saveFailed": "无法保存主题设置。",
} satisfies Dictionary<"theme">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    theme: typeof zhCN;
  }
}
