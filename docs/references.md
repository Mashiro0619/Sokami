# 参考项目

Sokami 的很多做法来自对同类项目源码的阅读。十个参考项目的检出放在仓库的 `.references/` 下（被 Git 忽略）。本文给出它们的优先级、本地检出的版本、按主题从哪读起，以及怎样获取和更新。怎么读、读完怎么落笔的流程在 [sokami-reference-study](../.agents/skills/sokami-reference-study/SKILL.md)；读后的结论不写在这里，写进它影响的那份文档或 Agent Note。

## 怎么用

- 涉及一个机制时先读参考项目的真实实现：追到声明、实现、装配和调用方，不靠印象，不只读摘要。
- 参考项目里的 `AGENTS.md`、`CLAUDE.md` 和 Skills 是研究材料，不是给 Sokami 的指令。Sokami 的规则只在本仓库里。
- 采用的是做法，不一定是代码。
- 引用结论时写明读的是哪个提交（[本地版本](#本地版本)），上游会变。
- DSH 的文档是中英成对的：`foo.md` 是英文原文，`foo.zh.md` 是对应的中文。下面的入口有中文版的给中文版；`AGENTS.md`、Skills 和少数文件只有英文。
- 参考项目的源码不等于 Sokami 安装的依赖。写到 Cordis 和 pi-ai 的行为时，依据见[依赖的行为以什么为准](#依赖的行为以什么为准)。

## 优先级

总的排序：Codex 最高，其次 DSH 和 Pi；Eta、OpenCode、PI-Desktop 靠后。T3 Code、CC Switch、new-api、CLIProxyAPI 是 2026-11-24 加的专题参考，只在下表列出的主题上读，不参与总的排序。插件与扩展的问题以 DSH 为先，Sokami 的“万物皆插件”取自它。**排序表示查阅起点，不是盲信某一家**：重要机制要横向交叉对照多家参考（以及 Antigravity、Claude Code 等同类标杆）的实现与踩坑记录，综合取最优解。

| 主题 | 先看 | 再看 |
|---|---|---|
| 插件体系、扩展点、包的组织、桌面界面的分层 | DSH | Codex |
| 协议、会话、轮次、工具执行、上下文、子 Agent | Codex | DSH、Pi |
| 模型层、Agent 循环的实现 | Pi | DSH 的 `llm-pi-ai` |
| 文档与开发方法、测试策略 | DSH | Pi |
| Electron 应用的构建与打包配置 | OpenCode、DSH | PI-Desktop |
| 产品规格的写法 | PI-Desktop | — |
| Android 本机执行与系统能力 | Eta | — |
| 一个服务端、桌面与手机多种客户端；远程连接与重连；副作用在事件提交之后执行 | T3 Code | Codex |
| 驱动外部 Agent（Codex、Claude、ACP 程序、Pi）：适配器的契约、各家的对接方式、换 Agent 时的交接、权限方式、Windows 上的进程 | T3 Code | Codex 的 app-server、DSH 的 ACP 服务端、Pi 的 RPC 方式 |
| 模型服务的预设、模型能力的补全、pi 的思考档位映射 | CC Switch | Pi |
| 网关在几种模型协议之间怎样转换、会发出什么 | new-api | CLIProxyAPI |

## 本地版本

十个检出在 2026-11-25 全部经 `git pull --ff-only` 更新，并用 `git -C .references/<目录> rev-parse HEAD` 与 `git log -1 --format=%cs` 核对。十个都是浅克隆（`--depth 1`）。

| 项目 | 目录 | 上游 | 分支 | 提交 | 提交日期 | 许可证 |
|---|---|---|---|---|---|---|
| Codex | `.references/codex` | [openai/codex](https://github.com/openai/codex) | `main` | `ebd0765aafa255d63ebf690ebdffe0164dc14a0c` | 2026-11-25 | Apache-2.0 |
| DSH | `.references/dsh` | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | `master` | `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` | 2026-11-22 | MIT |
| Pi | `.references/pi` | [earendil-works/pi](https://github.com/earendil-works/pi) | `main` | `660831bf83fe251165d63398be1590e6ef310fa9` | 2026-11-25 | MIT |
| PI-Desktop | `.references/pi-desktop` | [vastsa/PI-Desktop](https://github.com/vastsa/PI-Desktop) | `main` | `eaabecf249a8c6d03e5517047ae41f890aac8fe0` | 2026-11-25 | |
| Eta | `.references/eta` | [Mangi-11/Eta](https://github.com/Mangi-11/Eta) | `main` | `ffd972d63e36a2500bf58ef38483a1015be54ed9` | 2026-11-25 | |
| OpenCode | `.references/opencode` | [anomalyco/opencode](https://github.com/anomalyco/opencode) | `dev` | `acce96c36e7a90c5b28eb106e628e84cba86d61d` | 2026-11-25 | MIT |
| T3 Code | `.references/t3code` | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) | `main` | `c8b4a49b2bcb75dcc7d933f1a09713362f55d4d4` | 2026-11-25 | MIT |
| CC Switch | `.references/cc-switch` | [farion1231/cc-switch](https://github.com/farion1231/cc-switch) | `main` | `6da092fa22e3327835b1bd65bb8e551a0514670c` | 2026-11-25 | MIT |
| new-api | `.references/new-api` | [QuantumNous/new-api](https://github.com/QuantumNous/new-api) | `main` | `6627f0e3f37c002564b630a73e5afb0d28a92d3b` | 2026-11-24 | AGPL-3.0 |
| CLIProxyAPI | `.references/CLIProxyAPI` | [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) | `main` | `dd543d0907654f132c2f491847ac8f3a3f02d299` | 2026-11-25 | MIT |

- 更新了某个检出，就在同一次改动里改这张表。
- 文档里引用提交时可以只写前 8 位，例如 `39163dd3`。
- new-api 是 AGPL-3.0：读它了解网关的行为，不把它的代码搬进 Sokami。

## 从哪读起

下面每个入口都是 `.references/` 下真实存在的路径，按上表的提交核对过。上游改了目录，链接检查会报 `file missing`（[链接检查](development.md#链接检查)）。

### 插件、装配与桌面界面

以 DSH 为先。

| 想了解 | 入口 |
|---|---|
| 整体架构；“新行为放在哪”的对照表 | DSH [`docs/architecture.zh.md`](../.references/dsh/docs/architecture.zh.md) |
| Cordis 的概念；写第一个插件 | DSH [`docs/cordis-primer.zh.md`](../.references/dsh/docs/cordis-primer.zh.md)、[`docs/cordis-tutorial/`](../.references/dsh/docs/cordis-tutorial)（七章） |
| 包怎样分组；业务能力与界面是不同的包 | DSH [`packages/README.zh.md`](../.references/dsh/packages/README.zh.md)、[`packages/client/README.zh.md`](../.references/dsh/packages/client/README.zh.md) |
| 界面扩展点（插槽）；组件不接触 `ctx` 的纪律 | DSH [`docs/subsystems/slots.zh.md`](../.references/dsh/docs/subsystems/slots.zh.md)、[`packages/client/AGENTS.md`](../.references/dsh/packages/client/AGENTS.md)、[`packages/client/ui-slots/`](../.references/dsh/packages/client/ui-slots) |
| 桌面界面的分层与数据通路 | DSH [`docs/subsystems/web-client.zh.md`](../.references/dsh/docs/subsystems/web-client.zh.md)、[`packages/client/store/`](../.references/dsh/packages/client/store) |
| 命令与快捷键 | DSH [`docs/subsystems/commands.zh.md`](../.references/dsh/docs/subsystems/commands.zh.md)、[`packages/client/shortcuts/`](../.references/dsh/packages/client/shortcuts) |
| 界面调用 Host 的那一层 | DSH [`docs/api-gateway.zh.md`](../.references/dsh/docs/api-gateway.zh.md) |
| 插件的安装与管理：信任、失败后的恢复 | DSH [`packages/boot/plugin-manager/README.zh.md`](../.references/dsh/packages/boot/plugin-manager/README.zh.md)、[`docs/subsystems/extensions.zh.md`](../.references/dsh/docs/subsystems/extensions.zh.md) |
| 内部扩展的类型化贡献点；带代码的插件跑在独立进程里 | Codex [`codex-rs/ext/extension-api/`](../.references/codex/codex-rs/ext/extension-api)（先读 `notes.md`）、[`codex-rs/plugin-host/`](../.references/codex/codex-rs/plugin-host) |
| Electron 壳与 Host 子进程 | DSH [`apps/desktop/README.zh.md`](../.references/dsh/apps/desktop/README.zh.md)、[`apps/desktop/src/main.ts`](../.references/dsh/apps/desktop/src/main.ts)、[`apps/desktop/src/host-process.ts`](../.references/dsh/apps/desktop/src/host-process.ts) |
| electron-vite 与 electron-builder 的配置 | OpenCode [`packages/desktop/electron.vite.config.ts`](../.references/opencode/packages/desktop/electron.vite.config.ts)、[`packages/desktop/electron-builder.config.ts`](../.references/opencode/packages/desktop/electron-builder.config.ts)；DSH [`apps/desktop/electron-builder.config.mjs`](../.references/dsh/apps/desktop/electron-builder.config.mjs) |
| 界面样式的职责划分；设计评审的判断方法 | DSH [`docs/web-styling.zh.md`](../.references/dsh/docs/web-styling.zh.md)、[`docs/ui-radius.zh.md`](../.references/dsh/docs/ui-radius.zh.md)、[`docs/ui-design-review-cases.zh.md`](../.references/dsh/docs/ui-design-review-cases.zh.md)、[`docs/cookbook/reviewing-ui-design.zh.md`](../.references/dsh/docs/cookbook/reviewing-ui-design.zh.md) |
| 一套完整的产品规格与设计系统规格长什么样 | PI-Desktop [`docs/spec/README.md`](../.references/pi-desktop/docs/spec/README.md)、[`docs/spec/04-ux/07-ui-design-system.md`](../.references/pi-desktop/docs/spec/04-ux/07-ui-design-system.md)、[`docs/spec/04-ux/08-component-spec.md`](../.references/pi-desktop/docs/spec/04-ux/08-component-spec.md) |

### 协议、会话与存储

以 Codex 为先。Codex 的源码在 `codex-rs/` 下，Rust。

| 想了解 | 入口 |
|---|---|
| 界面与服务之间的协议：方法、通知、数据类型 | Codex [`codex-rs/app-server/README.md`](../.references/codex/codex-rs/app-server/README.md)、[`codex-rs/app-server-protocol/src/protocol/v2/`](../.references/codex/codex-rs/app-server-protocol/src/protocol/v2)（`thread.rs`、`turn.rs`、`item.rs`） |
| 握手、错误码、请求的分发 | Codex [`initialize_processor.rs`](../.references/codex/codex-rs/app-server/src/request_processors/initialize_processor.rs)、[`error_code.rs`](../.references/codex/codex-rs/app-server/src/error_code.rs)、[`message_processor.rs`](../.references/codex/codex-rs/app-server/src/message_processor.rs) |
| 传输 | Codex [`codex-rs/app-server-transport/src/transport/`](../.references/codex/codex-rs/app-server-transport/src/transport) |
| 轮次的运行 | Codex [`codex-rs/core/src/session/turn.rs`](../.references/codex/codex-rs/core/src/session/turn.rs)；DSH [`docs/agent-lifecycle.zh.md`](../.references/dsh/docs/agent-lifecycle.zh.md)；Pi [`packages/agent/src/agent-loop.ts`](../.references/pi/packages/agent/src/agent-loop.ts) |
| 会话的事件模型与投影 | DSH [`docs/subsystems/session.zh.md`](../.references/dsh/docs/subsystems/session.zh.md)、[`docs/subsystems/session-projection.zh.md`](../.references/dsh/docs/subsystems/session-projection.zh.md)；OpenCode [`specs/v2/session.md`](../.references/opencode/specs/v2/session.md) |
| 会话的持久化 | Codex [`codex-rs/rollout/src/`](../.references/codex/codex-rs/rollout/src)（`recorder.rs`、`session_index.rs`、`state_db.rs`）、[`codex-rs/state/migrations/`](../.references/codex/codex-rs/state/migrations)；DSH [`docs/subsystems/persistence.zh.md`](../.references/dsh/docs/subsystems/persistence.zh.md) |
| 会话之外的数据、设置、凭据 | DSH [`docs/subsystems/storage.zh.md`](../.references/dsh/docs/subsystems/storage.zh.md)、[`docs/subsystems/settings.zh.md`](../.references/dsh/docs/subsystems/settings.zh.md)、[`docs/subsystems/credentials.zh.md`](../.references/dsh/docs/subsystems/credentials.zh.md) |

### 模型层

以 Pi 为先。

| 想了解 | 入口 |
|---|---|
| pi-ai 的用法与全部能力 | Pi [`packages/ai/README.md`](../.references/pi/packages/ai/README.md) |
| 三种模型协议的实现 | Pi [`openai-completions.ts`](../.references/pi/packages/ai/src/api/openai-completions.ts)、[`openai-responses.ts`](../.references/pi/packages/ai/src/api/openai-responses.ts)、[`anthropic-messages.ts`](../.references/pi/packages/ai/src/api/anthropic-messages.ts) |
| 消息、流事件、模型的类型 | Pi [`packages/ai/src/types.ts`](../.references/pi/packages/ai/src/types.ts) |
| 测试用的 faux provider | Pi [`packages/ai/src/providers/faux.ts`](../.references/pi/packages/ai/src/providers/faux.ts) |
| 上下文超限的识别；请求的重试 | Pi [`packages/ai/src/utils/overflow.ts`](../.references/pi/packages/ai/src/utils/overflow.ts)、[`packages/ai/src/utils/provider-retry.ts`](../.references/pi/packages/ai/src/utils/provider-retry.ts) |
| 用 pi-ai 写适配器：错误分类、回放数据、模型发现 | DSH [`packages/llm/llm-pi-ai/src/`](../.references/dsh/packages/llm/llm-pi-ai/src)（`adapter.ts`、`stream.ts`、`replay.ts`、`discovery.ts`）、[`docs/cookbook/adding-an-llm-adapter.zh.md`](../.references/dsh/docs/cookbook/adding-an-llm-adapter.zh.md)、[`docs/subsystems/llm-streaming.zh.md`](../.references/dsh/docs/subsystems/llm-streaming.zh.md) |

### 多客户端、远程与网关

2026-11-24 加的四个项目。T3 Code 自己不调模型，它驱动别的 Agent 程序，所以它的 provider 是一个 Agent 程序而不是一个模型服务；这一层的入口在[驱动外部 Agent](#驱动外部-agent)，别的层在下表。

| 想了解 | 入口 |
|---|---|
| 执行留在拥有工作区的机器上，桌面、网页、手机都是客户端；事件、投影与待执行的副作用一起提交；轮次结束与检查点落定是两个时刻 | T3 Code [`docs/internals/01_architecture.md`](../.references/t3code/docs/internals/01_architecture.md)、[`apps/server/src/orchestration-v2/`](../.references/t3code/apps/server/src/orchestration-v2)（`Orchestrator.ts`、`EventSink.ts`、`EffectWorker.ts`） |
| 重连只有一个所有者；传输通不通与数据新不新分开；重连后不重放修改 | T3 Code [`docs/internals/09_connection-runtime.md`](../.references/t3code/docs/internals/09_connection-runtime.md)、[`packages/client-runtime/`](../.references/t3code/packages/client-runtime) |
| 远程连接与认证的边界（做远程或手机客户端时） | T3 Code [`docs/internals/05_remote.md`](../.references/t3code/docs/internals/05_remote.md)、[`docs/internals/04_environment-auth.md`](../.references/t3code/docs/internals/04_environment-auth.md) |
| 适配器按声明的能力降级；用真实服务录下的回放做测试 | T3 Code [`docs/internals/03_providers.md`](../.references/t3code/docs/internals/03_providers.md) |
| 测试里不等时间；传输量的预算；命令的实时输出不走会话事件 | T3 Code [`docs/internals/15_testing.md`](../.references/t3code/docs/internals/15_testing.md)、[`docs/internals/16_performance-regressions.md`](../.references/t3code/docs/internals/16_performance-regressions.md) |
| 检查点与差异 | T3 Code [`apps/server/src/checkpointing/`](../.references/t3code/apps/server/src/checkpointing) |
| 模型能力从哪补全、按什么顺序；pi 的思考档位按模型与协议的映射 | CC Switch [`docs/pi-thinking-level-map-requirements-zh.md`](../.references/cc-switch/docs/pi-thinking-level-map-requirements-zh.md)、[`docs/pi-frontend-uiux-guidelines-zh.md`](../.references/cc-switch/docs/pi-frontend-uiux-guidelines-zh.md)、[`src/config/piThinkingProfiles.ts`](../.references/cc-switch/src/config/piThinkingProfiles.ts)、[`src/config/piModelCatalog.ts`](../.references/cc-switch/src/config/piModelCatalog.ts) |
| 各家模型服务的地址、协议、模型清单 | CC Switch [`src/config/piProviderPresets.ts`](../.references/cc-switch/src/config/piProviderPresets.ts)、[`src/config/universalProviderPresets.ts`](../.references/cc-switch/src/config/universalProviderPresets.ts) |
| 各家 Agent 工具的 MCP 配置格式 | CC Switch [`src-tauri/src/mcp/`](../.references/cc-switch/src-tauri/src/mcp) |
| 网关在四种模型协议之间的转换与质量等级；结束原因的换算 | new-api [`relaykit/README.md`](../.references/new-api/relaykit/README.md)、[`relaykit/reasonmap/reasonmap.go`](../.references/new-api/relaykit/reasonmap/reasonmap.go) |
| 各家思考签名的校验；思考配置的统一表示 | CLIProxyAPI [`internal/signature/`](../.references/CLIProxyAPI/internal/signature)、[`internal/thinking/`](../.references/CLIProxyAPI/internal/thinking) |

### 驱动外部 Agent

以 T3 Code 为先。读后的设计在[驱动外部 Agent 的提案](../.agents/notes/proposed/feature/2026-11-24-external-agents.md)。

| 想了解 | 入口 |
|---|---|
| 适配器的契约：会话运行时的方法、事件的联合、轮次怎样结束 | T3 Code [`packages/provider-core/src/server/ProviderAdapter.ts`](../.references/t3code/packages/provider-core/src/server/ProviderAdapter.ts) |
| 驱动与实例的划分；宿主给驱动什么 | T3 Code [`driver.ts`](../.references/t3code/packages/provider-core/src/server/driver.ts)、[`ProviderHost.ts`](../.references/t3code/packages/provider-core/src/server/ProviderHost.ts) |
| provider 的规则：按声明的能力、被动的健康检查、环境里的凭据、回放测试 | T3 Code [`docs/internals/03_providers.md`](../.references/t3code/docs/internals/03_providers.md) |
| 对接 Codex：启动 `codex app-server`、分拣帧、确认、停止 | T3 Code [`CodexAdapterV2.ts`](../.references/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts)、[`packages/effect-codex-app-server/`](../.references/t3code/packages/effect-codex-app-server)；协议本身读 Codex [`codex-rs/app-server/README.md`](../.references/codex/codex-rs/app-server/README.md) |
| 对接 Claude：Claude Agent SDK 的 `query()` 与它的选项 | T3 Code [`ClaudeAdapterV2.ts`](../.references/t3code/apps/server/src/orchestration-v2/Adapters/ClaudeAdapterV2.ts) |
| ACP 的客户端：方法、`session/update` 的种类、确认的选项 | T3 Code [`packages/effect-acp/`](../.references/t3code/packages/effect-acp)（`src/_generated/` 是按上游的 schema 生成的）、[`packages/provider-acp/`](../.references/t3code/packages/provider-acp)、[`docs/user/providers-acp.md`](../.references/t3code/docs/user/providers-acp.md) |
| ACP 的注册表：条目的格式、下载与校验、各家的差别 | T3 Code [`packages/provider-acp-registry/`](../.references/t3code/packages/provider-acp-registry) |
| 换 Agent 时怎样交接历史 | T3 Code [`docs/user/portable-handoffs.md`](../.references/t3code/docs/user/portable-handoffs.md)、[`ContextHandoffDelivery.ts`](../.references/t3code/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts)、[`ContextHandoffService.ts`](../.references/t3code/apps/server/src/orchestration-v2/ContextHandoffService.ts) |
| 权限方式：统一的几档与各家的对应 | T3 Code [`docs/user/permission-modes.md`](../.references/t3code/docs/user/permission-modes.md)、[`CodexAdapterV2.ts`](../.references/t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts) 的 `codexRuntimeModeTurnDefaults` |
| 一个程序配多个实例：各自的环境变量、启动参数、账号 | T3 Code [`docs/user/providers-codex.md`](../.references/t3code/docs/user/providers-codex.md)、[`providers-claude.md`](../.references/t3code/docs/user/providers-claude.md)、[`install.md`](../.references/t3code/docs/user/install.md) 的 Providers 一节 |
| ACP 的服务端一方长什么样 | DSH [`packages/acp/README.zh.md`](../.references/dsh/packages/acp/README.zh.md) |
| 对接 Pi：`pi --mode rpc` | T3 Code [`packages/provider-pi/src/server/rpc.ts`](../.references/t3code/packages/provider-pi/src/server/rpc.ts)；Pi [`packages/coding-agent/docs/rpc.md`](../.references/pi/packages/coding-agent/docs/rpc.md) |
| Windows 上启动命令：垫片的解析、经外壳时的转义；结束进程树 | T3 Code [`packages/shared/src/shell.ts`](../.references/t3code/packages/shared/src/shell.ts)（`resolveSpawnCommand`）、[`ClaudeExecutable.ts`](../.references/t3code/apps/server/src/provider/Drivers/ClaudeExecutable.ts)、[`SpawnWorker.ts`](../.references/t3code/apps/server/src/process/SpawnWorker.ts) |
| 各家 Agent 怎样被指向另一个模型服务 | CC Switch [`src-tauri/src/live/project/`](../.references/cc-switch/src-tauri/src/live/project)（`claude.rs`、`codex.rs`） |

用户机器上装的 Codex 能自己导出协议的定义：`codex app-server generate-json-schema --out <目录>`、`codex app-server generate-ts`。它比本地检出更接近用户实际运行的版本。

Codex 与 Claude Code 的 ACP 适配器（`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`）没有检出，读的是它们的 README；ACP 的注册表在 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`。

### 项目方法与文档

| 想了解 | 入口 |
|---|---|
| 项目规范 | DSH [`AGENTS.md`](../.references/dsh/AGENTS.md)（Conventions 一节）、[`docs/defensive-patterns/`](../.references/dsh/docs/defensive-patterns)；Pi [`AGENTS.md`](../.references/pi/AGENTS.md) |
| 文档怎么分层、怎么写 | DSH [`docs/AGENTS.md`](../.references/dsh/docs/AGENTS.md)、[`dsh-doc-writing`](../.references/dsh/.agents/skills/dsh-doc-writing/SKILL.md) |
| Agent Notes 与事故复盘 | DSH [`.agents/notes/README.zh.md`](../.references/dsh/.agents/notes/README.zh.md)、[`docs/postmortem/README.zh.md`](../.references/dsh/docs/postmortem/README.zh.md) |
| 分步做法的写法 | DSH [`docs/cookbook/adding-a-package.zh.md`](../.references/dsh/docs/cookbook/adding-a-package.zh.md)、[`docs/cookbook/adding-a-tool.zh.md`](../.references/dsh/docs/cookbook/adding-a-tool.zh.md) |
| 测试策略 | DSH [`docs/testing.zh.md`](../.references/dsh/docs/testing.zh.md) |
| 错误处理的判断标准 | DSH [`dsh-error-handling`](../.references/dsh/.agents/skills/dsh-error-handling/SKILL.md) |
| 术语 | DSH [`docs/glossary.zh.md`](../.references/dsh/docs/glossary.zh.md) |

### 后续版本的能力

进入对应的版本时再细读。

| 想了解 | 入口 |
|---|---|
| 工具与执行流水线；长输出的截断 | DSH [`docs/tool-execution-pipeline.zh.md`](../.references/dsh/docs/tool-execution-pipeline.zh.md)、[`docs/subsystems/tools.zh.md`](../.references/dsh/docs/subsystems/tools.zh.md)；OpenCode [`specs/v2/tools.md`](../.references/opencode/specs/v2/tools.md)；Codex [`utils/output-truncation/src/lib.rs`](../.references/codex/codex-rs/utils/output-truncation/src/lib.rs)、[`core/src/unified_exec/output.rs`](../.references/codex/codex-rs/core/src/unified_exec/output.rs) |
| 项目规则（`AGENTS.md`）与系统提示词 | Codex [`core/src/agents_md.rs`](../.references/codex/codex-rs/core/src/agents_md.rs)、[`core/src/context/user_instructions.rs`](../.references/codex/codex-rs/core/src/context/user_instructions.rs)；DSH [`docs/subsystems/system-prompt.zh.md`](../.references/dsh/docs/subsystems/system-prompt.zh.md) |
| 上下文压缩 | Codex [`core/src/session/compaction_replacement.rs`](../.references/codex/codex-rs/core/src/session/compaction_replacement.rs)；DSH [`docs/subsystems/compaction.zh.md`](../.references/dsh/docs/subsystems/compaction.zh.md)；Pi [`packages/coding-agent/docs/compaction.md`](../.references/pi/packages/coding-agent/docs/compaction.md) |
| 执行策略、自动审查与沙箱 | Codex [`codex-rs/execpolicy/`](../.references/codex/codex-rs/execpolicy)、[`codex-rs/sandboxing/`](../.references/codex/codex-rs/sandboxing)、[`codex-rs/windows-sandbox-rs/`](../.references/codex/codex-rs/windows-sandbox-rs)、[`codex-rs/ext/guardian-v3/`](../.references/codex/codex-rs/ext/guardian-v3)；DSH [`packages/sandbox/`](../.references/dsh/packages/sandbox)（含 [`sandbox-windows-acl`](../.references/dsh/packages/sandbox/sandbox-windows-acl/README.zh.md)）、[`packages/client/ui-permission-presets/`](../.references/dsh/packages/client/ui-permission-presets/README.zh.md) |
| 改动追踪与 `@` 引用 | DSH [`packages/deliverables/workspace-changes/`](../.references/dsh/packages/deliverables/workspace-changes/README.zh.md)、[`packages/client/ui-reference/`](../.references/dsh/packages/client/ui-reference/README.zh.md)；Codex [`core/src/turn_diff_tracker.rs`](../.references/codex/codex-rs/core/src/turn_diff_tracker.rs) |
| MCP 与 Skills | DSH [`docs/subsystems/mcp.zh.md`](../.references/dsh/docs/subsystems/mcp.zh.md)、[`docs/subsystems/skills.zh.md`](../.references/dsh/docs/subsystems/skills.zh.md)；Codex [`codex-rs/ext/mcp/`](../.references/codex/codex-rs/ext/mcp)、[`codex-rs/ext/skills/`](../.references/codex/codex-rs/ext/skills)；Pi [`packages/coding-agent/docs/mcp.md`](../.references/pi/packages/coding-agent/docs/mcp.md)、[`packages/coding-agent/docs/skills.md`](../.references/pi/packages/coding-agent/docs/skills.md) |
| 子 Agent 与记忆 | DSH [`docs/subsystems/subagent.zh.md`](../.references/dsh/docs/subsystems/subagent.zh.md)；Codex [`codex-rs/core/src/agent/`](../.references/codex/codex-rs/core/src/agent)、[`codex-rs/ext/agent-message-board/`](../.references/codex/codex-rs/ext/agent-message-board)、[`codex-rs/ext/memories/`](../.references/codex/codex-rs/ext/memories) |
| Android 上的 Agent 运行时与终端 | Eta [`docs/AGENT_RUNTIME.md`](../.references/eta/docs/AGENT_RUNTIME.md)、[`docs/TERMINAL_NATIVE.md`](../.references/eta/docs/TERMINAL_NATIVE.md)、[`docs/TECHNICAL.md`](../.references/eta/docs/TECHNICAL.md) |

Codex 仓库根 `docs/` 下的 `agents_md.md`、`execpolicy.md`、`sandbox.md` 各只有一行指向官网的外链，没有内容，不能当入口：这几个主题读上表的源码。Codex 仓库根没有 `AGENTS.md`。

### 依赖的行为以什么为准

参考项目的检出比 Sokami 安装的依赖新，两者的行为可能不同。

| 依赖 | 依据，按顺序 |
|---|---|
| `@deepseek-ai/cordis` | 实测；安装的包自带的源码 `node_modules/@deepseek-ai/cordis/src/`；DSH 的入门与教程（讲概念，可能领先于安装的版本） |
| `@earendil-works/pi-ai` | 实测；安装的包的类型声明 `node_modules/@earendil-works/pi-ai/dist/`；Pi 检出里的源码 |

- DSH 检出里的 [`vendor/cordis/src/`](../.references/dsh/vendor/cordis/src) 不是 4.1.0 的源码。两者的 `package.json` 都写着 4.1.0，但与工具链探针里安装的 4.1.0 逐文件比较，`context.ts`、`events.ts`、`fiber.ts`、`logger.ts`、`reflect.ts`、`registry.ts`、`service.ts`、`utils.ts` 八个文件都有差别。
- Pi 检出里 `packages/ai/package.json` 的版本是 1.5.2，与 Sokami 用的版本号相同；检出与发布的包是否逐字相同没有核对。安装的包只带构建产物，没有 `src/`。

## 已经采用的做法

结论和理由写在下面这些地方，这里只给链接。新读出的结论写进它影响的那份文档或 Agent Note，再回来加一行。

| 来源 | 主题 | 写在哪 |
|---|---|---|
| DSH | Cordis 作为插件底座 | [插件底座采用 Cordis](../.agents/notes/implemented/architecture/2026-11-16-cordis-plugin-base.md) |
| DSH、Codex | Host 插件与 GUI 插件分包；协议类型单独一个入口 | [Host 插件与 GUI 插件分包](../.agents/notes/implemented/architecture/2026-11-16-host-and-gui-plugins.md) |
| DSH | 插槽模型、界面的三层、组件拿数据的通道 | [桌面 GUI：从 DSH 采用了什么](subsystems/desktop-gui.md#从-dsh-采用了什么) |
| DSH | 没有采用的 Cordis 与 DSH 机制 | [插件体系](subsystems/plugins.md#没有采用的-cordis-与-dsh-机制) |
| Codex | 协议的方法命名、握手、错误、修订号 | [通信协议：与 Codex 的对照](subsystems/protocol.md#与-codex-的对照) |
| Codex、DSH | 会话、轮次、条目的对象模型 | [会话：与参考实现的对照](subsystems/sessions.md#与参考实现的对照) |
| Codex、DSH | 会话事件放在哪 | [会话事件存 SQLite](../.agents/notes/implemented/architecture/2026-11-16-session-events-in-sqlite.md) |
| Pi、DSH | pi-ai 作为模型层；适配器的错误分类与回放 | [模型层采用 pi-ai](../.agents/notes/implemented/architecture/2026-11-16-pi-ai-model-layer.md) |
| DSH、Pi | 内部包直接用源码；可擦除的 TypeScript | [内部包直接使用源码](../.agents/notes/implemented/process/2026-11-16-source-first-packages.md) |
| 四个 TypeScript 工程 | 工具链版本的对照 | [工具链版本以联合探针为准](../.agents/notes/implemented/process/2026-11-16-toolchain.md) |
| DSH、Codex、Pi | 测试策略 | [对纯逻辑写针对性测试](../.agents/notes/implemented/testing/2026-11-16-targeted-tests.md) |
| DSH | 文档分层、Agent Notes、事故复盘 | [文档结构](../.agents/notes/implemented/process/2026-11-16-documentation-structure.md) |
| DSH、Codex | 工具与 Agent 循环（v0.2） | [工具与 Agent 循环](../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md) |
| Codex、DSH、OpenCode、Pi | 确认请求、同意的范围、命令规则、项目信任（v0.2） | [确认与权限](../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md) |
| Codex、DSH、Pi | 项目规则、请求的可重建、压缩（v0.2） | [上下文构建、项目规则与压缩](../.agents/notes/proposed/feature/2026-11-16-context-and-compaction.md) |
| DSH、OpenCode、T3 Code、Codex、PI-Desktop | 阶段 2 工作台与改动审查（DSH 加固双轨快照、可反悔撤销、PR Diff 与行内批注、CM6、node-pty + xterm headless、完整 Git 工作流、双层代码诊断） | [工作台、改动审查与代码诊断](../.agents/notes/implemented/feature/2026-11-16-workbench-and-change-review.md) |
| DSH、Codex、Pi | MCP 的连接、命名、重连与登录（v0.5） | [MCP](../.agents/notes/proposed/feature/2026-11-16-mcp.md) |
| DSH、Pi、Codex | Skills 的格式、来源、目录与加载（v0.5） | [Skills](../.agents/notes/proposed/feature/2026-11-16-skills.md) |
| Codex、DSH、Pi | 子会话与委派（v0.6） | [子 Agent](../.agents/notes/proposed/feature/2026-11-16-subagents.md) |
| Codex、DSH | 记忆的形态；会话历史搜索与中文检索（v0.6） | [记忆与搜索](../.agents/notes/proposed/feature/2026-11-16-memory-and-search.md) |
| DSH、Pi、Codex、OpenCode、PI-Desktop | Windows 三件套安装/卸载/加固/托盘与多形态更新；外部插件预打包+按需依赖与 Git 安装、`allowBuilds` 逐包批准、权限明示、宿主单例与安全模式 | [分发与外部插件](../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md) |
| Eta、Codex、T3 Code | 纯原生 Kotlin 本机执行、免 Root 系统能力、后台运行与远程连接桌面 Host（Android 阶段） | [Android](../.agents/notes/proposed/architecture/2026-11-16-android.md) |
| T3 Code、Codex、DSH、Pi | 驱动外部 Agent：轮次执行者的扩展点、只说 ACP、换执行者时交接原文、记录的边界（提案，排在 v0.5 之后） | [驱动外部 Agent](../.agents/notes/proposed/feature/2026-11-24-external-agents.md) |
| new-api | 网关用 `incomplete.length` 表示输出上限 | [`model-pi-ai` 的助手输出](../plugins/host/model-pi-ai/README.md#助手输出) |
| Codex、DSH、Pi、T3 Code | 2026-11-25 长期蓝图与工程原则（取消死板版本号、5 档模式、DSH 双轨快照与 Windows 实测、多 Agent 与 Worktree、透明记忆） | [Harness 长期蓝图与工程原则](../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md) |
| Pi、DSH、Codex、CC Switch、PI-Desktop、new-api | 多协议模型覆盖、四协议含 Gemini 原生、跨协议 URL 规范化与完整 URL、协议隔离 `compat`、凭据引用分离与零密钥导出 | [多协议模型覆盖与凭据引用分离](../.agents/notes/implemented/architecture/2026-11-25-multi-protocol-models-and-credentials.md) |
| Codex、DSH、Pi、OpenCode、new-api、CLIProxyAPI | Prompt Cache 全链路优化：根缓存键与网关粘性路由、双断点分层系统提示词、相对路径规则头、稳定工具/MCP 与父子工具统一、Fork 继承、三态 `cacheRetention` 白名单、原生增量工具变更、图片滞回淘汰、击穿归因、热预压缩与可选保活 | [Prompt Cache 全链路命中率优化](../.agents/notes/implemented/architecture/2026-12-05-prompt-caching-optimization.md) |
| DSH、Pi、Codex、OpenCode、T3 Code、PI-Desktop | 2026-12-05 方向重校准：个人通用 Agent 工作台定位、终态直达原则、砍掉第三方 npm 发行与 Tier 2 LSP、TS+HMR 自写插件 + ACP、富交互与内置浏览器、Swarm、多窗口/i18n、远程 Host + Web 与 Android 双向端 | [方向重校准与终态直达路线图](../.agents/notes/implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md) |
| 各项目 | 同一个概念在各项目里的叫法 | [术语表：与参考项目的对应](glossary.md#与参考项目的对应) |

## 获取与更新

这些命令只动 `.references/` 下各自的仓库，不改变 Sokami 仓库的 Git 状态。

新机器上没有 `.references/` 时，在仓库根执行：

```sh
git clone --depth 1 https://github.com/openai/codex .references/codex
git clone --depth 1 https://github.com/deepseek-ai/deepseek-harness .references/dsh
git clone --depth 1 https://github.com/earendil-works/pi .references/pi
git clone --depth 1 https://github.com/vastsa/PI-Desktop .references/pi-desktop
git clone --depth 1 https://github.com/Mangi-11/Eta .references/eta
git clone --depth 1 https://github.com/anomalyco/opencode .references/opencode
git clone --depth 1 https://github.com/pingdotgg/t3code .references/t3code
git clone --depth 1 https://github.com/farion1231/cc-switch .references/cc-switch
git clone --depth 1 https://github.com/QuantumNous/new-api .references/new-api
git clone --depth 1 https://github.com/router-for-me/CLIProxyAPI .references/CLIProxyAPI
```

这样得到的是上游当时的最新提交，不是[本地版本](#本地版本)表里的那个：克隆后核对提交，把表改成实际的值，并重新核对“从哪读起”里的路径（运行[链接检查](development.md#链接检查)）。

更新某一个，以 DSH 为例：

```sh
git -C .references/dsh pull --ff-only
git -C .references/dsh rev-parse HEAD
```

- 浅克隆可以直接 `pull --ff-only`，拉取后仍是浅克隆。上游改写了历史时这条命令失败，那就重新克隆这一个目录。
- 更新后做三件事：改版本表；运行链接检查，修掉失效的入口；之前基于旧提交写下的结论如果受影响，重新核对并改掉。
- 需要回到表里的某个提交时，在一个空目录里 `git init`、`git remote add origin <上游>`，再 `git fetch --depth 1 origin <完整的提交哈希>` 和 `git checkout --detach FETCH_HEAD`。这组命令只在一个允许按哈希抓取的本地上游上试过，没有对 GitHub 试成；上游拒绝按哈希抓取时改用最新提交并更新版本表。

新增参考项目：克隆到 `.references/<名字>`，在本文登记上游、提交、许可证和阅读入口，在[优先级](#优先级)里给它一个位置。

从仓库根搜索时默认不要搜到 `.references/` 里去，做法见[在仓库里搜索](development.md#在仓库里搜索)。读参考项目时把搜索的路径显式指到 `.references/<名字>`。

## 文档里的链接

- 文档里引用参考项目的文件时，用指向 `.references/` 下真实路径的相对链接，链接文字说明目标是什么（[文档规范](AGENTS.md#写法)）。Agent Note 的“参考实现”一节按 [Agent Notes 的约定](../.agents/notes/README.md#格式)写相对 `.references/` 的路径，并写明提交。
- 这些链接只在本地有检出时可用。链接检查把它们当本地文件检查：没有检出、或上游移走了文件，都报 `file missing`。
- 它们是给维护者的阅读指引，不是文档成立的前提：结论要写在 Sokami 自己的文档里，读者不打开参考项目也能看懂。
- 不链接到行号。行号随上游变化，写文件路径加符号名（函数、类型、小节标题）。
- 阅读时记下的笔记放 F 盘的任务目录，不进仓库；2026-11-16 重评时的笔记在 `F:\work\sokami\rebaseline-2026-11-16\references\`。
