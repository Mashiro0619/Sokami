// The Chinese dictionary of the desktop plugin `tools`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "tools.name.read": "读取文件",
  "tools.name.list": "列出目录",
  "tools.name.glob": "查找文件",
  "tools.name.grep": "检索内容",
  "tools.name.write": "写入文件",
  "tools.name.edit": "编辑文件",
  "tools.name.shell": "运行命令",
  "tools.name.shellStatus": "查看后台任务",
  "tools.name.shellWait": "等待后台任务",
  "tools.name.shellKill": "终止后台任务",
  "tools.name.askUser": "向用户确认问题",
  "tools.name.proposePlan": "提交实现计划",
  "tools.summary.askUser": "向用户确认 {count} 个问题",
  "tools.summary.proposePlan": "提交实现计划：{title}",
  "tools.summary.read": "读取 {path}",
  "tools.summary.readRange": "读取 {path} · {offset}-{end} 行",
  "tools.summary.readImage": "查看图片 {path}",
  "tools.summary.list": "列出 {path}",
  "tools.summary.glob": "查找 {pattern}",
  "tools.summary.grep": "检索 “{pattern}”",
  "tools.summary.grepHits": "检索 “{pattern}” · {matches} 处命中（{files} 个文件）",
  "tools.summary.write": "写入 {path}",
  "tools.summary.edit": "编辑 {path}",
  "tools.summary.editStats": "编辑 {path} · +{added} -{removed}",
  "tools.summary.shell": "运行 {command}",
  "tools.summary.shellBg": "后台运行 {command}",
  "tools.status.running": "运行中…",
  "tools.status.backgrounded": "后台运行中",
  "tools.status.jobEnded": "后台已结束",
  "tools.status.jobCompleted": "后台已完成",
  "tools.status.jobFailed": "后台失败（退出码 {code}）",
  "tools.status.error": "失败",
  "tools.status.denied": "已拒绝",
  "tools.status.interrupted": "已中断",
  "tools.action.killJob": "终止后台任务",
  "tools.action.killing": "正在终止…",
  "tools.action.killed": "已终止",
  "tools.action.killFailed": "终止后台任务失败，请稍后重试。",
  "tools.action.loadFull": "加载完整输出",
  "tools.action.loading": "正在加载…",
  "tools.action.loadFailed": "加载完整输出失败，请稍后重试。",
  "tools.action.copy": "复制输出",
  "tools.action.copied": "已复制",
  "tools.output.empty": "（无输出）",
  "tools.output.image": "（图片：{mimeType}）",
  "tools.diagnostics.badge": "{count} 个问题",
  "tools.diagnostics.more": "另有 {count} 条诊断，可在「问题」面板查看",
} satisfies Dictionary<"tools">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    tools: typeof zhCN;
  }
}
