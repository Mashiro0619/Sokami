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
  "diagnostics.action.runFirst": "运行检查",
  "diagnostics.action.running": "检查中…",
  "diagnostics.action.trustAndRun": "信任并检查",
  "diagnostics.action.revokeTrust": "撤销信任",
  "diagnostics.action.sendOne": "添加到输入框",
  "diagnostics.action.sendAllErrors": "引用错误（{count}/{total}）",
  "diagnostics.trust.required": "该项目包含需授权的本地或代码级检查器（{runners}），在信任前不会自动或手动执行。",
  "diagnostics.toast.trusted": "已信任此项目的本地代码检查器。",
  "diagnostics.toast.trustRevoked": "已撤销此项目的本地代码检查器信任。",
  "diagnostics.toast.trustFailed": "更新项目检查器信任失败：{reason}",
  "diagnostics.toast.untrusted": "请先信任此项目的本地检查器，再运行检查。",
  "diagnostics.empty.noProjectTitle": "未选择项目",
  "diagnostics.empty.noProjectDesc": "请在侧边栏打开一个项目后再查看代码诊断。",
  "diagnostics.empty.notRunTitle": "尚未运行代码检查",
  "diagnostics.empty.notRunDesc": "点击下方按钮运行项目静态检查，AI 编辑文件后也会自动更新问题列表。",
  "diagnostics.empty.cleanTitle": "未发现代码问题",
  "diagnostics.empty.cleanDesc": "当前已运行的检查器未报告任何错误或警告。",
  "diagnostics.empty.runnerFailedTitle": "部分检查器执行失败",
  "diagnostics.empty.runnerFailedDesc": "请查看上方失败详情，修复环境或配置后重新检查。",
  "diagnostics.runnerError.timedOut": "{runner} 执行超时",
  "diagnostics.runnerError.failed": "{runner} 执行失败：{reason}",
  "diagnostics.empty.filteredTitle": "没有匹配的诊断项",
  "diagnostics.empty.filteredDesc": "请尝试放宽严重级别或关键字筛选条件。",
  "diagnostics.runners.label": "可用检查器：",
  "diagnostics.runners.none": "未检测到本地静态检查工具（如 Biome、Oxlint、ESLint、Ruff、tsc、Cargo、Go）。",
  "diagnostics.toast.sentOne": "已将诊断添加到输入框。",
  "diagnostics.toast.sentBatch": "已将 {total} 项错误中的 {count} 项添加到输入框。",
  "diagnostics.toast.runFailed": "运行代码检查失败：{reason}",
  "diagnostics.quote.batchLabel": "代码错误（{count}/{total}）",
  "diagnostics.quote.batchTitle": "项目诊断错误（附 {count} 项，共 {total} 项）",
  "diagnostics.quote.singleTitle": "诊断问题 `{location}`（{severity} {tag}）",
  "diagnostics.quote.fixOne": "请定位并修复这个问题。",
  "diagnostics.quote.fixBatch": "请逐一修复上面列出的错误。",
  "diagnostics.quote.omitted": "另有 {count} 项错误未附上。",
  "diagnostics.severity.error": "错误",
  "diagnostics.severity.warning": "警告",
  "diagnostics.severity.info": "信息",
  "diagnostics.severity.hint": "提示",
  "diagnostics.settings.group": "代码诊断",
  "diagnostics.settings.enabled": "启用代码诊断",
  "diagnostics.settings.enabledDesc": "允许在问题面板、文件树与内置编辑器中展示本地静态检查问题。",
  "diagnostics.settings.autoAfterEdit": "AI 编辑后自动检查",
  "diagnostics.settings.autoAfterEditDesc":
    "AI 完成 edit / write 后立即对改动文件运行轻量检查，并将错误反馈给模型自修复。",
  "diagnostics.settings.customCommand": "自定义检查命令",
  "diagnostics.settings.customCommandDesc":
    "可选的项目级额外检查命令（如 pnpm typecheck），标准输出中的 file:line:col 会自动解析。",
  "diagnostics.settings.customPlaceholder": "例如 pnpm typecheck（留空则不运行）",
  "diagnostics.settings.save": "保存",
  "diagnostics.settings.saved": "已保存",
  "diagnostics.settings.saveFailed": "保存设置失败，请稍后重试。",
} satisfies Dictionary<"diagnostics">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    diagnostics: typeof zhCN;
  }
}
