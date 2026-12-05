# `@sokami/desktop-subagents`

Sokami 的异步并行子 Agent 观察/纠偏/审批冒泡与原生 Git Worktree 合回/清理桌面插件。

## 职责与边界

- 在 `composer.header`（`id: "subagent-header"`，`order: 20`）挂载 `SubagentHeader`，与全会话性能用量条共享顶部附着内凹托盘：
  - 父会话视图：在托盘右侧紧凑展示运行中/待审批子 Agent 状态胶囊（含单胶囊停止按钮调用 `subagents/stop` 与一键「停止全部」按钮），并保留带有未清理 Worktree 的已完成子 Agent 虚线胶囊以便直接点击审阅合回；全部结束且无待清理 Worktree 时自动隐藏，历史子 Agent 由总览卡片与右侧工作台入口查看；
  - 子 Agent 视图：独立打开时展示全宽 `← 返回父会话` 面包屑与角色徽章；在右侧工作台「子智能体」标签页中由顶部 `← [SubagentOrb] <role>   模型 · 档位` 二级顶栏承担标识与返回列表操作，底部附着托盘仅保留 Worktree 审阅/合回行与全会话性能用量条；
  - Worktree 会话视图：以全宽托盘行展示 `Worktree: <branch>` 徽章与可展开的「审阅与合回 / 清理」抽屉（支持 `merge` / `squash` / `cherry_pick` / `patch` 与安全清理；`squash`/`cherry_pick`/`patch` 合回成功后清理自动传 `forceDeleteBranch: true` 以可靠删除 `sokami/*` 分支）。
- 在 `composer.notice`（`id: "subagent-approval"`，`order: 5`）挂载 `SubagentApprovalNotice`：递归冒泡所有后代层级（含 `depth >= 2` 孙代）等待审批或澄清的子 Agent 警告横幅并显示角色路径。
- 在 `composer.controls` 挂载 `WorktreeNewButton`：在项目新建会话页一键以托管 Worktree 隔离模式创建根会话。
- 提供 `ctx.subagents` 服务（`SubagentsClient`），作为 `subagents/list` 实时快照的单一所有者（`listSource`、`reload()`），供工作台「子 Agent」标签页与总览复用，避免重复订阅和重复请求。
- 在 `settings.chat.section`（`id: "subagents"`，`order: 35`）挂载 `SubagentsSettingsSection`：配置 `subagents.defaultModel`、`subagents.maxConcurrent` 与 `subagents.maxDepth`。
