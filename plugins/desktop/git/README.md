# @sokami/desktop-git

桌面端 Git 工作流面板插件：按文件与按 Hunk 暂存/取消暂存、放弃更改、AI 生成提交说明与提交、分支管理、远程同步与 Worktree 管理。

## 注册的扩展

- **面板标签（`ctx.panel`）**：`git.panel`（图标 `GitBranch`，入口顺序 `25`，仅在绑定项目时启用）。
- **实时刷新**：订阅 `workspace/changed` 与 `changes/updated` 通知（250ms 防抖），自动更新状态与变更计数徽标。

## 依赖

- 服务：`host`、`panel`、`files`、`i18n`
- 协议：`@sokami/host-git/protocol`、`@sokami/host-workspace/protocol`、`@sokami/host-changes/protocol`（仅 `import type`）
