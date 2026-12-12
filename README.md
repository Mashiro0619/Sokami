# Sokami

[![CI](https://github.com/Mashiro0619/Sokami/actions/workflows/ci.yml/badge.svg)](https://github.com/Mashiro0619/Sokami/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

Sokami 是开源的通用 Agent 应用，坚持 Coding First、GUI First、Windows First 与万物皆插件架构，同时提供无界面 Host、轻量响应式 Web 端与纯原生 Android 端。

> **Plugin-first agent harness** — Coding First, GUI First, Windows First. Built on a strict 3-process architecture (Electron shell, Cordis-based Node Host with event-sourced SQLite sessions, sandboxed React workbench), paired with a headless Host daemon, lightweight Web client, and native Kotlin + Jetpack Compose Android client.

## 核心能力

| 能力域 | 说明 |
|---|---|
| 模型与协议 | 支持 `openai-completions`、`openai-responses`、`anthropic-messages` 与 `google-generative-ai` 四类协议，覆盖流式输出、思考强度档位、代理配置、自动重试、自动标题、上下文用量检查（`BarChart`）与上下文压缩 |
| 编程 Agent 内核 | 多步工具循环、Windows 路径守卫（拦截设备路径 / ADS / 保留名与受保护目录）、`web-tree-sitter`（PowerShell / Bash）fail-closed 命令分析、五档权限（`plan` / `ask` / `workspace_auto` / `auto_review` / `full_access`）、Guardian 自动审查、Win32 Job Object 进程树回收、结构化澄清问答、Plan 审阅、任务清单（`TodoDock`）与检查点回退 |
| 桌面工作台 | 多会话总览、双栏分屏对比、全文搜索、命令面板（`Ctrl+K`）、文件树与 CodeMirror 6 编辑器、轮次改动审查（`FileTree` + 统一 / 分栏 `DiffView`）、Git 状态 / 分支切换 / Hunk 暂存 / Worktree 管理、问题诊断、多标签 PTY 终端（`node-pty` + `xterm`） |
| 富内容与内置浏览器 | 离线 `KaTeX` 数学公式、`Mermaid` 流程图 SVG、独立隔离协议 `sokami-artifact://` HTML/SVG 沙箱预览（禁止 `allow-same-origin`）、引用来源脱敏与悬停预览、多图 `Carousel` 灯箱、独立 `WebContentsView` 隔离内置浏览器（支持 AI 读写诊断与弹窗遮罩保护） |
| 协作与生态 | 子 Agent 委派与权限上限继承、Swarm 多 Agent 共享消息板与任务看板、Windows 零 UAC ACL 沙箱与原生桌面操控（Computer Use）、三层提示词、透明记忆、Skills 技能管理、MCP 客户端、生命周期 Hooks、零构建外部插件（`rolldown` 编译 + 热重载）与三款随包捆绑扩展：[`extensions/acp`](extensions/acp/README.md)、[`extensions/channels`](extensions/channels/README.md) 与 [`extensions/schedules`](extensions/schedules/README.md) |
| 远程与移动端 | 默认关闭的本机 / 局域网远程 Host 服务（一次性 8 位配对码 + Bearer 设备令牌 + 令牌吊销 `4001`）、独立无界面 Host 守护进程（`apps/host/src/headless.ts`）、随包分发的轻量 Web 端（`apps/web`）、纯原生 Kotlin + Jetpack Compose Android 端（`apps/android`） |
| 视觉与分发 | 基于官方 `shadcn/ui` `base-rhea` 预设、`shadcn/typeset` 零优先级流式排版、7 套 WCAG AA 校验的 OKLCH 中性色盘（明暗双套）、离线 Geist 可变字体与系统字体枚举、完整 `zh-CN` / `en-US` 双语；支持多窗口共享 Host、系统托盘、三形态 Windows 打包（NSIS 安装包 / 单文件便携版 / 绿色 `.zip`）与多形态 SHA-512 更新器 |

## 架构概览

桌面端由三个职责分离的进程组成，详见[架构地图](docs/architecture.md)：

- **Electron 主进程（[`apps/desktop`](apps/desktop/README.md)）**：负责单实例、多窗口、托盘、系统原生对话框、`safeStorage` 凭据加解密、内置浏览器 `WebContentsView`、Electron Fuses 加固与更新器，不含业务逻辑。
- **Host 进程（[`apps/host`](apps/host/README.md)）**：独立 Node `utilityProcess`（亦可独立以无界面守护进程运行），内置 Cordis 插件上下文与 SQLite 数据库，承载全部 36 个 Host 插件。
- **沙箱渲染进程与客户端**：桌面 GUI 运行在开启 `sandbox` 与 `contextIsolation` 的渲染进程中，承载 37 个桌面 GUI 插件与 7 个共享库（`packages/`），仅通过 MessagePort 上的 JSON-RPC 2.0 访问 Host；轻量 Web 端（[`apps/web`](apps/web/README.md)）与 Android 端（[`apps/android`](apps/android/README.md)）经 WebSocket / WSS 复用同一套 JSON-RPC 协议。

## 快速开始

### 运行环境

- Windows 10 / 11 x64（桌面主线）
- Node.js `24.23.0`（与 `.node-version` 及 Electron `45.6.1` 内嵌版本一致）
- `pnpm@12.21.0`（见 `packageManager` 字段）
- Python 3（仅文档链接检查脚本 `scripts/check-docs.py` 需要）
- JDK 21 与 Android SDK 37.2（`minSdk 34` / `targetSdk 36`，仅构建 `apps/android` 需要）

### 安装与开发

在任意干净克隆环境（具备 Node `24.23.0` 与 `pnpm` 的 PowerShell 终端）中即可直接安装运行；本仓库维护者的多版本工具链与 F 盘缓存约定见[开发流程](docs/development.md)（`scripts/env.ps1` 为可选）。

```powershell
# 可选：若按 docs/development.md 配置了本地多版本工具链与 F 盘缓存，先载入环境脚本
# . .\scripts\env.ps1

# 未加载 env.ps1 时必填：指定开发态隔离数据目录（或设置 SOKAMI_HOME），防止误用安装版 ~/.sokami
$env:SOKAMI_DEV_DATA_ROOT = "$env:TEMP\sokami-dev-data"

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

# 文档相对路径与锚点检查（报告写入临时目录；无 .references/ 时自动跳过或显式传 --skip-missing-references）
python -I -X utf8 scripts/check-docs.py . "$env:TEMP\sokami-docs-report.json" --skip-missing-references

# 严格校验并生成 licenses.json，构建轻量 Web 端，并生成 Windows x64 三形态产物：
# apps/desktop/release/Sokami-Setup-0.1.0.exe
# apps/desktop/release/Sokami-0.1.0-Portable.exe
# apps/desktop/release/Sokami-0.1.0-win.zip 与 latest.yml
pnpm package:win
```

### 无界面 Host 与远程 Web 端

```powershell
# 先构建轻量 Web 端静态产物（apps/web/dist），供远程 HTTP 服务挂载
pnpm --filter @sokami/app-web build

# 启动独立无界面 Host 并输出一次性 8 位配对码（默认仅监听 127.0.0.1:7420）
# 如需保存加密模型 API Key，请设置环境变量 SOKAMI_MASTER_KEY 或传入 --key-file <path>（首次可加 --init-key-file）；未配置时凭据存储 fail-closed 禁用
pnpm host:headless --enable-remote --print-pairing-code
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
| 安全基线 | [安全基线](docs/subsystems/security.md) |
| 单元契约 README | [应用](apps/README.md)、[库](packages/README.md)、[插件](plugins/README.md)、[组合](profiles/README.md)、[ACP 扩展](extensions/acp/README.md)、[Channels 扩展](extensions/channels/README.md)、[Schedules 扩展](extensions/schedules/README.md) |
| 视觉与界面规范 | [设计](docs/design/README.md)、[桌面视觉系统](packages/ui-desktop/README.md) |
| 关键决策与历史版本 | [Agent Notes](.agents/notes/README.md)、[版本记录](docs/versions/README.md) |
| 开发流程与规范 | [CONTRIBUTING.md](CONTRIBUTING.md)、[AGENTS.md](AGENTS.md)、[术语表](docs/glossary.md) |

## 许可证

- 本项目源码基于 [MIT](LICENSE) 许可证开源。
- 仓内直接捆绑的 Android 字体（`Google Sans Flex`、`JetBrains Mono`）基于 **SIL Open Font License 1.1（OFL-1.1）** 分发；双许可运行时传递依赖中，`elkjs` 依 **EPL-2.0** 路径分发（未修改源码，上游地址 <https://github.com/kieler/elkjs>），`dompurify` 依 **Apache-2.0** 路径分发。完整说明与 OFL-1.1 正文见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- `pnpm build` 仅编译 `out/`；执行 `pnpm package:win`（以及 `package:mac`、`package:linux`）时会自动以严格合规校验模式（`--strict`，校验 SPDX 表达式并提取可用许可证全文）生成完整的第三方开源许可证清单（`licenses.json`），桌面端可在「设置 → 关于 → 开源许可证」查看，Android 端可在「设置 → 通用 → 开源许可证」查看。
