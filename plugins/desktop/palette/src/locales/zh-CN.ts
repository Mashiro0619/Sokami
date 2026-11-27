// Simplified Chinese strings for `@sokami/desktop-palette`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "palette.command.open": "打开命令面板",
  "palette.dialog.title": "命令面板",
  "palette.dialog.placeholder": "搜索命令、会话或项目…",
  "palette.dialog.empty": "没有匹配的结果",
  "palette.dialog.groupCommands": "命令",
  "palette.dialog.groupSessions": "最近会话",
  "palette.dialog.groupProjects": "项目（新建会话）",
  "palette.dialog.untitledSession": "未命名会话",
  "palette.dialog.pinnedBadge": "置顶",
  "palette.dialog.footerHint": "↑↓ 选择 · Enter 执行 · Esc 关闭",
  "palette.shortcuts.title": "快捷键",
  "palette.shortcuts.keywords": "shortcuts 快捷键 keybindings 键位 Ctrl 命令面板 自定义",
  "palette.shortcuts.subtitle": "自定义各命令的键盘快捷键；修改后立即生效并保存到本地视图设置。",
  "palette.shortcuts.searchPlaceholder": "筛选命令名称、ID 或按键…",
  "palette.shortcuts.clearSearch": "清除筛选",
  "palette.shortcuts.resetAll": "全部恢复默认",
  "palette.shortcuts.resetAllDone": "已将全部快捷键恢复为默认",
  "palette.shortcuts.unbound": "未绑定",
  "palette.shortcuts.customized": "已自定义",
  "palette.shortcuts.record": "录制按键",
  "palette.shortcuts.recording": "请按下组合键（Esc 取消）…",
  "palette.shortcuts.unbind": "解绑",
  "palette.shortcuts.reset": "恢复默认",
  "palette.shortcuts.reservedKey": "按键 {key} 为系统或编辑器保留键位，无法绑定",
  "palette.shortcuts.conflictTitle": "按键 {key} 与以下项冲突：{commands}",
  "palette.shortcuts.conflictSwap": "覆盖并解绑冲突项",
  "palette.shortcuts.conflictKeepBoth": "保留共存",
  "palette.shortcuts.conflictCancel": "取消",
  "palette.shortcuts.saved": "已更新快捷键：{key}",
  "palette.shortcuts.cleared": "已解绑快捷键",
  "palette.shortcuts.resetDone": "已恢复默认快捷键",
  "palette.shortcuts.empty": "未找到匹配的命令",
  "palette.shortcuts.actionFailed": "保存失败：{message}",
  "palette.shortcuts.category.shell": "窗口与布局",
  "palette.shortcuts.category.settings": "设置",
  "palette.shortcuts.category.sessions": "会话",
  "palette.shortcuts.category.projects": "项目",
  "palette.shortcuts.category.composer": "输入与发送",
  "palette.shortcuts.category.conversation": "对话",
  "palette.shortcuts.category.models": "模型",
  "palette.shortcuts.category.panel": "工作台面板",
  "palette.shortcuts.category.changes": "代码改动",
  "palette.shortcuts.category.files": "文件与编辑器",
  "palette.shortcuts.category.search": "全文搜索",
  "palette.shortcuts.category.palette": "命令面板",
} satisfies Dictionary<"palette">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    palette: typeof zhCN;
  }
}
