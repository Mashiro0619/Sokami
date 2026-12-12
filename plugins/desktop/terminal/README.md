# @sokami/desktop-terminal

内置多标签交互式终端（懒加载 `@xterm/xterm`）与 `host-tool-shell` 后台命令任务统一视图。

- 依赖服务：`host`、`shell`、`panel`、`sessions`、`native`、`settings`、`slots`、`i18n`。
- 消费协议：[`@sokami/host-terminals`](../../host/terminals/README.md) 的 `terminal/*` RPC 与通知，以及 [`@sokami/host-tool-shell`](../../host/tool-shell/README.md) 的 `shell/listJobs`、`shell/killJob`、`shell/readJobOutput`、`shell/dismissJob` 与 `shell/jobUpdated`、`shell/jobRemoved` 通知（均只 `import type` `./protocol`）。
- 注册内容：
  - `composer.notice`（`id: "background-jobs"`, `order: 20`）：运行中的后台持续任务常驻条，固定显示在输入框上方，展示实时耗时并支持一键打开输出或终止任务。
  - `workbench.bottom`：底部可拖拽高度终端抽屉（`Ctrl+\`` 开关），支持一键切换停靠到右侧面板。高度不够时，点击终端打开临时浮层，可通过“返回对话”回到输入区。恢复停靠或异步附着不会抢走正在编辑的输入框焦点。
  - `ctx.panel` 标签类型 `"terminal.dock"`（图标 `SquareTerminal`，快速启动器 `order: 30`）：停靠在右侧工作台面板中的同一套终端实例，切换停靠位经 `terminal/attach` 恢复当前屏幕及有界历史。
  - `settings.workbench.section`（`id: "terminal-prefs"`, `order: 20`）：默认终端 Shell 与默认停靠位置设置。

终端标题保留 Shell 名与编号，选择 Shell 时使用当前界面语言。关闭按钮固定占位，鼠标移入时标签文字不移动。

只为可见窗口的当前标签挂载 xterm。附着期间缓存最多 256 帧、256 Ki 个 UTF-16 码元，丢弃快照已包含的帧，按序重放其余帧。断档、缓存超限或附着出错时停止输入和追加，显示可恢复的操作提示，允许重新连接或关闭。写入失败时提醒用户核对部分输入，原始错误经“详情”展开和复制。终端列表加载失败时保留已显示的标签，提供重新加载入口，禁止自动新建终端。退出后的标签只读，关闭后依据 Host 的 `terminal/removed` 通知同步移除。

粘贴按 65,536 个 UTF-16 码元分片，保留代理对边界。每个终端独立顺序发送，失败时阻断排队的后续输入，避免回车执行半条命令。窗口和 Host 统一限制为 20–400 列、5–120 行。

任意窗口发起停止后，所有窗口同步显示正在停止，关闭输入并保留输出。等待期间重新打开抽屉也保持只读。进程退出未确认时可以重试停止，确认进程退出后才展示退出状态。

后台任务默认跟随最新尾部。上滚或查看保留内容时固定当前快照，可刷新或恢复跟随。界面分别显示可见、保留、累计的 UTF-8 字节数，并提示早期输出是否已截断。显式终止、信号退出和未知退出码分别显示。确认框关闭后立即停用操作，离场期间保留原目标的标题和正文。
