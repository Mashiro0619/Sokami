# Host 插件

`plugins/host/` 下是 Host 插件：业务能力，运行在 Host 进程的 Cordis 上下文里，只用 Node API，与界面彻底解耦。桌面界面与未来远程客户端经 [GUI 连接](../../docs/subsystems/protocol.md)上的 RPC 使用它们。

- 对全部插件成立的规则在 [plugins/AGENTS.md](../AGENTS.md)，机制在[插件体系](../../docs/subsystems/plugins.md)。本页只有这一组的清单、依赖关系和这一组特有的约定。
- 包名是 `@sokami/host-<name>`，`<name>` 与目录名相同，也是插件导出的 `name` 和它在[组合](../../profiles/desktop/README.md)里的 `id`。
- 一个目录只有 `README.md`、没有 `package.json` 时，它是尚未实现的规格（[文档规范](../../docs/AGENTS.md#还没有代码的单元)）。

## 插件清单

| 插件 | 提供 | 依赖的服务 | 职责 |
|---|---|---|---|
| [`platform`](platform/README.md) | `ctx.platform` | — | 平台连接在 Host 的一端：数据目录的路径、请平台加解密凭据、报告启动失败、处理 `host/shutdown` |
| [`rpc`](rpc/README.md) | `ctx.rpc` | — | GUI 连接的管理：握手、方法的登记与分发、参数校验、错误的转换、通知与订阅 |
| [`logger`](logger/README.md) | —（`ctx.logger` 的落盘输出端） | `platform`、`rpc` | 把日志脱敏后写进当天的文件；接收界面转来的警告与错误 |
| [`storage`](storage/README.md) | `ctx.storage` | `platform` | 唯一的 SQLite 连接、各插件的迁移、预编译语句、事务 |
| [`settings`](settings/README.md) | `ctx.settings` | `storage`、`rpc` | 键值设置：声明、校验、变化通知 |
| [`credentials`](credentials/README.md) | `ctx.credentials` | `platform` | 凭据的存取：密文文件由它读写，加解密交给平台 |
| [`resources`](resources/README.md) | `ctx.resources` | `platform`、`storage`、`rpc` | 内容寻址资源存储、引用计数回收与 Worker 图片懒缩放缓存 |
| [`projects`](projects/README.md) | `ctx.projects` | `storage`、`rpc` | 项目的登记：添加、重命名、重定位、移除 |
| [`models`](models/README.md) | `ctx.models` | `storage`、`rpc`、`credentials`、`settings` | 模型服务与模型的配置、模型请求的入口、适配器注册表 |
| [`model-pi-ai`](model-pi-ai/README.md) | —（向 `ctx.models` 注册适配器） | `models` | 用 pi-ai 实现四种模型协议 |
| [`tools`](tools/README.md) | `ctx.tools` | `resources`（可选） | 工具注册表、统一执行管线、输出落盘与 Windows 路径安全守卫 |
| [`sandbox`](sandbox/README.md) | `ctx.sandbox` | `platform`、`rpc`、`settings`（可选挂接 `sessions`） | 零 UAC OS 写隔离沙箱（独立原生 `sokami-win-sandbox.exe` / Seatbelt / `bwrap`）、受保护子路径拒绝写与每会话出口代理 |
| [`tool-files`](tool-files/README.md) | —（向 `ctx.tools` 注册文件工具） | `tools`、`resources`（可选） | `read`、`list`、`glob`、`grep`、`write`、`edit` 六个文件与代码检索工具 |
| [`tool-shell`](tool-shell/README.md) | —（向 `ctx.tools` 注册命令工具） | `tools`、`rpc`、`settings`（可选挂接 `sandbox`） | Shell 命令执行、Win32 Job Object 进程树管理与自动后台任务 |
| [`tool-web`](tool-web/README.md) | —（向 `ctx.tools` 注册动态 `web_fetch`） | `tools`、`settings` | 可开关内置网页抓取工具，含完整防 SSRF 与逐跳重定向校验 |
| [`tool-todo`](tool-todo/README.md) | —（向 `ctx.tools` 注册 `todo_write`） | `tools` | 无状态、纯事件溯源的会话内任务清单元工具（全量替换快照，零额外 DB 表） |
| [`browser`](browser/README.md) | —（向 `ctx.rpc` / `ctx.tools` 注册浏览器 RPC 与 7 个工具） | `platform`、`rpc`、`tools`、`settings`（可选挂接 `resources`） | 隔离内置浏览器 Host 桥接（零 Electron 依赖）与 7 个自动化工具 |
| [`computer-use`](computer-use/README.md) | `ctx.computerUse` | `platform`、`settings`、`tools`、`rpc`（可选挂接 `permissions`、`resources`、`sessions`） | 基于 `agent-desktop` 的原生无障碍桌面操控（纯内存会话授权、防自点击与密码管理器黑名单） |
| [`permissions`](permissions/README.md) | `ctx.permissions` | `storage`、`tools`、`rpc`、`settings`（可选挂接 `models`、`sessions`、`resources`） | 5 档权限模式、命令语法解析、规则引擎、Guardian 自动审查与 `ask_user` / `propose_plan` |
| [`prompts`](prompts/README.md) | `ctx.prompts` | `storage`、`rpc` | 三层提示词模板覆写与 `AGENTS.md` / `CLAUDE.md` 规则发现 |
| [`sessions`](sessions/README.md) | `ctx.sessions` | `storage`、`rpc`、`projects`、`models`（可选挂接 `settings`、`tools`、`prompts`、`resources`） | 会话事件与投影、多步 Agent 循环、Steer/Queue、上下文检查与压缩、附件与草稿 |
| [`changes`](changes/README.md) | `ctx.changes` | `platform`、`storage`、`rpc`、`sessions`、`tools` | DSH 加固双轨改动追踪（私有 Git 树快照 + 文件工具前捕获）、持久化快照与可反悔 Undo/Redo |
| [`workspace`](workspace/README.md) | `ctx.workspace` | `projects`、`tools`、`rpc` | 项目目录树、带 `baseHash` 乐观锁与编码保留的读写、`chokidar` 局部监听与 `ripgrep` 文件名搜索 |
| [`terminals`](terminals/README.md) | `ctx.terminals` | `projects`、`settings`、`rpc` | Windows 优先多标签交互式 PTY（`node-pty` + `@xterm/headless` 重连快照与进程树清理） |
| [`git`](git/README.md) | `ctx.git` | `projects`、`models`、`settings`、`rpc` | Git 状态、文件/块级暂存与丢弃、AI 提交说明生成与提交、分支/远程与 Worktree 管理 |
| [`diagnostics`](diagnostics/README.md) | `ctx.diagnostics` | `projects`、`tools`、`settings`、`rpc` | Tier 1 静态检查器诊断，编辑后自动注入错误摘要与 `diagnostics/updated` |
| [`references`](references/README.md) | `ctx.references`（注册 `reference/*` RPC） | `projects`、`sessions`、`rpc` | 项目文件有界模糊索引、会话摘要搜索与外部引用提供者 |
| [`skills`](skills/README.md) | `ctx.skills` | `platform`、`projects`、`sessions`、`tools`、`settings`、`rpc` | 多源 Skills 发现、符号链接守卫、`skills-catalog`、`skill` 工具与 `/<name>` 展开 |
| [`mcp`](mcp/README.md) | `ctx.mcp` | `platform`、`storage`、`projects`、`credentials`、`tools`、`sessions`、`references`、`settings`、`rpc` | 现代 MCP 客户端（Stdio/HTTP/OAuth 2.1）、信任门禁、延迟加载与 Resources/Prompts |
| [`hooks`](hooks/README.md) | `ctx.hooks` | `platform`、`storage`、`projects`、`tools`、`sessions`、`permissions`、`settings`、`rpc` | 8 生命周期节点命令钩子引擎、项目 SHA-256 信任门禁与审计日志 |
| [`subagents`](subagents/README.md) | `ctx.subagents` | `sessions`、`tools`、`permissions`、`git`、`models`、`rpc` | 异步并行子 Agent 编排、单调权限夹紧、事件邮箱唤醒与托管 Worktree |
| [`swarm`](swarm/README.md) | `ctx.swarm` | `storage`、`sessions`、`tools`、`rpc`、`settings`（可选 `permissions`、`models`、`git`） | 完整多 Agent Swarm 协作（花名册、共享消息板、点对点 `@mention` 唤醒、任务分片看板、模型热切换、停滞看门狗与 4 个工具） |
| [`memory`](memory/README.md) | `ctx.memory` | `storage`、`rpc`、`settings`（可选挂接 `platform`、`sessions`、`models`、`tools`） | 透明 Markdown 分层记忆、`MEMORY.md` 索引、防复活墓碑与可选后台提炼 |
| [`search`](search/README.md) | `ctx.search` | `platform`、`rpc`、`settings`（可选挂接 `sessions`、`tools`） | 独立 SQLite FTS5 中英全量检索（`<dataDir>/search-index.db`）与 `session_search` 动态工具 |
| [`plugin-manager`](plugin-manager/README.md) | `ctx.pluginManager` | `platform`、`rpc`、`storage`、`settings`、`credentials`、`tools` | 外部插件零构建编译（Rolldown）、双端 HMR 与回滚、依赖/Git 安装（`allowBuilds`）、安全模式与 8 个 `plugin_*` 工具 |
| [`remote`](remote/README.md) | `ctx.remote` | `platform`、`storage`、`settings`、`rpc` | 默认关闭的远程 WebSocket/WSS JSON-RPC 服务（配对码、SHA-256 令牌、限流、即时撤销、Origin 校验与静态 Web 端托管） |

“依赖的服务”一列就是各插件 `inject` 的内容（括号内为通过可选子插件延迟挂接的服务）。`ctx.logger` 不在其中：它是 Cordis 自带的，每个插件直接用（[`logger`](logger/README.md#服务)）。

## 依赖关系

装配顺序只由 `inject` 决定：一个插件在它依赖的服务全部就绪之后才启动。按依赖分层：

```text
入口固定挂载   platform                      rpc
第 1 层        storage(platform)             credentials(platform)        logger(platform, rpc)
第 2 层        settings(storage, rpc)        projects(storage, rpc)       resources(platform, storage, rpc)
               prompts(storage, rpc)
第 3 层        models(storage, rpc, credentials, settings)                tools(resources?)
               sandbox(platform, rpc, settings; 可选 sessions)
第 4 层        model-pi-ai(models)           tool-files(tools)            tool-shell(tools, rpc; 可选 sandbox)
               tool-web(tools, settings)     tool-todo(tools)             browser(platform, rpc, tools, settings; 可选 resources)
               computer-use(platform, settings, tools, rpc; 可选 permissions, resources, sessions)
               permissions(storage, tools, rpc, settings)
               sessions(storage, rpc, projects, models)
第 5 层        references(projects, sessions, rpc)        changes(platform, storage, rpc, sessions, tools)
               workspace(projects, tools, rpc)            terminals(projects, settings, rpc)
               git(projects, models, settings, rpc)       diagnostics(projects, tools, settings, rpc)
               skills(platform, projects, sessions, tools, settings, rpc)
               memory(storage, rpc, settings; 可选 platform, sessions, models, tools)
               search(platform, rpc, settings; 可选 sessions, tools)
第 6 层        mcp(platform, storage, projects, credentials, tools, sessions, references, settings, rpc)
               hooks(platform, storage, projects, tools, sessions, permissions, settings, rpc)
               subagents(sessions, tools, permissions, git, models, rpc)
               swarm(storage, sessions, tools, rpc, settings; 可选 permissions, models, git)
               plugin-manager(platform, rpc, storage, settings, credentials, tools)
               remote(platform, storage, settings, rpc)
```

- `platform` 与 `rpc` 是 Host 进程与外界的两个接口，不在组合的清单里，由 [`apps/host`](../../apps/host/README.md) 固定挂载并交给它们各自的连接；其余 34 个在[桌面应用的默认组合](../../profiles/desktop/README.md)里，可以经用户补丁改配置或停用。
- 同一层的插件之间没有先后。`model-pi-ai` 晚于 `sessions` 就绪也没有关系：适配器是在发请求时按协议查找的，查不到时这次请求以 `model.unavailable` 结束。
- 退出时入口按挂载的逆序逐个卸载，每个插件在自己的清理函数里收尾：`sessions` 结束运行中的轮次，`storage` 做检查点并关闭数据库。Cordis 保证被依赖的插件在依赖它的插件清理完之后才开始清理（[生命周期](../../docs/subsystems/plugins.md#生命周期)，过程见 [`apps/host`](../../apps/host/README.md)）。
- 任何一个插件启动失败，Host 的装配就以失败告终，界面显示启动失败视图（[装配的结果](../../docs/subsystems/plugins.md#装配的结果)）。

## 这一组特有的约定

目录里各文件放什么见[代码规范](../../docs/conventions.md#文件组织)。下面几条只对 Host 插件成立：

- **不碰进程级的资源。** `process.parentPort`、标准输入输出、进程的退出和未捕获异常只归入口 [`apps/host`](../../apps/host/README.md)。插件需要的进程级输入（路径、端口、应用版本）由入口经 `platform` 与 `rpc` 交进来。
- **不碰 Electron。** 需要平台才有的能力（加解密）经 `ctx.platform`；需要窗口的能力（选择文件夹、打开链接）不属于 Host，由界面一侧的 [`native`](../desktop/native/README.md) 提供。
- **对 GUI 的全部契约在 `src/protocol.ts`**，经包的 `"./protocol"` 导出：RPC 方法、通知、数据类型、错误码常量、设置键的类型登记。它只有类型和常量。没有 RPC 方法的插件（`storage`、`credentials`、`model-pi-ai`）没有这个文件，它们的错误码从包根导出。
- **错误码是常量对象加同名的联合类型。** 本插件抛错时用常量；别的插件和界面只能 `import type`，用联合类型约束自己写的字面量（写法见 [`rpc`](rpc/README.md#协议)）。
- **只读写数据库的服务方法是同步的。** 涉及文件、网络、平台请求时才异步（[存储](../../docs/subsystems/storage.md#ctxstorage)）。
- **提交之后才对外说。** 一次改动的顺序是：提交 → 进程内事件（有监听者时）→ 自己的 RPC 通知，在同一个同步步骤里完成（[事件](../../docs/subsystems/plugins.md#事件)）。
- **平台差异写明。** 路径用 `node:path`；行为随操作系统不同的地方按 `process.platform` 分支并在 README 里说明。v0.1 只在 Windows 上验证。

## 每个插件拥有什么

| 插件 | 表 | 设置键 | 文件与目录 | RPC 方法的域 |
|---|---|---|---|---|
| `platform` | — | — | — | —（平台连接上的 `platform/*`、`host/*`） |
| `rpc` | — | — | — | `initialize` |
| `logger` | — | — | `logs/host-<日期>.log` | `log/*` |
| `storage` | `storage_migration` | — | `data/sokami.db` | — |
| `settings` | `settings_entry` | — | — | `settings/*` |
| `credentials` | — | — | `credentials/<所有者>/<凭据 ID>` | — |
| `resources` | `resources_blob`、`resources_resource`、`resources_variant` | — | `data/resources/blobs/`、`data/resources/variants/` | `resource/*` |
| `projects` | `projects_project` | — | — | `project/*` |
| `models` | `models_provider`、`models_model` | `models.defaultModel`、`models.defaultProtocol`、`models.defaultReasoning`、`models.proxy*`、`models.retry*` | — | `modelProvider/*`、`model/*` |
| `model-pi-ai` | — | — | — | — |
| `tools` | — | — | — | — |
| `sandbox` | — | `sandbox.mode`、`sandbox.networkProxyEnabled`、`sandbox.allowedDomains`、`sandbox.deniedDomains` | `data/sandbox-tmp/<sessionId>/`（会话私有临时目录） | `sandbox/*` |
| `tool-files` | — | — | — | — |
| `tool-shell` | — | `tool-shell.*` | — | `shell/*` |
| `tool-web` | — | `tool-web.enabled`、`tool-web.allowLocalhost`、`tool-web.allowTunFakeIp` | — | — |
| `tool-todo` | — | — | — | — |
| `browser` | — | `browser.enabled` | —（转发至桌面主进程隔离分区 `WebContentsView`） | `browser/*`（仅本地连接） |
| `computer-use` | — | `computer-use.binaryPath` | `data/computer-use/bin/`（按需托管的 `agent-desktop`） | `computerUse/*` |
| `permissions` | `permissions_rule`、`permissions_session_mode` | `permissions.defaultMode`、`permissions.guardianModel`、`permissions.guardianReasoning`、`permissions.guardianTimeoutMs`、`permissions.fullAccessDangerConfirm` | — | `permission/*`、`approval/*`、`clarification/*`、`plan/*` |
| `prompts` | `prompts_template`、`prompts_preset` | — | — | `prompt/*` |
| `sessions` | `sessions_event`、`sessions_summary`、`sessions_draft`、`sessions_queued_message` | `sessions.autoTitle`、`sessions.titleModel`、`sessions.titleReasoning`、`sessions.compactionEnabled`、`sessions.compactionThreshold`、`sessions.compactionModel`、`sessions.compactionReasoning`、`sessions.cacheWarmingEnabled` | `data/workspaces/<sessionId>/`（无项目会话临时工作区） | `session/*`、`turn/*`、`draft/*` |
| `changes` | `changes_turn`、`changes_file` | — | `data/changes/<sessionId>/`（按 SHA-256 存快照） | `changes/*` |
| `workspace` | — | — | — | `workspace/*` |
| `terminals` | — | `terminals.defaultShell` | — | `terminal/*` |
| `git` | — | — | `data/worktrees/<projectId>/`（托管 Worktree 池） | `git/*` |
| `diagnostics` | — | `diagnostics.enabled`、`diagnostics.autoAfterEdit`、`diagnostics.customCommand`、`diagnostics.trustedProjects` | — | `diagnostics/*` |
| `references` | — | — | — | `reference/*` |
| `skills` | — | `skills.disabledKeys`、`skills.extraDirs`、`skills.trustedProjectDigests` | —（扫描用户/项目/自定义目录中的 `SKILL.md`） | `skills/*` |
| `mcp` | `mcp_server`、`mcp_project_trust`、`mcp_tool_policy`、`mcp_oauth_token` | `mcp.deferThreshold` | —（凭据经 `ctx.credentials` 落盘） | `mcp/*` |
| `hooks` | `hooks_project_trust`、`hooks_run_log` | `hooks.enabled`、`hooks.compatClaudeSettings` | `data/hooks.json` | `hooks/*` |
| `subagents` | — | `subagents.maxDepth`、`subagents.maxConcurrent`、`subagents.defaultModel` | — | `subagents/*` |
| `swarm` | `swarm_team`、`swarm_member`、`swarm_message`、`swarm_task` | `swarm.enabled`、`swarm.maxWorkers`、`swarm.maxDepth`、`swarm.stallThresholdSec` | —（复用 `git` 托管 Worktree） | `swarm/*` |
| `memory` | `memory_tombstone`、`memory_distill_watermark` | `memory.distillationEnabled`、`memory.distillationModel` | `data/memory/`、`data/projects/<projectId>/memory/` | `memory/*` |
| `search` | — | `search.modelToolEnabled`、`search.modelToolDefaultScope` | `data/search-index.db`（独立 FTS5 衍生索引库） | `search/*` |
| `plugin-manager` | — | —（外部插件使用 `ext.<id>.*` / `view.ext.<id>.*`） | `plugins/`（`registry.json`、`compatibility.json`、`.compiled/`、`.sokami-types/`） | `plugin/*` |
| `remote` | `remote_device` | `remote.enabled`、`remote.host`、`remote.port`、`remote.serveWeb`、`remote.tlsCertPath`、`remote.tlsKeyPath`、`remote.allowedOrigins` | —（静态 Web 端目录由 `platform.paths().webRoot` 传入） | `remote/*` |

每一项的定义在所属插件的 README 里，这张表只用来找到所有者。别的插件的表、设置键、文件只经它的服务访问。

## 新增 Host 插件

步骤见[添加 Host 插件](../../docs/cookbook/adding-a-host-plugin.md)和[添加 RPC 方法](../../docs/cookbook/adding-an-rpc-method.md)。新行为该放进哪个插件见[新行为放在哪](../../docs/architecture.md#新行为放在哪)。
