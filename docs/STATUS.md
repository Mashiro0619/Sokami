# 当前状态

更新：2026-11-27

## 阶段

[v0.1.0](versions/v0.1.0.md)（对话闭环）与 [v0.1.1](versions/v0.1.1.md)（分叉会话）均已完成并封存。2026-11-25 取消后续死板版本号切块，改为按[路线图](product/roadmap.md#能力推进路线)的六个能力阶段滚动推进；永久工程原则、整体拍板与交互/运行时细则分别记在 [Harness 长期蓝图与工程原则](../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md) 与 [Harness 交互与运行时细则](../.agents/notes/implemented/product/2026-11-25-harness-ux-and-runtime-details.md)。

当前已完成里程碑（2026-11-25 – 2026-11-27）：

- **阶段 0 全部落地**：参考项目全量更新、Windows Git 私有索引快照探针通过、桌面前端改版与 `~/.sokami` 数据根目录迁移、四协议多协议模型覆盖（新增 `google-generative-ai`）、凭据引用分离与按需查看、出站代理与瞬时错误自动重试、对话设置页均已落地并验收。
- **阶段 1（编程 Agent 核心内核，Phase 0 + Slice 1A–1E）全部实现、完成 4 路对抗审查、P0/P1/P2/P3 全量加固、实机全链路交互/真 API/打包验收，并已完成 12 笔原子化 SSH 签名提交**：
  - **Phase 0（本机工具链探针）**：在 Node 24.22.2 与 Electron 45.3.2 上完成 `koffi@3.3.8` Win32 Job Object 进程树强杀、`@silvia-odwyer/photon-node@0.3.4` Worker 图片缩放、`web-tree-sitter@0.27.2` + `tree-sitter-powershell@0.26.6` + `tree-sitter-bash@0.25.1` 语法解析与 `@vscode/ripgrep@1.18.0` 实测。
  - **Slice 1A（基础契约、资源存储与四协议工具/图片升级）**：`packages/contracts` 增补 `apr`/`prl`/`que`/`job`/`clr` ID；新增 `@sokami/host-resources`（内容寻址 Blob、多对多 `resources_session_ref` 共享句柄与引用计数、`sha256` 并发锁、`stageFile` 路径守卫与有界读取、零依赖图片嗅探、Worker 懒缩放变体缓存与解压炸弹/超时/上限防护、`gcOrphans()` 孤儿清理）；升级 `@sokami/host-models` 与 `@sokami/host-model-pi-ai` 支持四协议工具调用、多模态图片输入、确定性 `toolCallId` 跨协议规范化、非 `completed` `toolCall` 剥离、`FOREIGN_ORIGIN` 跨模型历史脱敏、Gemini 签名与 Anthropic `prefixFingerprint`。
  - **Slice 1B（多步 Agent 循环、内置文件/命令工具与运行期 Steer/Queue）**：新增 `@sokami/host-tools`（`ctx.tools`、fail-closed 守卫链、UTF-8 安全超长输出落盘与 `resourceId` 引用、Windows `path-guard` 混斜杠/悬空符号链接/无项目临时工作区豁免）、`@sokami/host-tool-files`（`read` 支持 `resourceId` 与过期编辑守卫、`list`/`glob`/`grep` 受保护路径过滤与 ASAR 解包、`write`/`edit` 非重叠模糊替换与混合 CRLF/LF 保留）、`@sokami/host-tool-shell`（PS 7/5.1 `-OutputFormat Text` 与 `$?` 门控 `$LASTEXITCODE` 及大命令 UTF-8-BOM 临时脚本、Win32 Job Object 进程树强杀、前后台统一强杀与跨会话隔离）与 `@sokami/desktop-tools`（语义工具卡片、彩色 Diff、实时输出与 `shell/jobUpdated` 后台任务同步）；升级 `host-sessions` 支持多步循环、工具批次后置缓冲（杜绝消息错序与 `clearContext` 孤立 `toolResult`）、有界并行读池（8）与独占写入栅栏、重复调用提醒、带附件与 `@session` 的原子 Steer/Queue（`sessions_queued_message`）、权限/审批/澄清审计事件落盘、`retryTurn` 安全门禁、4 场景 `host_restarted` 补记及串行删除；升级 `desktop-conversation`（工具专用步骤折叠、连续只读工具跨步分组、Steer/Queue 徽章）与 `desktop-composer`（运行期 Steer/Queue 携带附件与可编辑待发队列条）。
  - **Slice 1C（5 档权限、语法解析、Guardian、Plan 模式与 `ask_user`）**：新增 `@sokami/host-permissions`（5 档模式、`web-tree-sitter` PowerShell/Bash fail-closed 命令解析与结构化危险识别、Shell 路径/PSDrive/UNC/受保护路径守卫、持久化规则与 `opaque` 拒绝匹配、XML 定界 + Unicode 重复键校验 + `seq` 增量上下文 + 轮次恢复熔断的 Guardian 自动审查、`ask_user` 与 `propose_plan` 元工具）与 `@sokami/desktop-permissions`（独立新会话草稿模式防全局提权、高风险二次确认、修复 `<StrictMode>` 选择器的审批与 `@shadcn/react` `Questionnaire` 中文澄清条、结构化 Markdown Plan 审阅卡、全局/项目规则管理页）。
  - **Slice 1D（三层提示词、`AGENTS.md` 发现、上下文检查器、自动/手动压缩与辅助模型）**：新增 `@sokami/host-prompts`（内置默认 → 全局 → 项目/预设三层模板、项目显式取消预设、`AGENTS.md`/`AGENTS.override.md`/`CLAUDE.md` 严控边界的根链及子目录按需发现）与 `@sokami/desktop-context`（底部微缩上下文环与 6 维度 Popover、支持 `Esc` 与原生文件定位的检查器弹窗、防覆写脏草稿的提示词设置页、自动标题/自动压缩/辅助模型设置）；升级 `host-sessions` 支持 `system.snapshot`、实时 6 维度统计与重建预览、`prefix_replay`（`toolChoice: "none"`）/ `serialized_transcript`（CJK token 上限与 `overflow` 强制切换并保留当前提问）双轨压缩、手动压缩会话并发锁、`session/fork` `before` 保护，以及 `desktop-conversation` 压缩分割线（含完整文件列表与错误展示）。
  - **Slice 1E（附件、大段粘贴、图片缩放与 `@` 模糊引用）**：Electron 45 主进程对话框共享并发锁与 preload `dialog.pickFiles` / `webUtils.getPathForFile`、显式 `asarUnpack` 打包配置；新增 `@sokami/host-references`（50,000 条有界文件/目录索引、工具写后自动失效刷新、`@dir` 下钻与 `@session` 搜索）；升级 `host-sessions` 支持附件草稿持久化（`0004-draft-attachments`）、非视觉模型 `turn.images_unsupported` 拦截与跨模型图片占位、按模型上限懒缩放图片（含多步循环与中止信号）、`@session` 忽略代码块并优先保留最新结论的冻结快照及分叉共享资源引用；升级 `desktop-composer`（拖拽/粘贴/文件选择器与 20 件/25 MiB 限额、大段粘贴折叠芯片与磁盘按需展开、非视觉提示、悬浮 `@` 模糊弹层与键盘跟随）与 `desktop-conversation`（Portal 图片灯箱失败态、已发粘贴芯片展开）。

- **视觉体系与官方 shadcn 组件全面对齐（2026-11-26 – 2026-11-27）**：`@sokami/ui-desktop` 全量对齐 `ui.shadcn.com` 官方 Neutral 令牌与 `base-nova` 组件默认值（累计收齐 49 个官方基础组件与 5 个组合组件、0 闲置，含新增的 `Tabs`/`ButtonGroup`/`Table`/`RadioGroup`/`HoverCard`/`Avatar`/`Skeleton`/`Accordion` 及对话 Markdown 官方 `CodeBlock`/`Table` 替换；全量桌面插件清零手写同类组件、原生 `title=`、`dark:`、原生表单控件与 `<12px` 字号覆写，修复嵌套 `Tabs` 方向穿透、工作台/终端标签嵌套按钮、深色选择器权重覆盖与小窗口设置侧栏滚动）；内置离线可变字体 `@fontsource-variable/geist` 与 `@fontsource-variable/geist-mono` 并新增 Win32 本机字体枚举与独立字体自定义；AI 思考与工具步骤改为默认极简无图标（可经 `view.conversation.showTraceIcons` 开启）；升级设置弹窗全页搜索直达，完成 3 轮对抗评审、全页面深浅双主题 Electron CDP 实机验收（0 控制台报错/警告）与 Windows 重新打包。
- **阶段 2（改动审查、可反悔回滚与完整工作台，Slice 2A–2E）全部实现并完成 5 切片实机 Electron CDP 交互与截图验收**：
  - **Slice 2A（工作台容器、共享文本库与外部 IDE 联动）**：新增 `@sokami/text-io`；主进程 + `desktop-native` 实现 Windows 外部 IDE 探测与拉起（兼容中文注册表与 `ELECTRON_RUN_AS_NODE` 剥离）；`desktop-shell` 新增右侧 `workbench.aside` 与底部 `workbench.bottom` 可调分屏容器；新增 `@sokami/desktop-panel`（按项目分组多标签、顶栏「打开」拆分按钮、设置「工作台」页）；`desktop-conversation` 新增 `conversation.turn.footer` 插槽。
  - **Slice 2B（DSH 加固双轨改动追踪、PR Diff 审查与可反悔 Undo/Redo）**：新增 `@sokami/host-changes`（私有 Git 树快照 + 文件工具写前捕获、SQLite 持久化、SHA-256 冲突检测与强制撤销前自动拍磁盘备份支持 Redo 还原、撤销后经 `workspace-changes` 上下文消息落盘）、`@sokami/ui-desktop` `DiffView`（Unified/Split + Shiki JS 引擎零 WASM 高亮 + 选区与行内批注槽）、`desktop-composer` `ctx.composer` 结构化引用芯片，以及 `@sokami/desktop-changes`（轮次改动卡、PR 审查页、中文冲突确认弹窗与 `changes.undoLastTurn` 命令）。
  - **Slice 2C（项目文件树与 CodeMirror 6 轻编辑）**：新增 `@sokami/host-workspace`（`chokidar@6.0.0` `depth: 0` 局部监听、`@vscode/ripgrep@1.18.0` 文件名搜索、`baseHash` 乐观锁与 BOM/CRLF 保留）与 `@sokami/desktop-files`（`ctx.files` 服务、模块化 CM6 编辑器零重建主题切换、冲突保存与未保存关闭确认弹窗、代码选区引用与外部 IDE 跳转）。
  - **Slice 2D（内置多标签 PTY 终端与后台任务统一管理）**：`packages/contracts` 新增 `TerminalId`；新增 `@sokami/host-terminals`（`node-pty@1.1.0` `useConptyDll: true` + `ready_datapipe` + `@xterm/headless@6.0.0` + `@xterm/addon-serialize@0.14.0` 重连快照 + Windows ConPTY 句柄清理防进程挂起）与 `@sokami/desktop-terminal`（懒加载 `@xterm/xterm@6.0.0` 底部抽屉与右侧面板无缝停靠切换、与 `host-tool-shell` 后台长任务统一视图），补齐 `apps/desktop` `node-pty` `asarUnpack` 打包配置。
  - **Slice 2E（完整 Git 工作流、双层代码诊断与可选 Tier 2 LSP）**：新增 `@sokami/host-git` + `@sokami/desktop-git`（状态、按文件/按块暂存与取消暂存、放弃更改、AI 生成提交说明与提交、分支管理、远程同步与 Windows 安全 Worktree 管理）；新增 `@sokami/host-lsp`（可选 Tier 2 字节精确 `Content-Length` Stdio LSP 客户端，默认关闭且永不自动下载）与 `@sokami/host-diagnostics`（Tier 1 自动探测 Biome/Oxlint/ESLint/Ruff/tsc/Cargo/Go/自定义命令 + `edit`/`write` 后置钩子注入错误摘要到 `tool.result` 与 `details.diagnostics`）；升级 `@sokami/desktop-tools` 内联显示前 3 条诊断错误；新增 `@sokami/desktop-diagnostics`（「问题」面板、文件树角标与 CM6 波浪线实时同步、一键发给 AI 修复及工作台设置分组）。
- **阶段 3（生态、异步多 Agent、透明记忆与效率套件，Phase 0 + Slice 3.0 / 3A–3E）全部实现并完成全量测试、文档检查与 Windows 打包验证**：
  - **Phase 0 & Slice 3.0（探针与共享底座）**：完成 Node 24 SQLite FTS5 + CJK Bigram、MCP SDK v2、Windows 原生通知句柄生命周期探针（记入 [2026-11-27-stage3-probes.md](../.agents/notes/implemented/architecture/2026-11-27-stage3-probes.md)）；新增 `@sokami/process-tree`（Win32 Job Object + 环境变量清洗共用库）；`packages/contracts` 增补 `mcp`/`wkt`/`mem`/`hok` ID；升级 `host-tools`（动态工具提供者、单调收紧预守卫钩子）与 `host-sessions`（迁移 `0005`、上下文源、前置提示与停止门禁钩子、`session/updateMeta`、`session/exportMarkdown`）。
  - **Slice 3A（Skills 生态与统一 `/` 斜杠菜单）**：新增 `@sokami/host-skills`（仅激活 Sokami 托管 `<dataDir>/skills`、自定义目录与经 Trust-by-Digest 授权的项目技能；对 `~/.agents`/`~/.claude`/`~/.codex`/`~/.cursor`/`~/.gemini`/`~/.config/opencode` 等外部工具目录仅作只读发现与去重展示，由用户显式按需导入/移除；YAML 容错与符号链接边界守卫、`skills-catalog`、`skill` 工具与 `/<name>` 展开）与 `@sokami/desktop-skills`；升级 `desktop-composer` 实现统一 `/` 斜杠命令弹层与 `registerSlashProvider`。
  - **Slice 3B（现代 MCP + 延迟加载 + 可开关 `web_fetch`）**：新增 `@sokami/host-mcp`（`@modelcontextprotocol/client@2.4.0` Stdio + Job Object / Streamable HTTP + OAuth 2.1 Loopback PKCE、`.mcp.json` SHA-256 信任门禁、阈值 20 延迟加载与 `mcp_load_tools`、Resources `@mcp:` 引用、Prompts、热刷新）、`@sokami/host-tool-web`（可开关 `web_fetch`、完整 IPv4/IPv6/Metadata/CGNAT/ULA 防 SSRF 与逐跳重定向 DNS 校验）与 `@sokami/desktop-mcp`；扩展 `host-permissions`（域名与 MCP 服务规则、`forceAsk`）与 `host-references`（外部提供者）。
  - **Slice 3C（生命周期 Hooks 引擎）**：新增 `@sokami/host-hooks`（8 生命周期节点、全局 + 项目 `.sokami/hooks.json` + 可选兼容 `.claude/settings.json` 均强制 SHA-256 信任门禁、exit 0/2/`failClosed`/`async`、200 条审计环缓冲与 `hooks/testRun`）与 `@sokami/desktop-hooks` 设置页。
  - **Slice 3D（异步并行子 Agent + 原生 Git Worktree 隔离）**：升级 `@sokami/host-git`（托管 Worktree 创建/检视/4 种集成方式/安全清理与仓库租约锁）；新增 `@sokami/host-subagents`（`spawn_agent`/`send_agent_message`/`wait_agents`/`list_agents`/`stop_agent`、单调权限夹紧、零轮询事件驱动邮箱与 500ms 合并唤醒、父停不杀子/父删级联删）与 `@sokami/desktop-subagents`（父子切换条、审批冒泡预警、一键停止全部子 Agent 与 Worktree 管理抽屉）；升级 `desktop-sessions` 侧栏折叠子 Agent 并展示 Worktree 分支。
  - **Slice 3E-1（透明 Markdown 记忆与防复活墓碑）**：新增 `@sokami/host-memory`（全局与项目分层 Markdown 文件 + `MEMORY.md` 160 行/6 KiB 索引同步、符号链接防护、4 个记忆工具、删除自动写防复活墓碑、默认关闭的可选后台提炼）与 `@sokami/desktop-memory` 设置页。
  - **Slice 3E-2（全量 SQLite FTS5 检索与 `session_search`）**：新增 `@sokami/host-search`（独立衍生库 `<dataDir>/search-index.db` 损坏自愈、Unicode61 + CJK Bigram、16 KiB 工具输出头尾截断、事件实时增量同步与非阻塞分片回填、排除当前进行中轮次的 `session_search` 动态工具）与 `@sokami/desktop-search`（`Ctrl+Shift+F` 全文检索弹窗与高亮跳转）。
  - **Slice 3E-3（效率套件）**：`@sokami/ui-desktop` 新增 `Command`（`cmdk@1.1.1`）；升级 `desktop-commands` 支持可持久化自定义快捷键、保留键拦截与冲突检测；新增 `@sokami/desktop-palette`（`Ctrl+K` 统一命令面板与「快捷键」设置页）；升级 `desktop-sessions`（引用计数并发多会话订阅、双栏分屏 `panesSource`、总览模式、置顶/标签/归档/Markdown 导出）与 `desktop-conversation`（多会话总览卡片网格与双栏并排分屏）；主进程与 `desktop-native` 补齐原生通知防 GC 强引用、任务栏闪烁与文本保存对话框；新增 `@sokami/desktop-notifications`（焦点与分屏可见性免打扰、点击直达会话、可选 Web Audio 提示音与设置页）。
- **双端技术栈拍板（2026-11-26）**：项目所有者明确确认 Windows 桌面端保持 `Electron + React + TypeScript` 不变，Android 端放弃在手机上塞入 Bionic Node Host，改为纯原生 `Kotlin + Jetpack Compose`（统一 `SessionBackend` 双后端：手机本机纯 Kotlin 独立引擎 + 远程连接 Windows 桌面 Host），详见 [Android 提案](../.agents/notes/proposed/architecture/2026-11-16-android.md)。

应用当前装配：桌面固定挂载 `native`、`connection`，默认组合装配 29 个桌面插件（`logger`、`i18n`、`slots`、`commands`、`shell`、`settings`、`theme`、`projects`、`sessions`、`panel`、`models`、`conversation`、`tools`、`permissions`、`context`、`composer`、`changes`、`files`、`terminal`、`git`、`diagnostics`、`skills`、`mcp`、`hooks`、`subagents`、`memory`、`search`、`palette`、`notifications`）；Host 固定挂载 `platform`、`rpc`，默认组合装配 28 个 Host 插件（`logger`、`storage`、`settings`、`credentials`、`resources`、`projects`、`prompts`、`models`、`model-pi-ai`、`tools`、`tool-files`、`tool-shell`、`tool-web`、`permissions`、`sessions`、`changes`、`workspace`、`terminals`、`git`、`lsp`、`diagnostics`、`references`、`skills`、`mcp`、`hooks`、`subagents`、`memory`、`search`）。

开发用的 Node 为 24.22.2（与 Electron 45.3.2 内嵌一致，见[开发环境](development.md#需要的工具)）。

## 未完成

1. **阶段 0 剩余样本补全**：录制真实服务各协议脱敏流样本补进 `model-pi-ai` 测试（趁 `F:\work\sokami\w09-wrap\real\key.txt` 的 Key 仍有效时做）。
2. **阶段 4（外部插件与桌面分发）**：按[路线图](product/roadmap.md#能力推进路线)推进外部插件安装/安全模式、Windows 安装/升级/卸载、GitHub Releases 更新检查与后台系统托盘。
3. **首次公开分发前**：把 Electron 升到当时最新 45.x 补丁版（目前 45.3.2），确认远端仓库、公开时间、项目地址与 `SECURITY.md`。
4. **待按 2026-11-25 蓝图升级的旧提案**：`.agents/notes/proposed/` 下 2026-11-16 写下的其余功能提案在进入对应阶段开工时直接改写为最新权威设计。

## 没有实际运行过的

- 真实物理显示器 150% DPI 缩放、真实微软拼音输入法肉眼组字交互，以及 Anthropic / OpenAI Responses / Gemini 协议下的真实多步工具链（阶段 1 已完成开发态 18 项全链路 CDP 实机交互与截图审看、`openai-completions` 真实模型工具调用/中途停止/错误 Key 实测，以及 Windows NSIS `win-unpacked` 打包态 `photon-node`/`ripgrep`/`tree-sitter`/`koffi` 实机运行）。
- OpenAI 与 Anthropic 官方原厂接口的思考内容与签名带回；真实断网恢复。
- 驱动外部 Agent（阶段 5）：ACP 适配器（`codex-acp`、`claude-agent-acp`）与真实轮次未运行过。
- Android 纯原生端（阶段 5）：Kotlin + Compose 本地引擎、免 Root 设备控制与远程连接桌面 Host 尚未进入实现阶段。

## 等项目所有者回答

2026-11-25 `/grill-me` 与阶段 1 实施计划已全部拍板。当前仍待项目所有者决定的只有一项：

1. **公开时间、项目地址与 `SECURITY.md`（首次公开分发前决定）**：许可证已定 MIT（[LICENSE](../LICENSE)），Windows `appId` 已定 `com.mashiro.sokami`，暂不配置 Git 远端。

*注：仓库外留存的真实测试 Key 在 `F:\work\sokami\w09-wrap\real\key.txt` 与 `F:\work\sokami\dev\w09-real`（密文），录制完脱敏流样本并确认不再需要后，再请示删除。*

## 材料位置

仓库外的工作材料在 F 盘，会被清理；结论都已写进仓库里的文档。

- 2026-11-27 shadcn 全面对齐、全页面深浅双主题 Electron CDP 实机巡检与多轮评审验收材料：`F:\work\sokami\shadcn-audit-verify\`、`F:\work\sokami\codeblock-verify\`。
- 2026-11-27 阶段 2 边界探针与 5 切片实机 Electron CDP 验收材料：`F:\work\sokami\stage2-probes\`、`F:\work\sokami\stage2-verify\`。
- 2026-11-26 阶段 1 Phase 0 本机工具链探针：`F:\work\sokami\stage1-probes\`（`run-probes.mjs`：Node 24 与 Electron 45 下实测 `koffi` Job Object、`photon-node` Worker、`web-tree-sitter` PowerShell/Bash、`@vscode/ripgrep`）。
- 2026-11-25 阶段 0 收尾探针与验收脚本：`F:\work\sokami\stage0-wrap-2026-11-25\`。
- 2026-11-25 蓝图文档检查与问答底稿：`F:\work\sokami\grill-me-2026-11-25\`、`F:\work\sokami\agents-2026-11-24\owner-answers.md`。
- 2026-11-25 Windows Git 私有索引快照探针：`F:\work\sokami\probe-git-snapshot-2026-11-25\`。
- v0.1.1 / v0.1.0 历史探针与实测输出：`F:\work\sokami\v011-fork\`、`F:\work\sokami\w01-desktop\` 至 `F:\work\sokami\w09-wrap\`。
- 参考项目：仓库内 `.references/`（被 Git 忽略）。
