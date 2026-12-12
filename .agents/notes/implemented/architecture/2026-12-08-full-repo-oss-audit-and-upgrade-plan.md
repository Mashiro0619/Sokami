# Agent Note: 全仓开源对标深度复审与五波终态升级计划

Status: implemented

> **落地记录（2026-12-08）**：Wave A → B → C → D → E 全部切片均已在本地 `main` 分支完成实现、全量测试与 Windows 三件套打包验收（未推送）：
> - **Wave A**：`09a62b3`（Android 4 缺陷修复）、`8fa90e1`（Artifact release / Browser UA 与诊断过滤 / Antigravity 2.0 技能路径）、`0a495a2`（Node 24 Actions 与 README 双语徽章）
> - **Wave B**：`03f16ed`（`@sokami/plugin-sdk` 与 ACP 迁移官方 `@agentclientprotocol/sdk`）、`9ab7115`（`yauzl`/`tar-stream`/PostCSS AST/`chokidar`/2 工具合并与 `skills.sh` 集成）
> - **Wave C**：`6f49d8e`（内置浏览器进程内常驻 CDP 1.3 重构）、`d4309cb`（FTS5 v7 工具输出无损索引 / 记忆检索 / 远程 `/v1/embeddings` 混合 RRF）、`e24bc99`（零 UAC OS 沙箱 `@sokami/host-sandbox` 与 WSL2 一等路径）、`1c3ab46`（Worktrunk 级 Worktree 同卷池/COW/Squash 清理与 Swarm/Subagent SQLite 持久化 Outbox）
> - **Wave D**：`2190705` + `392ce01`（基于 `agent-desktop` 的第一方 Computer Use）、`413edcf`（`@json-render/core`+`react` 流式 GenUI、词级 Diff 与 Web 端富渲染对齐）、`436375e`（官方捆绑 `extensions/channels` 多平台 IM 网关与 `extensions/schedules` DST 安全定时任务）
> - **Wave E**：`499cc40`（自动更新器 Ed25519 / `WinVerifyTrust` / 重定向前缀锁定验签与三平台 CI/Release 构建矩阵）、`4605dd0`（Android 4 协议多模态视觉、SQLite 离线读缓存与 `afterSeq` 增量重连、通知栏一键审批与 L2 无 Root 后台虚拟屏）

## 问题

Sokami 已完成阶段 0–3 与模块 0–6（34 个 Host 插件、36 个桌面插件、6 个共享库、1 个捆绑外部扩展 `extensions/acp`、轻量 Web 端与 5 模块 Android 原生端）并公开至 GitHub。但在回审全仓代码与最近推进新能力（如 Computer Use）时，暴露出两个结构性问题：

1. **参考池僵化与局部过度手搓**：仓库原先锁定的 10 个 `.references/` 项目（2026-11-25 检出）以 Coding Agent 骨架为主，进入浏览器自动化、Computer Use、插件生态、OS 沙箱、Worktree、Generative UI、IM 渠道、定时任务与 Android 虚拟屏等垂直领域时，没有先做无预设词 GitHub 全网扫榜，导致部分底层能力手搓偏重、错过一流 MIT / Apache-2.0 成熟库或官方 SDK。
2. **手搓层已出现真实缺陷与体验代差**：本次对 27 个参考仓（原有 10 个 + 2026-12-08 实时扫榜新增浅克隆 17 个垂直标杆）做源码级交叉复审后，在现有代码里直接实锤了多处真实 Bug（如手写 `extensions/acp` 的 7 处协议线上错误、Android 端 4 处真实缺陷、浏览器 `WebContentsView` UA 泄漏与诊断过滤错误、`ArtifactStageStore.release()` 死代码内存泄漏、`skills` Antigravity 2.0 路径漂移、Worktree 落盘 C 盘等）与若干核心代差（无 OS 内核写隔离、无 `@sokami/plugin-sdk`、工具输出二次粗暴截断、`memory` 未入检索索引等）。

必须先将「先全网扫榜、再读真源码、能复用绝不盲目自搓」的硬规则落盘到 `AGENTS.md` 与 `sokami-reference-study`，再以实锤源码证据制定一份**直达终态、可逐波落地的全仓升级计划**，把 Sokami 真正打磨成同类开源里的标杆软件。

## 提案

在彻底保留并巩固 Sokami 已经领先绝大多数开源项目的核心护城河（Prompt Cache 全链路工程、Tree-sitter CST + Guardian 5 档权限、`sokami-artifact://` 与 Browser IMDS/SSRF 隔离、Android Keystore 密文存储与 SocketFactory SSRF 防护、DSH 双轨 Git 快照与拓扑回滚）的前提下，按 **「直接复用成熟宽松协议底座 + 精准替换脆弱自搓层 + 补齐差异化新能力」** 的策略，分 **五波（Wave A–E）** 实施终态升级。

---

### 一、全仓 10 大子系统诚实复审矩阵（源码实证）

| 子系统 | 现有实证优势（继续保留） | 实锤缺陷 / 脆弱手搓 / 关键缺口 | Build vs Reuse 裁决 |
|---|---|---|---|
| **1. 外部 Agent（`extensions/acp`）** | 双代 v1/v2 探测、便携式上下文交接、Win32 Job Object 回收 | 手写 1,368 行 `acp-client.ts` 存在 **7 处真实协议 Bug**：① v1 `set_config_option` 误发 `id` 非 `configId`；② v2 `request_permission` 未解包 `subject.toolCall`；③ `usage_update` 忽略规范字段 `{used,size,cost}`；④ `notice` 丢弃必填 `title`；⑤ v2 `state_update` 竞态且多余发 `replayFrom: start`；⑥ 忽略 `$/cancel_request` 致审批卡卡死；⑦ 缺 `tool_call_content_chunk`/`plan_update`/`codex-acp` `decline` 兼容、任何 resume 异常都直接销毁 `nativeThreadId`、仅内置 2 个 Agent 配置 | **直接复用 `@agentclientprotocol/sdk`（Apache-2.0）** 替换手写协议层，保留 ~400 行双代协商 + Antigravity 兼容薄层；借鉴 `acpx`（MIT）重连状态机、偏好重放、错误分层与 30 家内置配置/官方注册表 |
| **2. 外部插件底座（`plugin-manager`）** | `rolldown` 零构建 TS/TSX、Node 24 `registerHooks` 单例、29 项 Git 环境清洗、YAML AST `allowBuilds`、Windows `.trash/` 延迟清理 | 非测试代码 7,621 行，含多处自搓与生态断层：① **缺真实 `@sokami/plugin-sdk`**（`extensions/acp` 被迫手写 221 行假 `*Like` 接口，且 `types-export.ts` 已漂移导致仓外 `tsc` 失败）；② `archive.ts`（647 行）手搓 ZIP/TAR 同步解压导致 **2×–3× 内存峰值（500–750 MiB）与事件循环卡死**；③ `compiler.ts` `scopeCssModule` 正则损坏 `url(./img.png)`；④ `agent-tools.ts` 8 个工具 Schema 每轮白白消耗上下文；⑤ `installer.ts` 写 `runFile` 从未读取；⑥ 跨端 HMR 回滚失步；⑦ 缺 `chokidar` 开发热重载与远程插件目录 | **新建 `packages/plugin-sdk/`**；**复用流式 `yauzl` + `tar` + `lightningcss`** 替代手写二进制归档与坏掉的 CSS 正则；8 工具合并为 2 工具；抽出共享 `runGuardedProcess` 到 `@sokami/process-tree`；补 `chokidar` 自动 HMR 与目录/详情抽屉 |
| **3. 内置浏览器与 Artifacts（`browser` / `artifacts`）** | Electron 独立分区无 preload、业内最全 IPv4/IPv6 过渡前缀 IMDS/SSRF 防护、TOCTOU 来源校验、弹窗遮挡保护、`sokami-artifact://` 无 `allow-same-origin` 隔离 | 2,727 行单体 `browser-manager.ts` 自动化内核脆弱：① `querySelectorAll` 与 AXTree 割裂，**对 Shadow DOM 与 iframe/OOPIF 完全失明**；② Ref 无 `loaderId` 绑定且不持久；③ 点击无命中遮挡检测（`DOM.getNodeForLocation`）且无动作后导航/DOM 稳定等待；④ `disableDialogs: true` 静默杀死所有 `confirm`/`prompt`，无文件上传；⑤ **未调 `setUserAgent`，泄露 `Sokami/0.1.0 Electron/45.6.1` 致 Google OAuth 被拦**；⑥ `browser_diagnostics` 级别精确相等过滤（`warning` 丢 `error`）且缺 2xx 请求体与 `Audits` 问题；⑦ `wc.capturePage()` 离屏失败；⑧ **`ArtifactStageStore.release()` 为死代码致主进程内存泄漏** | **保留嵌入式 `WebContentsView`**（绝不为了 `playwright-core`/`agent-browser` 开 `--remote-debugging-port`，否则暴露特权 `sokami://app` 违反 Fuses 安全基线），**在进程内升级为常驻 `wc.debugger` CDP 1.3 + `Target.setAutoAttach`**，系统移植 `agent-browser`（AXTree+`backendDOMNodeId`、`click_point` 命中检测）与 `chrome-devtools-mcp`（`WaitForHelper`、按导航分桶诊断、离屏/标注截屏）；外部 Chrome 通过可选 MCP 接入；**接线 `ArtifactStageStore.release()` 与运行期错误回传 AI** |
| **4. Computer Use（新增核心能力）** | 已有 5 档权限、Guardian、`ctx.permissions.askExternal`、`ctx.resources` 多模态缩放与 `koffi` Win32 经验 | 尚未落地；早期构想曾误打算从零手写 Win32/UIA Helper | **直接复用 `vercel-labs/agent-desktop`（Apache-2.0，单文件静态 `<15 MB`）的 CLI + `batch` 模式**（源码实证淘汰 `agent-desktop mcp` 每次拉进程且写死 `--headed`，淘汰 `koffi + FFI DLL` 禁光标且阉割 `snapshot` 参数并污染全局 COM/DPI）；做成第一方 `plugins/{host,desktop}/computer-use`（会话内存态默认关闭、按需下载 + SHA-256 校验、最小 `platform/windows/selfIdentity` HWND 防自点击、`POLICY_DENIED` 自动弹 `askExternal` 单次 `--headed` 审批、密码管理器黑名单）；底层抽象 `ComputerUseBackend` 预留 `cua-driver`（UWP 旁路/4 级抓屏）演进位 |
| **5. 上下文、工具输出、检索、记忆与 Skills** | 业内一流 Prompt Cache 工程（根键共享、滞回图片淘汰、4 维击穿归因、热预压缩）、透明防符号链接 Markdown 记忆 + 墓碑防复活、零原生依赖 `node:sqlite` FTS5 + CJK 双字索引、Trust-by-Digest `.skill` 校验 | ① 工具输出经 32 KiB + 16 KiB **二次盲目首尾截断**，中段信息彻底不可检索；② 压缩后缺乏主动推式召回；③ **`plugins/host/memory` 完全未入 `search-index.db`**（超 160 行即变隐身）；④ `search` 缺英文 Porter 词干、标识符 `trigram`、拼写纠错与围栏安全摘要；⑤ `skills` 停留在本地孤岛，且 **`discovery.ts` 仍扫旧路径 `~/.gemini/antigravity/skills`**（Antigravity 2.0 已迁至 `~/.gemini/config/skills`） | ① **Skills 直接复用 `skills`（`vercel-labs/skills` v1.10.1，MIT，3 个纯 JS 依赖、零原生）** 编程式 API 打通 `skills.sh` 生态与安全审计；② **工具输出 FTS5 分块 / 统计形态摘要 / Lost-Bet 熔断 / 压缩后 MMR 推式召回** 仅借鉴 `context-mode` 算法（**因 Elastic-2.0 协议严禁依赖或抄代码**）在 `node:sqlite` 进程内以 MIT 独立实现；③ **混合检索** 在 `plugins/host/search` 内建远程 `/v1/embeddings`（复用 `ctx.models`）+ 加权 RRF（借鉴 `qmd` MIT），不把重型 `node-llama-cpp` 塞进安装包（另提供 `@tobilu/qmd` 一键 MCP 预设） |
| **6. 安全、OS 沙箱与 WSL2** | `web-tree-sitter` 语法级命令解析、Guardian 缓存友好审查、单调祖先权限上限、Win32 Job Object 强杀、`.cmd` 拆包与 UTF-8-BOM PowerShell 包装 | ① **`tool-shell` / `host-mcp` / `host-hooks` 无 OS 内核级沙箱**（命令一旦获批，子进程测试/依赖脚本可读写 `~/.ssh`、改工作区外文件或外联）；② `buildPowerShellFileInvocation` 临时脚本落在公共 `os.tmpdir()`；③ `path-guard.ts` 与 `command-parser.ts` **硬拦截 `\\wsl.localhost\<distro>\...`**，无法打开 WSL2 仓库；④ `guardNetworkFetch` 缺 DNS 钉住已解析 IP 防重绑定 SSRF | **不直接依赖 `@anthropic-ai/sandbox-runtime`**（源码实证其为进程全局单例不支持并发 Swarm、Windows `srt-win` 需管理员 UAC 且**彻底破坏 Schannel TLS**、`mxc` 崩 Git Bash）；**改为新建 `@sokami/host-sandbox`**：Tier 1 默认移植 DSH 零 UAC `sandbox-windows-acl`（复用已有 `koffi`）+ macOS `sandbox-exec` / Linux `bwrap`；Tier 2 移植 `sandbox-runtime`（Apache-2.0）可实例化网络出口代理 + `resolved-address-guard` + `credential-sentinel`；补齐 WSL2 一等公民路径与 `-d`/`--cd` 支持 |
| **7. Git Worktree 与 Swarm 多 Agent** | 零写入内存级 `merge-tree` 冲突预检、拓扑安全回滚、Windows 8.3 与大小写重命名保护、Swarm 任务 DAG 环检测与看门狗 | ① **`getManagedPoolRoot` 将 Worktree 默认建在 `C:\`（`%LOCALAPPDATA%`）**，占 C 盘且破坏同卷 COW 克隆与 `pnpm` 硬链接；② 缺 `.worktreeinclude` / COW `copy-ignored` / 冻结审批门禁 Hooks / `hash_port`；③ 清理未停 `fsmonitor--daemon`、同步阻塞、无强删备份 Ref、Squash 合并后 `branch -d` 失败；④ **Swarm `pendingDeliveries` 与 Subagent `mailbox` 全在内存，Host 重启永久丢失唤醒与回执**，缺幂等 `request_id`、频道/线程、只读句柄与删除墓碑 | **不套壳 `worktrunk` 外置二进制**（避免 `wt` 与 Windows Terminal 冲突及 TTY 交互割裂），**在 `@sokami/host-git` 原生吸收 `worktrunk`（MIT/Apache-2.0）全部核心机制**；在 `@sokami/host-swarm` / `subagents` 对标 Codex `message-board` 落盘持久化 Outbox、幂等键与墓碑 |
| **8. 桌面 UI、Generative UI 与 Web 对齐** | `shadcn/ui` `base-rhea` + Base UI 统一组件、Streamdown + 增量 Shiki、离线 KaTeX/Mermaid、多窗口/托盘/三形态 SHA-512 更新器 | ① 交互表单/表格/仪表盘被迫让模型手写易碎 HTML iframe 且流式阶段只能看源码；② **`DiffView` 缺行内词级高亮、块间上下文展开与大文件虚拟滚动**；③ **`apps/web` 仅支持 `marked` + KaTeX，完全缺 Mermaid、Artifacts 与 Generative UI**；④ 缺无头离屏 HTML→PNG/JPEG 渲染工具 | **直接引入 `@json-render/core` + `@json-render/react`（Apache-2.0，精准匹配 React 19 + Zod 4）** 绑定到 Sokami 现有 Base UI `@sokami/ui-desktop` 实现流式 ```` ```spec ```` Generative UI（**严禁安装 `@json-render/shadcn`**，因其绑定 Radix UI 且 `Image`/`Link` 存在外链像素偷渡与无协议校验回归）；同步补齐 `DiffView` 三大体验与 `apps/web` 富渲染对齐 |
| **9. 生态外延：IM 渠道与定时任务** | 已有独立 `host:headless`、统一 JSON-RPC 与权限引擎 | 尚未提供个人 24/7 Agent 高频刚需的 IM 远程遥控与定时巡检能力 | **参考同源 DSH 生态的 `LobsterAI`（MIT）架构**，直接做成官方捆绑扩展 `extensions/channels`（纯 Node HTTP/WS 零 SDK 驱动飞书/微信 iLink/钉钉/Telegram/Discord/QQ + `ImApprovalRelay` 双向移动端审批 + 媒体防抖合并，且 Sokami 全在 Host 进程内无需 HTTP 桥）与 `extensions/schedules`（零依赖 DST 安全 SQLite Cron 调度器，**绝不照搬其硬编码 `autoApprove: true` 与无 SSRF 防护 Webhook，绝不触碰其专有 `SKILLs/`**） |
| **10. Android 原生端与远程协议** | 5 模块纯 Kotlin/Compose、Keystore AES-GCM 密文存储敏感工具输出、自定义 `SocketFactory` 防 OkHttp IP 字面量 SSRF、无障碍防自点击、可逆 `.sokami-trash` | 实锤 **4 处现网 Bug** + 3 大能力断层：① **`RemoteDesktopBackend.kt` 读 `items`/`queue` 不读 `messages`，致 `queuedCount` 永为 `0`**，且 `queueBlocked` 丢弃草稿；② `LocalAndroidBackend` 永不更新 `queuedCount`，且 `ask_user` Schema 丢弃结构化 `questions[]`；③ `renameSession` 无 UI 入口；④ `SHIZUKU_ADB` 硬编码返回 `false`；⑤ **Android 4 协议客户端纯文本无多模态图片**；⑥ 无障碍前台自动化易被打断且不支持滑动/截屏/后台；⑦ 远程缺 `NetworkCallback` 唤醒、`afterSeq` 增量同步、SQLite 离线读缓存、前台保活与通知栏快捷审批 | ① 立刻修复 4 处 Bug 并对标 T3 Code 补齐移动端网络状态机、离线读缓存与通知栏审批；② 补齐 Android 4 协议多模态视觉能力；③ **借鉴 `Droidance`（Apache-2.0）+ `Eta` 路由策略落地免 Root / 免无障碍服务的后台虚拟屏 Sidecar（L2）**：机内无线调试 mDNS + TLS SPAKE2 配对 + 常驻 Shell-UID `app_process` + `OWN_DISPLAY_GROUP` 独立 PowerGroup 唤醒锁 + 60fps `mirrorDisplay` 实时接管 |

---

### 二、五波终态升级计划（每波可独立验收、原子提交）

```text
Wave A（止血修 Bug · 100% 高确定性，立即可做）
  ├── 修复 extensions/acp 7 处线上协议 Bug 的前置梳理 + Android 4 处现网 Bug
  ├── 修复 ArtifactStageStore.release() 内存泄漏 + Browser Electron UA 泄漏 + diagnostics 级别过滤
  ├── 修复 skills/discovery.ts Antigravity 2.0 路径与环境变量覆盖
  └── 升级 CI / Release Workflows 中弃用的 Node 20 Actions + 补充 README 实机截图与双语入口

Wave B（Plugin-First 生态地基质变）
  ├── 新建 packages/plugin-sdk/（真正类型化 SDK + .sokami-types 完整声明 + 多模板脚手架）
  ├── extensions/acp 迁移至官方 @agentclientprotocol/sdk（Apache-2.0）+ acpx 重连/错误/30 Agent 注册表
  ├── plugin-manager 瘦身与加固：yauzl+tar 流式解压、lightningcss 替代坏正则、8→2 Agent 工具、chokidar 自动 HMR、跨端回滚同步、补读 runFile
  └── plugins/host/skills 直接集成 vercel-labs/skills（MIT）打通 skills.sh 搜索/远程安装/lockfile/安全审计

Wave C（核心 Agent Harness 深度升维）
  ├── 内置浏览器进程内常驻 CDP 1.3 重构（Shadow DOM/OOPIF 统一 AXTree、loaderId 持久 Ref、命中遮挡检测、WaitForHelper、弹窗/上传/全量网络与离屏标注截屏）
  ├── 上下文与检索跃迁：工具输出无损 FTS5 分块 + 形态摘要 + Lost-Bet 熔断 + memory_search 入索引 + Porter/trigram/纠错 + 压缩后 MMR 推式召回 + 远程 /v1/embeddings 混合 RRF
  ├── 内核级安全沙箱 @sokami/host-sandbox（Tier 1 零 UAC Windows ACL / Seatbelt / bwrap + Tier 2 可实例化出口代理/DNS 钉住 SSRF/凭证哨兵）
  └── Git Worktree 与 WSL2 升维（同卷池、.worktreeinclude + COW copy-ignored、冻结 Hooks 门禁、fsmonitor 停止/异步垃圾桶/Squash 分支清理、\\wsl.localhost 一等支持）+ Swarm 持久化 Outbox

Wave D（旗舰差异化能力扩展）
  ├── 第一方 Computer Use（plugins/{host,desktop}/computer-use）：基于 agent-desktop CLI+batch、会话内存态默认关闭、platform/windows/selfIdentity 防自点击、POLICY_DENIED→askExternal 单次 --headed 审批、密码管理器黑名单、ctx.resources 视觉降级
  ├── 流式结构化 Generative UI（@json-render/core + @json-render/react 绑定 Sokami Base UI 组件，保留 sokami-artifact:// 给自由 HTML/SVG）+ DiffView 词级高亮/上下文展开/虚拟化 + apps/web 富渲染对齐
  └── 个人 24/7 Agent 双扩展：extensions/channels（多平台零 SDK IM 网关 + 移动端审批中继）+ extensions/schedules（DST 安全 SQLite 定时任务，严禁盲目 autoApprove）

Wave E（移动端与跨平台终态收口）
  ├── Android 移动端深化：4 协议多模态视觉、离线 SQLite 缓存 + afterSeq 增量重连 + 通知栏快捷审批、基于 Droidance 架构的免 Root 后台虚拟屏 Sidecar（L2）
  └── 跨平台与发布收口：macOS / Linux CI 与构建矩阵、Wave 5 在线自动更新安全验签（WinVerifyTrust + latest.yml Ed25519）
```

---

## 参考实现

本次全仓复审基于 2026-12-08 实际检出在 `.references/` 的 **27 个开源仓库**（10 个既有基础参考 + 17 个新增垂直领域高星标杆），精确提交哈希、许可证红线与源码入口全部登记在 [docs/references.md](../../../../docs/references.md#本地版本)：

- **Computer Use**：`agent-desktop`（`6956fe07`，Apache-2.0）、`cua`（`03b6b06b`，MIT 核心）、`dsh-windows-mcp`（`46515c1f`，MIT）、`pi-computer-use`（`67e9e2f7`，MIT）、`LobsterAI`（`83a7279d`，MIT 根）
- **浏览器自动化与 CDP**：`agent-browser`（`5e837c34`，Apache-2.0）、`chrome-devtools-mcp`（`f5ca95af`，Apache-2.0）、`playwright-mcp`（`24f972d8`，Apache-2.0）
- **ACP 与插件体系**：`acp-typescript-sdk`（`df845ab1`，Apache-2.0）、`acpx`（`5cd2309f`，MIT）、`dsh`（`4b399c39`，MIT）、`t3code`（`c8b4a49b`，MIT）
- **上下文 / 检索 / 记忆 / Skills**：`context-mode`（`d5ff811b`，Elastic-2.0 仅读算法）、`qmd`（`335195b7`，MIT）、`skills`（`fc1cc73b`，MIT）
- **OS 沙箱 / Worktree / Swarm**：`sandbox-runtime`（`0bbebed0`，Apache-2.0）、`worktrunk`（`5b6af9fb`，MIT OR Apache-2.0）、`codex`（`ebd0765a`，Apache-2.0）、`dsh`（`4b399c39`，MIT）
- **Generative UI / IM 渠道 / 定时任务 / Android**：`json-render`（`832b6c26`，Apache-2.0）、`LobsterAI`（`83a7279d`，MIT 根，避开专有 `SKILLs/`）、`Droidance`（`6376b43b`，Apache-2.0）、`eta`（`ffd972d6`，GPL-3.0 仅读思路）

## 对当前版本的要求

1. 已立刻落盘到 [AGENTS.md](../../../../AGENTS.md)、[sokami-reference-study](../../../../.agents/skills/sokami-reference-study/SKILL.md) 与 [docs/references.md](../../../../docs/references.md) 的三条长期铁律自本日起对所有维护 Agent 生效。
2. 任何进入 Wave A–E 的实际代码改造均须先由项目所有者确认优先级与范围后再按切片实施；涉及 `apps/`/`packages/`/`plugins/`/`extensions/` 改动后照常验证、原子 SSH 签名提交并执行 `pnpm package:win`。

## 曾考虑的替代方案

- **自研 Win32/UIA/WGC Rust Helper 实现 Computer Use**：落选。`vercel-labs/agent-desktop`（Apache-2.0）已解决 6 级无抢焦点击、Unicode/IME 分块焦检、UIPI 校验、危险快捷键拦截、`POLICY_DENIED`、`delivered_verified` 与双级抓屏，直接复用单文件静态 CLI + `batch` 可节省数月底层踩坑且天然跨三端。
- **使用 `agent-desktop mcp` 或 `koffi + agent_desktop_ffi.dll` 集成 Computer Use**：落选。源码核实 `mcp` 仍逐次拉进程且写死 `--headed` 无法单次审批提权；`ffi` 硬禁用 Windows 光标覆盖层、阉割 `snapshot` 核心选项并污染宿主 COM/DPI。
- **在内置 `WebContentsView` 上改用 `playwright-core` `connectOverCDP` 或 `agent-browser` WebSocket**：落选。两者均要求开启 `--remote-debugging-port`，会将特权 `sokami://app` 渲染进程暴露到本机 TCP，严重破坏 `electronFuses` 安全基线；改为进程内常驻 `wc.debugger` 零端口升级 + 外部 Chrome 可选 MCP 接入。
- **直接依赖 `@anthropic-ai/sandbox-runtime` npm 包**：落选。源码核实其模块级全局单例无法支持并发 Swarm Worktree，且 Windows `srt-win` 需管理员 UAC 并彻底破坏 Schannel TLS（导致 `curl.exe`/PowerShell/`dotnet`/`cargo` 失败）。改为移植 DSH 零 UAC `sandbox-windows-acl` + 可实例化代理模块。
- **直接安装 `@json-render/shadcn`**：落选。其绑定 `radix-ui` 与 Sokami 的 `@base-ui/react`（`base-rhea`）冲突，且 `Image`/`Link` 存在外链像素偷渡与无协议校验安全回归。仅引入 `@json-render/core` + `@json-render/react` 并绑定到 `@sokami/ui-desktop`。
- **直接依赖 `context-mode` 或打包 `@tobilu/qmd`（含 `node-llama-cpp`）**：落选。`context-mode` 为 Elastic-2.0 协议与 MIT 冲突；`qmd` 带重型本地 C++/GPU 依赖。前者以 MIT 独立重实现核心算法，后者在 `node:sqlite` 内建远程 `/v1/embeddings` + RRF 并提供 `@tobilu/qmd` 一键 MCP 预设。

## 验收标准

1. **规则落盘**：根 `AGENTS.md`、`sokami-reference-study` Skill 与 `docs/references.md` 已写入无预设词全网扫榜、Build vs Reuse 与嵌套许可证红线，且 `scripts/check-docs.py` 全量校验（不跳过 `.references/`）0 失败。
2. **参考仓完整**：17 个新参考仓库全部浅克隆在 `.references/`（D 盘，C 盘零增量），提交哈希与阅读入口一一核实存在。
3. **报告与计划可执行**：每波改造均明确到目标文件、参考源码路径、依赖许可与预期收益，待项目所有者拍板后可直接按 Wave 推进。

## 风险

- **上游快速演进风险**：`agent-desktop`、`@agentclientprotocol/sdk`、`skills`、`json-render` 均为 2026 年高速迭代项目，实施各 Wave 时必须锁定精确版本号并在本机跑联合探针验证实际 API，严禁盲目追 `latest`。
- **许可证误用风险**：`.references/` 中同时存在宽松协议（MIT / Apache-2.0）与限制性/专有协议（AGPL-3.0 / GPL-3.0 / Elastic-2.0 / LobsterAI `SKILLs/`），后续维护 Agent 引入依赖或迁移代码前必须先核对 [docs/references.md#本地版本](../../../../docs/references.md#本地版本) 的许可证红线。
- **改动面过大风险**：五波计划横跨 Host、Desktop、Web、Android 与打包流程，必须按 Wave 逐批与项目所有者对齐后再动手，每切片独立验证并原子提交，避免大爆炸式重构。
