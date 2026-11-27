// The Chinese dictionary of the desktop plugin `diagnostics`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "diagnostics.panel.title": "问题",
  "diagnostics.panel.launcher": "问题",
  "diagnostics.filter.all": "全部（{count}）",
  "diagnostics.filter.errors": "错误（{count}）",
  "diagnostics.filter.warnings": "警告（{count}）",
  "diagnostics.filter.searchPlaceholder": "按文件、规则或内容筛选…",
  "diagnostics.action.run": "重新检查",
  "diagnostics.action.running": "检查中…",
  "diagnostics.action.sendOne": "发给 AI 修复",
  "diagnostics.action.sendAllErrors": "发送全部错误给 AI（{count}）",
  "diagnostics.empty.noProjectTitle": "未选择项目",
  "diagnostics.empty.noProjectDesc": "请在侧边栏打开一个项目后再查看代码诊断。",
  "diagnostics.empty.notRunTitle": "尚未运行代码检查",
  "diagnostics.empty.notRunDesc": "点击下方按钮运行项目静态检查，AI 编辑文件后也会自动更新问题列表。",
  "diagnostics.empty.cleanTitle": "未发现代码问题",
  "diagnostics.empty.cleanDesc": "当前已运行的检查器未报告任何错误或警告。",
  "diagnostics.empty.filteredTitle": "没有匹配的诊断项",
  "diagnostics.empty.filteredDesc": "请尝试放宽严重级别或关键字筛选条件。",
  "diagnostics.runners.label": "可用检查器：",
  "diagnostics.runners.none": "未检测到本地静态检查工具（如 Biome、Oxlint、ESLint、Ruff、tsc、Cargo、Go）。",
  "diagnostics.toast.sentOne": "已将该问题添加到输入框，按回车即可让 AI 修复。",
  "diagnostics.toast.sentBatch": "已将 {count} 个错误添加到输入框。",
  "diagnostics.toast.runFailed": "运行代码检查失败：{reason}",
  "diagnostics.quote.batchLabel": "{count} 个代码错误",
  "diagnostics.settings.group": "代码诊断与 LSP",
  "diagnostics.settings.enabled": "启用代码诊断",
  "diagnostics.settings.enabledDesc": "允许在问题面板、文件树与内置编辑器中展示静态检查和 LSP 问题。",
  "diagnostics.settings.autoAfterEdit": "AI 编辑后自动检查",
  "diagnostics.settings.autoAfterEditDesc":
    "AI 完成 edit / write 后立即对改动文件运行轻量检查，并将错误反馈给模型自修复。",
  "diagnostics.settings.customCommand": "自定义检查命令",
  "diagnostics.settings.customCommandDesc":
    "可选的项目级额外检查命令（如 `pnpm typecheck`），标准输出中的 `file:line:col` 会自动解析。",
  "diagnostics.settings.customPlaceholder": "例如 pnpm typecheck（留空则不运行）",
  "diagnostics.settings.save": "保存",
  "diagnostics.settings.saved": "已保存",
  "diagnostics.settings.lspEnabled": "启用本地 LSP 语义诊断（Tier 2）",
  "diagnostics.settings.lspEnabledDesc":
    "仅连接本机已安装的语言服务器（如 vtsls / pyright / rust-analyzer / gopls），永不自动下载二进制。",
  "diagnostics.settings.saveFailed": "保存设置失败，请稍后重试。",
} satisfies Dictionary<"diagnostics">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    diagnostics: typeof zhCN;
  }
}
