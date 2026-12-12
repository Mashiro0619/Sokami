// The dictionary of the desktop plugin `settings`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "settings.sidebar.open": "设置",
  "settings.command.open": "打开设置",
  "settings.command.close": "关闭设置",
  "settings.view.label": "设置",
  "settings.view.search": "搜索设置…",
  "settings.view.clearSearch": "清除搜索",
  "settings.view.toggleNav": "展开或收起设置侧栏",
  "settings.view.noMatchTitle": "没有找到匹配的设置页",
  "settings.view.noMatchDescription": "尝试更换关键词，或清除搜索查看全部设置。",
  "settings.view.loading": "正在读取设置…",
  "settings.view.loadFailed": "无法读取设置。",
  "settings.view.retry": "重试",
  "settings.view.empty": "没有可用的设置页。",
  "settings.view.unsavedTitle": "放弃未保存的修改？",
  "settings.view.unsavedDescription": "当前设置页有尚未保存的改动，继续操作将丢失这些修改。",
  "settings.view.unsavedStay": "继续编辑",
  "settings.view.unsavedLeave": "放弃并切换",
  "settings.view.unsavedClose": "放弃并关闭",
  "settings.view.group.general": "应用与外观",
  "settings.view.group.conversation": "对话与模型",
  "settings.view.group.workspace": "开发工具",
  "settings.view.group.extensions": "自动化与扩展",
  "settings.view.group.access": "权限与连接",
} satisfies Dictionary<"settings">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    settings: typeof zhCN;
  }
}
