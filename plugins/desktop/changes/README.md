# @sokami/desktop-changes

每轮改动摘要卡片、PR 级差异审查面板（Unified / Split）、行内批注与可反悔回滚确认。

- 依赖服务：`host`、`sessions`、`panel`、`composer`、`settings`、`slots`、`commands`、`i18n`。
- 消费协议：[`@sokami/host-changes`](../../host/changes/README.md) 的 `changes/listSession`、`changes/list`、`changes/diff`、`changes/undo`、`changes/undoAfterTurn`、`changes/redo` 与 `changes/updated` 通知，以及 [`@sokami/host-sessions`](../../host/sessions/README.md) 的 `session/rewind`（均只 `import type` `./protocol`）。
- 注册内容：
  - `conversation.turn.footer`（`id: "changes-summary"`, `order: 10`）：轮次底部改动摘要卡片（`rounded-2xl`、支持平铺列表与单子目录压缩 `FileTree` 目录树视图切换）与一键撤销/恢复。
  - `conversation.turn.footer`（`id: "checkpoint-marker"`, `order: 20`）：仅在已结束、非末轮且含文件改动的轮次下方渲染安静的 `<Marker variant="separator">` 检查点分隔线，悬停/聚焦/触控显示「分叉」与「恢复」（跨越压缩边界时禁用并提示）；确认弹窗支持「恢复文件并回退对话」与「仅回退对话」，前者严格先调用 `changes/undoAfterTurn` 再调用 `session/rewind`（防止 `session.rewound` 自动裁剪快照），遇磁盘或跨轮连续性冲突时在 `ConflictDialog` 中提供覆盖备份重试或「仅回退对话（保留磁盘文件）」降级路径。
  - `ctx.panel` 标签类型 `"changes.review"`（图标 `GitCompareArrows`，含快速启动器）：PR 风格全文件连续差异审查流（默认一览当前轮次全部文件，多轮次支持切换单轮或“全部轮次”）、吸顶可折叠单文件头、文件目录联动定位（存在嵌套目录时默认展示单子目录压缩 `FileTree` 并支持平铺切换）、显隐开关、左右位置互换（持久化到 `view.changes.fileListSide`）与拖拽调宽（`140–440px`，双击复位并持久化到 `view.changes.fileListWidth`）、Unified/Split 切换、单文件/整轮撤销与恢复、行内批注提交到 `ctx.composer`。
  - `settings.workbench.section`（`id: "changes-review"`, `order: 10`）：默认差异视图与自动打开设置。
  - 命令 `changes.undoLastTurn`：撤销当前会话最近一轮可撤销改动。
