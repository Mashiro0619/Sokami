// Simplified Chinese strings for `@sokami/desktop-hooks`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "hooks.settings.title": "生命周期 Hooks",
  "hooks.settings.keywords": "hooks 钩子 PreToolUse PostToolUse Stop 自动化 脚本 claude",
  "hooks.settings.subtitle":
    "在会话、工具调用与轮次结束等 8 个生命周期节点运行外部命令 Hooks。项目级配置强制经 SHA-256 摘要信任后方可执行。",
  "hooks.settings.enabledTitle": "启用生命周期 Hooks",
  "hooks.settings.enabledDesc": "关闭后全局与项目级所有 Hooks 均不会执行。",
  "hooks.settings.compatClaudeTitle": "兼容读取项目 .claude/settings.json",
  "hooks.settings.compatClaudeDesc": "自动发现仓库内的 .claude/settings.json hooks 配置（仍强制经信任授权后生效）。",
  "hooks.settings.tabGlobal": "全局 Hooks",
  "hooks.settings.tabProject": "当前项目 Hooks",
  "hooks.settings.tabRuns": "运行审计日志（{count}）",
  "hooks.settings.addRule": "添加全局 Hook",
  "hooks.settings.editRule": "编辑全局 Hook",
  "hooks.settings.editAction": "编辑",
  "hooks.settings.updateRule": "保存修改",
  "hooks.settings.stdoutLabel": "stdout",
  "hooks.settings.stderrLabel": "stderr",
  "hooks.settings.jsonMode": "JSON 编辑",
  "hooks.settings.visualMode": "可视化编辑",
  "hooks.settings.refresh": "刷新",
  "hooks.settings.saveJson": "保存 JSON",
  "hooks.settings.saveRule": "添加规则",
  "hooks.settings.cancel": "取消",
  "hooks.settings.fieldEvent": "生命周期事件",
  "hooks.settings.fieldMatcher": "工具正则 Matcher（可选，如 shell|edit）",
  "hooks.settings.fieldCommand": `执行命令（支持 \${SOKAMI_PROJECT_DIR}）`,
  "hooks.settings.fieldCommandPlaceholder": `node "\${SOKAMI_PROJECT_DIR}/scripts/hook.mjs"`,
  "hooks.settings.fieldTimeout": "超时秒数",
  "hooks.settings.fieldAsync": "异步后台运行（不阻塞）",
  "hooks.settings.fieldFailClosed": "失败/超时时阻断（Fail-closed）",
  "hooks.settings.fieldNote": "备注（可选）",
  "hooks.settings.emptyGlobal": "尚未配置全局生命周期 Hooks。",
  "hooks.settings.emptyProject": "当前项目未发现 .sokami/hooks.json 或 .claude/settings.json Hooks 配置。",
  "hooks.settings.emptyRuns": "暂无 Hook 运行记录。",
  "hooks.settings.sourceProjectSokami": "项目 .sokami/hooks.json",
  "hooks.settings.sourceProjectClaude": "项目 .claude/settings.json",
  "hooks.settings.trustBanner": "检测到项目级 Hooks（SHA-256: {digest}）。请先审查下方命令确认安全，再授权执行：",
  "hooks.settings.globalTrustBanner":
    "检测到全局 hooks.json 在外部发生变更（SHA-256: {digest}），已暂停执行。请先审查下方命令确认安全，再授权信任：",
  "hooks.settings.trustApprove": "信任并启用",
  "hooks.settings.trustRevoke": "撤销信任",
  "hooks.settings.trustedBadge": "已信任",
  "hooks.settings.untrustedBadge": "待信任（已暂停）",
  "hooks.settings.asyncBadge": "异步",
  "hooks.settings.failClosedBadge": "Fail-closed",
  "hooks.settings.testRun": "测试运行",
  "hooks.settings.deleteRule": "删除",
  "hooks.settings.openFile": "定位文件",
  "hooks.settings.saveSuccess": "已保存全局 Hooks 配置",
  "hooks.settings.jsonInvalid": "JSON 格式无效，需要包含规则数组",
  "hooks.settings.testDone": "测试完成：{outcome}（{ms}ms）",
  "hooks.settings.actionFailed": "操作失败：{message}",
  "hooks.settings.deleteConfirmTitle": "删除此 Hook 规则？",
  "hooks.settings.deleteConfirmBody": "将从全局配置中移除“{command}”，此操作无法撤回。",
  "hooks.settings.deleteConfirmCancel": "取消",
  "hooks.settings.deleteConfirmAction": "删除规则",
  "hooks.settings.dismissTestRun": "关闭测试输出",
  "hooks.settings.copyOutput": "复制输出",
  "hooks.settings.copied": "已复制",
  "hooks.settings.discardConfirmTitle": "放弃未保存的修改？",
  "hooks.settings.discardConfirmBody": "当前 Hook 编辑内容尚未保存，离开后将丢失这些修改。",
  "hooks.settings.discardConfirmAction": "放弃修改",
} satisfies Dictionary<"hooks">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    hooks: typeof zhCN;
  }
}
