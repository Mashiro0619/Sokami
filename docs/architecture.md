# 架构地图

改 `apps/`、`packages/`、`plugins/`、`profiles/` 下的任何内容之前先读本文。本文是一张地图：有哪些进程、东西放在哪、有哪些插件、应用怎么启动、一条消息怎么走、新行为加在哪。类型与语义在[子系统页](subsystems/README.md)，单个插件的契约在它自己的 README，理由在 [Agent Notes](../.agents/notes/README.md)，用词在[术语表](glossary.md)。

## 三个进程

```text
┌─ 主进程（Electron main）────────────────────────────┐
│ 单实例、窗口、window-state.json                      │
│ 启动 Host，为它和每个窗口建立连接                      │
│ 实现平台连接：数据路径、凭据加解密                      │
│ 实现 preload 接口：窗口控制、选择文件夹、打开外部链接    │
└──────┬──────────────────────────────┬─────────────┘
       │ 平台连接（一条）                │ preload 接口（每个窗口）
       ▼                              ▼
┌─ Host（utilityProcess）──┐  GUI 连接  ┌─ 桌面界面（渲染进程）────┐
│ Cordis 上下文             │◄────────►│ Cordis 上下文            │
│ Host 插件：会话、模型、    │ 每个窗口   │ 桌面 GUI 插件：React、    │
│ 存储、设置、凭据、日志      │ 一条      │ 插槽、命令、词典           │
│ SQLite 在进程内           │          │ 沙箱，不接触 Node         │
└──────────────────────────┘          └─────────────────────────┘
```

- 主进程只做必须由 Electron 主进程做的事，不含业务逻辑。它拥有窗口和窗口的大小位置（`window-state.json`），启动并监管 Host（启动参数里带上各数据目录的路径和用户补丁），实现平台连接的 `platform/credential/encrypt`、`platform/credential/decrypt`，接收 Host 的启动失败报告，退出时向 Host 发 `host/shutdown` 并等它收尾。代码在 [`apps/desktop`](../apps/desktop/README.md)。
- Host 是独立的 Node 进程：Electron 的 `utilityProcess`，使用 Electron 内嵌的 Node。全部业务在这里：会话、模型请求、数据库、凭据、日志。窗口重新加载或重建不影响它，运行中的轮次继续，新窗口握手后重新订阅。入口在 [`apps/host`](../apps/host/README.md)。
- 桌面界面是窗口里的 React 应用，运行在沙箱里（`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false`）。业务只经 GUI 连接上的 JSON-RPC 使用 Host；需要窗口的系统能力（窗口控制、选择文件夹、用系统浏览器打开链接、在文件管理器里显示、系统主题）经 preload 暴露的接口使用主进程。渲染入口在 `apps/desktop`，界面本身在 `plugins/desktop/`。

两种连接都是 JSON-RPC 2.0，桌面上跑在 Electron 的 MessagePort 上。连接、握手、错误、订阅见[通信协议](subsystems/protocol.md)，各进程的信任边界见[安全](subsystems/security.md)。

v0.1 只有一个窗口，关闭它即退出应用。

## 万物皆插件

Host 和桌面界面各有一个 [Cordis](subsystems/plugins.md) 上下文。启动与装配之外的东西都是插件：存储、设置、会话、模型适配、界面的每一块。核心只有契约（`packages/contracts`）、装配（`profiles/`、`apps/`）和生命周期（Cordis）。插件向上下文贡献三样东西：服务，即 `ctx.sessions`、`ctx.models` 这样的具名能力，使用者用 `inject` 声明依赖、等提供者就绪后才启动，不 import 提供者；事件，即进程内的类型化通知与拦截点；界面，即桌面 GUI 插件往[插槽](subsystems/desktop-gui.md)里注册的组件。每一项注册都是可撤销的副作用，插件卸载时全部撤销。

Host 插件与 GUI 插件是分开的包。一个功能通常由一个 Host 插件加每个平台各一个 GUI 插件组成：Host 插件用 `src/protocol.ts` 声明它的 RPC 方法、通知和数据类型，GUI 插件只 `import type` 这份协议文件，运行时经 `ctx.host` 调用。划分的理由见 [Host 插件与 GUI 插件分包](../.agents/notes/implemented/architecture/2026-11-16-host-and-gui-plugins.md)，选用 Cordis 的理由见 [Cordis 作为插件底座](../.agents/notes/implemented/architecture/2026-11-16-cordis-plugin-base.md)。

应用按组合装配：一份插件清单加各自的配置。换提供者、停用一块功能，改组合，不改使用者的代码（[组合](../profiles/README.md)）。

## 仓库布局

```text
README.md  AGENTS.md  CONTRIBUTING.md
.agents/
  notes/         Agent Notes：决策与提案，按 proposed／implemented／rejected 分
  skills/        Skills：可重复执行的工作流程
apps/            应用入口，只做启动与装配
  desktop/       Electron 壳：主进程、preload、渲染入口、打包
  host/          Host 入口：按组合装配 Host 插件，接上传输
  android/       Android 应用（Kotlin），占位
packages/        不是插件的库
  contracts/     跨进程基础类型：ID、错误、Methods 与 Notifications、协议版本
  rpc/           JSON-RPC 连接与传输（MessagePort、stdio）
  store/         不依赖 React 的可观察状态原语，桌面界面的数据层用它
  ui-desktop/    桌面视觉系统：令牌、基础组件
plugins/         插件，按运行位置分组
  host/<name>/     Host 插件：业务能力，各平台共用        @sokami/host-<name>
  desktop/<name>/  桌面 GUI 插件：React                  @sokami/desktop-<name>
  android/         Android GUI（Compose），占位
profiles/        组合：一个应用装配哪些插件
  desktop/       桌面应用的默认组合（host.ts、desktop.ts）
docs/            文档，分层见 docs/AGENTS.md
```

- `apps/` 只做启动和装配；业务在 `plugins/host/`，界面在 `plugins/desktop/`；多个插件共用的运行时代码放 `packages/`。各层的说明见 [apps](../apps/README.md)、[packages](../packages/README.md)、[plugins](../plugins/README.md)、[profiles](../profiles/README.md)。
- Host 与桌面是两个 TypeScript 程序（`tsconfig.host.json`、`tsconfig.desktop.json`），所以两边可以各有一个同名的服务键：Host 的 `ctx.sessions` 是会话服务，桌面的 `ctx.sessions` 是会话的客户端模型。
- 内部包的 `exports` 直接指向 TypeScript 源码，不先构建产物（[内部包直接使用源码](../.agents/notes/implemented/process/2026-11-16-source-first-packages.md)）。
- 只有 `README.md`、没有 `package.json` 的目录是尚未实现的规格（[规则](AGENTS.md#还没有代码的单元)）。
- 只建当前版本用得上的目录。

## v0.1 的插件

v0.1 有 10 个 Host 插件和 14 个桌面 GUI 插件。其中四个是进程与外界的接口，由入口固定挂载：Host 的 `platform`、`rpc`，桌面的 `native`、`connection`；其余的在[桌面应用的默认组合](../profiles/desktop/README.md)里（[组合](subsystems/plugins.md#组合)）。装配顺序只由各插件的 `inject` 决定，与表中的顺序无关；每个插件依赖哪些服务，见 [Host 插件](../plugins/host/README.md)与[桌面 GUI 插件](../plugins/desktop/README.md)两组的说明和各自的 README。

### Host 插件

| 插件 | 服务 | 职责 |
|---|---|---|
| [`logger`](../plugins/host/logger/README.md) | —（`ctx.logger` 的落盘输出端） | JSON 行日志，按天一个文件，输出前脱敏；接收 GUI 转来的警告和错误 |
| [`rpc`](../plugins/host/rpc/README.md) | `ctx.rpc` | GUI 连接的管理：握手、注册方法、发通知、订阅 |
| [`platform`](../plugins/host/platform/README.md) | `ctx.platform` | 平台连接的 Host 一端：各数据目录的路径、请平台加解密凭据、报告启动失败；处理 `host/shutdown` |
| [`storage`](../plugins/host/storage/README.md) | `ctx.storage` | SQLite 连接、迁移、事务 |
| [`settings`](../plugins/host/settings/README.md) | `ctx.settings` | 键值设置 |
| [`credentials`](../plugins/host/credentials/README.md) | `ctx.credentials` | 凭据的存取：密文文件由它读写，加解密交给平台 |
| [`projects`](../plugins/host/projects/README.md) | `ctx.projects` | 项目登记 |
| [`models`](../plugins/host/models/README.md) | `ctx.models` | 模型服务与模型的配置、模型请求的入口、适配器注册表 |
| [`model-pi-ai`](../plugins/host/model-pi-ai/README.md) | —（向 `ctx.models` 注册适配器） | 用 pi-ai 实现四种模型协议 |
| [`sessions`](../plugins/host/sessions/README.md) | `ctx.sessions` | 会话事件与投影、轮次运行、上下文构建、草稿 |

### 桌面 GUI 插件

| 插件 | 服务 | 职责 | 消费的 Host 协议 |
|---|---|---|---|
| [`connection`](../plugins/desktop/connection/README.md) | `ctx.host` | 与 Host 的连接：握手、类型化请求、订阅通知、连接状态 | `rpc` |
| [`logger`](../plugins/desktop/logger/README.md) | —（`ctx.logger` 的输出端） | 控制台输出；把警告和错误转给 Host 落盘 | `logger` |
| [`native`](../plugins/desktop/native/README.md) | `ctx.native` | preload 接口的封装：窗口控制、选择文件夹、打开外部链接、在文件管理器中显示、系统主题 | — |
| [`slots`](../plugins/desktop/slots/README.md) | `ctx.slots` | 插槽注册表与 React 渲染器；渲染 `root` | — |
| [`i18n`](../plugins/desktop/i18n/README.md) | `ctx.i18n` | 词典注册与取词 | — |
| [`commands`](../plugins/desktop/commands/README.md) | `ctx.commands` | 命令注册表与快捷键绑定；按钮、菜单、快捷键调用同一个命令 | — |
| [`settings`](../plugins/desktop/settings/README.md) | `ctx.settings` | 设置的客户端镜像；设置视图的框架与目录。它自己不注册任何设置页 | `settings` |
| [`theme`](../plugins/desktop/theme/README.md) | — | 主题切换（跟随系统／深色／浅色）；同步标题栏按钮区的颜色；外观页 | — |
| [`shell`](../plugins/desktop/shell/README.md) | `ctx.shell` | 窗口框架：标题栏、侧栏容器、主区容器、顶层视图切换、窄窗规则；与后台进程断开时的提示条；关于页 | — |
| [`projects`](../plugins/desktop/projects/README.md) | `ctx.projects` | 项目的客户端模型；侧栏的项目分组、添加项目、项目菜单 | `projects` |
| [`sessions`](../plugins/desktop/sessions/README.md) | `ctx.sessions` | 会话的客户端模型（列表、订阅、当前会话）；侧栏的会话列表、新会话入口 | `sessions` |
| [`conversation`](../plugins/desktop/conversation/README.md) | — | 主区：新会话视图、对话记录、条目渲染、轮次状态、错误提示、滚动跟随 | `sessions` |
| [`composer`](../plugins/desktop/composer/README.md) | — | 输入区：输入、发送与停止、草稿 | `sessions` |
| [`models`](../plugins/desktop/models/README.md) | `ctx.models` | 模型配置的客户端模型；设置的模型页；输入区的模型选择器、思考强度、没有模型时的引导 | `models` |

`credentials`、`storage`、`platform`、`model-pi-ai` 没有对应的 GUI 插件：它们没有 RPC 方法，只被其他 Host 插件使用。设置弹窗有外观、对话、模型、关于四页，分别由 `theme`、`conversation`、`models`、`shell` 注册到 `settings.page`（`composer` 往 `conversation` 声明的 `settings.chat.section` 注册输入设置）。启动视图与启动失败视图属于 `apps/desktop` 的渲染入口，不是插件，插件体系起不来时它们也能显示。各插槽由谁声明、谁注册见[桌面 GUI](subsystems/desktop-gui.md)。

## 启动顺序

从双击图标到可以输入，依次发生七步。第 4 步与第 5 步同时进行：窗口不等 Host 装配完成就出现。

1. 主进程启动。按 `SOKAMI_HOME` → `%LOCALAPPDATA%\Sokami\bootstrap.json` → `~/.sokami` 确定应用数据根目录，把 Electron 运行时目录（`userData` / `sessionData`）指到 `%LOCALAPPDATA%\Sokami\runtime\<hash>` 并取得单实例锁，随后在锁保护下完成迁移后的 `Local State` 交接，再读 `window-state.json` 和用户补丁 `profile.patch.json`。
2. 启动 Host。主进程用 `utilityProcess.fork` 运行 `apps/host` 的入口，用 `MessageChannelMain` 建平台连接，把它的一端连同启动参数（应用版本、各数据目录的路径、用户补丁里给 Host 的一段）作为第一条进程消息发给 Host，另一端留在主进程。
3. 建 GUI 连接。页面准备好接收端口时向主进程请求一条 GUI 连接；主进程再建一条通道，一端交给 Host，另一端经 preload 交给页面。Host 重新启动之后页面再请求一次。
4. Host 装配。`apps/host` 建立 Cordis 上下文，把启动参数里的补丁叠加到 `profiles/desktop/host.ts` 上，先挂载 `platform` 与 `rpc`（把平台连接、GUI 连接和启动参数交给它们），再装配清单里的 Host 插件。`storage` 打开数据库，各插件在启动时执行自己的迁移，`sessions` 为上次没有结束的轮次补记事件。
5. 窗口。主进程按 `window-state.json` 里保存的大小位置创建窗口并加载渲染入口。渲染入口立即显示启动视图，底色用 `window-state.json` 里记下的上次的明暗主题。
6. GUI 握手。渲染入口经 preload 拿到用户补丁里给桌面的一段，建立桌面的 Cordis 上下文，先挂载 `native` 与 `connection`（把 preload 桥交给它们），再把补丁叠加到 `profiles/desktop/desktop.ts` 上装配清单里的桌面插件；`connection` 取得 GUI 连接的端口并发出 `initialize`。Host 的装配有了结果之后握手才完成：成功时 Host 答复协议版本、Host 版本和已就绪的 Host 插件。
7. GUI 装配。握手成功后 `ctx.host` 就绪，依赖它的插件随之启动：各客户端模型取初始数据（`settings/get`、`project/list`、`session/list`、`modelProvider/list`），`shell` 注册到 `root`，`slots` 渲染出工作台并取代启动视图。桌面插件 `sessions` 恢复上次打开的会话（设置键 `view.sessions.lastOpened`）；没有记录或那个会话已经不存在时显示新会话视图。

两个入口用同一个办法判断装配完了没有、成功还是失败，见[装配的结果](subsystems/plugins.md#装配的结果)；用户补丁怎样叠加见[组合](subsystems/plugins.md#组合)。

任何一步失败，用户都看到具体原因，不停在空白窗口上：

| 步骤 | 失败情况 | 用户看到什么 |
|---|---|---|
| 1 主进程 | 已有一个实例在运行 | 不开第二个窗口；已有的窗口恢复并回到前台 |
| 1 主进程 | 数据根目录无法创建或写入 | 系统错误对话框，写明路径和原因；确认后应用退出 |
| 1、4、6 | `profile.patch.json` 写错：不是合法的 JSON、有多余的键、条目的 `id` 不在清单里、`config` 没有通过插件的校验 | 启动失败视图：原因写明文件和字段路径，例如 `profile.patch.json: host.sessions.config.autoTitle`。不跳过写错的部分 |
| 2 启动 Host | Host 进程起不来，或在握手完成前退出 | 启动失败视图：原因是后台进程没有启动，详情带退出码 |
| 4 Host 装配 | 装配的结果是失败：某个 Host 插件启动失败（数据库打不开、数据库版本比应用新、迁移失败），依赖它的插件停在等待 | 启动失败视图：先说失败的插件和它的错误，再列出停在等待的插件和各自缺的服务。例如“数据由更新版本的 Sokami 创建，当前版本无法读取。” |
| 5 窗口 | 渲染入口加载失败 | 系统错误对话框，确认后应用退出 |
| 6 GUI 握手 | 协议版本不一致（`protocol.version_mismatch`）；或 Host 在时限内没有答复，包括某个 Host 插件的启动一直不结束 | 启动失败视图：原因写明是版本不一致还是后台进程没有响应 |
| 7 GUI 装配 | 装配的结果是失败：某个桌面插件启动失败，或停在等待 | 启动失败视图：指出失败的插件和它的错误、停在等待的插件和各自缺的服务 |
| 就绪之后 | Host 意外退出 | 标题栏下方、占满窗口宽度的提示条“后台进程已退出”，带“重新启动”；重启后按[会话](subsystems/sessions.md#退出与重开)的重开规则恢复 |

启动失败视图有标题“Sokami 无法启动”、一句原因、可展开可复制的详情，以及“重试”“打开日志文件夹”两个操作（补丁写错、没有界面可显示这两种情况重试的结果不会变，只有后一个）。两个视图的内容、时限和主进程监管 Host 的做法见 [`apps/desktop`](../apps/desktop/README.md)，Host 一侧的启动与退出见 [`apps/host`](../apps/host/README.md)。

## 一条消息的路径

用户在输入区按下发送，到回复显示出来：

```text
desktop composer       用户按 Enter 或点发送 → ctx.host.request("turn/start", { sessionId, input })
desktop connection     把请求经 GUI 连接发给 Host
host rpc               按方法名找到 sessions 注册的处理函数，用它的 schema 校验参数
host sessions          校验会话与选定的模型，从会话事件构建这次的模型请求
                       一个事务里追加 turn.started、user.message、step.started 三条会话事件，更新 sessions_summary
                       发出 turn/started、item/started、session/updated → ctx.models.stream(request, signal)
                       返回轮次 ID，请求到此结束，composer 清空输入框
host models            读出模型与模型服务的配置，从 ctx.credentials 取 API Key，选出适配器
host model-pi-ai       用 pi-ai 向模型服务发请求，把逐块收到的内容转成流事件
host sessions          每段增量发一条 item/delta 通知，不落库
                       流结束时在一个事务里追加 assistant.message、turn.completed，更新 sessions_summary
                       发出 item/completed、turn/completed、session/updated
host rpc               把 turn/*、item/* 通知发给订阅了这个会话的 GUI 连接，session/updated 发给所有 GUI 连接
desktop sessions       客户端模型按通知更新当前会话的轮次与条目，以及侧栏里这个会话的状态
desktop conversation   按条目渲染对话记录和轮次状态，跟随滚动
```

在新会话视图里发第一条消息时，`composer` 先调用 `session/create` 建出会话，再走上面的路径。

落库的是事实：用户说了什么、这次请求用了哪些输入、模型最终回了什么、轮次怎么结束的。流式增量只是实时通知，丢了不影响最终状态。进入模型请求的内容都能从会话事件重建。事件类型、事务边界、停止、失败与重试见[会话](subsystems/sessions.md)；请求入口、流事件、错误分类见[模型层](subsystems/models.md)；表见[存储](subsystems/storage.md)。

## 新行为放在哪

新行为加在已有的扩展点上。没有合适的扩展点时，在拥有那块区域的插件里新增一个，不绕过它。

| 要做的事 | 做法 |
|---|---|
| 接入一种模型协议或供应商 | 写一个 Host 插件，向 `ctx.models` 注册适配器，照 [`model-pi-ai`](../plugins/host/model-pi-ai/README.md) 的样子 |
| 加一项业务能力 | 写一个 Host 插件，提供一个服务（[添加 Host 插件](cookbook/adding-a-host-plugin.md)） |
| 让 GUI 调用 Host 的新能力 | 在拥有它的 Host 插件的 `src/protocol.ts` 登记方法，在 `src/rpc.ts` 写参数 schema 并经 `ctx.rpc` 注册处理函数；GUI 插件经 `ctx.host` 调用（[添加 RPC 方法](cookbook/adding-an-rpc-method.md)） |
| 让界面知道 Host 里的变化 | 在同一份 `src/protocol.ts` 登记通知，经 `ctx.rpc` 发出；GUI 插件的客户端模型订阅并更新 |
| 保存新的持久数据 | 在拥有它的 Host 插件里加表和迁移（`src/migrations/`），经 `ctx.storage` 读写；别的插件经它的服务访问，不直接查表 |
| 保存一个应用级的小设置 | 在拥有它的插件里声明设置键、schema 和默认值，经 `ctx.settings` 读写。Host 插件的键是 `<插件名>.<名字>`，桌面 GUI 插件的键是 `view.<插件名>.<名字>`（[存储](subsystems/storage.md#设置)） |
| 保存密钥 | 密钥随所属对象的方法进入 Host，由 `ctx.credentials` 保存；不进数据库、日志、会话事件和导出 JSON，常规列表与通知不含明文，仅用户主动查看或复制时经按需 RPC 单次解密 |
| 让某件事在重开后还在 | 会话里发生的事：追加会话事件。其他：存进所属 Host 插件的表 |
| 让模型看到一种新的输入 | 先在 `sessions` 里加会话事件类型，再让上下文构建读它 |
| 加一块界面 | 写一个桌面 GUI 插件，往已有插槽注册（[添加桌面插件](cookbook/adding-a-desktop-plugin.md)） |
| 加一个设置页 | 往 `settings.page` 注册 |
| 在标题栏、侧栏、主区、输入区加东西 | 往对应插槽注册；没有合适的插槽，就在拥有该区域的 GUI 插件里声明一个 |
| 渲染一种新的条目 | 往 `conversation.item` 按条目类型注册 |
| 加一个能由按钮、菜单、快捷键触发的操作 | 在 `ctx.commands` 注册命令，快捷键绑定到命令 |
| 加界面文案 | 写进所属 GUI 插件的词典，经 `ctx.i18n` 取 |
| 用到需要窗口的系统能力 | 在 `apps/desktop` 的 preload 加接口，主进程校验每次调用的参数；由桌面插件 `native` 包进 `ctx.native` |
| 让 Host 用到平台才有的能力 | 在平台连接上加 `platform/*` 方法：`apps/desktop` 的主进程实现，Host 插件 `platform` 暴露成服务；这个方法每个平台的应用都要实现 |
| 让几个插件共用运行时代码 | 放进 `packages/`；插件之间不互相 import 运行时代码。例如桌面各插件的客户端模型共用的可观察原语在 [`@sokami/store`](../packages/store/README.md) |
| 换一个实现或停用一块功能 | 改组合里的条目，不改使用者 |

找不到合适位置时，先看 DSH 的[同名表格](../.references/dsh/docs/architecture.zh.md)和对应实现，再决定是加扩展点还是加插件。

### v0.2 起

| 要做的事 | 做法 |
|---|---|
| 加一个 Agent 工具 | 写一个 Host 插件，注册到 `ctx.tools`；它的结果卡片由桌面插件往 `conversation.item` 注册（[工具与 Agent 循环](../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)） |
| 改变 Agent 的请求、工具执行或轮次行为 | 监听 `sessions` 发出的拦截事件，不直接改循环 |
| 让某个操作先经用户同意 | 工具在定义里声明这次调用要访问什么，由 Host `permissions` 判定，需要时由它询问；工具不自己弹确认（[确认与权限](../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md)） |

## 各平台怎么共用

Host 插件各平台共用，GUI 各平台各写各的，平台连接由各平台的应用实现。

| 部分 | Windows 桌面 | Android（提案） |
|---|---|---|
| Host 入口与 Host 插件 | `apps/host` 加 `plugins/host/*`，跑在 `utilityProcess` 里 | 同一份代码，由 Kotlin 应用承载，Node 跑在 Android 的原生环境里；是子进程还是嵌入应用进程，由探针决定 |
| 平台连接的另一端 | `apps/desktop` 的主进程 | `apps/android` 的 Kotlin 应用 |
| 连接的传输 | Electron 的 MessagePort | 随承载方式而定：子进程时是 stdio，嵌入时是进程内的通道 |
| GUI | `plugins/desktop/*`：React，在渲染进程的 Cordis 上下文里 | `plugins/android/`：Kotlin 与 Jetpack Compose 的 Gradle 模块，编译期装配，不在 Cordis 里 |
| 视觉系统 | [`packages/ui-desktop`](../packages/ui-desktop/README.md) | Android 自己的 UI 模块 |
| 需要窗口的系统能力 | preload 接口，经桌面插件 `native` | 在 Android 界面一侧实现 |

- Host 插件只用 Node API，不碰 Electron、DOM、React，所以换平台不用改。
- 各平台的 GUI 消费同一套 Host 协议：契约是各 Host 插件的 `src/protocol.ts`，Android 的 Kotlin 类型由它生成。协议变了，每个平台的 GUI 都要跟着改。
- 手机的系统能力（文件、无障碍、通知、ADB）由 Kotlin 应用经平台连接提供给 Host，成为普通的工具；这组消息还是提案，不在现行协议里。
- 平台连接的方法在各平台含义相同：`platform/credential/encrypt`、`platform/credential/decrypt`、Host 报告启动失败的 `host/startFailed`，以及平台发给 Host 的 `host/shutdown`。启动参数（各数据目录的路径、应用版本、用户补丁）的内容也相同，交付方式随传输而定。平台一侧只做无状态的加解密，密文文件由 Host 的 `credentials` 读写。
- 名称、状态、文案各平台一致，布局和控件用各平台自己的方式（[设计](design/README.md)）。

Android 一列是提案，没有任何一部分在设备上运行过。定位、各项决定的状态、探针和对现在的要求见 [Android 提案](../.agents/notes/proposed/architecture/2026-11-16-android.md)。

## 子系统页

| 页面 | 内容 |
|---|---|
| [索引](subsystems/README.md) | 各页讲什么；什么写在子系统页、什么写在插件 README |
| [插件体系](subsystems/plugins.md) | Cordis 的概念、Host 插件与 GUI 插件的划分、服务、事件、组合、配置、外部插件与信任 |
| [通信协议](subsystems/protocol.md) | GUI 连接与平台连接、握手、命名、请求与通知、订阅、错误、并发修改、取消 |
| [存储](subsystems/storage.md) | 数据目录、SQLite、迁移、会话事件表、凭据、设置键 |
| [会话](subsystems/sessions.md) | 会话、轮次、步骤、条目；会话事件；发送、停止、失败与重试、重开；上下文的构成；草稿 |
| [模型层](subsystems/models.md) | 模型服务与模型、适配器、请求入口与流事件、助手输出、错误分类 |
| [桌面 GUI](subsystems/desktop-gui.md) | 界面的三层、插槽、store 与客户端模型、命令、词典 |
| [安全](subsystems/security.md) | 信任边界、渲染进程基线、凭据、依赖、网络 |

分步做法在 [cookbook](cookbook/README.md)，代码规范在 [conventions.md](conventions.md)，环境与命令在 [development.md](development.md)。
