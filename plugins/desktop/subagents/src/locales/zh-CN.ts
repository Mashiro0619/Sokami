// Simplified Chinese strings for `@sokami/desktop-subagents`.

import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "subagents.bar.backToParent": "返回父会话",
  "subagents.bar.roleBadge": "子 Agent · {role}",
  "subagents.bar.runningStrip": "子 Agent（{running} 运行中 / 共 {total}）",
  "subagents.bar.stopAll": "停止全部子 Agent",
  "subagents.bar.stoppedAll": "已发送停止信号（{count} 个子 Agent）",
  "subagents.bar.stopAllFailed": "停止子 Agent 失败：{message}",
  "subagents.bar.approvalBanner": "子 Agent「{role}」正在等待审批或澄清",
  "subagents.bar.goApprove": "立即前往",
  "subagents.bar.statusRunning": "运行中",
  "subagents.bar.statusWaiting": "待审批",
  "subagents.bar.statusCompleted": "已完成",
  "subagents.bar.statusFailed": "失败",
  "subagents.bar.statusInterrupted": "已中断",
  "subagents.worktree.badge": "Worktree: {branch}",
  "subagents.worktree.manage": "审阅与合回",
  "subagents.worktree.close": "收起",
  "subagents.worktree.inspecting": "正在读取 Worktree 变更…",
  "subagents.worktree.summary": "领先 {base} {ahead} 个提交 · 落后 {behind} · 未提交 {dirty} · 未跟踪 {untracked}",
  "subagents.worktree.strategyMerge": "普通合并 (Merge)",
  "subagents.worktree.strategySquash": "压缩合并 (Squash)",
  "subagents.worktree.strategyCherryPick": "拣选提交 (Cherry-pick)",
  "subagents.worktree.strategyPatch": "应用补丁 (Patch)",
  "subagents.worktree.integrate": "合回 {base}",
  "subagents.worktree.integrateAndCleanup": "合回 {base} 并清理",
  "subagents.worktree.cleanup": "清理 Worktree",
  "subagents.worktree.forceCleanup": "强制清理（丢弃未提交）",
  "subagents.worktree.integrateOk": "已合回主分支：{message}",
  "subagents.worktree.integrateAndCleanupOk": "已合回主分支并清理 Worktree：{message}",
  "subagents.worktree.integrateOkCleanupFailed": "已合回主分支，但自动清理 Worktree 失败：{message}",
  "subagents.worktree.integrateConflict": "合回冲突（已安全中止）：{message}",
  "subagents.worktree.cleanupOk": "已清理 Worktree 并解除绑定",
  "subagents.worktree.actionFailed": "Worktree 操作失败：{message}",
  "subagents.newWorktree.button": "Worktree 隔离",
  "subagents.newWorktree.tooltip": "在独立 Git Worktree 分支中新建隔离会话，避免干扰主工作区",
  "subagents.newWorktree.created": "已创建 Worktree 隔离会话（分支 {branch}）",
  "subagents.newWorktree.failed": "创建 Worktree 会话失败：{message}",
  "subagents.newWorktree.noDefaultModel": "请先配置默认模型",
} satisfies Dictionary<"subagents">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    subagents: typeof zhCN;
  }
}
