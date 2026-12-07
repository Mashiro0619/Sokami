# 当前状态

更新：2026-12-07

## 阶段

[v0.1.0](versions/v0.1.0.md)（对话闭环）与 [v0.1.1](versions/v0.1.1.md)（分叉会话）已封存；自 2026-11-25 起按[路线图](product/roadmap.md#能力推进路线)滚动推进，不再按死板版本号切块。2026-12-05 [方向重校准与终态直达路线图](../.agents/notes/implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md) 的 **模块 0 至模块 6**、官方 shadcn `base-rhea` + AI Elements 界面体系升级、全端打包态深度实测修复与开源发布本地准备已全部完成，所有提交均留在本地 `main` 分支（SSH 签名 `G`，未配置远端、未推送、未发布）。

当前架构规模：34 个 Host 插件、36 个桌面 GUI 插件、6 个共享库（`packages/`）、1 个随包捆绑的零构建外部插件（`extensions/acp`）、1 个轻量远程 Web 端（`apps/web`）、5 个 Android 原生模块（`apps/android` + `plugins/android`），详见[架构地图](architecture.md)与根 [README](../README.md)。

### 已落地能力与关键决策索引

| 领域 | 当前状态 | 关键记录 |
|---|---|---|
| 核心 Harness 与阶段 0–3 | 已完成：4 协议模型与凭证池、SQLite 事件溯源、Prompt Cache 优化、权限与 Tree-sitter 命令解析、改动快照/Git/Worktree、透明记忆、技能、MCP、Hooks、子 Agent、全文检索、多会话总览与分屏 | [长期蓝图](../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md)、[交互与运行时细则](../.agents/notes/implemented/product/2026-11-25-harness-ux-and-runtime-details.md)、[阶段 3 探针](../.agents/notes/implemented/architecture/2026-11-27-stage3-probes.md)、[Prompt Cache 优化](../.agents/notes/implemented/architecture/2026-12-05-prompt-caching-optimization.md) |
| 外部插件与 ACP（模块 1） | 已完成：零构建外部插件加载/热重载/权限隔离、`extensions/acp`（v1/v2 双代协商、Antigravity 特例、便携交接） | [模块 1 探针](../.agents/notes/implemented/architecture/2026-12-06-module1-probes.md) |
| 内置浏览器与 Artifact（模块 2） | 已完成：独立分区 `WebContentsView`、浏览器工具与 `browser_eval` 审批、弹窗遮挡快照降级、`sokami-artifact://sandbox/` 严格沙箱预览 | [模块 2 探针](../.agents/notes/implemented/architecture/2026-12-06-module2-probes.md) |
| Agent Swarm（模块 3） | 已完成：多 Agent 团队协作板、`@member` 唤醒、工作区隔离与强杀确认 | [路线图](product/roadmap.md#能力推进路线) |
| Windows 分发与壳层（模块 4） | 已完成：Electron `45.6.1`（Chrome `156.0.8078.129`、Node `24.23.0`）+ 7 项 Fuses + ASAR 完整性校验、正式纯代码 `>_<` 多分辨率图标与 `SystemUsesLightTheme` 自适应无底托盘图标、NSIS / 单文件便携版 / 绿色 `.zip` 三件套、占用检测、自动更新骨架与第三方许可证清单 | [开发指南](development.md#需要的工具)、[安全设计](subsystems/security.md) |
| 无界面 Host 与 Web 远程（模块 5） | 已完成：`host:headless`、8 位 OTP 配对、设备吊销（WS `4001`）、随包 `resources/web/` 轻量 Web 端（深浅双主题、`320px` 窄屏零溢出） | [路线图](product/roadmap.md#能力推进路线) |
| Android 原生端（模块 6） | 已完成：纯原生 Kotlin + Compose 5 模块（远程配对 + 本地轻量 Agent + 本机工具），工具调用与任务更新默认折叠，配对进入已连接后自动清除连接中提示 | [Android 应用](../apps/android/README.md)、[Android 模块](../plugins/android/README.md) |
| 桌面 UI 体系（shadcn `base-rhea`） | 已完成：官方 shadcn `base-rhea` 全量迁移与 16 页 `sidebar-13` 设置、`cn()` 自定义字号令牌统一收口（`ui-sm`/`code`/`prose`）、`Confirmation` 审批条与双语原因/高危本地化、工具调用默认折叠、堆栈/测试折叠、`todo_write` 实时任务坞与检查点原子恢复 | [shadcn 对齐](../.agents/notes/implemented/architecture/2026-12-05-frontend-ui-ux-shadcn-alignment.md)、[`base-rhea` 升级](../.agents/notes/implemented/architecture/2026-12-06-shadcn-base-rhea-and-full-adoption.md)、[AI Elements 与 `todo_write`](../.agents/notes/implemented/architecture/2026-12-06-ai-elements-adoption-and-todo-write.md) |
| 开源发布本地准备与全仓审查修复（Wave 1–4） | 已完成：根 [README](../README.md)、GitHub [CI](../.github/workflows/ci.yml) 与仅草稿 [Release](../.github/workflows/release.yml) 工作流、Wave 1–4 全部 P0/P1 安全与稳定性修复（`183b947`、`e8148ce`、`32e5d78`、`e72994c`、`e517155`、`ce80f1c`、`0c67f1a`、`e0cc275`、`1826d9b`）、按项目所有者决定不创建 `SECURITY.md`、第三方许可证严格全文校验零 `UNKNOWN` | [LICENSE](../LICENSE) |

### 最新验证快照（2026-12-07）

| 检查项 | 范围与结果 |
|---|---|
| 静态校验 | Biome `1,018` 文件 0 错误 / 0 告警；`check-boundaries.ts` 0 错误；`typecheck.ts` 0 错误 |
| JS/TS 单元测试 | `Node v24.23.0` 主仓库 `1,311 / 1,311` 通过（130 文件，41 suites，67.96s）；捆绑 `extensions/acp` `10 / 10` 通过（1.69s）；Electron `45.6.1` 内嵌 Node 全量 `1,279 / 1,311` 通过（`storage`/`credentials`/`logger` `66/66` 全过；其余 30 例为 Electron Windows 构建 `fs.rmSync` 清理只读 `.git/objects` 报 `EPERM`，2 例为 `hooks.test.ts` 以 `process.execPath` 启动 `electron.exe` 被脱敏剥离 `ELECTRON_RUN_AS_NODE` 致 15s 超时） |
| Android 构建与单测 | 6 模块单测 `33 / 33` 通过（含 `StringParityTest` `256/256` 项一致），换正式矢量图标与抽屉/空状态 `>_<` 标志后复跑 `:app:testDebugUnitTest`、`lintVitalRelease`、`:app:assembleDebug`（`19,209,239` B / `18.32 MiB`）与 R8 `:app:assembleRelease`（`1,885,976` B / `1.80 MiB`）通过 |
| 文档一致性校验 | `scripts/check-docs.py` 全量模式 `3,061` 条本地链接 / `1,398` 锚点 0 失败；`--skip-missing-references` 模式 `2,815` 条本地链接 / `1,398` 锚点 0 失败；`SECURITY.md` 0 引用 |
| 打包态桌面 CDP 实测 | 既有深度实测主链路 `57 / 57`、右栏工作台 `12 / 12` 通过（`0a94ffc` 后复验无前置内容轮次重试行 `delta = 0` 未裁剪）；Wave 1–4 重打包后隔离态冒烟通过：`sokami://app/index.html` 正常启动（`hasNodeGlobals: false`、暗色 `--sidebar-accent: #2e2e2e`）、内置 `WebContentsView` 成功导航本机 HTTP 服务并渲染标题（`LOCAL_SERVER_HITS = 1`）、`Ctrl+K` 遮挡期间视图保活（`2` targets）、0 CSP / `console.error` / `pageerror`、优雅退出码 `0`（`129ms`–`168ms`）；非 NSIS `win-unpacked` 目录按预期记录 `S-1-15-2-2` ACL 告警 |
| 打包态 Web 与 Android 实测 | `resources/web/` + 隔离无界面 Host `9 / 9` 通过（`320px` 配对、深浅双主题、吊销断连）；本机 Android 15 模拟器 `adb reverse` 配对后实测 `shell` 与 `todo_write` 默认折叠及 `TodoDockStrip`（`2/4`） |
| 第三方许可证与合规扫描 | `licenses.json`（`--strict` 全文模式）共 `454` 包、**`0` 个 `UNKNOWN`**（`khroma@2.1.0` 已识别为 `MIT`；含 `elkjs@0.12.2` 双许可 `EPL-2.0 OR GPL-3.0-or-later`）；`git ls-files` 0 真实密钥、运行时代码 0 硬编码个人路径、大于 200 KB 的受跟踪文件仅 `pnpm-lock.yaml` |
| Windows 三件套打包 | 基于 `electron@45.6.1` + `node@24.23.0`（SQLite `3.54.1`）、正式 `>_<` 多分辨率图标（含 `tray-on-{dark,light}.ico`）与 W2 欢迎区，7 项 `electronFuses` 与 ASAR 完整性已写入：`Sokami-Setup-0.1.0.exe`（`140,354,041` B / `133.85 MiB`）、`Sokami-0.1.0-Portable.exe`（`127,150,563` B / `121.26 MiB`）、`Sokami-0.1.0-win.zip`（`177,566,819` B / `169.34 MiB`）、`latest.yml`（`341` B，`parseLatestYml` + SHA-512 实测一致）、`win-unpacked/Sokami.exe`（`250,880,000` B / `239.26 MiB`，深/浅双主题 CDP 实机截图 + 建议胶囊点击填充实测 0 错、`138ms` 退出码 `0`） |

## 未完成

全部核心功能已完成，仅剩**首次公开分发前需项目所有者确认与执行的本地/远端事项**：

1. **Git 远端与仓库元信息**：创建远端仓库并配置 `origin`；按需在根 `package.json` 及各子包补填 `repository`、`homepage`、`bugs`（当前未写死任何占位 URL；私有子包 `apps/{desktop,host,web}` 与 `extensions/acp` 继承根 MIT 许可，如需单独发布 npm 包再补各自 `license` 字段）。
2. **工具链同步升级（已完成）**：已同步升级至 `electron@45.6.1`（Chrome `156.0.8078.129`、Node `24.23.0`、SQLite `3.54.1`、ABI `modules=150`），旧目录 `D:\Environments\node-v24.22.2-win-x64` 暂未自动删除（确认无回退需求后可随时清理）。
3. **发布签名与在线自动更新（已拍板）**：Windows 首版以未签名包发布（Release 说明附 SHA-256 与 SmartScreen 提示），在线自动更新保持默认 `unconfigured` 禁用态；`apps/desktop/src/main/updater.ts` 的 `WinVerifyTrust` Authenticode 验签、`latest.yml` Ed25519 离线签名校验与重定向仓库前缀锁定（Wave 5）延后至启用在线自动更新前再补齐。Android Release APK 已接入可选签名配置与缺字段 fail-closed 校验（环境变量 `ANDROID_KEYSTORE_*` 或忽略跟踪的 `apps/android/local.properties`；CI 经 `secrets.ANDROID_KEYSTORE_BASE64` 解码并在结束后清理），未配置时默认产出未签名 APK。
4. **双许可依赖合规（已拍板：按 `EPL-2.0` 分发）**：项目所有者已确认 `mermaid` 传递依赖 `elkjs@0.12.2`（`EPL-2.0 OR GPL-3.0-or-later`）选择 `EPL-2.0` 路径分发（不改动其源码、Sokami 维持 MIT，完整 `EPL-2.0` 原文已随 `licenses.json` 打包）。
5. **可选展示截图与推送打标（暂缓）**：如需在根 [README](../README.md) 展示实机截图，挑选脱敏图后补充；推送与 `v0.1.0` tag 发布按项目所有者要求暂缓，待通知后再执行。

## 没有实际运行过的

- 真实物理显示器 150% DPI 缩放（已通过 CDP `deviceScaleFactor: 1.5` 验收）与真实微软拼音输入法肉眼候选框组字交互（已通过 CDP `isComposing` / `keyCode: 229` 守卫验收）。
- 干净 Windows 虚拟机上的 NSIS 真实安装 / 升级 / 卸载图形向导点击。
- Anthropic、OpenAI Responses、Gemini 官方原厂接口的真实付费 Key 多步工具链、思考签名带回与真实断网恢复。
- 上游 npm 适配器包（`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`）的真实联网安装与外部 CLI 真实轮次（本机被动探测到 `codex-cli 0.172.0` 与 `2.1.289 (Claude Code)`；双代 ACP 协议已通过 `fake-acp-server.mjs` 全链路实测）。
- POSIX 真机下的 `pathKey` 与 `process.kill(-pid)`（Windows 上已通过参数化单测与源码校验）。
- 跨机非 loopback LAN / HTTPS / Tailscale WSS 远程配对（已通过 `127.0.0.1` 无界面 Host 与 `adb reverse` 实测）。
- Android `arm64-v8a` 物理真机上的 SAF 目录授权、无障碍节点操控、通知监听、Shizuku 授权与正式签名 Release APK；另 `5e435dc` 及 `e0cc275`（Android 端 P1 修复）未在模拟器上重新手工点按，已通过 6 模块 `33/33` 单测、`lintVitalRelease` 与 Debug/Release APK 构建。

## 等项目所有者回答

当前无阻塞项（已确认：`SECURITY.md` 不创建、`elkjs@0.12.2` 按 `EPL-2.0` 分发、Windows 首版暂不签名且暂不启用在线自动更新 / Wave 5、`electron@45.6.1` + `node@24.23.0` 升级完成、Android 可选签名配置已接入、全端正式纯代码 `>_<` 图标与自适应托盘已落地、推送与发版暂缓）。后续仅等项目所有者通知：

1. 是否在本机填写 `apps/android/local.properties`（或远端 CI Secrets）以产出已签名 Android Release APK。
2. 何时建远端仓库、推送 `main` 并打 `v0.1.0` tag。

## 材料位置

- 历史决策与调研笔记：[.agents/notes/](../.agents/notes/README.md)（所有长期结论均已沉淀入仓，不再在此逐条堆叠临时目录）。
- 仓库外构建缓存、临时探针与实测输出统一放在 F 盘 `F:\work\sokami\`（受清理策略管理，严禁占用 C 盘）；参考项目位于仓库内 `.references/`（已被 Git 忽略）。
