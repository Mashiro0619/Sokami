# 当前状态

更新：2026-11-26

## 阶段

[v0.1.0](versions/v0.1.0.md)（对话闭环）与 [v0.1.1](versions/v0.1.1.md)（分叉会话）均已完成并封存。2026-11-25 完成全面深度访谈（`/grill-me`）与 10 个参考项目的最新拉取，取消后续死板版本号切块，改为按[路线图](product/roadmap.md#能力推进路线)的六个能力阶段滚动推进；本次确立的永久工程原则、整体拍板与交互/运行时细则分别记在 [Harness 长期蓝图与工程原则](../.agents/notes/implemented/product/2026-11-25-harness-blueprint-and-principles.md) 与 [Harness 交互与运行时细则](../.agents/notes/implemented/product/2026-11-25-harness-ux-and-runtime-details.md)。

当前已完成的前置动作（2026-11-25 – 2026-11-26）：

- **参考项目全部更新**：`.references/` 下 10 个仓库全部 fast-forward 到最新提交（Codex `ebd0765a`、DSH `4b399c39`、Pi `660831bf` 等），[参考项目](references.md)已更新。
- **Windows Git 私有索引快照探针通过**：本机 Windows NTFS（Git 2.53.0）实测 Sokami（524 文件）110 ms、Codex（10,600 文件）293 ms、DSH（22,949 文件）312 ms，`diff-tree` 约 40–60 ms，零污染原仓库 `.git/`，确认 DSH 双轨快照作为改动追踪基线可行，并摸清了三处 Windows 实现细节（先建对象目录、不靠全局 `filter.lfs.clean` 判 LFS、禁用 CRLF 转换）。
- **阶段 0 桌面前端改版完成并经实机验收**：重写新会话居中欢迎区与底部附着式双层 `InputGroup` 输入坞；设置改为带搜索与 `Breadcrumb` 的居中模态弹窗（经 `shell.overlay` 渲染，保留可见工作台）；侧栏增加「项目」分组头、文件夹图标与紧凑相对时间，清理全局无意义解释性小字；对话流接入原生 shadcn `Message` / `Bubble` / `Marker` / `Breadcrumb`，回复操作收为纯图标悬浮提示；术语统一为「项目」，思考强度改为英文（`Off` / `Minimal` / `Low` / `Medium` / `High` / `Extra High` / `Max`）。
- **阶段 0 收尾（`~/.sokami` 存储根目录迁移、模型层增强与对话设置）落地**：
  - 数据根目录切换为 `~/.sokami`（优先级 `SOKAMI_HOME` > `%LOCALAPPDATA%\Sokami\bootstrap.json` > `~/.sokami`），Electron 运行时目录分离至 `%LOCALAPPDATA%\Sokami\runtime\<hash>`；经实机 Electron 45.3.2 探针验证 `safeStorage` 的 `Local State` 刷盘时机并实现双保险交接；设置「关于」页提供可视化迁移与切换重启流程（[`~/.sokami` 默认数据目录与自定义路径方案](../.agents/notes/implemented/architecture/2026-11-25-sokami-home-and-custom-data-dir.md)）。
  - 模型层修复网关跨协议及厂商前缀模型容量识别（`bareModelId` + `createModelSpecLookup`）；新增 `OpenAI` / `Anthropic` / `Google Gemini` / `DeepSeek` / `Ollama` / `自定义` 一键预设、按模型自定义思考关闭参数（`reasoningOffParam`）、可配置瞬时错误自动重试（遵守 `Retry-After`、对话底栏实时倒计时）与 Host 零依赖出站代理（HTTP/HTTPS/SOCKS5、`NO_PROXY`、Windows 系统代理注册表读取、单服务覆盖）。
  - **多协议模型覆盖与凭据引用分离落地（2026-11-26）**：升级为四协议（新增 `google-generative-ai` 原生 Gemini 与基于 `AsyncLocalStorage` 的可撤销作用域 `fetch` 钩子）；支持两层继承模型覆盖（单模型多选 `protocols` 1–4 项与首选 `protocol`、独立覆写 `baseUrl` / `fullUrl` / `compat` / `authMode` / `promptCache` / `input` 图片开关）、跨协议 `/v1` 与 `/v1beta` 自动规范化及编辑模型多协议生效地址预览、协议隔离 `compat` 合并、完整 URL 逃生舱、Anthropic/Gemini Bearer 认证与提示词缓存开关；聊天输入区在模型支持 ≥ 2 种协议时按需展示协议切换器（`ProtocolControl`，`order: 15`）并持久记录于会话；从服务获取优先解析网关 `supported_endpoint_types` 与 `owned_by` 元数据以支持自定义模型别名，同时保留可选「按模型名匹配原生协议」回落；采用 DSH/Codex 凭据引用分离（`apiKeyEnv` 环境变量回落、`unreadable` 失效凭据探测与界面告警徽章、零明文密钥 JSON 导入/导出）并支持已保存本地 API Key 经 `modelProvider/revealApiKey` 按需解密查看与复制。设计记于[多协议模型覆盖与凭据引用分离](../.agents/notes/implemented/architecture/2026-11-25-multi-protocol-models-and-credentials.md)。
  - 新增设置「对话」页（`settings.page` 键 `chat`，插槽 `settings.chat.section`），支持自定义发送快捷键（`Enter` / `Ctrl+Enter`）与思考过程显示方式（默认思考中 5 行自动滚底预览、完成后自动折叠，可选始终折叠/始终展开）。

应用现有能力：窗口框架（标题栏、可收起可调宽侧栏、主区、全局浮层出口）、居中模态设置弹窗（外观、对话、模型、关于）、明暗主题、Host 异常退出恢复、`~/.sokami` 与自定义目录迁移切换；项目分组（添加、改名、重定位、移除保留会话）；四协议多协议模型服务与按模型覆写、完整 URL、官方预设、`safeStorage` 加密凭据与环境变量引用、无密钥配置导入导出、出站代理与瞬时错误自动重试；流式对话、英文思考强度选择与自定义关闭参数、思考中实时预览、自定义发送快捷键、停止/重试/复制/分叉纯图标操作、未读蓝点、重启恢复草稿与位置；分叉会话与改写重发。桌面装配 `logger`、`i18n`、`slots`、`commands`、`shell`、`settings`、`theme`、`projects`、`models`、`sessions`、`conversation`、`composer`；Host 装配 `logger`、`storage`、`settings`、`credentials`、`projects`、`models`、`model-pi-ai`、`sessions`。

开发用的 Node 为 24.22.2（与 Electron 45.3.2 内嵌一致，见[开发环境](development.md#需要的工具)）。

## 未完成

1. **阶段 0 剩余真机与样本补全（不阻塞进入阶段 1）**：
   - 录制真实服务三种协议的脱敏流样本，补进 `model-pi-ai` 测试（趁 `F:\work\sokami\w09-wrap\real\key.txt` 的 Key 仍有效时做）。
   - 实机补测微软拼音输入法组字按 Enter 不误发与回复途中断网恢复。
2. **阶段 1（编程 Agent 核心内核）**：按[路线图](product/roadmap.md#能力推进路线)推进工具体系、权限与 5 模式、DSH 双轨快照与右侧 Diff/文件检查器。
3. **开工前要修正的既有架构细节（来自 2026-11-20 外部评审 `F:\work\sokami\android-review-2026-11-19\evaluation.md`）**：
   - `panel` 标签页走 `ctx.slots`（`keyed` slot），不往服务传 React 组件；
   - 工具 `meta` 预留可选 `card` 字段（供后续声明式卡片/外部插件/Android 复用）；
   - `SokamiError` / `RpcError` 跨模块实例判定已通过 `Symbol.for` 品牌守卫（`isSokamiError` / `isRpcError`）落地；跨父子撤销边界在进入对应阶段时一并处理。
4. **首次公开分发前**：把 Electron 升到当时最新 45.x 补丁版（目前 45.3.2），确认远端仓库、公开时间、项目地址与 `SECURITY.md`。
5. **待按 2026-11-25 蓝图升级的旧提案**：`.agents/notes/proposed/` 下 2026-11-16 写下的提案尚未逐篇改写，按“高信号、零冗余”原则在各自进入对应阶段开工时直接改写为最新权威设计。

## 没有实际运行过的

- 桌面窗口实机观感、窗口顶边调整大小、微软拼音输入法组字、真实断网恢复（均在当前看屏与阶段 0 前端改版时实机验证）。
- OpenAI 与 Anthropic 官方原厂接口的思考内容与签名带回（W09 实测的是真实网关；有两家原厂 Key 时补跑一次两轮带思考对话与换协议继续）；思考强度改成“关闭”后历史思考块与签名在 Anthropic 真实接口上的行为。
- 对话滚动容器的三项边角：切回会话恢复滚动位置、展开折叠时点击行不动、高度变化贴底。
- 编程 Agent 权限与工具（阶段 1）：Windows 目录联接、备用数据流、保留设备名、`\\?\` 前缀路径校验；PowerShell 是否加载用户配置文件；任务栏闪烁。
- 驱动外部 Agent（阶段 5）：ACP 适配器（`codex-acp`、`claude-agent-acp`）与真实轮次未运行过（只握过本机 Codex `app-server` 的手）。
- Android 本机运行方式（阶段 5）：带 `node:sqlite` 与 FTS5 的 Bionic Node 真机运行与设备工具未在 arm64 真机上跑过，进入阶段 5 时先跑探针。

## 等项目所有者回答

2026-11-25 `/grill-me` 与阶段 0 视觉/存储方案已全部拍板。当前仍待项目所有者决定的只有一项：

1. **公开时间、项目地址与 `SECURITY.md`（首次公开分发前决定）**：许可证已定 MIT（[LICENSE](../LICENSE)），Windows `appId` 已定 `com.mashiro.sokami`，暂不配置 Git 远端。

*注：仓库外留存的真实测试 Key 在 `F:\work\sokami\w09-wrap\real\key.txt` 与 `F:\work\sokami\dev\w09-real`（密文），录制完三协议脱敏流样本并确认不再需要后，再请示删除。*

## 材料位置

仓库外的工作材料在 F 盘，会被清理；结论都已写进仓库里的文档。

- 2026-11-25 阶段 0 收尾探针与验收脚本：`F:\work\sokami\stage0-wrap-2026-11-25\`（Electron 45.3.2 `safeStorage` `Local State` 跨 `userData` 实机探针与 CDP 冒烟验证截图）。
- 2026-11-25 蓝图文档检查与问答底稿：`F:\work\sokami\grill-me-2026-11-25\`、`F:\work\sokami\agents-2026-11-24\owner-answers.md`（第 1–14 轮）。
- 2026-11-25 Windows Git 私有索引快照探针：`F:\work\sokami\probe-git-snapshot-2026-11-25\`（`probe.mjs` 测 Sokami/Codex/DSH 三仓库耗时，`probe-e2e.mjs` 测含既有脏文件的端到端增删改与 `.git/objects` 零污染）。
- v0.1.1 实测脚本与输出：`F:\work\sokami\v011-fork\`。
- 驱动外部 Agent 的探针与参考评估：`F:\work\sokami\agents-2026-11-24\`、`F:\work\sokami\references-2026-11-24\assessment.md`。
- v0.1.0（W01–W09）实测脚本与输出：`F:\work\sokami\w01-desktop\` 至 `F:\work\sokami\w09-wrap\`。
- 外部评审与接手裁定：`F:\work\sokami\android-review-2026-11-19\`、`F:\work\sokami\takeover-2026-11-17\`。
- 早期探针与快照：`F:\work\sokami\rebaseline-2026-11-16\`、`F:\work\sokami\probe-ui-2026-11-16\`、`F:\work\sokami\probe-fts-2026-11-18\`、`F:\work\sokami\restructure-2026-11-16\old\`。
- 参考项目：仓库内 `.references/`（被 Git 忽略）。
