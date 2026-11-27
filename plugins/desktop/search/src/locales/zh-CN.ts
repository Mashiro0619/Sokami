// Simplified Chinese strings for `@sokami/desktop-search`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "search.command.open": "全文搜索历史会话",
  "search.sidebar.button": "全文搜索",
  "search.dialog.title": "全文搜索历史会话",
  "search.dialog.placeholder": "输入中文或英文关键词搜索标题、对话与工具输出…",
  "search.dialog.scopeAll": "全部会话",
  "search.dialog.scopeProject": "当前项目",
  "search.dialog.includeTools": "含工具输出",
  "search.dialog.modelTool": "允许 Agent 检索历史",
  "search.dialog.rebuild": "重建索引",
  "search.dialog.rebuilding": "重建中…",
  "search.dialog.rebuildDone": "索引已重建（{sessions} 个会话 · {docs} 条记录）",
  "search.dialog.statusSummary": "已索引 {sessions} 个会话 · {docs} 条",
  "search.dialog.indexing": "索引回填中…",
  "search.dialog.hint": "输入关键词开始检索（支持中文词组与英文前缀匹配）",
  "search.dialog.empty": "未找到匹配的会话记录",
  "search.dialog.stats": "找到 {count} 条匹配（{ms}ms）",
  "search.dialog.untitled": "未命名会话",
  "search.dialog.kindTitle": "标题",
  "search.dialog.kindUser": "用户",
  "search.dialog.kindAssistant": "助手",
  "search.dialog.kindTool": "工具",
  "search.dialog.clear": "清除",
  "search.dialog.close": "关闭",
  "search.dialog.failed": "检索失败：{message}",
} satisfies Dictionary<"search">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    search: typeof zhCN;
  }
}
