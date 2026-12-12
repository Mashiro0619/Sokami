# @sokami/desktop-terminal

内置多标签交互式终端（懒加载 `@xterm/xterm`）与 `host-tool-shell` 后台命令任务统一视图。

- 依赖服务：`host`、`shell`、`panel`、`sessions`、`native`、`settings`、`slots`、`i18n`。
- 消费协议：[`@sokami/host-terminals`](../../host/terminals/README.md) 的 `terminal/*` RPC 与通知，以及 [`@sokami/host-tool-shell`](../../host/tool-shell/README.md) 的 `shell/listJobs`、`shell/killJob` 与 `shell/jobUpdated` 通知（均只 `import type` `./protocol`）。
- 注册内容：
  - `composer.notice`（`id: "background-jobs"`, `order: 20`）：运行中的后台持续任务常驻条，固定显示在输入框上方，展示实时耗时并支持一键打开输出或终止任务。
  - `workbench.bottom`：底部可拖拽高度终端抽屉（`Ctrl+\`` 开关），支持一键切换停靠到右侧面板。高度不够时，点击终端打开临时浮层，可通过“返回对话”回到输入区。恢复停靠或异步附着不会抢走正在编辑的输入框焦点。
  - `ctx.panel` 标签类型 `"terminal.dock"`（图标 `SquareTerminal`，快速启动器 `order: 30`）：停靠在右侧工作台面板中的同一套终端实例，切换停靠位经 `terminal/attach` 零丢失重连。
  - `settings.workbench.section`（`id: "terminal-prefs"`, `order: 20`）：默认终端 Shell 与默认停靠位置设置。
