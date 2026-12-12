# 参考项目

Sokami 的很多做法与可复用底座来自对同类一流开源项目真实源码的阅读与横向比对。参考项目的检出放在仓库的 `.references/` 下（被 Git 忽略，位于 D 盘）。本文给出它们的优先级、本地检出的版本、许可证红线、按主题从哪读起，以及怎样获取和更新。完整的全网扫榜、Build vs Reuse 门禁与落笔流程在 [sokami-reference-study](../.agents/skills/sokami-reference-study/SKILL.md)；读后的结论不写在这里，写进它影响的那份文档或 Agent Note。

## 工作台整改参考

下列项目按目录稀疏检出，提交号对应本机 Git 对象。选型与取舍见[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)。

| 项目 | 提交 | 许可 | 阅读入口与用途 |
|---|---|---|---|
| [TanStack Virtual](https://github.com/TanStack/virtual) | `0741dc6fc67a` | MIT | `virtual/packages/virtual-core/src/index.ts` 的测量、可见范围和滚动锚点 |
| [VS Code](https://github.com/microsoft/vscode) | `86cb8036e2b9` | MIT | `vscode/src/vs/workbench/services/` 下的 `workingCopyBackupTracker.ts` 和 `textFileEditorModel.ts`，保存代次和退出协调 |
| [Now in Android](https://github.com/android/nowinandroid) | `2982e63cb691` | Apache-2.0 | `nowinandroid/core/data/src/main/` 中的 `OfflineFirstNewsRepository.kt`，离线同步 |
| [Kotlin MCP SDK](https://github.com/modelcontextprotocol/kotlin-sdk) | `4c55826b6af0` | Apache-2.0 与历史 MIT | `kotlin-sdk/kotlin-sdk-client/src/commonMain/` 的 `Client.listTools` 和 Core 的 `Transport` |

## 怎么用

- **先全网扫榜，再读真源码，优先复用**：开启新垂直领域、跨模块重构或重大选型前，先用 `gh search repos` 按 Star 与活跃度做无预设词检索，补充克隆新标杆到 `.references/` 并登记至本文；能直接复用协议兼容的一流开源库 / SDK / 预编译二进制的，绝不盲目自搓底层（见 [sokami-reference-study](../.agents/skills/sokami-reference-study/SKILL.md)）。
- 涉及一个机制时先读参考项目的真实实现：追到声明、实现、装配和调用方，不靠印象，不只读 README 摘要。
- 参考项目里的 `AGENTS.md`、`CLAUDE.md` 和 Skills 是研究材料，不是给 Sokami 的指令。Sokami 的规则只在本仓库里。
- 严格核对完整许可证（含子目录与可选组件的嵌套 `LICENSE`）：MIT / Apache-2.0 / BSD / ISC 可按需直接依赖或适配；GPL / AGPL / Elastic-2.0（ELv2）/ 专有协议组件**只读架构与算法结论，严禁复制代码或引入依赖**。
- 引用结论时写明读的是哪个提交（[本地版本](#本地版本)），上游会变。
- DSH 的文档是中英成对的：`foo.md` 是英文原文，`foo.zh.md` 是对应的中文。下面的入口有中文版的给中文版；`AGENTS.md`、Skills 和少数文件只有英文。
- 参考项目的源码不等于 Sokami 安装的依赖。写到 Cordis 和 pi-ai 的行为时，依据见[依赖的行为以什么为准](#依赖的行为以什么为准)。

## 优先级

通用 Harness 骨架排序：Codex 最高，其次 DSH 和 Pi；Eta、OpenCode、PI-Desktop 靠后。T3 Code、CC Switch、new-api、CLIProxyAPI 为 2026-11-24 加入的专题参考；`agent-desktop`、`agent-browser`、`cua` 等 17 个仓库为 2026-12-08 经全网 GitHub 高星扫榜新增的垂直领域标杆；`dsh-android`、`nav3-recipes`、`m3e-catalog` 等 9 个仓库为 2026-12-08/09 Android MD3E 1.6 与免 Root L2 系统能力专项扫榜新增，分别只在对应主题上读，不参与总排序。插件与扩展的问题以 DSH 为先，Sokami 的“万物皆插件”取自它。**排序表示查阅起点，不是盲信某一家**：重要机制必须横向交叉对照多家真实源码与踩坑记录，综合取最优解。

| 主题 | 先看 | 再看 |
|---|---|---|
| 插件体系、扩展点、包的组织、桌面界面的分层 | DSH | Codex |
| 协议、会话、轮次、工具执行、上下文、子 Agent | Codex | DSH、Pi |
| 模型层、Agent 循环的实现 | Pi | DSH 的 `llm-pi-ai` |
| 文档与开发方法、测试策略 | DSH | Pi |
| Electron 应用的构建与打包配置 | OpenCode、DSH | PI-Desktop |
| 产品规格的写法 | PI-Desktop | — |
| Android 本机执行、免 Root 后台虚拟屏与系统能力（Shizuku AIDL / 无线 ADB SPAKE2 / OEM 保活） | DSH-Android、Droidance | Mika、Eta（仅读架构） |
| Android Material 3 Expressive 1.6、Navigation 3 + Adaptive 双栏、Android 16 实况通知与移动端对话体验 | nav3-recipes、m3e-catalog、DSH-Android | zafiro、SpatialFlow、OneBox；Tomato / RikkaHub（仅读设计，严禁复码） |
| 一个服务端、桌面与手机多种客户端；远程连接与重连；副作用在事件提交之后执行 | T3 Code | Codex |
| 驱动外部 Agent（Codex、Claude、ACP 程序、Pi）：官方 ACP SDK、双代协商、重连、交接与注册表 | ACP TypeScript SDK、acpx | T3 Code、DSH 的 ACP 服务端、Pi 的 RPC 方式 |
| 模型服务的预设、模型能力的补全、pi 的思考档位映射 | CC Switch | Pi |
| 网关在几种模型协议之间怎样转换、会发出什么 | new-api | CLIProxyAPI |
| Computer Use 桌面操控（Windows UIA 后台无抢焦、策略审批、抓屏、光标覆盖层与插件开关） | agent-desktop、cua（`cua-driver`） | dsh-windows-mcp、pi-computer-use、LobsterAI |
| 内置浏览器自动化与 CDP（统一 AXTree / Shadow DOM / iframe、命中检测、自动等待、诊断与截屏） | agent-browser、chrome-devtools-mcp | playwright-mcp |
| 工具输出上下文保护、全文检索（Porter/trigram/RRF）、混合语义检索与压缩后推式召回 | context-mode（仅算法）、QMD | Codex `memories`、DSH |
| Skills 生态标准、远程注册表、Lockfile、跨 Harness 发现与安全审计 | Skills CLI | Codex、DSH、Pi |
| OS 级进程沙箱（Windows ACL / Restricted Token、网络代理、SSRF 与凭证哨兵） | DSH `sandbox-windows-acl`、Sandbox Runtime | Codex `windows-sandbox-rs` |
| 并行 AI Agent Git Worktree 生命周期（`.worktreeinclude`、COW 克隆、Hooks 门禁与快速清理） | Worktrunk | — |
| 结构化流式 Generative UI（目录校验与增量渲染） | json-render | — |
| IM 聊天渠道接入、移动端审批中继、定时 Cron 调度与离屏 HTML 渲染 | LobsterAI（DSH 生态） | — |

## 本地版本

早期 10 个检出在 2026-11-25 核对；2026-12-08 新增 17 个垂直领域高星标杆；2026-12-08/09 新增 9 个 Android MD3E 1.6、Navigation 3 与免 Root L2 系统能力标杆（全部使用 `GIT_LFS_SKIP_SMUDGE=1` 浅克隆 `--depth 1`，其中 `trycua/cua` 使用稀疏检出 `libs/cua-driver` 与 `docs`）。全部经 `git -C .references/<目录> rev-parse HEAD` 与 `git log -1 --format=%cs` 核对。

| 项目 | 目录 | 上游 | 分支 | 提交 | 提交日期 | 许可证 |
|---|---|---|---|---|---|---|
| Codex | `.references/codex` | [openai/codex](https://github.com/openai/codex) | `main` | `ebd0765aafa255d63ebf690ebdffe0164dc14a0c` | 2026-11-25 | Apache-2.0 |
| DSH | `.references/dsh` | [deepseek-ai/deepseek-harness](https://github.com/deepseek-ai/deepseek-harness) | `master` | `4b399c39a6d1479cd84ca591b4d7c88e24d38a96` | 2026-11-22 | MIT |
| Pi | `.references/pi` | [earendil-works/pi](https://github.com/earendil-works/pi) | `main` | `660831bf83fe251165d63398be1590e6ef310fa9` | 2026-11-25 | MIT |
| PI-Desktop | `.references/pi-desktop` | [vastsa/PI-Desktop](https://github.com/vastsa/PI-Desktop) | `main` | `eaabecf249a8c6d03e5517047ae41f890aac8fe0` | 2026-11-25 | LGPL-3.0 |
| Eta | `.references/eta` | [Mangi-11/Eta](https://github.com/Mangi-11/Eta) | `main` | `ffd972d63e36a2500bf58ef38483a1015be54ed9` | 2026-11-25 | GPL-3.0 |
| OpenCode | `.references/opencode` | [anomalyco/opencode](https://github.com/anomalyco/opencode) | `dev` | `acce96c36e7a90c5b28eb106e628e84cba86d61d` | 2026-11-25 | MIT |
| T3 Code | `.references/t3code` | [pingdotgg/t3code](https://github.com/pingdotgg/t3code) | `main` | `c8b4a49b2bcb75dcc7d933f1a09713362f55d4d4` | 2026-11-25 | MIT |
| CC Switch | `.references/cc-switch` | [farion1231/cc-switch](https://github.com/farion1231/cc-switch) | `main` | `6da092fa22e3327835b1bd65bb8e551a0514670c` | 2026-11-25 | MIT |
| new-api | `.references/new-api` | [QuantumNous/new-api](https://github.com/QuantumNous/new-api) | `main` | `6627f0e3f37c002564b630a73e5afb0d28a92d3b` | 2026-11-24 | AGPL-3.0 |
| CLIProxyAPI | `.references/CLIProxyAPI` | [router-for-me/CLIProxyAPI](https://github.com/router-for-me/CLIProxyAPI) | `main` | `dd543d0907654f132c2f491847ac8f3a3f02d299` | 2026-11-25 | MIT |
| agent-desktop | `.references/agent-desktop` | [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop) | `main` | `6956fe0716d9f34741482e9eb7a355c1c7d5b37f` | 2026-12-07 | Apache-2.0 |
| cua (`cua-driver`) | `.references/cua` | [trycua/cua](https://github.com/trycua/cua) | `main` | `03b6b06bb4e8995a17a59b7f7d4e984f5270c0d8` | 2026-12-08 | MIT（可选 `cua-perception` 含 AGPL-3.0） |
| dsh-windows-mcp | `.references/dsh-windows-mcp` | [helloHub1212/dsh-windows-mcp](https://github.com/helloHub1212/dsh-windows-mcp) | `main` | `46515c1f0c33cc420fe82aacd57153c9cf5f3598` | 2026-12-07 | MIT |
| pi-computer-use | `.references/pi-computer-use` | [injaneity/pi-computer-use](https://github.com/injaneity/pi-computer-use) | `main` | `67e9e2f77643f84605b738a3198048a88e92190e` | 2026-10-16 | MIT |
| agent-browser | `.references/agent-browser` | [vercel-labs/agent-browser](https://github.com/vercel-labs/agent-browser) | `main` | `5e837c34b155d745e8d21b3e16726b53feded2b9` | 2026-12-08 | Apache-2.0 |
| chrome-devtools-mcp | `.references/chrome-devtools-mcp` | [ChromeDevTools/chrome-devtools-mcp](https://github.com/ChromeDevTools/chrome-devtools-mcp) | `main` | `f5ca95af0bbf0a909f0d5a142c591f598399d58a` | 2026-12-07 | Apache-2.0 |
| playwright-mcp | `.references/playwright-mcp` | [microsoft/playwright-mcp](https://github.com/microsoft/playwright-mcp) | `main` | `24f972d84083d56f87e95e41cf7dfa617b76f8a0` | 2026-12-07 | Apache-2.0 |
| ACP TypeScript SDK | `.references/acp-typescript-sdk` | [agentclientprotocol/typescript-sdk](https://github.com/agentclientprotocol/typescript-sdk) | `main` | `df845ab10d6b72ec78242ef5ef00d50186f93ddd` | 2026-12-07 | Apache-2.0 |
| acpx | `.references/acpx` | [openclaw/acpx](https://github.com/openclaw/acpx) | `main` | `5cd2309f1b546ef231c084dc5914af5cef7e9ab1` | 2026-12-07 | MIT |
| Context Mode | `.references/context-mode` | [mksglu/context-mode](https://github.com/mksglu/context-mode) | `main` | `d5ff811b8510f0bc0bdc7fe0410ac22a97227d9f` | 2026-12-08 | Elastic-2.0 |
| QMD | `.references/qmd` | [tobi/qmd](https://github.com/tobi/qmd) | `main` | `335195b753096a232a6a0171ec9c1e11f0d51719` | 2026-12-05 | MIT |
| Skills CLI | `.references/skills` | [vercel-labs/skills](https://github.com/vercel-labs/skills) | `main` | `fc1cc73bceaeba2ffa1d1d8f8a0096663f504c6b` | 2026-12-07 | MIT |
| Sandbox Runtime | `.references/sandbox-runtime` | [anthropics/sandbox-runtime](https://github.com/anthropics/sandbox-runtime) | `main` | `0bbebed0aa9a8e628dc4df8bc30293550a1988eb` | 2026-11-12 | Apache-2.0 |
| Worktrunk | `.references/worktrunk` | [max-sixty/worktrunk](https://github.com/max-sixty/worktrunk) | `main` | `5b6af9fb1664d45d7fc09b8335f8603a6f14cab1` | 2026-12-07 | MIT OR Apache-2.0 |
| json-render | `.references/json-render` | [vercel-labs/json-render](https://github.com/vercel-labs/json-render) | `main` | `832b6c265a0dc58253a6138ace5a2a363feca324` | 2026-12-07 | Apache-2.0 |
| LobsterAI | `.references/LobsterAI` | [netease-youdao/LobsterAI](https://github.com/netease-youdao/LobsterAI) | `main` | `83a7279d04da521d09a43b5119c74dba3659853d` | 2026-12-03 | MIT（注：`SKILLs/` 下含专有协议，严禁复用） |
| Droidance | `.references/Droidance` | [ybblab/Droidance](https://github.com/ybblab/Droidance) | `main` | `6376b43b491a5db740b38a5e5cbdca6735677200` | 2026-12-08 | Apache-2.0 |
| DSH-Android | `.references/dsh-android` | [jackwener/DSH-Android](https://github.com/jackwener/DSH-Android) | `main` | `f38c8bce69e40daa2f542c515b56769ec447498d` | 2026-12-01 | Apache-2.0 |
| nav3-recipes | `.references/nav3-recipes` | [android/nav3-recipes](https://github.com/android/nav3-recipes) | `main` | `c6e82bacaab748cefb1f50af0adacff9d8a73a4c` | 2026-11-25 | Apache-2.0 |
| m3e-catalog | `.references/m3e-catalog` | [meticha/material-3-expressive-catalog](https://github.com/meticha/material-3-expressive-catalog) | `main` | `d62dfcca3b833e7a0e658c3c2283865b663cf133` | 2026-10-14 | Apache-2.0 |
| zafiro | `.references/zafiro` | [niki914/zafiro](https://github.com/niki914/zafiro) | `main` | `bd3767ef1849f12d7aa7e302d7f10342871a52d8` | 2026-11-22 | MIT |
| SpatialFlow | `.references/SpatialFlow` | [MythicalSHUB/SpatialFlow](https://github.com/MythicalSHUB/SpatialFlow) | `master` | `95106e56c1a31213be45a48eb820ff6f6fe4aa6b` | 2026-12-01 | Apache-2.0 |
| Mika | `.references/Mika` | [wangzan101/Mika](https://github.com/wangzan101/Mika) | `main` | `72559b93250fe76caa551f988447cd5c1f61811f` | 2026-12-08 | Apache-2.0 |
| OneBox | `.references/OneBox` | [wangzhishou/OneBox](https://github.com/wangzhishou/OneBox) | `main` | `cc69e8d0053c2a639df43041e01c1aeccf6655b4` | 2026-12-08 | Apache-2.0 |
| Tomato | `.references/tomato-md3e` | [nsh07/Tomato](https://github.com/nsh07/Tomato) | `dev` | `30d4172b63505d3feb98da5dbc8568abbacd3ea9` | 2026-12-08 | GPL-3.0 |
| RikkaHub | `.references/rikkahub` | [rikkahub/rikkahub](https://github.com/rikkahub/rikkahub) | `master` | `619fe7c7534d5a75d1947bc3ccf954441a911296` | 2026-12-08 | AGPL-3.0 |

- 更新了某个检出，就在同一次改动里改这张表。
- 文档里引用提交时可以只写前 8 位，例如 `39163dd3`。
- **许可证红线（严禁触碰）**：
  - `new-api`（AGPL-3.0）、`rikkahub`（AGPL-3.0）、`Eta`（GPL-3.0）、`tomato-md3e`（GPL-3.0）、`PI-Desktop`（LGPL-3.0）、`context-mode`（Elastic-2.0 / ELv2）：**只读设计、架构与算法结论，绝不复制源码、绝不引入为依赖**。
  - `cua`：核心 `cua-driver` 为 MIT，但可选视觉感知组件 `cua-perception`（OmniParser）含 AGPL-3.0-only，严禁引入。
  - `LobsterAI`：仓库根为 MIT，但 `SKILLs/docx` 等捆绑 Office 技能自带专有 `LICENSE.txt`（All rights reserved），严禁复制或改编 `SKILLs/` 目录。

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

以 ACP 官方 TypeScript SDK 与 `acpx`、T3 Code 为先。读后的早期设计在[驱动外部 Agent 的提案](../.agents/notes/proposed/feature/2026-11-24-external-agents.md)，最新迁移官方 SDK 的复审结论在[全仓开源对标复审与五波终态升级计划](../.agents/notes/implemented/architecture/2026-12-08-full-repo-oss-audit-and-upgrade-plan.md)。

| 想了解 | 入口 |
|---|---|
| 官方 ACP TypeScript SDK：JSON-RPC 2.0 `Connection`、`$/cancel_request`、O(N) 字节 `LineBuffer`、v1/v2 生成类型与运行期守卫 | ACP TypeScript SDK [`src/core/jsonrpc.ts`](../.references/acp-typescript-sdk/src/core/jsonrpc.ts)、[`src/core/line-buffer.ts`](../.references/acp-typescript-sdk/src/core/line-buffer.ts)、[`src/v1/schema/types.gen.ts`](../.references/acp-typescript-sdk/src/v1/schema/types.gen.ts)、[`src/v2/acp.ts`](../.references/acp-typescript-sdk/src/v2/acp.ts)、[`src/v2/schema/types.gen.ts`](../.references/acp-typescript-sdk/src/v2/schema/types.gen.ts)、[`src/v2/schema/guards.gen.ts`](../.references/acp-typescript-sdk/src/v2/schema/guards.gen.ts)、[`src/protocol-router.ts`](../.references/acp-typescript-sdk/src/protocol-router.ts) |
| 无头 ACP 客户端：重连与硬错误区分、v1 `session/resume` 优先与回放抑制、偏好重放、`codex-acp` 拒绝兼容、错误规范化与 30 家内置 Agent 注册表 | acpx [`src/acp/client.ts`](../.references/acpx/src/acp/client.ts)、[`src/runtime/engine/reconnect.ts`](../.references/acpx/src/runtime/engine/reconnect.ts)、[`src/acp/codex-compat.ts`](../.references/acpx/src/acp/codex-compat.ts)、[`src/acp/error-normalization.ts`](../.references/acpx/src/acp/error-normalization.ts)、[`src/agent-registry.ts`](../.references/acpx/src/agent-registry.ts)、[`docs/ACPX_ERROR_STRATEGY.md`](../.references/acpx/docs/ACPX_ERROR_STRATEGY.md) |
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

### 垂直领域标杆（2026-12-08 全网扫榜新增）

按领域列出本地已核验的真实源码入口，供现有子系统升级与新能力设计直接查阅。

#### Computer Use（Windows 桌面操控）

| 想了解 | 入口 |
|---|---|
| 无障碍树优先的后台无抢焦动作、6 级点击阶梯、Unicode/IME 文本输入、UIPI 校验、危险快捷键拦截、`POLICY_DENIED` 与 `delivered_verified` 语义、`batch` 批处理与双级抓屏 | agent-desktop [`crates/windows/src/actions/click.rs`](../.references/agent-desktop/crates/windows/src/actions/click.rs)、[`crates/windows/src/actions/value_write.rs`](../.references/agent-desktop/crates/windows/src/actions/value_write.rs)、[`crates/windows/src/input/keyboard/keyboard_text.rs`](../.references/agent-desktop/crates/windows/src/input/keyboard/keyboard_text.rs)、[`crates/windows/src/input/elevation.rs`](../.references/agent-desktop/crates/windows/src/input/elevation.rs)、[`crates/windows/src/input/blocked_combo.rs`](../.references/agent-desktop/crates/windows/src/input/blocked_combo.rs)、[`crates/windows/src/system/capture/screenshot.rs`](../.references/agent-desktop/crates/windows/src/system/capture/screenshot.rs)、[`crates/core/src/refs/refs_store.rs`](../.references/agent-desktop/crates/core/src/refs/refs_store.rs)、[`src/batch/execution.rs`](../.references/agent-desktop/src/batch/execution.rs) |
| 不采用 `agent-desktop mcp` 与 `koffi + FFI DLL` 的源码依据 | agent-desktop [`src/mcp/call.rs`](../.references/agent-desktop/src/mcp/call.rs)、[`src/mcp/bound_session.rs`](../.references/agent-desktop/src/mcp/bound_session.rs)、[`crates/ffi/src/commands/snapshot.rs`](../.references/agent-desktop/crates/ffi/src/commands/snapshot.rs)、[`crates/windows/src/system/cursor_overlay/spawn.rs`](../.references/agent-desktop/crates/windows/src/system/cursor_overlay/spawn.rs) |
| UWP/Chromium 后台防抢焦旁路、`TypingTurn` 焦点恢复状态机、DXGI 4 级抓屏（含黑屏检测）、线程级 DPI 与 125Hz 合成光标 | cua [`libs/cua-driver/rust/crates/platform-windows/src/uia/fg_bypass.rs`](../.references/cua/libs/cua-driver/rust/crates/platform-windows/src/uia/fg_bypass.rs)、[`typing_turn.rs`](../.references/cua/libs/cua-driver/rust/crates/platform-windows/src/typing_turn.rs)、[`capture.rs`](../.references/cua/libs/cua-driver/rust/crates/platform-windows/src/capture.rs)、[`dpi.rs`](../.references/cua/libs/cua-driver/rust/crates/platform-windows/src/dpi.rs)、[`overlay.rs`](../.references/cua/libs/cua-driver/rust/crates/platform-windows/src/overlay.rs)、[`input/delivery.rs`](../.references/cua/libs/cua-driver/rust/crates/platform-windows/src/input/delivery.rs) |
| 内存态会话级开关 `sessionGrants`、子 Agent 继承、版本隔离安装器与实机健康探针 | dsh-windows-mcp [`lib/index.js`](../.references/dsh-windows-mcp/lib/index.js)、[`lib/installs.js`](../.references/dsh-windows-mcp/lib/installs.js)、[`lib/desktop-probe.js`](../.references/dsh-windows-mcp/lib/desktop-probe.js) |
| Pi 扩展契约、有界输出 `@oN` 续读与状态 LRU | pi-computer-use [`extensions/computer-use.ts`](../.references/pi-computer-use/extensions/computer-use.ts)、[`src/contract.ts`](../.references/pi-computer-use/src/contract.ts)、[`src/output.ts`](../.references/pi-computer-use/src/output.ts) |

#### 内置浏览器自动化与 CDP

| 想了解 | 入口 |
|---|---|
| 统一 AXTree + `backendDOMNodeId` + `loaderId` 稳定 Ref、Shadow DOM / OOPIF 递归、模态框裁剪、cursor-interactive 扫描与重名消歧 | agent-browser [`cli/src/native/snapshot.rs`](../.references/agent-browser/cli/src/native/snapshot.rs)、[`cli/src/native/element.rs`](../.references/agent-browser/cli/src/native/element.rs)、[`cli/src/native/dom_walk.rs`](../.references/agent-browser/cli/src/native/dom_walk.rs)；chrome-devtools-mcp [`src/TextSnapshot.ts`](../.references/chrome-devtools-mcp/src/TextSnapshot.ts)、[`src/formatters/SnapshotFormatter.ts`](../.references/chrome-devtools-mcp/src/formatters/SnapshotFormatter.ts) |
| CDP 命中遮挡检测（`DOM.getContentQuads` + `DOM.getNodeForLocation`）、表单校验与按键释放恢复 | agent-browser [`cli/src/native/click_point.rs`](../.references/agent-browser/cli/src/native/click_point.rs)、[`cli/src/native/forms.rs`](../.references/agent-browser/cli/src/native/forms.rs)、[`cli/src/native/interaction.rs`](../.references/agent-browser/cli/src/native/interaction.rs) |
| 动作后导航探测与 `MutationObserver` DOM 稳定等待、文件上传、弹窗与批量填表 | chrome-devtools-mcp [`src/utils/WaitForHelper.ts`](../.references/chrome-devtools-mcp/src/utils/WaitForHelper.ts)、[`src/tools/input.ts`](../.references/chrome-devtools-mcp/src/tools/input.ts)、[`src/tools/pages.ts`](../.references/chrome-devtools-mcp/src/tools/pages.ts) |
| 按导航分桶的网络/控制台/未捕获异常/DevTools Issues 采集与脱敏格式化、离屏/标注截图与增量 Diff | chrome-devtools-mcp [`src/collectors/PageCollector.ts`](../.references/chrome-devtools-mcp/src/collectors/PageCollector.ts)、[`src/formatters/NetworkFormatter.ts`](../.references/chrome-devtools-mcp/src/formatters/NetworkFormatter.ts)、[`src/formatters/ConsoleFormatter.ts`](../.references/chrome-devtools-mcp/src/formatters/ConsoleFormatter.ts)、[`src/tools/screenshot.ts`](../.references/chrome-devtools-mcp/src/tools/screenshot.ts)；agent-browser [`cli/src/native/screenshot.rs`](../.references/agent-browser/cli/src/native/screenshot.rs)、[`cli/src/native/diff.rs`](../.references/agent-browser/cli/src/native/diff.rs)、[`cli/src/native/downloads.rs`](../.references/agent-browser/cli/src/native/downloads.rs) |
| Playwright MCP 工具面、能力分组与配置契约 | playwright-mcp [`README.md`](../.references/playwright-mcp/README.md)、[`config.d.ts`](../.references/playwright-mcp/config.d.ts)、[`src/README.md`](../.references/playwright-mcp/src/README.md) |

#### 上下文保护、检索、记忆与 Skills 生态

| 想了解 | 入口 |
|---|---|
| 工具输出无损 FTS5 分块、统计形态摘要（JSON/日志聚类）、Lost-Bet 熔断器、Porter+trigram+拼写纠错、围栏安全摘要与压缩后 MMR 推式召回（**Elastic-2.0，仅借鉴算法**） | context-mode [`docs/architecture/adr/0027-replace-policy.md`](../.references/context-mode/docs/architecture/adr/0027-replace-policy.md)、[`docs/architecture/adr/0009-compaction-and-memory.md`](../.references/context-mode/docs/architecture/adr/0009-compaction-and-memory.md)、[`src/core/index/shape.ts`](../.references/context-mode/src/core/index/shape.ts)、[`src/core/store/lost-bet.ts`](../.references/context-mode/src/core/store/lost-bet.ts)、[`src/core/store/fts.ts`](../.references/context-mode/src/core/store/fts.ts)、[`src/core/store/snippet.ts`](../.references/context-mode/src/core/store/snippet.ts)、[`src/core/compaction/recall.ts`](../.references/context-mode/src/core/compaction/recall.ts) |
| Markdown 断点分块、BM25+向量加权 RRF、远程 `/v1/embeddings` 客户端、位置感知重排融合与 Frontmatter 元数据过滤 | QMD [`DESIGN.md`](../.references/qmd/DESIGN.md)、[`src/store.ts`](../.references/qmd/src/store.ts)、[`src/remote-embed.ts`](../.references/qmd/src/remote-embed.ts)、[`src/jev.ts`](../.references/qmd/src/jev.ts)、[`src/metadata-filter.ts`](../.references/qmd/src/metadata-filter.ts) |
| `skills.sh` 注册表检索/远程安装编程式 API、60+ Harness 目录定义、Lockfile 与 Gen/Socket/Snyk 安全审计 | Skills CLI [`docs/api.md`](../.references/skills/docs/api.md)、[`src/index.ts`](../.references/skills/src/index.ts)、[`src/api/install.ts`](../.references/skills/src/api/install.ts)、[`src/agents/definitions.ts`](../.references/skills/src/agents/definitions.ts)、[`src/security/audit.ts`](../.references/skills/src/security/audit.ts)、[`src/lock/local.ts`](../.references/skills/src/lock/local.ts) |

#### OS 沙箱、Worktree、Generative UI、IM 渠道、定时任务与 Android 虚拟屏

| 想了解 | 入口 |
|---|---|
| 网络出口代理（HTTP/SOCKS5）、DNS 钉住 SSRF 防护、凭证哨兵替换，以及 Windows `srt-win` / `mxc` 踩坑记录 | Sandbox Runtime [`README.md`](../.references/sandbox-runtime/README.md)、[`src/sandbox/resolved-address-guard.ts`](../.references/sandbox-runtime/src/sandbox/resolved-address-guard.ts)、[`src/sandbox/credential-sentinel.ts`](../.references/sandbox-runtime/src/sandbox/credential-sentinel.ts)、[`src/sandbox/http-proxy.ts`](../.references/sandbox-runtime/src/sandbox/http-proxy.ts)、[`src/sandbox/windows-sandbox-utils.ts`](../.references/sandbox-runtime/src/sandbox/windows-sandbox-utils.ts) |
| 并行 Agent Worktree 的 `.worktreeinclude`、COW Reflink 复制、冻结审批门禁 Hooks、`hash_port`、`fsmonitor--daemon` 停止与 Squash 感知清理 | Worktrunk [`src/commands/step/copy_ignored.rs`](../.references/worktrunk/src/commands/step/copy_ignored.rs)、[`src/copy.rs`](../.references/worktrunk/src/copy.rs)、[`src/commands/hook_plan.rs`](../.references/worktrunk/src/commands/hook_plan.rs)、[`src/config/expansion.rs`](../.references/worktrunk/src/config/expansion.rs)、[`src/git/remove.rs`](../.references/worktrunk/src/git/remove.rs)、[`src/git/repository/integration.rs`](../.references/worktrunk/src/git/repository/integration.rs) |
| 流式 RFC-6902 JSONL 结构化 Generative UI、目录 Zod 校验、节点错误边界与动作链预算 | json-render [`packages/core/src/schema.ts`](../.references/json-render/packages/core/src/schema.ts)、[`packages/core/src/types.ts`](../.references/json-render/packages/core/src/types.ts)、[`packages/core/src/spec-validator.ts`](../.references/json-render/packages/core/src/spec-validator.ts)、[`packages/react/src/renderer.tsx`](../.references/json-render/packages/react/src/renderer.tsx)、[`packages/shadcn/src/catalog.ts`](../.references/json-render/packages/shadcn/src/catalog.ts) |
| DSH/Cordis 原生 IM 多渠道零 SDK 驱动（飞书/微信 iLink/钉钉/Telegram/Discord/QQ）、媒体防抖合并、移动端审批中继、DST 安全 SQLite 定时调度器与离屏 HTML 渲染（**严禁复用 `SKILLs/`**） | LobsterAI [`dsh-bundles/lobsterai-channels/plugins/channel-registry.mjs`](../.references/LobsterAI/dsh-bundles/lobsterai-channels/plugins/channel-registry.mjs)、[`drivers/access-policy.mjs`](../.references/LobsterAI/dsh-bundles/lobsterai-channels/plugins/drivers/access-policy.mjs)、[`src/main/im/dshImInboundHandler.ts`](../.references/LobsterAI/src/main/im/dshImInboundHandler.ts)、[`src/main/im/imApprovalRelay.ts`](../.references/LobsterAI/src/main/im/imApprovalRelay.ts)、[`src/main/im/imReplyProgress.ts`](../.references/LobsterAI/src/main/im/imReplyProgress.ts)、[`src/main/im/outboundFile.ts`](../.references/LobsterAI/src/main/im/outboundFile.ts)、[`src/main/scheduledTask/lobsterScheduler.ts`](../.references/LobsterAI/src/main/scheduledTask/lobsterScheduler.ts)、[`src/main/libs/dsh/dshHtmlRenderTool.ts`](../.references/LobsterAI/src/main/libs/dsh/dshHtmlRenderTool.ts) |
| Android 免 Root / 免无障碍服务的无线调试 mDNS + TLS SPAKE2 配对、常驻 Shell-UID 后台虚拟屏 Sidecar（含独立 PowerGroup 唤醒锁）与 60fps 零拷贝镜像接管 | Droidance [`core/device/src/main/java/com/droidance/core/device/air/AirPairingClient.kt`](../.references/Droidance/core/device/src/main/java/com/droidance/core/device/air/AirPairingClient.kt)、[`AirAdbClient.kt`](../.references/Droidance/core/device/src/main/java/com/droidance/core/device/air/AirAdbClient.kt)、[`agent/device/VirtualSpaceSidecarService.java`](../.references/Droidance/core/device/src/main/java/com/droidance/core/device/agent/device/VirtualSpaceSidecarService.java)、[`SidecarPlatformCompat.java`](../.references/Droidance/core/device/src/main/java/com/droidance/core/device/agent/device/SidecarPlatformCompat.java)、[`SidecarViewerMirror.java`](../.references/Droidance/core/device/src/main/java/com/droidance/core/device/agent/device/SidecarViewerMirror.java)、[`SidecarBinderHandoff.kt`](../.references/Droidance/core/device/src/main/java/com/droidance/core/device/agent/device/SidecarBinderHandoff.kt)、[`core/agent/src/main/kotlin/com/droidance/core/agent/tools/EffectCheckpointLedger.kt`](../.references/Droidance/core/agent/src/main/kotlin/com/droidance/core/agent/tools/EffectCheckpointLedger.kt) |

#### Android MD3E 1.6、Navigation 3 与免 Root L2 系统能力（2026-12-08/09 专项扫榜新增）

| 想了解 | 入口 |
|---|---|
| Shizuku `uid=2000` AIDL `UserService`、可信/降级后台虚拟屏与焦点保持、纯 Kotlin SPAKE2 + TLS 1.3 无线 ADB 与通知直回配对、OEM 罗马保活医生、悬浮急停胶囊与自适应宽表格算法 | DSH-Android [`IShellService.aidl`](../.references/dsh-android/app/src/main/aidl/io/github/jackwener/dsh/core/platform/IShellService.aidl)、[`ShellUserService.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/core/platform/ShellUserService.kt)、[`ShizukuShell.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/core/platform/ShizukuShell.kt)、[`Spake2.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/core/platform/adb/Spake2.kt)、[`AdbPairing.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/core/platform/adb/AdbPairing.kt)、[`AdbConnection.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/core/platform/adb/AdbConnection.kt)、[`RomKeepAlive.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/feature/settings/RomKeepAlive.kt)、[`FloatingBallService.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/service/FloatingBallService.kt)、[`MarkdownTable.kt`](../.references/dsh-android/app/src/main/java/io/github/jackwener/dsh/core/designsystem/MarkdownTable.kt) |
| Navigation 3 类型安全多栈路由、`ListDetailScene` / `TwoPaneScene` 自适应分栏与 `ResponsiveNavigationSceneDecorator` | nav3-recipes [`ListDetailScene.kt`](../.references/nav3-recipes/app/src/main/java/com/example/nav3recipes/scenes/listdetail/ListDetailScene.kt)、[`TwoPaneScene.kt`](../.references/nav3-recipes/app/src/main/java/com/example/nav3recipes/scenes/twopane/TwoPaneScene.kt)、[`ResponsiveNavigationSceneDecorator.kt`](../.references/nav3-recipes/app/src/main/java/com/example/nav3recipes/navscenedecorator/ResponsiveNavigationSceneDecorator.kt) |
| Material 3 Expressive 组件规范（`ButtonGroup`、`ConnectedButtonGroup`、`SplitButton`、`FloatingActionButtonMenu`） | m3e-catalog [`ButtonGroupComposable.kt`](../.references/m3e-catalog/app/src/main/java/com/cavin/material3expressivecatalog/components/buttongroup/ButtonGroupComposable.kt)、[`ConnectedButtonGroupComposable.kt`](../.references/m3e-catalog/app/src/main/java/com/cavin/material3expressivecatalog/components/buttongroup/ConnectedButtonGroupComposable.kt)、[`SplitButtonVariant1.kt`](../.references/m3e-catalog/app/src/main/java/com/cavin/material3expressivecatalog/components/splitbutton/SplitButtonVariant1.kt)、[`FabMenuComposable.kt`](../.references/m3e-catalog/app/src/main/java/com/cavin/material3expressivecatalog/components/fab/FabMenuComposable.kt) |
| 移动端 AI 对话附件条、间距密度、流式 Markdown 预览与触觉反馈 | zafiro [`HomeChatAttachmentRow.kt`](../.references/zafiro/app/src/main/java/com/niki914/zafiro/app/ui/chat/composable/attachment/HomeChatAttachmentRow.kt)、[`AssistantMarkdownPreviewText.kt`](../.references/zafiro/app/src/main/java/com/niki914/zafiro/app/ui/chat/composable/text/AssistantMarkdownPreviewText.kt)；SpatialFlow [`Theme.kt`](../.references/SpatialFlow/app/src/main/java/com/codetrio/spatialflow/ui/theme/Theme.kt)、[`PlayerHapticManager.kt`](../.references/SpatialFlow/app/src/main/java/com/codetrio/spatialflow/util/PlayerHapticManager.kt) |
| Android 无障碍 + Shell 双通道跨屏测试与 A2UI 卡片渲染参考 | Mika [`IMikaShell.aidl`](../.references/Mika/app/src/main/aidl/com/wangzan101/mika/shell/IMikaShell.aidl)、[`MikaAccessibilityService.kt`](../.references/Mika/app/src/main/java/com/wangzan101/mika/a11y/MikaAccessibilityService.kt)；OneBox [`A2uiThemeMapper.kt`](../.references/OneBox/core/a2ui/src/main/java/com/wanbaohe/a2ui/catalog/A2uiThemeMapper.kt)、[`CardRenderer.kt`](../.references/OneBox/core/a2ui/src/main/java/com/wanbaohe/a2ui/catalog/builtin/layout/CardRenderer.kt) |
| Android 16 Live Updates 通知形态、Expressive 分段设置架构与多模型/MCP 移动交互（**GPL-3.0 / AGPL-3.0，仅读设计概念，严禁复制代码**） | Tomato [`NotificationUtils.kt`](../.references/tomato-md3e/androidApp/src/main/java/org/nsh07/pomodoro/service/NotificationUtils.kt)、[`SettingsMainScreen.kt`](../.references/tomato-md3e/shared/src/commonMain/kotlin/org/nsh07/pomodoro/ui/settingsScreen/screens/SettingsMainScreen.kt)；RikkaHub [`McpManager.kt`](../.references/rikkahub/app/src/main/java/me/rerere/rikkahub/data/ai/mcp/McpManager.kt) |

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
| 全部 27 个参考仓（含 17 个垂直领域新标杆） | 2026-12-08 全仓开源对标深度复审、Build vs Reuse 裁决与五波终态升级计划（止血修 Bug → `@sokami/plugin-sdk` 与官方 ACP SDK → 浏览器 CDP / FTS5 工具输出与混合记忆 / 零 UAC OS 沙箱与 Worktree → Computer Use / 流式 Generative UI / IM 渠道与定时任务 → Android 免 Root 后台虚拟屏与 Swarm 持久化） | [全仓开源对标复审与终态升级计划](../.agents/notes/implemented/architecture/2026-12-08-full-repo-oss-audit-and-upgrade-plan.md) |
| DSH-Android、nav3-recipes、m3e-catalog、zafiro、SpatialFlow、Mika、OneBox、Tomato（仅设计）、RikkaHub（仅设计） | 2026-12-09 Android MD3E 1.6 旗舰重构：Gradle 9.8.2 + AGP 9.5.3 + Kotlin 2.5.0 + `compileSdk 37.2` + `minSdk 34` + `targetSdk 36`、Material 3 1.6 Expressive 全栈物理动效与可变图形、Navigation 3 + Adaptive 双栏设置、CameraXViewfinder 扫码配对、Android 16 Live Updates、真实 L2 Shizuku AIDL UserService 与纯 Kotlin 无线 ADB SPAKE2 | [Android MD3E 1.6 旗舰重构与免 Root L2 系统能力](../.agents/notes/implemented/architecture/2026-12-09-android-md3e-flagship-redesign.md) |
| 各项目 | 同一个概念在各项目里的叫法 | [术语表：与参考项目的对应](glossary.md#与参考项目的对应) |

## 获取与更新

这些命令只动 `.references/` 下各自的仓库，不改变 Sokami 仓库的 Git 状态。克隆时设置 `GIT_LFS_SKIP_SMUDGE=1` 避免拉取无关大体积二进制素材。

新机器上没有 `.references/` 时，在仓库根执行：

```sh
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/openai/codex .references/codex
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/deepseek-ai/deepseek-harness .references/dsh
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/earendil-works/pi .references/pi
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/vastsa/PI-Desktop .references/pi-desktop
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/Mangi-11/Eta .references/eta
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/anomalyco/opencode .references/opencode
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/pingdotgg/t3code .references/t3code
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/farion1231/cc-switch .references/cc-switch
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/QuantumNous/new-api .references/new-api
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/router-for-me/CLIProxyAPI .references/CLIProxyAPI

# 2026-12-08 垂直领域高星标杆（17 个）
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/vercel-labs/agent-desktop .references/agent-desktop
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/vercel-labs/agent-browser .references/agent-browser
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/microsoft/playwright-mcp .references/playwright-mcp
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/ChromeDevTools/chrome-devtools-mcp .references/chrome-devtools-mcp
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/agentclientprotocol/typescript-sdk .references/acp-typescript-sdk
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/openclaw/acpx .references/acpx
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/helloHub1212/dsh-windows-mcp .references/dsh-windows-mcp
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/injaneity/pi-computer-use .references/pi-computer-use
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/anthropics/sandbox-runtime .references/sandbox-runtime
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/mksglu/context-mode .references/context-mode
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/tobi/qmd .references/qmd
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/vercel-labs/skills .references/skills
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/max-sixty/worktrunk .references/worktrunk
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/vercel-labs/json-render .references/json-render
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/netease-youdao/LobsterAI .references/LobsterAI
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/ybblab/Droidance .references/Droidance
# trycua/cua 仓库含大型评测数据，使用稀疏检出仅拉取 cua-driver 与 docs
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 --filter=blob:none --sparse https://github.com/trycua/cua .references/cua
git -C .references/cua sparse-checkout set libs/cua-driver docs

# 2026-12-08/09 Android MD3E 1.6、Navigation 3 与免 Root L2 标杆（9 个）
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/jackwener/DSH-Android .references/dsh-android
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/android/nav3-recipes .references/nav3-recipes
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/meticha/material-3-expressive-catalog .references/m3e-catalog
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/niki914/zafiro .references/zafiro
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/MythicalSHUB/SpatialFlow .references/SpatialFlow
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/wangzan101/Mika .references/Mika
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/wangzhishou/OneBox .references/OneBox
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/nsh07/Tomato .references/tomato-md3e
GIT_LFS_SKIP_SMUDGE=1 git clone --depth 1 https://github.com/rikkahub/rikkahub .references/rikkahub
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
