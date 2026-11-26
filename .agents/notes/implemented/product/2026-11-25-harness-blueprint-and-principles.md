# Agent Note: Harness 长期蓝图与工程原则

Status: implemented

## 问题

完成 v0.1.0（对话闭环）与 v0.1.1（分叉会话）后，进入编程 Agent 主干建设前暴露出四类积累的偏差：

- 旧路线图按 `v0.2 / v0.3 / v0.4 / v0.5 / v0.6` 切得过细，且衍生出大量版本结转、验收套话和“提案抄一遍、规格抄一遍”的仪式开销，不适合个人借助 AI 高速迭代做顶级 Harness 的节奏。
- 多份 2026-11-16 提案为求稳妥做了明显缩水的保守选择（例如命令规则不支持引号/管道、零内置只读白名单、不追踪 shell 改动、撤销冲突直接卡死、阻塞式单层子 Agent、不兼容 `.claude/skills`、不搜工具输出、旧记忆全量硬塞上下文等）。
- 桌面前端改版的归属记错了（实为由维护 Agent 负责，而非项目所有者手改），且 24 条待确认产品问题分散在 `STATUS.md` 中未整体拉齐。
- 参考项目自 2026-11-15 后已有大量上游更新，且此前个别判断过度依赖单一参考（如低优先级的 PI-Desktop）或未对 Windows 真实边界跑探针。

2026-11-25 通过完整 17 轮 `/grill-me` 深度访谈、更新全部 10 个参考项目并运行本机 Windows 探针，将核心原则与长期能力蓝图一次性对齐。

## 决策

### 1. 永久工程原则与文档标准

- **追求最优解，不怕麻烦**：技术与产品决策一律以最优解为准，不因实现省事而妥协架构质量或体验；对不确定的系统边界先在本机跑探针实测。
- **多参考交叉比对，不盲信单一项目**：查阅顺序以 Codex 最高、其次 DSH、Pi（插件与扩展以 DSH 为先）起步，但必须横向对比多家标杆（含 Antigravity、Claude Code、T3 Code 等）的真实实现与踩坑记录。
- **取消死板版本号约束**：不再按 `v0.2 / v0.3 / v0.6` 切块，改为按依赖与体验闭环在[路线图](../../../../docs/product/roadmap.md#能力推进路线)滚动推进；已完成的 `v0.1.0`、`v0.1.1` 作为历史记录封存。
- **文档走“高信号、零冗余”中间路线**：保留防止跨会话失忆的关键护栏（根 `AGENTS.md`、架构地图、子系统与插件契约 README、关键决策 Agent Note、精简 `STATUS.md`），砍掉版本结转表和重复抄写，一个模块维护一份权威设计。

### 2. 核心产品与 Harness 架构拍板

- **产品定位**：以 Agent 为核心的独立编码工作台（Coding First、GUI First、Windows First、万物皆插件），复杂大段手写代码一键配合外部 IDE；编码做到极致后凭插件架构自然延伸通用场景。
- **统一 5 档模式**（融合 Antigravity、Codex、DSH、Claude Code）：`规划模式（Plan）`（批准后自动切回上次执行档）、`手动确认`、`工作区自动`（语法级命令解析处理引号/管道/`&&` + 内置常见安全只读命令白名单 + 灵活前缀记住规则 + 路径边界）、`自动审查`（可配置审查模型自动判风险，高风险暂停交由用户批准）、`完全权限`。底层采用软件层智能审核与路径边界，**不默认改动工程目录的 Windows NTFS ACL**，但在架构里预留沙箱插槽供将来接容器/WSL 或实验性开关。
- **运行中交互**：同时支持中途插话（Steer，默认，当前工具完即注入上下文）与排队（Queue，一键切换，草稿可编辑/删除/提前插队）。
- **改动追踪与可反悔撤销**：采用 **DSH 双轨方案**（Git 私有索引 + 会话临时对象库抓全量含 shell 修改；检测到 `git-lfs`/`core.splitIndex`、非 Git 目录、无 git 或被忽略/仓库外文件时平滑退回文件工具整文件捕获）；撤销在无冲突时一键写回，冲突时展示差异并允许二次确认「仍然撤销」，且**覆写前自动对当前磁盘内容拍临时快照并支持 Redo（撤销本次回滚）**。
- **三层自定义提示词与上下文透视器**：主系统提示词、压缩指令、自动标题指令、工具说明四类均支持查看全文、修改、恢复默认与上游更新提示；一步到位做全局 / 工程覆盖 / 多套预设三层；改后默认仅对新会话生效以保护 Prompt Cache，老会话可手动一键刷新（记会话事件）；输入框容量指示条支持点击展开「上下文透视器」查看各块 token 占比与真实上下文预览。工程绝对路径经动态环境消息注入；自动标题在设置页提供开关（关闭时取首条用户消息截断）。
- **附件与 `@` 引用**：图片支持粘贴截图/拖拽/选择，本地存原图、发请求按模型上限自动缩放，非视觉模型发送前明确拦截；小文本附件带内容、超大文本给路径分段读；PDF 等任意非文本文件落盘给路径由模型按需用工具读（不硬塞协议级 PDF 块或沉重解析库）；输入框支持 `@文件` / `@目录` / `@历史会话` 模糊引用。
- **前端改版与完整工作台**：前端大改版由维护 Agent 操刀（保留 React + Tailwind + shadcn/Base UI + 插槽机制），先跑起当前 v0.1 桌面窗口由项目所有者实机点评后再定视觉系统。右侧工作台按工程分组标签页：带 Git 色标的文件树 + CodeMirror 6 高亮与轻编辑（一键跳外部 IDE、选中代码引用）、PR 式行内批注 Diff 审查（批注汇总发 AI 改）、真实 PTY 多标签终端与持久后台进程、完整常用 Git 收口（按文件/块暂存丢弃、AI 写 commit、提交、分支、拉取推送、Worktree 视图）、代码诊断闭环（LSP/静态检查报错反馈给模型）。暂不做内置网页预览。
- **生态、异步多 Agent、透明记忆与效率套件**：Skills 兼容 `.agents/skills` / `.claude/skills` / `.codex/skills`（目录可配）并接入输入框 `/` 统一菜单；现代 MCP 支持 Tools/Resources/Prompts/OAuth/热重载、`.mcp.json` 信任确认、细粒度开关与按需加载防上下文膨胀，核心提供可开关的轻量内置 `web_fetch`；支持生命周期钩子（Hooks）；异步并行子 Agent（独立配模型、侧栏折叠在父会话下可点进观察与插话）+ 原生 Git Worktree 隔离（覆盖多主会话与并行写代码子 Agent）；透明 Markdown 记忆（全局/工程分层 + 索引常驻 + 详情按需读 + 手写/工具写入/可选后台提炼防复生）+ 全量 SQLite FTS5 搜索（含工具输出 + 可开关的模型查历史工具）；全局命令面板（`Ctrl+K`）、多会话并发总览与分屏、系统通知与提示音、会话归档/置顶/标签与导出 Markdown。
- **模型层增强**：内建模型原厂官方接口一键预设（不列第三方中转）、思考强度“关闭”支持按模型自定义参数（如 `none`/`off`/省略）、修复优化网关场景下的模型能力与上下文容量识别并允许用户覆写。
- **外部插件、分发、外部 Agent 与 Android**：外部插件支持本地目录/npm/Git 安装、标准依赖、权限明示、安全模式、重启生效；关窗有后台任务可留托盘、无任务默认退出（设置可调）；未来公开走 GitHub Releases 自动检查+手动更新、卸载默认保留数据可选清空。外部 Agent（ACP）仍排在原生 Harness 之后（登录与订阅细节开工前再对照最新参考源码定）。Android 排在桌面端做到满意之后，明确双向目标：**连接电脑端 Sokami 远程操控 + Eta 风格手机本机独立运行与免 Root 系统能力**。

## 参考实现

所有结论均基于 2026-11-25 更新后的本地源码核对与本机 Windows 实测：

- **Codex**（`ebd0765a`，2026-11-25）：`codex-rs/core/src/turn_diff_tracker.rs`（仅追踪 `apply_patch`，`config/mod.rs` 注明已弃用 `ghost_snapshot`）；`codex-rs/app-server/src/request_processors/thread_processor.rs`（`thread/revert` 仅裁对话历史，不回滚磁盘文件）；`codex-rs/utils/image/src/lib.rs`（图片按 `max_dimension` 自动缩放）；`codex-rs/ext/guardian-v3/`（AI 自动审查）与 `codex-rs/ext/memories/`、`codex-rs/core/src/agent/`。
- **DSH**（`4b399c39`，2026-11-22）：`packages/deliverables/workspace-changes/README.zh.md` 与 `src/git.ts`（Git 私有索引 + 临时对象库 + 文件工具双轨快照）；`packages/sandbox/sandbox-windows-acl/README.zh.md`（实录 Windows ACL 沙箱常驻修改目录权限、大目录首次传播耗时几十秒、受限孙进程管道 stdio 报 `EPERM` 等副作用）；`packages/client/ui-permission-presets/README.zh.md`（仅可查看/工作区内修改/完全权限/自动审查）；`packages/client/ui-reference/README.zh.md`（`@file` + `@session` 引用）；`packages/llm/llm-pi-ai/src/image-policy.ts`（按模型上限缩放图片）。
- **Pi**（`660831bf`，2026-11-25）：`packages/ai/src/types.ts` 与三种协议实现（确认 `UserMessage` 仅支持文本与图片，无原生 PDF 块；`thinkingLevelMap.off` 支持自定义字符串或 `null`）；`packages/coding-agent/src/utils/image-resize.ts`（图片缩放）。
- **T3 Code**（`c8b4a49b`，2026-11-25）：`apps/server/src/vcs/GitVcsDriver.ts`（`restoreCheckpoint` 整树覆盖回滚）与远程连接架构。

### 本机 Windows Git 私有索引快照探针实测（2026-11-25）

脚本位于 `F:\work\sokami\probe-git-snapshot-2026-11-25\`（`probe.mjs`、`probe-e2e.mjs`），在 Windows NTFS + `git version 2.53.0.windows.2` 上实测：

| 仓库 | 跟踪文件数 | 首次快照 | 第二次快照 | `diff-tree` | 临时目录体积 | 原 `.git/index` 受影响 |
|---|---|---|---|---|---|---|
| Sokami | 524 | 110.3 ms | 85.1 ms | 42.6 ms | 58 KB | 否 |
| Codex | 10,600 | 292.9 ms | 185.6 ms | 62.5 ms | 1.37 MB | 否 |
| DSH | 22,949 | 311.6 ms | 330.7 ms | 52.3 ms | 2.89 MB | 否 |

端到端变更探针确认：轮次前已存在的未提交修改与未跟踪文件被正确纳入基线、不混入本轮差异；shell 造成的改/增/删被精确捕获，原仓库 `.git/objects` 零新增对象。探针同时提前暴露三处 Windows 细节：

1. 运行 `git` 前必须先 `mkdir` 创建 `GIT_OBJECT_DIRECTORY`，否则 git 报 `fatal: not a git repository`。
2. Git for Windows 在系统级配置里默认带有 `filter.lfs.clean`，因此不能仅靠 `git config filter.lfs.clean` 判断仓库是否启用 LFS，必须检查仓库的 `.git/lfs` 与 `.gitattributes` 中的 `filter=lfs`。
3. 需传入 `-c core.autocrlf=false`（或禁用 CRLF 转换）以避免 Windows 上行尾转换警告及假性字节差异。

## 曾考虑的替代方案

**默认启用 Windows NTFS ACL 受限令牌沙箱。** 落选原因：查阅 DSH `sandbox-windows-acl` 实录，它必须在用户真实工程目录整棵树上写入常驻安全描述符与 Low 完整性标签（大目录首次耗时数十秒、手工 `icacls` 难以清理），且导致 Node 子进程常见的命名管道 `spawn(..., { stdio: 'pipe' })` 报 `EPERM` 失败。改为把软件层语法级命令解析 + 5 档模式（含 AI 自动审查）做好，架构保留沙箱插槽。

**改动追踪只记文件工具（纯 Codex 路线）、撤销冲突直接拒绝覆盖。** 落选原因：编码场景大量修改来自 shell（格式化、装包、代码生成、`rm`/`mv`），纯工具追踪盲区明显；撤销冲突直接卡死在用户顺手改了一个字符或自动格式化后体验僵硬。实测证明 Windows NTFS 上 2.3 万文件仓库做 Git 私有索引快照仅约 0.3 秒且不污染 `.git/`，叠加「强制撤销前自动备份可 Redo」即可同时获得完整追踪与零数据丢失风险。

**把原生 PDF 直传与本地 PDF 文本提取写进模型层。** 落选原因：核实 `pi-ai` 三种协议均无文档块类型，且 Codex 与 DSH 的模型层均不直传原生 PDF；统一将非文本文件落盘并传路径给模型按需用工具读取，零重依赖且通吃 PDF/表格/压缩包等全格式。

**把文档彻底砍成极简或继续保持死板版本号仪式。** 落选原因：彻底精简会导致跨会话或换 Agent 丢失原则与契约；继续按死板版本号与结转套话推进则会拖慢个人+AI 开发节奏。取中间路线：保架构地图、插件契约、关键决策笔记与精简进度，去版本号墙与重复抄写。

## 后果

- 收益：全仓设计原则与 17 项核心产品决策完成统一并永久落盘；旧提案中偏保守的瓶颈全部升级为经过参考源码交叉核对与 Windows 实测支撑的最优方案；后续推进不再被版本号切片割裂。
- 代价：2026-11-16 写下的多份 `proposed/` 提案正文落后于本蓝图，各模块开工前需按本文合并改写为最新权威设计；完整工作台、异步多 Agent 与透明记忆等目标总工程量更大，需要严格按[路线图](../../../../docs/product/roadmap.md#能力推进路线)分阶段纵向落地，保证每个阶段都处于可用、可实测状态。
