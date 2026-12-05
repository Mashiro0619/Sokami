# @sokami/desktop-panel

桌面 GUI 插件 `panel` 提供工作台右侧多标签容器 `ctx.panel`、会话顶栏右上「打开」外部编辑器按钮、会话「总览」悬浮卡片以及设置中的「工作台」页（声明 `settings.workbench.section` 子插槽）。

- 包 `@sokami/desktop-panel`，目录 `plugins/desktop/panel`，导出的 `name` 是 `"panel"`。
- 依赖的服务：`shell`、`sessions`、`projects`、`native`、`settings`、`slots`、`commands`、`i18n`、`host`。
- 提供的服务：`ctx.panel`，用于注册标签页种类（向标签组件注入带 selector 缓存的 `useSource`）、关闭前守卫、打开/关闭/激活标签页并读取当前工程作用域与标签状态。当 `subagents` 插件加载时，总览卡片直接复用 `ctx.subagents.listSource` 避免重复请求 `subagents/list`。
- 插槽：
  - 注册到 `workbench.aside`：按工程分组的标签栏与内容容器（有标签时紧接末标签提供「+」新建标签页按钮，点击直接打开「新标签页」工作台入口视图并在选定功能后原地替换，支持中键关闭标签；关闭当前工程的最后一个标签页时直接收起右侧工作台而非停留在空主页；窄窗/空间不足时提供「返回对话」）。
  - 注册到 `workbench.main.actions`（`order: 10`）：「打开」外部编辑器拆分按钮（一键使用首选 IDE 打开当前工程，下拉切换其他已装 IDE、资源管理器或刷新；分屏下归属主会话顶栏 `group: "session"`）。
  - 注册到 `workbench.main.actions`（`order: 30`）：「总览卡片」悬浮面板触发按钮（分屏下归属主会话顶栏 `group: "session"`），始终以根主会话为锚点，汇总快捷工作台入口（点击「改动审查」时按需定位根会话或子智能体的最新改动轮次）、子代理实时状态（仅运行中/待审批时点亮顶栏活动指示点，点击区段标题或条目可直接在右侧工作台「子智能体」标签页查看），并展示主分支 Git 信息、诊断统计与技能/MCP 快捷入口。
  - 注册到 `settings.page`（`key: "workbench"`，`order: 22`）：设置「工作台」页，包含「外部编辑器」分组，并在其下方声明 `settings.workbench.section`（`list`）供改动审查、终端、Git、诊断插件贡献设置项。
- 设置键：
  - `view.panel.layout`：按工程分组持久化的标签列表与当前激活项（单标签参数序列化后不超过 2 KiB，项目移除时自动清理）。
  - `view.panel.preferredIde`：默认外部编辑器 ID（空串表示自动选择首个已检测编辑器，`"custom"` 表示使用自定义命令模板）。
  - `view.panel.customIdeCommand`：自定义编辑器命令模板（支持 `{dir}`、`{file}`、`{line}`、`{col}`，安全分词执行不经过 shell）。
