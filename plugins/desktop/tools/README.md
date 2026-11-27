# @sokami/desktop-tools

桌面工具调用渲染插件：往 `conversation` 声明的 `conversation.item` 插槽注册 `key: "toolCall"` 组件。

- 依赖的服务：`host`、`slots`、`i18n`。
- 消费的 Host 协议（仅 `import type` `./protocol`）：`shell/killJob`、`resource/readText`、`ToolCallItem`。
- 交互特性：默认紧凑单行语义摘要（动作摘要 + 状态/耗时；经 `conversation.item` 的 `showTraceIcons` 属性跟随 `view.conversation.showTraceIcons` 控制是否在已完成步骤前展示按动作区分的语义 Lucide 图标，默认关闭，运行中转圈与异常/拒绝状态始终显示）；点击展开显示 `edit` 彩色 unified diff、`shell` 实时流式输出与一键「终止后台任务」、超长落盘输出按需「加载完整输出」。
