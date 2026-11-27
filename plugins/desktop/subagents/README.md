# `@sokami/desktop-subagents`

Sokami 的异步并行子 Agent 观察/纠偏/审批冒泡与原生 Git Worktree 合回/清理桌面插件。

## 职责与边界

- 在 `composer.notice` 挂载 `SubagentBar`：
  - 父会话视图：展示运行中/最近子 Agent 状态胶囊（点击跳转观察与直接 Steer）、子 Agent 等待审批时的琥珀色跳转横幅、以及一键「停止全部子 Agent」按钮；
  - 子 Agent 视图：展示 `← 返回父会话` 面包屑与角色徽章，保持输入框完全可用以随时实时 Steer；
  - Worktree 会话视图：展示 `Worktree: <branch>` 徽章与可展开的「审阅与合回 / 清理」抽屉（支持 `merge` / `squash` / `cherry_pick` / `patch` 与安全清理）。
- 在 `composer.controls` 挂载 `WorktreeNewButton`：在项目新建会话页一键以托管 Worktree 隔离模式创建根会话。
