# 路线图

Sokami 作为个人借助 AI 全力打造的开源 Agent Harness，自 2026-11-25 起取消死板的版本号切片约束，不再用 `v0.2 / v0.3 / v0.6` 限制范围与交付节奏，改为按能力依赖和真实体验闭环滚动推进。产品定义与原则在[产品定义](overview.md)；现在做到哪一步只看[当前状态](../STATUS.md)；2026-11-25 全面对齐的依据见 [Harness 长期蓝图与工程原则](../../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md)。

## 能力推进路线

各阶段按依赖纵向打通，每完成一块都保证应用可启动、可真机使用；高价值体验可根据实测反馈穿插推进。

| 阶段 | 能力主题 | 用户能做什么 | 核心完成标准 |
|---|---|---|---|
| **阶段 0** | 视觉设计系统与模型层增强 | 确认并落地新一代桌面视觉系统与工作区布局框架；添加模型服务时一键选原厂官方接口预设；按模型自定义思考强度“关闭”参数；准确识别网关模型上下文容量并支持手动覆盖 | 项目所有者实机看当前窗口并定稿新设计系统；新壳承接双主题/键盘/输入法检查；模型官方预设、自定义思考关闭、真实三协议脱敏流测试通过 |
| **阶段 1** | 编程 Agent 核心内核 | 用内置工具在项目（及无项目会话专用目录）里读、搜、改文件与执行命令；使用统一 5 档模式（Plan / 手动确认 / 工作区自动 / 自动审查 / 完全权限）；运行中默认中途插话（Steer）或一键切排队（Queue）；三层自定义提示词（全局/项目/预设）+ 上下文透视器 + 自动/手动压缩 + 自动标题开关；粘贴拖拽图片（发模型自动缩放）与任意文件附件、`@文件/@目录/@会话` 引用 | 一次交办完成对真实项目的修改与验证；5 档模式（含语法级命令解析、安全只读白名单、审查模型自动判风险）真实跑通；Steer/Queue、中断恢复、压缩续聊、三层提示词可重建、4K 截图缩放与 `@` 引用全部实测通过 |
| **阶段 2** | 改动审查、可反悔回滚与完整工作台 | 每轮改动卡片完整捕获文件工具与命令行修改（DSH 双轨 Git 私有快照 + 自动降级）；PR 式并排/行内 Diff 审查并留行内批注一键发 AI 改；无冲突一键撤销、冲突二次确认「仍然撤销」且覆写前自动快照可 Redo；右侧按项目分组的工作台：带 Git 色标文件树 + CodeMirror 6 轻编辑（一键跳外部 IDE）、真实 PTY 多标签终端与后台持久进程、完整 Git 收口（按文件/块暂存丢弃、AI 写 commit、提交、分支、拉取推送、Worktree 视图）、代码诊断闭环（LSP/静态检查反馈） | 不离开应用走通“交办 → 审查批注 → 终端运行后台服务 → 诊断闭环 → Git 暂存提交”；shell 改动与可反悔回滚在 Windows 真仓库跑通；后台开发服务器跨轮次存活并可控 |
| **阶段 3** | 生态、异步多 Agent、透明记忆与效率套件 | 兼容主流目录（`.agents/skills`、`.claude/skills`、`.codex/skills`）的 Skills 与输入框 `/` 斜杠菜单；现代 MCP（Stdio/HTTP、Tools/Resources/Prompts/OAuth/热重载、`.mcp.json` 信任确认、细粒度开关与按需加载）+ 可开关内置 `web_fetch`；生命周期钩子（Hooks）；异步并行子 Agent（可独立配模型、侧栏折叠、点进观察与直接插话）+ 原生 Git Worktree 隔离；全局/项目分层 Markdown 透明记忆（索引常驻、按需读、可选后台提炼防复生）+ 全量 SQLite FTS5 检索（含工具输出与模型查历史）；全局命令面板（`Ctrl+K`）、多会话并发总览与分屏、系统通知/提示音、会话归档置顶标签与导出 Markdown | 真实 Skills 与 MCP 跑通且工具列表不撑爆上下文；Hooks 在真实改动后自动触发；多子 Agent 在独立 Worktree 并行编码并审查合并；记忆删除后不复生、工具报错可被 FTS5 检索到 |
| **阶段 4** | 外部插件与桌面分发 | 通过本地目录直挂、npm 或 Git 仓库安装外部插件（支持标准依赖、权限明示、安全模式防崩溃、重启生效）；Windows 安装包安装/升级/卸载（默认保留数据可选清空）、GitHub Releases 自动检查+手动安装更新、有后台任务关窗可留系统托盘、开源许可证清单 | 在干净 Windows 环境走通安装、升级、卸载与数据保留；真实外部插件的安装、停用、卸载和安全模式恢复走通 |
| **阶段 5** | 外部 Agent（ACP）与 Android 纯原生双向端 | 经独立外部插件（ACP 协议）接入本机 Codex / Claude Code 等外部 Agent 并支持同会话换手；Android 端采用纯原生 Kotlin + Jetpack Compose，内置“手机本机独立运行（文件整理与免 Root 系统能力）+ 远程连接电脑端桌面 Host 操控”双后端 | 外部 Agent 插件不影响原生 Harness 架构独立运行与换手；Android 纯原生本机引擎（含文件整理、系统权限、后台前台服务）与远程连电脑操控均在 arm64 真机验证通过 |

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
| 阶段 2 | DSH 双轨改动追踪、PR 批注 Diff、可反悔撤销、工作台与 LSP 闭环 | 已落地，决策与实测记录见[工作台、改动审查与代码诊断](../../.agents/notes/implemented/feature/2026-11-16-workbench-and-change-review.md)，现行契约见[架构地图](../architecture.md) |
| 阶段 3 | Skills 与 `/` 菜单、现代 MCP 与 `web_fetch`、Hooks | 已落地，探针见[阶段 3 探针记录](../../.agents/notes/implemented/architecture/2026-11-27-stage3-probes.md)，现行契约见 [`skills`](../../plugins/host/skills/README.md)、[`mcp`](../../plugins/host/mcp/README.md)、[`tool-web`](../../plugins/host/tool-web/README.md)、[`hooks`](../../plugins/host/hooks/README.md) |
| 阶段 3 | 异步多 Agent 与 Worktree、透明 Markdown 记忆、全量 FTS5 搜索与效率套件 | 已落地，现行契约见 [`subagents`](../../plugins/host/subagents/README.md)、[`memory`](../../plugins/host/memory/README.md)、[`search`](../../plugins/host/search/README.md)、[`palette`](../../plugins/desktop/palette/README.md)、[`notifications`](../../plugins/desktop/notifications/README.md) |
| 阶段 4 | 安装包、更新、托盘与外部插件 | [分发与外部插件](../../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)（开工时按蓝图升级） |
| 阶段 5 | 外部 Agent（ACP）与 Android 双向端 | [驱动外部 Agent](../../.agents/notes/proposed/feature/2026-11-24-external-agents.md)、[Android](../../.agents/notes/proposed/architecture/2026-11-16-android.md) |

## 还没有排进版本的能力

以下能力已讨论并留作未来可选扩展，暂不纳入当前主线推进表：

| 能力 | 现状与原因 |
|---|---|
| 多窗口 | 协议按多窗口设计（每窗口一条 GUI 连接、表单带修订号），目前单窗口优先，分屏先在单窗口内满足多会话并发需求 |
| 界面语言切换 | 全部文案走词典架构，目前以简体中文为默认语言，待公开前再补英文词典与切换 |
| 定时 / 循环自动化任务（Schedules） | 2026-11-25 访谈暂不纳入主线，未来可基于插件架构独立扩展 |
| 内置本地网页预览 | 阶段 2 工作台不内置浏览器，直接用系统浏览器打开本地链接，未来可做可选插件 |
| 桌面上的设备控制 | 操作外部桌面应用与浏览器，留作远期通用 Agent 扩展 |
| 原生协议级 PDF 内容块 | `pi-ai` 四种协议均只传输文本与图片块；任意 PDF 及非文本文件通过落盘附件 + 路径交由模型按需用工具读取已通吃全部格式 |

## 推进原则

- **追求最优解，不怕麻烦。** 不为了省事选缩水方案；拿不准的边界先在本机跑探针验证，再落地最好的架构。
- **按依赖纵向打通。** 每块能力从 Host 契约、协议到桌面界面一次做通，不留无调用方的半成品。
- **每次交付应用都可用。** 每个单元做完后类型检查通过、应用可正常启动。
- **范围变化先问再改。** 偏离核心定位或增删大范围方向时先与项目所有者确认。
- **动手前先交叉核对事实。** 结合最新参考源码与已安装依赖版本核对边界，避免过时假设。
