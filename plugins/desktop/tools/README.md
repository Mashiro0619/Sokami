# @sokami/desktop-tools

桌面工具调用渲染插件：往 `conversation` 声明的 `conversation.item` 插槽注册 `key: "toolCall"` 组件。

- 依赖的服务：`host`、`slots`、`i18n`、`commands`、`sessions`。
- 消费的 Host 协议（仅 `import type` `./protocol`）：`shell/killJob`、`resource/readText`、`ToolCallItem`、`SessionSummary`。
- 交互特性：
  - 普通工具调用：默认紧凑单行语义摘要（动作摘要 + 状态/耗时；经 `conversation.item` 的 `showTraceIcons` 属性跟随 `view.conversation.showTraceIcons` 控制是否在已完成步骤前展示按动作区分的语义 Lucide 图标，默认关闭，运行中转圈与异常/拒绝状态始终显示）；运行中支持实时展示 `tool.phase` 前置阶段（`自动审查中…`、`等待确认`），经 Guardian 自动审查的工具记录在行尾展示克制微徽章（`已通过审查`、`自动审查拒绝` / `审查熔断拒绝`、`转人工确认`，悬停查看风险、理由、模型名与单次审查 Token 消耗）并在展开区展示完整审查卡片（含所用模型与 Token 消耗徽章，悬停展示输入/缓存/输出明细）；`shell` 工具行悬停摘要显示完整命令，点击展开顶部固定展示完整可折行命令块与「复制命令」按钮，下方展示实时流式输出与一键「终止后台任务」；`edit` 展开显示彩色 unified diff；超长落盘输出按需「加载完整输出」。
  - 子代理协作工具（`spawn_agent`、`send_agent_message`、`wait_agents`、`stop_agent`、`list_agents`）：不被折进通用的「已执行 N 项操作」折叠行，参照 Codex Desktop 展平渲染为紧凑时间线（`SubagentOrb` 几何徽标 + `<角色> 开始工作` / `已向 <角色> 发送消息` / `<角色> 已完成` / `正在等待 <角色>…` / `已因立即发送暂停等待`），每条均可展开查看派发任务、发送内容或回复摘要，悬停或键盘聚焦时提供一键「分屏查看」进入双栏分屏（父会话在左、子代理在右）。
