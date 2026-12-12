# 桌面 GUI 插件

`plugins/desktop/` 下是桌面 GUI 插件：桌面应用的界面，运行在渲染进程的 Cordis 上下文里，用 React 写。它们只经 [GUI 连接](../../docs/subsystems/protocol.md)上的 RPC 使用 [Host 插件](../host/README.md)，业务数据以 Host 为准。

- 对全部插件成立的规则在 [plugins/AGENTS.md](../AGENTS.md)，这一组的规则在[桌面插件规则](AGENTS.md)，模型与理由在[桌面 GUI](../../docs/subsystems/desktop-gui.md)，生命周期与服务的机制在[插件体系](../../docs/subsystems/plugins.md)。本页只有这一组的清单、依赖关系、与 Host 插件的对应和这一组特有的约定。
- 包名是 `@sokami/desktop-<name>`，`<name>` 与目录名相同，也是插件导出的 `name` 和它在[组合](../../profiles/desktop/README.md)里的 `id`。包只有 `"."` 一个导出。
- 一个目录只有 `README.md`、没有 `package.json` 时，它是尚未实现的规格（[文档规范](../../docs/AGENTS.md#还没有代码的单元)）。
- 一块界面的规格（有什么、各状态显示什么、文案初稿）在拥有它的插件的 README 里；颜色、字号、基础组件在[桌面视觉系统](../../packages/ui-desktop/README.md)；各平台一致的设计规则在[设计](../../docs/design/README.md)。

## 插件清单

| 插件 | 提供 | 依赖的服务 | 职责 |
|---|---|---|---|
| [`native`](native/README.md) | `ctx.native` | — | preload 接口的封装：窗口控制、标题栏按钮区的颜色、系统主题、选择文件夹/文件、拖拽文件真实路径、打开链接、在文件管理器中显示、数据与日志目录位置及数据目录迁移 |
| [`connection`](connection/README.md) | `ctx.host` | — | 与 Host 的连接：握手、类型化请求、订阅通知、连接状态、请主进程重新启动 Host |
| [`logger`](logger/README.md) | —（`ctx.logger` 的输出端） | `host` | 控制台输出；把警告和错误转给 Host 落盘 |
| [`i18n`](i18n/README.md) | `ctx.i18n` | — | 词典注册与取词；时间、时长、数量的格式化 |
| [`slots`](slots/README.md) | `ctx.slots` | `i18n` | 插槽注册表与 React 渲染器；渲染 `root` |
| [`commands`](commands/README.md) | `ctx.commands` | `i18n` | 命令注册表与快捷键的分发；按钮、菜单、快捷键调用同一个命令 |
| [`shell`](shell/README.md) | `ctx.shell` | `slots`、`i18n`、`commands`、`host`、`native`；保存侧栏状态的子插件另依赖 `settings` | 窗口框架：标题栏、侧栏容器、主区容器、顶层视图切换、窄窗规则；断开提示条、Toaster、关于页（含数据目录迁移） |
| [`settings`](settings/README.md) | `ctx.settings` | `host`、`slots`、`commands`、`i18n` | 设置的客户端镜像；设置弹窗的框架与目录。它自己不注册任何设置页 |
| [`theme`](theme/README.md) | — | `settings`、`native`、`host`、`slots`、`i18n` | 主题切换（跟随系统、深色、浅色）；同步标题栏按钮区的颜色；外观页 |
| [`projects`](projects/README.md) | `ctx.projects` | `host`、`slots`、`i18n`、`commands`、`native`、`settings` | 项目的客户端模型；侧栏的项目分组、添加项目、项目菜单 |
| [`sessions`](sessions/README.md) | `ctx.sessions` | `host`、`slots`、`i18n`、`commands`、`settings`、`projects`、`shell` | 会话的客户端模型（列表、订阅、当前会话）；侧栏的会话列表、新会话入口 |
| [`panel`](panel/README.md) | `ctx.panel` | `host`、`shell`、`projects`、`sessions`、`native`、`settings`、`slots`、`commands`、`i18n` | 右侧工作台按项目分组多标签容器、顶栏外部 IDE「打开」按钮、设置「工作台」页框架 |
| [`artifacts`](artifacts/README.md) | `ctx.artifacts` | `panel`、`commands`、`composer`、`native`、`i18n` | 严格无同源沙箱 HTML/SVG Artifacts 工作台预览（预览/分栏/源码、离线默认、可选 HTTPS 外联与保存） |
| [`browser`](browser/README.md) | `ctx.browser` | `host`、`panel`、`shell`、`commands`、`settings`、`native`、`i18n`（可选 `composer`） | 工作台独立分区 `WebContentsView` 内置浏览器、浮层遮挡快照守卫与诊断“发给 AI 修复” |
| [`computer-use`](computer-use/README.md) | — | `host`、`settings`、`slots`、`i18n` | 输入区会话级纯内存桌面操控开关与设置「桌面操控」诊断安装页 |
| [`conversation`](conversation/README.md) | — | `sessions`、`projects`、`host`、`slots`、`commands`、`i18n`、`native`、`shell`、`settings` | 主区：新会话视图、对话记录、用户附件与图片灯箱、只读工具分组、压缩分割线、轮次页脚插槽、轮次状态、错误提示、滚动跟随、对话设置页 |
| [`tools`](tools/README.md) | — | `host`、`slots`、`i18n`、`commands`、`sessions` | 对话内工具调用条目卡片渲染（单行摘要、彩色 Diff、内联诊断错误、流式输出、后台任务终止与完整输出按需加载） |
| [`permissions`](permissions/README.md) | — | `host`、`models`、`projects`、`sessions`、`settings`、`slots`、`i18n` | 5 档模式选择器、高风险确认弹窗、底部审批与澄清问答条、Plan 审阅卡、权限与 Guardian 设置页 |
| [`context`](context/README.md) | — | `host`、`models`、`projects`、`sessions`、`settings`、`native`、`slots`、`i18n` | 微缩环形上下文进度指示与 Popover、上下文检查器弹窗、三层提示词设置页、自动标题/压缩/辅助模型设置 |
| [`composer`](composer/README.md) | `ctx.composer` | `host`、`sessions`、`models`、`shell`、`native`、`settings`、`slots`、`commands`、`i18n` | 输入区：输入、结构化引用芯片、附件与大段粘贴折叠、`@` 模糊引用补全、运行期 Steer/Queue 队列条、发送与停止、草稿 |
| [`models`](models/README.md) | `ctx.models` | `host`、`slots`、`i18n`、`commands`、`settings`、`sessions` | 模型配置的客户端模型；设置的模型页（含配置导入导出、代理与重试）；输入区的模型选择器、协议切换器、思考强度、没有模型时的引导 |
| [`changes`](changes/README.md) | — | `host`、`sessions`、`panel`、`composer`、`settings`、`slots`、`commands`、`i18n` | 轮次改动摘要卡、PR 级 Diff 审查页、行内批注引用、中文冲突确认弹窗与可反悔 Undo/Redo |
| [`files`](files/README.md) | `ctx.files` | `host`、`panel`、`composer`、`projects`、`native`、`commands`、`i18n` | 项目文件树、CodeMirror 6 轻编辑、冲突保存与未保存守卫、选区引用与诊断标记渲染 |
| [`terminal`](terminal/README.md) | — | `host`、`shell`、`panel`、`native`、`settings`、`slots`、`i18n` | 懒加载 `xterm.js` 多标签交互终端（底部抽屉与右侧停靠切换）及后台任务统一视图 |
| [`git`](git/README.md) | — | `host`、`panel`、`files`、`sessions`、`i18n` | Git 工作流面板（按文件/按块暂存、AI 提交说明生成、提交、分支与 Worktree 管理） |
| [`diagnostics`](diagnostics/README.md) | — | `host`、`panel`、`files`、`projects`、`composer`、`settings`、`slots`、`i18n` | 「问题」面板、文件树/编辑器波浪线同步、一键发给 AI 修复与代码诊断设置分组 |
| [`skills`](skills/README.md) | — | `host`、`sessions`、`composer`、`native`、`settings`、`slots`、`i18n` | Composer `/` 斜杠 Skills 提供者与「技能」管理设置页 |
| [`mcp`](mcp/README.md) | — | `host`、`sessions`、`composer`、`native`、`settings`、`slots`、`i18n` | Composer `/` MCP Prompts 提供者与「MCP 服务」管理设置页 |
| [`hooks`](hooks/README.md) | — | `host`、`sessions`、`native`、`settings`、`slots`、`i18n` | 「生命周期钩子」设置页、项目信任授权、测试运行与审计日志 |
| [`subagents`](subagents/README.md) | — | `host`、`sessions`、`models`、`settings`、`slots`、`i18n` | 父子会话导航/审批冒泡条、子 Agent 一键停止与 Worktree 集成管理抽屉 |
| [`swarm`](swarm/README.md) | `ctx.swarm` | `host`、`panel`、`sessions`、`models`、`slots`、`commands`、`i18n` | 多 Agent Swarm 工作台面板（共享消息板、随时插话、花名册模型热切换、Worktree 审查合并、任务看板）与输入区状态胶囊 |
| [`memory`](memory/README.md) | — | `host`、`sessions`、`models`、`native`、`settings`、`slots`、`i18n` | 「透明记忆」设置页、全局/项目 Markdown 在线编辑、墓碑清理与提炼控制 |
| [`search`](search/README.md) | `ctx.search` | `host`、`sessions`、`projects`、`settings`、`shell`、`commands`、`slots`、`i18n` | `Ctrl+Shift+F` 全量检索弹窗与侧栏搜索入口 |
| [`palette`](palette/README.md) | — | `commands`、`sessions`、`projects`、`shell`、`slots`、`i18n` | `Ctrl+K` 全局命令面板与「快捷键」自定义录制/冲突检测设置页 |
| [`notifications`](notifications/README.md) | — | `host`、`sessions`、`native`、`settings`、`shell`、`slots`、`i18n` | 焦点/分屏免打扰 Windows 原生通知、点击直达、可选提示音与设置页 |
| [`plugin-manager`](plugin-manager/README.md) | — | `host`、`slots`、`i18n`、`commands`、`native` | 「插件」设置页（4 源安装、官方捆绑扩展、HMR 热重载、`allowBuilds` 审批、脚手架与安全模式恢复） |
| [`remote`](remote/README.md) | — | `host`、`settings`、`slots`、`i18n` | 「远程访问」设置页（服务开关、地址/端口、TLS 与 Origin 策略、一次性配对码与已配对设备即时撤销） |

- “依赖的服务”一列就是各插件 `inject` 的内容，写的是服务的键：`host` 由 `connection` 提供，其余的键与提供它的插件同名。
- `ctx.logger` 不在其中：它是 Cordis 自带的，每个插件直接用，桌面 `logger` 只是它的输出端。
- 往别的插件的插槽注册不构成依赖：`conversation` 往 `workbench.main` 注册并不依赖 `shell` 的服务。上表里依赖 `shell` 的插件用的是 [`ctx.shell`](shell/README.md#服务)：当前的顶层视图、切换视图、侧栏是否显示着。

## 依赖关系

启动顺序只由 `inject` 决定：一个插件在它依赖的服务全部就绪之后才启动。按依赖分层：

```text
入口固定挂载   native                       connection
第 1 层        i18n                         logger(host)
第 2 层        slots(i18n)                  commands(i18n; 可选 settings)
第 3 层        shell(slots, i18n, commands, host, native; 可选 settings)
               settings(host, slots, commands, i18n)
               plugin-manager(host, slots, i18n, commands, native)
第 4 层        theme(settings, native, host, slots, i18n)
               projects(host, slots, i18n, commands, native, settings)
               remote(host, settings, slots, i18n)
               computer-use(host, settings, slots, i18n)
第 5 层        sessions(host, slots, i18n, commands, settings, projects, shell; 可选 native)
第 6 层        models(host, slots, i18n, commands, settings, sessions)
               panel(host, shell, projects, sessions, native, settings, slots, commands, i18n)
               conversation(sessions, projects, host, slots, commands, i18n, native, shell, settings)
               tools(host, slots, i18n, commands, sessions)
               hooks(host, sessions, native, settings, slots, i18n)
               search(host, sessions, projects, settings, shell, commands, slots, i18n)
               palette(commands, sessions, projects, shell, slots, i18n)
               notifications(host, sessions, native, settings, shell, slots, i18n)
第 7 层        composer(host, sessions, models, shell, native, settings, slots, commands, i18n)
               permissions(host, models, projects, sessions, settings, slots, i18n)
               context(host, models, projects, sessions, settings, native, slots, i18n)
               subagents(host, sessions, models, settings, slots, i18n)
               swarm(host, panel, sessions, models, slots, commands, i18n)
               memory(host, sessions, models, native, settings, slots, i18n)
               terminal(host, shell, panel, native, settings, slots, i18n)
               browser(host, panel, shell, commands, settings, native, i18n; 可选 composer)
第 8 层        artifacts(panel, commands, composer, native, i18n)
               files(host, panel, composer, projects, native, commands, i18n)
               changes(host, sessions, panel, composer, settings, slots, commands, i18n)
               skills(host, sessions, composer, native, settings, slots, i18n)
               mcp(host, sessions, composer, native, settings, slots, i18n)
第 9 层        git(host, panel, files, sessions, i18n)
               diagnostics(host, panel, files, projects, composer, settings, slots, i18n)
```

- 同一层的插件之间没有先后。
- `connection` 的 `apply` 是异步的：握手成功之后 `ctx.host` 才出现，依赖 `host` 的插件在这之后才启动。`ctx.host` 出现之后不因断开而撤销，断开只反映在它的状态源上（[`connection`](connection/README.md)）。
- `shell` 与 `commands` 通过子插件按需依赖 `settings`（持久化侧栏折叠态与自定义键位），与 `settings` 本身互不阻塞（[`shell` 的状态](shell/README.md#状态)）。
- 注册者可以先于声明者启动：往还没有声明者的插槽注册是允许的，条目等到声明者出现后才渲染（[插槽](../../docs/subsystems/desktop-gui.md#插槽)）。所以“往谁的插槽注册”不出现在上面的分层里。
- 任何一个插件启动失败或停在等待依赖，桌面的装配就以失败告终，渲染入口显示启动失败视图（[装配的结果](../../docs/subsystems/plugins.md#装配的结果)，过程见 [`apps/desktop`](../../apps/desktop/README.md#渲染入口)）。

## 入口固定挂载的两个

`native` 与 `connection` 是渲染进程与外界的两个接口，由 [`apps/desktop`](../../apps/desktop/README.md#渲染入口) 的渲染入口固定挂载，不在组合的清单里，不能经用户补丁停用。其余 35 个在[桌面应用的默认组合](../../profiles/desktop/README.md)里。

| 插件 | 入口交给它的 | 它转成什么 |
|---|---|---|
| `native` | 链接对象 `NativeLink`：preload 桥的 `native` 一组函数，加应用版本 | `ctx.native`：系统能力的方法、“窗口是否最大化”与“系统主题”两个源、`appVersion` |
| `connection` | 链接对象 `ConnectionLink`：preload 桥的 `host` 一组函数，加应用版本 | `ctx.host`：请求、通知、连接状态、`restart()` |

- 这两个插件不导出 `Config`，`apply` 的第二个参数就是入口给的链接对象。
- 渲染入口是唯一接触 `window.sokami` 的地方。别的桌面插件不读它：系统能力经 `ctx.native`，Host 经 `ctx.host`。
- 它们对应 Host 一侧由入口固定挂载的 `platform` 与 `rpc`（[Host 插件的依赖关系](../host/README.md#依赖关系)）。

## 与 Host 插件的对应

桌面插件运行时只经 `ctx.host` 使用 Host，类型只 `import type` Host 插件的 `./protocol`。哪个桌面插件用哪个 Host 插件的协议：

| 桌面插件 | Host 插件 | 用到的方法与通知 |
|---|---|---|
| `connection` | [`rpc`](../host/rpc/README.md) | `initialize`。其余方法与通知它只传递，不认识内容 |
| `logger` | [`logger`](../host/logger/README.md) | `log/write` |
| `settings` | [`settings`](../host/settings/README.md) | `settings/get`、`settings/set`，通知 `settings/changed` |
| `projects` | [`projects`](../host/projects/README.md) | `project/*` 的全部方法与通知 |
| `sessions` | [`sessions`](../host/sessions/README.md) | `session/list`、`session/rename`、`session/delete`、`session/updateMeta`、`session/exportMarkdown`、`session/subscribe`、`session/unsubscribe`，以及 `session/*`、`turn/*`、`item/*` 的全部通知 |
| `conversation` | `sessions`、`resources` | `turn/retry`、`turn/edit`、`turn/interrupt`、`session/fork`、`resource/readImageDataUrl`。会话内容从桌面的 `ctx.sessions` 读 |
| `tools` | `sessions`、`tool-shell`、`resources` | `shell/killJob`、`resource/readText` |
| `permissions` | [`permissions`](../host/permissions/README.md)、`models` | `permission/*`、`approval/*`、`clarification/*`、`plan/*` 的全部方法与通知 |
| `context` | `sessions`、[`prompts`](../host/prompts/README.md)、`models` | `session/inspectContext`、`session/compact`、`session/refreshPrompt`、`prompt/*`、`session/contextUsage`、`session/compactionUpdated` |
| `composer` | `sessions`、`resources`、[`references`](../host/references/README.md) | `session/create`、`session/compact`、`session/refreshPrompt`、`turn/start`、`turn/interrupt`、`turn/enqueue`、`turn/queue*`、`draft/get`、`draft/set`、`resource/stageFile`、`resource/stageUpload`、`resource/readImageDataUrl`、`reference/*` |
| `models` | [`models`](../host/models/README.md)、`sessions` | `modelProvider/*`、`model/*` 的全部方法与通知；`session/setModel` |
| `changes` | [`changes`](../host/changes/README.md)、`sessions` | `changes/*` 的全部方法与通知 |
| `files` | [`workspace`](../host/workspace/README.md) | `workspace/*` 的全部方法与通知 |
| `terminal` | [`terminals`](../host/terminals/README.md)、`tool-shell` | `terminal/*`、`shell/listJobs`、`shell/killJob`、`shell/jobUpdated` |
| `git` | [`git`](../host/git/README.md)、`workspace`、`changes` | `git/*`、`workspace/changed`、`changes/updated` |
| `diagnostics` | [`diagnostics`](../host/diagnostics/README.md) | `diagnostics/*` |
| `skills` | [`skills`](../host/skills/README.md) | `skills/*` 的全部方法与通知 |
| `mcp` | [`mcp`](../host/mcp/README.md)、[`tool-web`](../host/tool-web/README.md) | `mcp/*` 的全部方法与通知，`tool-web.*` 设置镜像 |
| `hooks` | [`hooks`](../host/hooks/README.md) | `hooks/*` 的全部方法与通知 |
| `subagents` | [`subagents`](../host/subagents/README.md)、`git`、`sessions` | `subagents/*`、`git/inspectWorktree`、`git/integrateWorktree`、`git/cleanupManagedWorktree`、`session/updateMeta` |
| `swarm` | [`swarm`](../host/swarm/README.md)、`git` | `swarm/*` 的全部方法与通知、`git/inspectWorktree`、`git/integrateWorktree` |
| `artifacts` | — | 不发业务请求；提供严格无同源沙箱 HTML/SVG Artifacts 预览卡片与工作台大屏标签页 |
| `browser` | [`browser`](../host/browser/README.md) | `browser/*` 的全部方法与通知 |
| `computer-use` | [`computer-use`](../host/computer-use/README.md) | `computerUse/*` 的全部方法与 `computer-use.binaryPath` 设置镜像 |
| `memory` | [`memory`](../host/memory/README.md)、`models` | `memory/*` 的全部方法与通知 |
| `search` | [`search`](../host/search/README.md) | `search/*` 的全部方法与设置镜像 |
| `notifications` | `permissions`、`sessions` | 订阅 `approval/requested`、`clarification/requested`、`plan/proposed`、`session/updated`、`turn/completed` 通知 |
| `plugin-manager` | [`plugin-manager`](../host/plugin-manager/README.md) | `plugin/*` 的全部方法与通知 |
| `remote` | [`remote`](../host/remote/README.md) | `remote/*` 的全部方法与通知、`remote.*` 设置镜像 |
| `theme`、`shell`、`panel`、`palette` | — | 不发业务请求。自己的 `view.` 设置键经桌面的 `ctx.settings` 读写 |
| `native`、`i18n`、`slots`、`commands` | — | 不接触 Host（`commands` 的自定义键位经桌面的 `ctx.settings` 读写） |

- Host 的 `platform`、`storage`、`credentials`、`model-pi-ai`、`tools`、`sandbox`、`tool-files`、`tool-todo` 没有直接对应的桌面插件。
- 两组里有 21 对同名的插件：`logger`、`settings`、`projects`、`sessions`、`models`、`tools`、`browser`、`computer-use`、`permissions`、`changes`、`git`、`diagnostics`、`skills`、`mcp`、`hooks`、`subagents`、`swarm`、`memory`、`search`、`plugin-manager`、`remote`。文档里提到时带上“Host”或“桌面”。
- 同一个功能的 Host 插件与桌面插件之间没有共享的运行时代码；两边都要用的放 `packages/`。
- 一个 Host 插件在不在运行，桌面插件从 [`ctx.host.plugins`](connection/README.md#plugins) 判断。
- 每个方法的参数、结果和错误码在 Host 插件的 README 里；桌面插件的 README 只写它调用哪些、失败时界面显示什么。

## 每个插件拥有什么

| 插件 | 声明的插槽 | 命令的域 | 设置键 |
|---|---|---|---|
| `slots` | `root` | — | — |
| `commands` | — | — | `view.commands.keybindings` |
| `shell` | `shell.view`、`shell.overlay`、`shell.titlebar.start`、`shell.titlebar.end`、`workbench.sidebar.top`、`workbench.sidebar.section`、`workbench.sidebar.bottom`、`workbench.main`、`workbench.main.actions`、`workbench.aside`、`workbench.bottom` | `shell.*` | `view.shell.sidebarWidth`、`view.shell.sidebarCollapsed`、`view.shell.asideOpen`、`view.shell.asideWidth`、`view.shell.bottomOpen`、`view.shell.bottomHeight`、`view.shell.terminalDock` |
| `settings` | `settings.page` | `settings.*` | — |
| `theme` | — | — | `view.theme.mode`、`view.theme.fontZh`、`view.theme.fontOther`、`view.theme.fontMono` |
| `projects` | `projects.group.sessions` | `projects.*` | `view.projects.collapsed` |
| `sessions` | — | `sessions.*` | `view.sessions.lastOpened` |
| `panel` | `settings.workbench.section` | `panel.*` | `view.panel.layout`、`view.panel.externalIde`、`view.panel.customIdeCommand` |
| `conversation` | `conversation.item`、`conversation.turn.footer`、`conversation.composer`、`settings.chat.section` | `conversation.*` | `view.conversation.thinkingDisplay`、`view.conversation.showTraceIcons`、`view.conversation.performanceUsage`、`view.conversation.editMessageMode` |
| `tools` | — | — | — |
| `permissions` | — | — | —（权限设置键归 Host `permissions`） |
| `context` | — | — | —（提示词与压缩设置键归 Host `prompts` / `sessions`） |
| `composer` | `composer.header`、`composer.controls`、`composer.notice` | `composer.*` | `view.composer.sendKey`、`view.composer.midTurnSendMode`、`view.composer.largePasteChars`、`view.composer.largePasteLines` |
| `models` | — | `models.*` | —（`models.defaultModel`、`models.defaultProtocol`、`models.defaultReasoning`、`models.proxy*`、`models.retry*` 归 Host `models`） |
| `changes` | — | `changes.*` | `view.changes.diffMode`、`view.changes.autoOpenReview` |
| `files` | — | `files.*` | — |
| `terminal` | — | — | —（`terminals.defaultShell` 归 Host `terminals`） |
| `git` | — | — | — |
| `diagnostics` | — | — | —（`diagnostics.*` 归 Host `diagnostics`） |
| `skills` | — | — | —（`skills.*` 归 Host `skills`） |
| `mcp` | — | — | —（`mcp.*` 与 `tool-web.*` 归 Host `mcp` / `tool-web`） |
| `hooks` | — | — | —（`hooks.*` 归 Host `hooks`） |
| `subagents` | — | — | — |
| `swarm` | — | `swarm.*` | —（`swarm.*` 归 Host `swarm`） |
| `artifacts` | — | `artifacts.*` | — |
| `browser` | — | `browser.*` | `view.browser.autoReveal`（`browser.*` 归 Host `browser`） |
| `computer-use` | — | — | —（`computer-use.binaryPath` 归 Host `computer-use`） |
| `memory` | — | — | —（`memory.*` 归 Host `memory`） |
| `search` | — | `search.*` | —（`search.modelToolEnabled` 归 Host `search`） |
| `palette` | — | `palette.*` | — |
| `notifications` | — | — | `view.notifications.onApprovalNeeded`、`view.notifications.onTurnCompleted`、`view.notifications.onTurnFailed`、`view.notifications.soundEnabled` |
| `plugin-manager` | — | — | — |
| `remote` | — | — | —（`remote.*` 归 Host `remote`） |
| `native`、`connection`、`logger`、`i18n` | — | — | — |

这张表只用来找到所有者，每一项的定义在所属插件的 README 里。谁往哪个插槽注册见[插槽表](../../docs/subsystems/desktop-gui.md#v01-的插槽)，全部命令与默认键位见 [`commands` 的总表](commands/README.md)。每个有界面文字的插件另有自己的词典，键的第一段是插件名。

## 这一组特有的约定

写组件、插槽、store 时必须遵守的规则在[桌面插件规则](AGENTS.md)，目录里各文件放什么在[代码规范](../../docs/conventions.md#文件组织)，这里不重复。下面只说明这一组的东西登记在哪、叫什么。

类型上的登记都用声明合并，每种放在插件自己的一个文件里：

| 登记什么 | 接口 | 放在哪 | 规则在 |
|---|---|---|---|
| 声明的插槽：基数、给注册者的 props、`meta` | `@sokami/desktop-slots` 的 `SlotMap` | `src/slots.ts` | [`slots`](slots/README.md#类型) |
| 命令的参数类型 | `@sokami/desktop-commands` 的 `CommandMap` | `src/commands.ts` | [`commands`](commands/README.md#commandmap) |
| 词典的键 | `@sokami/desktop-i18n` 的 `Messages` | 与词典 `src/locales/zh-CN.ts` 一起 | [`i18n`](i18n/README.md) |
| `view.` 设置键的值类型 | `@sokami/contracts` 的 `SettingValues` | `src/settings.ts` | 桌面 [`settings`](settings/README.md#声明-view-键) |
| 提供的服务 | `@deepseek-ai/cordis` 的 `Context` | `src/index.ts` | [插件体系](../../docs/subsystems/plugins.md#服务) |

名字的形式：

| 东西 | 形式 | 例 |
|---|---|---|
| 插槽 | `<拥有区域的域>.<位置>[.<子位置>]`，域不一定等于插件名 | `workbench.sidebar.section` 由 `shell` 声明 |
| 命令 | `<插件>.<动作>` | `sessions.new` |
| 词典键 | `<插件>.<区域>.<含义>` | `sessions.sidebar.newSession` |
| 设置键 | `view.<插件>.<名字>` | `view.shell.sidebarWidth` |

- 第一方桌面插件随应用静态打包，全部源码是同一个 TypeScript 程序；外部桌面插件由 Host `plugin-manager` 经 Rolldown 编译为严格 CSP 同源 ESM 工厂（`sokami://app/plugins/<id>/rev-<N>/...`），通过渲染入口的 `shared-modules` 共享 React/Cordis/`@sokami/ui-desktop/*` 并支持双端 HMR。
- 桌面插件之间需要对方的类型时，从对方的包根 `import type`；桌面插件没有 `./protocol`。
- 数据层的纯逻辑用 `node --test` 测试，界面靠人工操作（[测试](../../docs/testing.md#界面的人工检查)）。每个插件的 README 列出它自己要测的逻辑和人工检查的清单。

## 新增桌面插件

步骤见[添加桌面插件](../../docs/cookbook/adding-a-desktop-plugin.md)。新行为该放进哪个插件见[新行为放在哪](../../docs/architecture.md#新行为放在哪)：能用已有的插槽、命令表达的，往已有的扩展点注册，不新建插件。Android 的原生界面不在这一组，在 `plugins/android/`。
