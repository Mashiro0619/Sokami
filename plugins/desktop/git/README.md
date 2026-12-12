# @sokami/desktop-git

同一窗口的提交说明按项目目录和工作树分别保存在内存，切换工作区或重新打开面板后可继续编辑。已有文字或生成期间发生了编辑时，模型回复单独显示为建议稿。用户可以明确采用或保留自己的输入。生成稿会标出模型实际收到的文件统计和差异节选数量。提交成功只清空发起请求时的草稿版本。

选中文件后区分空差异、二进制文件、超限预览和读取错误。未跟踪文件超过预览上限时显示实际大小和上限，可用首选外部编辑器打开。

桌面端 Git 工作流面板插件：按文件与按 Hunk 暂存/取消暂存、放弃更改、AI 生成提交说明与提交、分支管理、远程同步与 Worktree 管理。

## 注册的扩展

- **面板标签（`ctx.panel`）**：`git.panel`（图标 `GitBranch`，入口顺序 `25`，仅在绑定项目时启用）。
- **实时刷新**：订阅 `workspace/changed` 与 `changes/updated` 通知（250ms 防抖），自动更新状态与变更计数徽标。

## 依赖

- 服务：`host`、`panel`、`files`、`i18n`
- 协议：`@sokami/host-git/protocol`、`@sokami/host-workspace/protocol`、`@sokami/host-changes/protocol`（仅 `import type`）
