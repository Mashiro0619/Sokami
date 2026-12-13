# @sokami/desktop-tools

桌面工具调用渲染插件：往 `conversation` 声明的 `conversation.item` 插槽注册 `key: "toolCall"` 组件，并往 `composer.notice`（`order: 30`）注册实时任务清单停靠条 `TodoDock`。

- 依赖的服务：`host`、`slots`、`i18n`、`commands`、`sessions`（另经可选子插件 `tools-files`、`tools-projects` 挂接 `files`、`projects` 用于工作区路径解析与轻编辑器行列跳转）。
- 消费的 Host 协议（仅 `import type` `./protocol`）：`shell/killJob`、`shell/readJobOutput`、`resource/readToolOutput`、`ToolCallItem`、`SessionSummary`、`SessionTodoState`。
- 交互特性：
  - 普通工具调用：默认紧凑单行语义摘要（动作摘要 + 状态/耗时；经 `conversation.item` 的 `showTraceIcons` 属性跟随 `view.conversation.showTraceIcons` 控制是否在已完成步骤前展示按动作区分的语义 Lucide 图标，默认关闭，运行中转圈与异常/拒绝状态始终显示）；运行中支持实时展示 `tool.phase` 前置阶段（`自动审查中…`、`等待确认`），经 Guardian 自动审查的工具记录在行尾展示克制微徽章（`已通过审查`、`自动审查拒绝` / `审查熔断拒绝`、`转人工确认`，悬停查看风险、理由、模型名与单次审查 Token 消耗）并在展开区展示完整审查卡片（含所用模型与 Token 消耗徽章，悬停展示输入/缓存/输出明细）；`shell` 工具行悬停摘要显示完整命令，点击展开顶部固定展示完整可折行命令块与「复制命令」按钮，下方展示实时流式输出与一键「终止后台任务」，后台任务可按需读取保留的快照，卡片和抽屉均标明显示、保留及累计字节数，等待超时、信号终止和退出码未知单独显示；`edit` 展开显示彩色 unified diff；超过 `1000` 字符或 `18` 行的输出/Diff 提供 `PanelRightOpen` 按钮，在带 `modal` 标记的右侧官方 `Sheet` 侧滑抽屉（`ToolSheet`）中以带行号 `CodeBlock` 检视；内联诊断错误路径支持一键跳转轻编辑器对应行列；读取已保存输出后重新解析，卡片和抽屉都标明预览截断。
  - 分叉时不可用的工具输出在卡片和抽屉中均可“重新检查输出”。按当前会话和 `outputResourceId` 查询，旧投影或无索引的记录交由 Host 从原条目资源中核对唯一正文。读取失败保留原摘要和重试入口，成功后展示最多 512 KiB。分叉时的提示保留原始含义。
  - **多运行时堆栈与测试结果视图**：自动解析 `shell` 输出中的 7 类运行时堆栈（JS/V8/ESM `file:///`、Python、Go、Rust、JVM、PowerShell 中英文、.NET/C#，`StackTraceView` 自动折叠连续框架/内部帧、保留原始日志切换并校验工作区边界后直跳 `ctx.files.openFile`）与多框架测试结果（`node --test` spec/TAP、Vitest、Jest、Pytest、Go、Cargo、Gradle/JUnit，`TestResultsView` 在折叠态显示聚合徽章，支持「仅看失败」筛选、原始日志切换、套件跳转并在失败详情内嵌可跳转 `StackTraceView`）。
  - **任务清单双界面（`todo_write`）**：输入框上方 `TodoDock`（`composer.notice`，`order: 30`，`rounded-2xl`）紧贴展示当前 `SessionView.todos`（空闲态静态展示不转圈、保留不可截断 `+N` 并行后缀、支持按会话手动展开/折叠与完成后按 `callId` 关闭；待办与已完成同时非空时参照 AI Elements `Queue` 拆分为两个可折叠 `TraceCollapsible` 分组，总数 > 4 时自动折叠已完成组）；对话时间线内联 `TodoToolRow` 展示快照与相对上一快照的增量 Diff。
  - 子代理协作工具（`spawn_agent`、`send_agent_message`、`wait_agents`、`stop_agent`、`list_agents`）：不被折进通用的「已执行 N 项操作」折叠行，参照 Codex Desktop 展平渲染为紧凑时间线（`SubagentOrb` 几何徽标 + `<角色> 开始工作` / `已向 <角色> 发送消息` / `<角色> 已完成` / `正在等待 <角色>…` / `已因立即发送暂停等待`），每条均可展开查看派发任务、发送内容或回复摘要，悬停或键盘聚焦时提供一键「分屏查看」进入双栏分屏（父会话在左、子代理在右）。
