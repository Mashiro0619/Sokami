// Chinese (zh-CN) dictionary for `@sokami/desktop-context`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "context.ring.label": "上下文占用 {percent}%",
  "context.ring.title": "上下文使用情况",
  "context.ring.anchored": "提供商实际用量锚定",
  "context.ring.estimated": "实时估算",
  "context.ring.promptOutdated": "提示词已更新",
  "context.ring.openInspector": "打开检查器",
  "context.ring.compact": "立即压缩",
  "context.ring.compacting": "正在压缩…",
  "context.ring.refreshPrompt": "刷新提示词",
  "context.ring.compactFailed": "压缩上下文失败，请确认当前没有正在进行的回复。",
  "context.ring.refreshFailed": "刷新系统提示词失败，请稍后重试。",

  "context.bucket.systemPrompt": "系统提示词",
  "context.bucket.rulesAndEnv": "规则与环境",
  "context.bucket.toolDefinitions": "工具定义",
  "context.bucket.conversation": "对话消息",
  "context.bucket.toolOutputs": "工具输出",
  "context.bucket.attachments": "附件与图片",

  "context.inspector.title": "上下文检查器",
  "context.inspector.close": "关闭",
  "context.inspector.refresh": "刷新",
  "context.inspector.summary": "总计 {tokens} / {window} tokens（{percent}%）· {messages} 条消息 · {tools} 个工具",
  "context.inspector.bucketsTitle": "六维度构成拆解",
  "context.inspector.tokens": "{count} token",
  "context.inspector.bucketMeta": "{percent}% · {chars} 字符",
  "context.inspector.bucketMetaWithImages": "{percent}% · {chars} 字符 · {images} 张图片",
  "context.inspector.approxTokens": "约 {count} token",
  "context.inspector.rulesTitle": "已加载项目规则（AGENTS.md / CLAUDE.md）",
  "context.inspector.rulesEmpty": "当前会话尚未加载任何项目规则文件。",
  "context.inspector.reveal": "定位文件",
  "context.inspector.revealFailed": "无法在文件管理器中定位该文件。",
  "context.inspector.compactTitle": "手动压缩上下文",
  "context.inspector.compactPlaceholder": "可选：指定压缩时重点保留的信息…",
  "context.inspector.compactButton": "执行压缩",
  "context.inspector.promptPreview": "系统提示词（已锁定）",
  "context.inspector.promptOutdatedHint":
    "提示词配置已有新改动，点击「刷新提示词」以应用到当前会话（将重置前缀缓存）。",
  "context.inspector.messagesPreview": "模型可见消息预览（最近 {count} 条）",
  "context.inspector.loadFailed": "加载上下文信息失败，请稍后重试。",

  "context.prompts.title": "提示词与规则",
  "context.prompts.slot": "提示词插槽",
  "context.prompts.slot.system": "主系统提示词（system）",
  "context.prompts.slot.compaction": "压缩摘要提示词（compaction）",
  "context.prompts.slot.title": "自动标题提示词（title）",
  "context.prompts.scope": "生效层级",
  "context.prompts.scope.global": "全局默认",
  "context.prompts.scope.project": "当前项目覆写",
  "context.prompts.scope.preset": "命名预设",
  "context.prompts.presetName": "预设名称",
  "context.prompts.presetPlaceholder": "例如：concise 或 reviewer",
  "context.prompts.activePreset": "当前激活预设",
  "context.prompts.noPreset": "无（仅默认 + 全局 + 项目）",
  "context.prompts.mode": "合并方式",
  "context.prompts.mode.append": "追加（Append）",
  "context.prompts.mode.replace": "完全覆盖（Replace）",
  "context.prompts.contentPlaceholder": "输入自定义提示词内容…",
  "context.prompts.save": "保存模板",
  "context.prompts.reset": "重置该层",
  "context.prompts.saved": "已保存（对新会话生效；已有会话可在检查器中手动刷新）",
  "context.prompts.saveFailed": "保存提示词模板失败，请稍后重试。",
  "context.prompts.resetFailed": "重置提示词模板失败，请稍后重试。",
  "context.prompts.defaultPreview": "内置默认模板参考",

  "context.settings.automationGroup": "自动标题、压缩与辅助模型",
  "context.settings.autoTitle": "自动生成会话标题",
  "context.settings.autoTitleHint": "首轮回复完成后自动总结一句简短标题。",
  "context.settings.titleModel": "标题生成模型",
  "context.settings.compactionEnabled": "自动上下文压缩",
  "context.settings.compactionEnabledHint": "上下文接近阈值或发生溢出时自动生成工程摘要接力。",
  "context.settings.compactionThreshold": "自动压缩触发阈值（{percent}%）",
  "context.settings.compactionModel": "压缩摘要模型",
  "context.settings.inheritSessionModel": "沿用当前会话模型（推荐）",
  "context.settings.saveFailed": "保存对话自动化设置失败，请稍后重试。",
} satisfies Dictionary<"context">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    context: typeof zhCN;
  }
}
