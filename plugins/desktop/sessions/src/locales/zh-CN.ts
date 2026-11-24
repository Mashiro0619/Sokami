// The dictionary of the desktop plugin `sessions`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "sessions.sidebar.new": "新会话",
  "sessions.sidebar.title": "会话",
  "sessions.sidebar.loading": "正在加载会话…",
  "sessions.sidebar.loadFailed": "无法加载会话。",
  "sessions.sidebar.retry": "重试",
  "sessions.sidebar.emptyHint": "发出第一条消息后，会话会出现在这里。",
  "sessions.list.empty": "还没有会话",
  "sessions.list.showAll": "显示全部（还有 {count} 个）",
  "sessions.list.collapse": "收起",
  "sessions.row.untitled": "新会话",
  "sessions.row.more": "更多操作",
  "sessions.row.running": "运行中",
  "sessions.row.failed": "失败",
  "sessions.row.interrupted": "已中断",
  "sessions.row.unread": "有新回复",
  "sessions.menu.rename": "重命名",
  "sessions.menu.delete": "删除会话",
  "sessions.command.new": "新会话",
  "sessions.command.open": "打开会话",
  "sessions.command.rename": "重命名会话",
  "sessions.command.delete": "删除会话",
  "sessions.rename.label": "会话标题",
  "sessions.rename.failed": "无法重命名会话。",
  "sessions.delete.title": "删除会话“{title}”？",
  "sessions.delete.body": "会话的全部内容将被删除，无法恢复。",
  "sessions.delete.running": "这个会话正在运行，删除前会先停止。",
  "sessions.delete.cancel": "取消",
  "sessions.delete.confirm": "删除会话",
  "sessions.delete.failed": "无法删除会话。",
  "sessions.error.notFound": "这个会话已不存在。",
} satisfies Dictionary<"sessions">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    sessions: typeof zhCN;
  }
}
