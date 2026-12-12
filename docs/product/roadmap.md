# 路线图

Sokami 作为个人借助 AI 全力打造的开源 Agent Harness，自 2026-11-25 起取消死板的版本号切片约束，并于 2026-12-05 完成方向重校准：**每个能力模块直接按终态架构一次做到完美级，不做“先写阉割过渡版、后续再补齐”的假分期**。产品定义与原则在[产品定义](overview.md)；现在做到哪一步只看[当前状态](../STATUS.md)；决策依据见 [Harness 长期蓝图与工程原则](../../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md) 与 [方向重校准与终态直达路线图](../../.agents/notes/implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md)。

## 能力推进路线

已完成阶段 0–3 作为现有主干；后续按「先立底座再铺功能、每块一步到位」顺序推进：

| 顺序 / 阶段 | 能力主题 | 用户能做什么 | 核心完成标准 |
|---|---|---|---|
| **阶段 0**（已完成） | 视觉设计系统与模型层增强 | 桌面视觉系统与工作区布局框架；四协议模型服务（含 Gemini 原生）、官方接口预设、自定义思考关闭、上下文容量识别与脱敏真实流回归 | 全量验收通过 |
| **阶段 1**（已完成） | 编程 Agent 核心内核 | 内置文件/命令工具、统一 5 档权限（含语法级解析、安全只读白名单与 Guardian）、Steer/Queue、三层提示词 + 上下文透视器 + 压缩 + 自动标题、图片缩放与任意文件附件、`@` 模糊引用 | 全量验收通过 |
| **阶段 2**（已完成） | 改动审查、可反悔回滚与工作台 | DSH 双轨 Git 私有快照、PR 式并排/行内批注 Diff、可反悔 Undo/Redo、文件树 + CM6 轻编辑、真实 PTY 多标签终端与后台进程、完整 Git 收口、Tier 1 静态检查诊断闭环 | 全量验收通过（Tier 2 LSP 按 2026-12-05 决策移除） |
| **阶段 3**（已完成） | 生态、异步子 Agent、透明记忆与效率套件 | Skills 与 `/` 菜单、现代 MCP（延迟加载/OAuth/Resources/Prompts）+ `web_fetch`、Hooks、异步并行子 Agent + Git Worktree、分层 Markdown 透明记忆与防复活墓碑、SQLite FTS5 检索、`Ctrl+K` 命令面板、多会话总览/分屏、系统通知与导出 Markdown | 全量验收通过 |
| **模块 0**（已完成） | 移除 Tier 2 LSP 瘦身 | 去除闲置的重型 LSP 客户端，保持诊断聚焦轻快的 Tier 1 静态检查 | `plugins/host/lsp` 及相关接线/设置/文档已彻底移除并验收通过 |
| **模块 1**（已完成） | 终态外部插件底座 + 标杆插件 ACP | 通过本地目录、Git 仓库、压缩包、官方捆绑扩展或直接让 Agent 现场编写/修改并**热加载（HMR）**标准 Cordis 插件（TS/TSX/CSS 零构建直载、按需本机 `pnpm`/`npm` 含 `allowBuilds`、强制审批与预检、安全模式）；安装首个官方外部插件 **ACP**（v1/v2 + Antigravity 兼容）驱动 Codex / Claude Agent 或自定义代理并同会话便携交接 | 见 [`host-plugin-manager`](../../plugins/host/plugin-manager/README.md)、[`desktop-plugin-manager`](../../plugins/desktop/plugin-manager/README.md) 与 [`extensions/acp`](../../extensions/acp/README.md) |
| **模块 2**（已完成） | 富交互渲染 + 内置浏览器 | 对话内离线渲染 KaTeX 公式与 Mermaid 图表，交互式 HTML/SVG Artifacts 沙箱预览并一键投送工作台大屏；右侧工作台内嵌隔离 `WebContentsView` 浏览器（多标签、人机接管登录、本地预览）并支持 Agent 点击/填表/读无障碍树/抓报错/截图 | 全量验收通过（`23/23` CDP E2E，零外联沙箱与隔离协议 CSP） |
| **模块 3**（已完成） | 完整多 Agent Swarm 协作 | 在轻量 `spawn_agent` 之外启用团队 Swarm：共享消息板（`@worker`/`@all` 广播唤醒与同级协作）、共享任务看板与切片、Worktree/目录隔离、停滞看门狗与可视化 Swarm 协作面板 | 全量验收通过（42 项审查加固 + `18/18` CDP E2E） |
| **模块 4**（已完成） | 桌面分发与壳完善（Windows x64） | 后台活跃度与系统托盘（有任务留托盘/无任务退出可调）、版本变更前数据库 `VACUUM INTO` 自动备份、开源许可证清单、自定义 NSIS 卸载页（默认保留数据可选清空）、`electronFuses` 加固、三件套多形态更新（NSIS 应用内更新 / 便携版与 `zip` 只读检查跳转）、**多窗口**、**中英文切换（`zh-CN`/`en-US`）** | 全量验收通过（44 项审查加固 + `19/19` CDP E2E + Windows 三件套） |
| **模块 5**（已完成） | 远程 Host 服务 + 浏览器轻量 Web 端 | 默认关闭的 Host 远程 WebSocket/WSS 服务（LAN / Tailscale，支持托盘与无界面常驻、配对码 + 设备令牌 + 撤销 + 断线重连同步），以及复用同一套协议的浏览器轻量 Web 端 | 全量验收通过（38 文件审查加固 + `19/19` 打包态 CDP E2E + 无界面守护进程实测） |
| **模块 6**（已完成） | Android 纯原生双向端（MD3E 1.6 旗舰版） | 纯原生 Kotlin + Jetpack Compose（Gradle `9.8.2` + AGP `9.5.3` + Kotlin `2.5.0`，`minSdk 34` / `targetSdk 36`，Material 3 Expressive `1.6` + Navigation 3 + Adaptive 双栏），双后端融合「远程连接桌面 Host（扫码配对、上下文检查器、Diff 推送、回退、Swarm）」与「手机本机独立 Agent（透明记忆、提示词自动化、四页签工作台、免 Root Shizuku/无线 ADB 虚拟屏与草稿态延迟新建）」 | 全量验收通过（6 模块 `163/163` 单测、Compose 0 非 skippable、三轮全仓对抗审查与六阶段优化精修、已签名 `app-release.apk` 经 `apksigner` Scheme v3 验签，及 MuMu Android 15 实机冷启、`gfxinfo` 0% jank 与完整 MD3E 动效验收） |
| **Wave A–E 终态升级**（已完成） | 开源标杆对标与全仓能力补齐 | 引入 Windows 零 UAC ACL 沙箱、桌面 Computer Use 操控（`plugins/host/computer-use` + `plugins/desktop/computer-use`）、捆绑扩展 `extensions/channels`（6 平台 IM 机器人）与 `extensions/schedules`（定时/循环任务）、ACP v2 协议完整透传、三平台统一打包与 Ed25519/Authenticode 更新验签 | 全量验收通过（三轮对抗复审共 171 项缺陷闭环，决策见[升级计划](../../.agents/notes/implemented/architecture/2026-12-08-full-repo-oss-audit-and-upgrade-plan.md)） |

## 历史版本记录

### 版本顺序

早期骨架阶段按传统版本号推进并已全部完成封存，记录留在 [docs/versions/](../versions/README.md)（只读归档，不再修改）；2026-11-25 起取消后续版本号束缚，统一按上方[能力推进路线](#能力推进路线)推进。

| 已封存版本 | 名称 | 交付内容 | 记录 |
|---|---|---|---|
| v0.1.0 | 对话闭环 | 应用壳与双进程骨架、项目与会话、三协议模型服务与加密凭据、流式对话与思考强度、窗口打包验证 | [v0.1.0](../versions/v0.1.0.md) |
| v0.1.1 | 分叉会话 | 从已结束轮次分叉出新会话；回到任意用户消息改写重发（`session/fork` + `session.forked`） | [v0.1.1](../versions/v0.1.1.md) |

v0.1.0 排在最前面的理由见[第一个版本先做对话闭环](../../.agents/notes/implemented/product/2026-11-16-conversation-first-roadmap.md)；分叉设计理由见[分叉成新会话](../../.agents/notes/implemented/feature/2026-11-25-session-fork.md)。

## 各能力的设计文档

已落地部分的现行契约在[架构地图](../architecture.md)、[子系统页](../subsystems/README.md)和各插件 `README.md`。后续能力在开工前整合为每模块一份权威设计（下列 2026-11-16 旧提案将按 2026-11-25 蓝图升级改写，不再保留旧保守限制）：

| 阶段 | 能力 | 现有提案 / 设计入口 |
|---|---|---|
| 阶段 0 | 蓝图与永久原则、交互与运行时细则、前端改版与存储/模型层增强 | [Harness 长期蓝图与工程原则](../../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md)、[Harness 交互与运行时细则](../../.agents/notes/implemented/product/2026-11-25-harness-ux-and-runtime-details.md)、[`~/.sokami` 默认数据目录与自定义路径方案](../../.agents/notes/implemented/architecture/2026-11-25-sokami-home-and-custom-data-dir.md) |
| 阶段 1 | 工具、Agent 循环、Steer 与队列 | 已落地，现行契约见 [`tools`](../../plugins/host/tools/README.md)、[`tool-files`](../../plugins/host/tool-files/README.md)、[`tool-shell`](../../plugins/host/tool-shell/README.md)、[`sessions`](../../plugins/host/sessions/README.md) 与 [架构地图](../architecture.md) |
| 阶段 1 | 5 档模式、语法级命令解析与自动审查 | 已落地，现行契约见 [Host `permissions`](../../plugins/host/permissions/README.md) 与 [桌面 `permissions`](../../plugins/desktop/permissions/README.md) |
| 阶段 1 | 项目规则、三层自定义提示词、透视器、压缩、附件与 `@` 引用 | 已落地，现行契约见 [`prompts`](../../plugins/host/prompts/README.md)、[`resources`](../../plugins/host/resources/README.md)、[`references`](../../plugins/host/references/README.md) 与 [桌面 `context`](../../plugins/desktop/context/README.md) |
| 阶段 2 | DSH 双轨改动追踪、PR 批注 Diff、可反悔撤销、工作台与 Tier 1 诊断闭环 | 已落地（Tier 2 LSP 已于模块 0 移除），决策与实测记录见[工作台、改动审查与代码诊断](../../.agents/notes/implemented/feature/2026-11-16-workbench-and-change-review.md)，现行契约见[架构地图](../architecture.md) |
| 阶段 3 | Skills 与 `/` 菜单、现代 MCP 与 `web_fetch`、Hooks | 已落地，探针见[阶段 3 探针记录](../../.agents/notes/implemented/architecture/2026-11-27-stage3-probes.md)，现行契约见 [`skills`](../../plugins/host/skills/README.md)、[`mcp`](../../plugins/host/mcp/README.md)、[`tool-web`](../../plugins/host/tool-web/README.md)、[`hooks`](../../plugins/host/hooks/README.md) |
| 阶段 3 | 异步多 Agent 与 Worktree、透明 Markdown 记忆、全量 FTS5 搜索与效率套件 | 已落地，现行契约见 [`subagents`](../../plugins/host/subagents/README.md)、[`memory`](../../plugins/host/memory/README.md)、[`search`](../../plugins/host/search/README.md)、[`palette`](../../plugins/desktop/palette/README.md)、[`notifications`](../../plugins/desktop/notifications/README.md) |
| 方向重校准 | 终态直达原则、减法清单与 6 大模块顺序 | [方向重校准与终态直达路线图](../../.agents/notes/implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md) |
| 模块 1 | 外部插件（TS/TSX + 双端 HMR + AI 自写）与 ACP 标杆插件 | 已落地，探针见[模块 1 本机探针记录](../../.agents/notes/implemented/architecture/2026-12-06-module1-probes.md)，现行契约见 [`host-plugin-manager`](../../plugins/host/plugin-manager/README.md)、[`desktop-plugin-manager`](../../plugins/desktop/plugin-manager/README.md) 与 [`extensions/acp`](../../extensions/acp/README.md) |
| 模块 2–5 | 富渲染/Artifacts/内置浏览器、Swarm、桌面分发与双语、远程 Host 与轻量 Web 端 | 已全部落地，现行契约见 [`host-browser`](../../plugins/host/browser/README.md)、[`desktop-artifacts`](../../plugins/desktop/artifacts/README.md)、[`host-swarm`](../../plugins/host/swarm/README.md)、[`host-remote`](../../plugins/host/remote/README.md)、[`apps/web`](../../apps/web/README.md) 与 [分发与外部插件](../../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md) |
| 模块 6 | Android 纯原生双向端（Kotlin + Jetpack Compose） | 已落地，现行入口与模块契约见 [`apps/android`](../../apps/android/README.md)、[`plugins/android`](../../plugins/android/README.md) 与 [Android 架构记录](../../.agents/notes/proposed/architecture/2026-11-16-android.md) |

## 还没有排进版本的能力

以下能力暂不纳入核心主线，后续可基于外部插件按需扩展：

| 能力 | 现状与原因 |
|---|---|
| 多媒体原生端点（生图/修图/TTS/ASR） | 不塞进主对话 `ModelProtocol`，未来作为独立外部插件提供工具与 `/` 命令 |
| macOS / Linux 桌面安装包实机验收 | 统一打包脚本（`apps/desktop/packaging/package.ts`）与 CI 矩阵已就绪，待推送后由 GitHub Actions 实跑构建并补充真机验收 |
| 可选 Docker / WSL 容器沙箱 | 当前以软件层 5 档权限 + Windows 零 UAC ACL 沙箱 + 路径守卫 + Guardian 为默认，保留沙箱插槽供未来容器插件接入 |
| 原生协议级 PDF 内容块 | `pi-ai` 四种协议均只传输文本与图片块；任意 PDF 及非文本文件通过落盘附件 + 路径交由模型按需用工具读取已通吃全部格式 |

## 推进原则

- **追求最优解，不怕麻烦。** 不为了省事选缩水方案；拿不准的边界先在本机跑探针验证，再落地最好的架构。
- **终态直达，不做阉割过渡版。** 每个能力模块直接按终态架构一次做到完美级，不人为拆出缩水 MVP 再返工。
- **按依赖纵向打通。** 每块能力从 Host 契约、协议到桌面界面一次做通，不留无调用方的半成品。
- **每次交付应用都可用。** 每个内聚单元验证通过即原子化 SSH 签名提交，模块收口完成实机验收与打包。
- **范围变化先问再改。** 偏离核心定位或增删大范围方向时先与项目所有者确认。
- **动手前先交叉核对事实。** 结合最新参考源码与已安装依赖版本核对边界，避免过时假设。
