# @sokami/profile-desktop

桌面应用的默认组合：34 个 Host 插件和 35 个桌面 GUI 插件的清单。另有四个插件由入口固定挂载，不在清单里：Host 的 `platform`、`rpc`，桌面的 `native`、`connection`（[组合](../../docs/subsystems/plugins.md#组合)）。[`apps/host`](../../apps/host/README.md) 装配 `./host` 的清单，[`apps/desktop`](../../apps/desktop/README.md) 的渲染入口装配 `./desktop` 的清单。清单的写法、用户补丁 `profile.patch.json` 和 `"."` 导出的接口见[组合](../README.md)。

- 两份清单里的条目都不带 `config`：每个插件的默认值写在它自己的 `Config` 里，这个组合不覆盖任何一个。字段与默认值见各插件 README 的“配置”一节。
- 没有停用的条目。
- 条目的 `id` 与插件的目录同名。两份清单各自是一个命名空间，所以 `logger`、`settings`、`projects`、`sessions`、`models`、`tools`、`browser`、`computer-use`、`permissions`、`changes`、`git`、`diagnostics`、`skills`、`mcp`、`hooks`、`subagents`、`swarm`、`memory`、`search`、`plugin-manager`、`remote` 这 21 个插件在两边各出现一次；补丁里用 `host`、`desktop` 两段区分它们。
- 装配顺序只由各插件的 `inject` 决定，与下面两张表的顺序无关。

## Host 插件（`./host`）

| `id` | 包 | 提供 |
|---|---|---|
| `logger` | [`@sokami/host-logger`](../../plugins/host/logger/README.md) | 日志的落盘输出端；`log/write` |
| `storage` | [`@sokami/host-storage`](../../plugins/host/storage/README.md) | `ctx.storage` |
| `settings` | [`@sokami/host-settings`](../../plugins/host/settings/README.md) | `ctx.settings` |
| `credentials` | [`@sokami/host-credentials`](../../plugins/host/credentials/README.md) | `ctx.credentials` |
| `resources` | [`@sokami/host-resources`](../../plugins/host/resources/README.md) | `ctx.resources` |
| `projects` | [`@sokami/host-projects`](../../plugins/host/projects/README.md) | `ctx.projects` |
| `models` | [`@sokami/host-models`](../../plugins/host/models/README.md) | `ctx.models` |
| `model-pi-ai` | [`@sokami/host-model-pi-ai`](../../plugins/host/model-pi-ai/README.md) | 向 `ctx.models` 注册四种模型协议的适配器 |
| `tools` | [`@sokami/host-tools`](../../plugins/host/tools/README.md) | `ctx.tools` |
| `sandbox` | [`@sokami/host-sandbox`](../../plugins/host/sandbox/README.md) | `ctx.sandbox`；零 UAC OS 写隔离沙箱与每会话出口代理 |
| `tool-files` | [`@sokami/host-tool-files`](../../plugins/host/tool-files/README.md) | 向 `ctx.tools` 注册文件与检索工具 |
| `tool-shell` | [`@sokami/host-tool-shell`](../../plugins/host/tool-shell/README.md) | 向 `ctx.tools` 注册命令与后台任务工具 |
| `tool-web` | [`@sokami/host-tool-web`](../../plugins/host/tool-web/README.md) | 向 `ctx.tools` 注册可开关、防 SSRF 的 `web_fetch` 工具 |
| `tool-todo` | [`@sokami/host-tool-todo`](../../plugins/host/tool-todo/README.md) | 向 `ctx.tools` 注册纯事件溯源的 `todo_write` 任务清单元工具 |
| `browser` | [`@sokami/host-browser`](../../plugins/host/browser/README.md) | 隔离内置浏览器 RPC 与 7 个动态自动化工具 |
| `computer-use` | [`@sokami/host-computer-use`](../../plugins/host/computer-use/README.md) | `ctx.computerUse`；基于 `agent-desktop` 的原生无障碍桌面操控与 5 个会话授权工具 |
| `permissions` | [`@sokami/host-permissions`](../../plugins/host/permissions/README.md) | `ctx.permissions`；安全守卫、Guardian、`ask_user` / `propose_plan` |
| `prompts` | [`@sokami/host-prompts`](../../plugins/host/prompts/README.md) | `ctx.prompts`；三层提示词与 `AGENTS.md` 发现 |
| `sessions` | [`@sokami/host-sessions`](../../plugins/host/sessions/README.md) | `ctx.sessions` |
| `changes` | [`@sokami/host-changes`](../../plugins/host/changes/README.md) | `ctx.changes`；双轨改动追踪与可反悔 Undo/Redo |
| `workspace` | [`@sokami/host-workspace`](../../plugins/host/workspace/README.md) | `ctx.workspace`；文件树、乐观锁读写、局部监听与文件名搜索 |
| `terminals` | [`@sokami/host-terminals`](../../plugins/host/terminals/README.md) | `ctx.terminals`；多标签 PTY 与无头重连快照 |
| `git` | [`@sokami/host-git`](../../plugins/host/git/README.md) | `ctx.git`；状态、文件/块暂存、AI Commit、分支与 Worktree |
| `diagnostics` | [`@sokami/host-diagnostics`](../../plugins/host/diagnostics/README.md) | `ctx.diagnostics`；Tier 1 静态代码诊断与编辑后自动注入 |
| `references` | [`@sokami/host-references`](../../plugins/host/references/README.md) | `ctx.references`；`reference/listFiles`、`reference/listSessions`、`reference/listExternal` |
| `skills` | [`@sokami/host-skills`](../../plugins/host/skills/README.md) | `ctx.skills`；多源 Skills 发现、`skill` 工具与 `/<name>` 展开 |
| `mcp` | [`@sokami/host-mcp`](../../plugins/host/mcp/README.md) | `ctx.mcp`；现代 MCP 延迟加载客户端、Resources/Prompts 与 OAuth 2.1 |
| `hooks` | [`@sokami/host-hooks`](../../plugins/host/hooks/README.md) | `ctx.hooks`；8 生命周期节点命令钩子与项目信任门禁 |
| `subagents` | [`@sokami/host-subagents`](../../plugins/host/subagents/README.md) | `ctx.subagents`；异步并行子 Agent 编排与托管 Worktree 会话 |
| `swarm` | [`@sokami/host-swarm`](../../plugins/host/swarm/README.md) | `ctx.swarm`；多 Agent Swarm 花名册、共享消息板、`@mention` 唤醒、任务看板与 4 个工具 |
| `memory` | [`@sokami/host-memory`](../../plugins/host/memory/README.md) | `ctx.memory`；透明 Markdown 分层记忆、防复活墓碑与可选后台提炼 |
| `search` | [`@sokami/host-search`](../../plugins/host/search/README.md) | `ctx.search`；独立 SQLite FTS5 中英全量检索与 `session_search` 工具 |
| `plugin-manager` | [`@sokami/host-plugin-manager`](../../plugins/host/plugin-manager/README.md) | `ctx.pluginManager`；外部插件零构建编译、双端 HMR、依赖/Git 安装与 8 个 `plugin_*` 工具 |
| `remote` | [`@sokami/host-remote`](../../plugins/host/remote/README.md) | `ctx.remote`；默认关闭的远程 WebSocket/WSS 服务、配对码、设备令牌撤销与 Web 端静态托管 |

由 [`apps/host`](../../apps/host/README.md) 固定挂载、不在这份清单里的两个：[`platform`](../../plugins/host/platform/README.md)（`ctx.platform`）、[`rpc`](../../plugins/host/rpc/README.md)（`ctx.rpc`）。各插件之间的依赖关系见 [Host 插件](../../plugins/host/README.md)。

`logger` 排在第一位是有意的：Host 退出时入口按这份清单的逆序卸载，它最后卸载，其他插件收尾时记下的日志才写得进文件。清单的顺序只在这一点上有影响；启动顺序与它无关。

## 桌面 GUI 插件（`./desktop`）

| `id` | 包 | 提供 |
|---|---|---|
| `logger` | [`@sokami/desktop-logger`](../../plugins/desktop/logger/README.md) | 日志的控制台输出端；警告和错误转给 Host |
| `i18n` | [`@sokami/desktop-i18n`](../../plugins/desktop/i18n/README.md) | `ctx.i18n` |
| `slots` | [`@sokami/desktop-slots`](../../plugins/desktop/slots/README.md) | `ctx.slots`，渲染 `root` |
| `commands` | [`@sokami/desktop-commands`](../../plugins/desktop/commands/README.md) | `ctx.commands` |
| `shell` | [`@sokami/desktop-shell`](../../plugins/desktop/shell/README.md) | `ctx.shell`；窗口框架；关于页 |
| `settings` | [`@sokami/desktop-settings`](../../plugins/desktop/settings/README.md) | `ctx.settings`；设置视图的框架 |
| `theme` | [`@sokami/desktop-theme`](../../plugins/desktop/theme/README.md) | 明暗的切换；外观页（不提供服务） |
| `projects` | [`@sokami/desktop-projects`](../../plugins/desktop/projects/README.md) | `ctx.projects`；侧栏的项目分组 |
| `sessions` | [`@sokami/desktop-sessions`](../../plugins/desktop/sessions/README.md) | `ctx.sessions`；侧栏的会话列表 |
| `panel` | [`@sokami/desktop-panel`](../../plugins/desktop/panel/README.md) | `ctx.panel`；右侧工作台多标签容器、外部 IDE「打开」按钮与工作台设置页 |
| `artifacts` | [`@sokami/desktop-artifacts`](../../plugins/desktop/artifacts/README.md) | `ctx.artifacts`；无同源沙箱 HTML/SVG Artifacts 工作台预览 |
| `browser` | [`@sokami/desktop-browser`](../../plugins/desktop/browser/README.md) | `ctx.browser`；独立分区 `WebContentsView` 内置浏览器与诊断面板 |
| `computer-use` | [`@sokami/desktop-computer-use`](../../plugins/desktop/computer-use/README.md) | 输入区会话级桌面操控开关与设置「桌面操控」诊断安装页 |
| `models` | [`@sokami/desktop-models`](../../plugins/desktop/models/README.md) | `ctx.models`；模型页；输入区的模型与协议选择器 |
| `conversation` | [`@sokami/desktop-conversation`](../../plugins/desktop/conversation/README.md) | 主区、对话设置页 |
| `tools` | [`@sokami/desktop-tools`](../../plugins/desktop/tools/README.md) | 工具调用卡片渲染（含内联诊断错误） |
| `permissions` | [`@sokami/desktop-permissions`](../../plugins/desktop/permissions/README.md) | 权限模式、底部审批与澄清问答条、Plan 卡、权限设置页 |
| `context` | [`@sokami/desktop-context`](../../plugins/desktop/context/README.md) | 上下文环与检查器、三层提示词设置页、自动压缩与辅助模型设置 |
| `composer` | [`@sokami/desktop-composer`](../../plugins/desktop/composer/README.md) | `ctx.composer`；输入区、引用芯片、附件与 `@` 引用、Steer/Queue 队列条 |
| `changes` | [`@sokami/desktop-changes`](../../plugins/desktop/changes/README.md) | 轮次改动卡、PR Diff 审查页、行内批注与可反悔 Undo/Redo |
| `files` | [`@sokami/desktop-files`](../../plugins/desktop/files/README.md) | `ctx.files`；项目文件树、CodeMirror 6 轻编辑与诊断标记同步 |
| `terminal` | [`@sokami/desktop-terminal`](../../plugins/desktop/terminal/README.md) | 懒加载 `xterm.js` 多标签终端与后台任务统一视图 |
| `git` | [`@sokami/desktop-git`](../../plugins/desktop/git/README.md) | Git 工作流面板（按块暂存、AI 提交说明、分支与 Worktree） |
| `diagnostics` | [`@sokami/desktop-diagnostics`](../../plugins/desktop/diagnostics/README.md) | 「问题」面板、文件树/编辑器波浪线联动与代码诊断设置 |
| `skills` | [`@sokami/desktop-skills`](../../plugins/desktop/skills/README.md) | Composer `/` 斜杠 Skills 提供者与「技能」设置页 |
| `mcp` | [`@sokami/desktop-mcp`](../../plugins/desktop/mcp/README.md) | Composer `/` MCP Prompts 提供者与「MCP 服务」管理设置页 |
| `hooks` | [`@sokami/desktop-hooks`](../../plugins/desktop/hooks/README.md) | 「生命周期钩子」设置页、项目信任授权与运行审计日志 |
| `subagents` | [`@sokami/desktop-subagents`](../../plugins/desktop/subagents/README.md) | 父子会话导航/审批冒泡条、子 Agent 一键停止与 Worktree 集成管理 |
| `swarm` | [`@sokami/desktop-swarm`](../../plugins/desktop/swarm/README.md) | `ctx.swarm`；Swarm 协作面板（消息板、随时插话、花名册模型热切换、任务看板与 Worktree 合并） |
| `memory` | [`@sokami/desktop-memory`](../../plugins/desktop/memory/README.md) | 「透明记忆」设置页、Markdown 在线编辑、墓碑清理与提炼控制 |
| `search` | [`@sokami/desktop-search`](../../plugins/desktop/search/README.md) | `ctx.search`；`Ctrl+Shift+F` 全量检索弹窗与侧栏搜索入口 |
| `palette` | [`@sokami/desktop-palette`](../../plugins/desktop/palette/README.md) | `Ctrl+K` 全局命令面板与「快捷键」自定义录制设置页 |
| `notifications` | [`@sokami/desktop-notifications`](../../plugins/desktop/notifications/README.md) | Windows 原生系统通知（焦点/分屏免打扰）、提示音与「通知与提示音」设置页 |
| `plugin-manager` | [`@sokami/desktop-plugin-manager`](../../plugins/desktop/plugin-manager/README.md) | 「插件」设置页（安装、捆绑扩展、HMR 热重载、`allowBuilds` 审批与安全模式恢复） |
| `remote` | [`@sokami/desktop-remote`](../../plugins/desktop/remote/README.md) | 「远程访问」设置页（服务开关、网络/TLS/Origin 配置、配对码倒计时与设备撤销） |

由 [`apps/desktop`](../../apps/desktop/README.md) 的渲染入口固定挂载、不在这份清单里的两个：[`native`](../../plugins/desktop/native/README.md)（`ctx.native`）、[`connection`](../../plugins/desktop/connection/README.md)（`ctx.host`）。各插件之间的依赖关系见[桌面 GUI 插件](../../plugins/desktop/README.md)，各插槽由谁声明、谁注册见[桌面 GUI](../../docs/subsystems/desktop-gui.md#v01-的插槽)。

## 停用一个条目会怎样

停用靠用户补丁完成，例如 `{ "desktop": { "theme": { "disabled": true } } }`。结果取决于有没有别的插件依赖它提供的服务：

- 没有别的插件依赖它：应用照常启动，只是少了它贡献的那一块。停用桌面的 `theme`，外观页不出现，界面保持启动时的明暗；停用桌面的 `composer`，会话只能查看。
- 有别的插件在 `inject` 里依赖它：那些插件停在等待，装配的结果是失败，启动失败视图指出哪个插件在等哪个服务。停用 Host 的 `storage` 或桌面的 `slots` 都属于这种情况。

这个组合不保证任意的停用都能得到可用的应用，它保证的是失败时说清原因。

## 检查

改这个包之后：

- Host 清单有针对性测试：`id` 没有重复；每个条目的 `id` 等于它的插件导出的 `name`；`resolveProfile` 在没有补丁时原样返回全部条目。当前默认组合为 34 个 Host 插件与 35 个桌面插件（`apps/host/src/host.test.ts` 另覆盖真实 Host 全清单冷启零报错装配）。
- 桌面清单没有测试文件：它导入的桌面插件带 `.tsx`，Node 加载不了（[测试](../../docs/testing.md)）。`id` 没有重复、`id` 等于插件导出的 `name` 由 `defineProfile()` 在清单加载时检查，两份清单都一样；桌面清单靠类型检查和启动应用确认。
- 类型检查能发现写错的 `config` 字段。
- 启动应用，确认装配成功；调换清单里任意两项再启动一次，结果相同。

## 限制与后续

- 桌面端目前只有这一个默认组合。Android 端采用纯原生 Kotlin + Gradle 编译期静态装配，不在 pnpm 工作区与 Cordis 内（[Android](../../.agents/notes/proposed/architecture/2026-11-16-android.md)）。
