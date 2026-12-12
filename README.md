# Sokami

[![CI](https://github.com/Mashiro0619/Sokami/actions/workflows/ci.yml/badge.svg)](https://github.com/Mashiro0619/Sokami/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Sokami 是开源的个人 Agent 工作台。桌面以对话为中心，你可以交给 Agent 一个代码库任务，查看实际执行过程，审查 Diff，再用轻编辑器、终端和 Git 完成修改。也可以从浏览器或 Android 连接自己的 Host。

> **Plugin-first agent harness** — Coding First, GUI First, Windows First. Built on a strict 3-process architecture (Electron shell, Cordis-based Node Host with event-sourced SQLite sessions, sandboxed React workbench), paired with a headless Host daemon, lightweight Web client, and native Kotlin + Jetpack Compose Android client.

## 安装和首次使用

在[发布页](https://github.com/Mashiro0619/Sokami/releases)选择与你的系统和架构匹配的产物。Windows 提供安装版、单文件便携版和绿色 ZIP 的构建方式。macOS、Linux 和 Android 的格式与签名条件见[发布与更新](docs/releases.md)。实际可下载的文件以对应发布页为准。

首次打开时，在设置中添加模型服务并选择模型。可以打开项目文件夹，也可以直接建立独立会话。交办修改前先确认工作区和权限模式。工作台可配合外部 IDE 使用。外部插件与 Host 同进程运行，只安装你信任的代码，详见[安全基线](docs/subsystems/security.md)。

## 核心能力

| 能力域 | 说明 |
|---|---|
| 模型与协议 | 使用自己的模型服务，支持 OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 与 Google Gemini，提供协议选择、思考强度、自动重试、用量与上下文检查 |
| 任务执行 | 支持规划、手动确认、工作区自动、Guardian 自动审查与完全访问。运行中可插话、排队或停止。回到检查点默认只回退对话，同时恢复文件需要另选 |
| 代码工作台 | 会话分屏、全文搜索、文件树、CodeMirror 轻编辑、诊断、Diff 行内批注、Git 暂存与提交、分支与工作树、交互终端与后台命令 |
| 阅读与预览 | 离线渲染数学公式和 Mermaid 图表，支持图片预览、HTML / SVG Artifact 与独立分区的内置浏览器 |
| 协作与扩展 | 子 Agent、Swarm 消息板和任务看板、项目记忆、Skills、MCP、Hooks、可信扩展热重载，以及 [ACP](extensions/acp/README.md)、[消息渠道](extensions/channels/README.md)和[定时任务](extensions/schedules/README.md) |
| 远程与移动端 | 远程服务默认关闭。开启后可通过一次性配对码连接浏览器或手机。Android 也提供独立的本机后端 |
| 界面与分发 | 明暗主题、中英文、键盘操作、多窗口共享 Host 与系统托盘。只有通过验证的 Windows 安装版更新才提供自动安装，其他渠道手动下载 |

## 架构概览

桌面端由三个职责分离的进程组成，详见[架构地图](docs/architecture.md)：

- **Electron 主进程（[`apps/desktop`](apps/desktop/README.md)）**：负责单实例、多窗口、托盘、系统原生对话框、`safeStorage` 凭据加解密、内置浏览器 `WebContentsView`、Electron Fuses 加固与更新器，不含业务逻辑。
- **Host 进程** 由 [Node 入口](apps/host/README.md)装配 Cordis 插件，管理工作区、SQLite 会话、模型、工具与审批。它也可以独立运行。
- **渲染进程** 使用 React 和桌面 GUI 插件，经 MessagePort 上的 JSON-RPC 与 Host 通信。[Web](apps/web/README.md) 与 [Android 远程端](apps/android/README.md)通过 WebSocket 访问允许远程调用的方法。

## 快速开始

### 运行环境

- Windows 10 / 11 x64（桌面主线）
- Node.js 与 pnpm 版本分别见 [`.node-version`](.node-version) 和 [`package.json`](package.json) 的 `packageManager` 字段
- 文档链接检查需要 Python 3，原生 Android 构建需要 JDK 21 和[工程指定的 Android SDK](apps/android/app/build.gradle.kts)

### 安装与开发

以下为 Windows PowerShell 示例。维护者先按[开发流程](docs/development.md)加载本机环境脚本。其他开发者可直接使用已安装的 Node.js 与 pnpm，将示例中的 F 盘路径替换为自己的开发目录。启动前确认 `SOKAMI_HOME` 未指向日常使用的数据。

```powershell
# 本仓库维护环境使用以下两行，其他环境可跳过
# $env:SOKAMI_PNPM_STORE_DIR = "F:\work\sokami\cache\pnpm-store"
# . .\scripts\env.ps1

$env:SOKAMI_DEV_DATA_ROOT = "F:\work\sokami\dev"
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue

# 安装依赖并确保 Electron 可执行文件就绪
pnpm install --frozen-lockfile
node node_modules/electron/install.js

# 启动桌面开发模式（热重载）
pnpm dev

# 构建应用产物到 out/（不重新生成 licenses.json）并启动桌面生产产物
pnpm build
pnpm start
```

### 常用检查与打包

```powershell
# 代码格式、Lint 与插件边界检查
pnpm lint

# 跨 tsconfig 严格类型检查
pnpm typecheck

# 单元测试与三款捆绑扩展测试
pnpm test
node --test extensions/acp/src/acp.test.ts extensions/channels/src/channels.test.ts extensions/schedules/src/schedules.test.ts

# 校验文档链接和锚点
python -I -X utf8 scripts/check-docs.py . "$env:TEMP\sokami-docs-report.json" --skip-missing-references

# 将 Windows 产物写入 apps/desktop/release/
pnpm package:win
```

### 无界面 Host 与远程 Web 端

```powershell
# 先构建轻量 Web 端静态产物（apps/web/dist），供远程 HTTP 服务挂载
pnpm --filter @sokami/app-web build

# 启动独立无界面 Host 并输出一次性 8 位配对码（默认仅监听 127.0.0.1:7420）
# 如需保存加密模型 API Key，请设置环境变量 SOKAMI_MASTER_KEY 或传入 --key-file <path>（首次可加 --init-key-file）；未配置时凭据存储 fail-closed 禁用
pnpm host:headless --home "F:\work\sokami\dev-headless" --enable-remote --print-pairing-code
```

### Android 原生端

```powershell
Set-Location apps\android
.\gradlew.bat --no-daemon :core:testDebugUnitTest :remote:testDebugUnitTest :local-tools:testDebugUnitTest :local-agent:testDebugUnitTest :ui:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug
```

## 文档索引

| 想了解 | 读 |
|---|---|
| 当前状态与近期验证 | [当前状态](docs/STATUS.md) |
| 产品定位与路线图 | [产品概览](docs/product/overview.md)、[路线图](docs/product/roadmap.md) |
| 系统架构与子系统 | [架构地图](docs/architecture.md)、[子系统](docs/subsystems/README.md) |
| 平台、安装与验收 | [发布与更新](docs/releases.md)、[测试](docs/testing.md)、[验证记录](docs/remediation-validation.md) |
| 安全基线 | [安全基线](docs/subsystems/security.md) |
| 单元契约 README | [应用](apps/README.md)、[库](packages/README.md)、[插件](plugins/README.md)、[组合](profiles/README.md)、[ACP 扩展](extensions/acp/README.md)、[Channels 扩展](extensions/channels/README.md)、[Schedules 扩展](extensions/schedules/README.md) |
| 视觉与界面规范 | [设计](docs/design/README.md)、[桌面视觉系统](packages/ui-desktop/README.md) |
| 关键决策与历史版本 | [Agent Notes](.agents/notes/README.md)、[版本记录](docs/versions/README.md) |
| 开发流程与规范 | [CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md)、[术语表](docs/glossary.md) |

## 许可证

- 本项目源码基于 [MIT](LICENSE) 许可证开源。
- 仓内直接捆绑的 Android 字体（`Google Sans Flex`、`JetBrains Mono`）基于 **SIL Open Font License 1.1（OFL-1.1）** 分发；双许可运行时传递依赖中，`elkjs` 依 **EPL-2.0** 路径分发（未修改源码，上游地址 <https://github.com/kieler/elkjs>），`dompurify` 依 **Apache-2.0** 路径分发。完整说明与 OFL-1.1 正文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- `pnpm build` 仅编译 `out/`；执行 `pnpm package:win`（以及 `package:mac`、`package:linux`）时会自动以严格合规校验模式（`--strict`，校验 SPDX 表达式并提取可用许可证全文）生成完整的第三方开源许可证清单（`licenses.json`），桌面端可在「设置 → 关于 → 开源许可证」查看，Android 端可在「设置 → 通用 → 开源许可证」查看。
