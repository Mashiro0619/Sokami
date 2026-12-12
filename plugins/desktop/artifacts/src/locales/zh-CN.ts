// Chinese (zh-CN) dictionary for `@sokami/desktop-artifacts`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "artifacts.command.open": "在工作台打开 Artifact",
  "artifacts.defaultTitle.html": "HTML 预览",
  "artifacts.defaultTitle.svg": "SVG 预览",
  "artifacts.mode.preview": "预览",
  "artifacts.mode.source": "源码",
  "artifacts.mode.split": "分栏",
  "artifacts.canvas.auto": "画布：跟随主题",
  "artifacts.canvas.light": "画布：浅色",
  "artifacts.canvas.dark": "画布：深色",
  "artifacts.action.refresh": "重新运行",
  "artifacts.action.copy": "复制源码",
  "artifacts.action.copied": "已复制源码",
  "artifacts.action.copyFailed": "无法复制到剪贴板。",
  "artifacts.action.download": "下载文件",
  "artifacts.action.saved": "已保存至 {path}",
  "artifacts.action.saveFailed": "保存文件失败。",
  "artifacts.filter.html": "HTML 文档",
  "artifacts.filter.svg": "SVG 矢量图",
  "artifacts.sandbox.offline": "离线沙箱",
  "artifacts.sandbox.external": "已允许 HTTPS 外联",
  "artifacts.sandbox.allowExternalLabel": "允许外联",
  "artifacts.sandbox.externalWarning": "当前预览已放行 HTTPS 外联资源（仍隔离在无同源沙箱内，无法访问 Sokami 数据）。",
  "artifacts.empty.title": "预览内容已过期",
  "artifacts.empty.description": "该大体积 Artifact 仅缓存在内存中，应用重载后请从对话重新投送到工作台。",
  "artifacts.error.quote": "添加到输入框",
  "artifacts.error.quoteHeading": "Artifact 运行错误",
  "artifacts.error.location": "（行号 {location}）",
  "artifacts.error.dismiss": "关闭错误提示",
  "artifacts.error.moreCount": "（另有 {count} 条错误）",
  "artifacts.error.quoteLabel": "Artifact 运行错误（{count}）",
  "artifacts.error.quoteSent": "已将 Artifact 错误引用添加到输入框。",
} satisfies Dictionary<"artifacts">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    artifacts: typeof zhCN;
  }
}
