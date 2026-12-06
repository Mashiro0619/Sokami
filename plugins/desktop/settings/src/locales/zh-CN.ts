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
  "settings.view.noMatch": "无匹配项",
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
  "settings.view.group.general": "通用",
  "settings.view.group.conversation": "对话与模型",
  "settings.view.group.workspace": "工作台与扩展",
  "settings.view.group.extensions": "扩展",
  "settings.view.group.system": "数据与关于",
} satisfies Dictionary<"settings">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    settings: typeof zhCN;
  }
}
