# Agent Note: 工作台、改动审查与代码诊断（阶段 2）

Status: implemented

## 问题

阶段 1 已打通基础 Agent 循环（文件工具 + Shell 工具 + 权限分级与 Guardian + 上下文压缩 + 多模态附件 + 官方 Neutral 视觉体系）。在此基础上，用户在一个高频使用的 Coding Agent 应用里仍缺五块核心闭环：

1. **改动审查与可反悔回滚**：Agent 改了多个文件（既可能经 `edit`/`write`，也可能经 `shell` 运行格式化器/代码生成器）后，用户需要看清每一轮的净改动、像 PR 一样逐文件与行内批注审查，并在不满意时一键撤回；若磁盘已被手工修改，既不能静默覆盖，也要在用户确认「仍然撤销」时保留反悔（Redo）路径。
2. **工作台容器与外部 IDE 联动**：需要在主区右侧提供按项目分组的多标签工作台与底部终端抽屉，并支持一键拉起本机 VS Code / Antigravity / Cursor / JetBrains / Visual Studio / Windows Terminal。
3. **项目文件树与轻编辑**：同窗浏览目录、搜索文件名、阅读与小改文件（保留 UTF-8/BOM/CRLF 与乐观并发保护），并支持划选代码直接引用给 Agent。
4. **内置多标签 PTY 终端与后台任务统一管理**：在应用内运行交互式 PowerShell/pwsh，支持切换标签/收起抽屉/重载窗口瞬间恢复屏幕、安全彻底清理 Windows 孙进程树，并与 `tool-shell` 后台开发服务器统一视图。
5. **完整 Git 工作流与代码诊断反馈闭环**：在同窗完成状态查看、按文件/按块暂存与丢弃、AI 生成提交说明、分支与 Worktree 管理；在 Agent 编辑代码后自动反馈新引入的类型/Lint 错误，并在问题面板、文件树、编辑器与工具卡同步呈现。

## 决策

2026-11-27 结合 [2026-11-25 长期蓝图](../../implemented/product/2026-11-25-harness-blueprint-and-principles.md)、多参考项目真实源码交叉比对与本机 Windows 边界探针实测，阶段 2 按 5 个纵向切片（Slice 2A → 2E）全部落地并完成全量实机 Electron CDP 验收。

### 核心设计决策

1. **DSH 加固双轨改动追踪 + 持久化 + 可反悔冲突保护**：
   - `@sokami/host-changes` 采用 DSH 双轨模型（轮次开始/结束的私有 Git 树快照 + 文件工具执行前捕获），经规范绝对路径去重、`git check-ignore` 过滤、单文件 2 MiB 上限与 100ms 逐行 diff 超时降级。
   - 叠加 OpenCode 与 T3 Code 的 Git 隔离加固：私有索引目录复制 `.git/index` 与 `sharedindex.*` 后执行 `update-index --no-split-index`，命令行附加 `-c core.hooksPath=NUL -c core.fsmonitor=false -c core.longpaths=true -c core.splitIndex=false -c splitIndex.sharedIndexExpire=never -c core.autocrlf=false -c core.safecrlf=false -c lfs.storage=<scratch>/lfs` 及 `GIT_OBJECT_DIRECTORY`、`GIT_ALTERNATE_OBJECT_DIRECTORIES`、`GIT_QUARANTINE_PATH`，`diff-tree` 强制 `--no-renames`。原仓库 `.git/` 字节级零污染。
   - 快照内容按 SHA-256 持久化在 `<dataDir>/changes/<sessionId>/` 与 SQLite 表（`changes_turn`、`changes_file`）中，删除会话时经 `sessions/deleted` 自动清理。
   - **冲突检测与可反悔强制撤销**：撤销/恢复前核对磁盘 SHA-256；无冲突直接原子写回；有冲突时列出冲突路径，用户二次确认「仍然撤销」时**先对当前磁盘内容拍临时备份快照再写回**，确保后续 Redo 可完整还原被覆盖的磁盘字节。撤销/恢复结果通过 `ctx.sessions.appendContextMessage(sessionId, { source: "workspace-changes", text })` 写入会话事件，保证模型可见上下文 100% 可重建。
2. **PR 级 Diff 审查与行内批注**：
   - `@sokami/ui-desktop` 提供组合组件 `DiffView`（统一视图 + 等宽双栏视图 + Shiki JS 正则引擎零 WASM 高亮 + 折行切换 + 行号选区 + `renderHunkHeaderActions`）。
   - `@sokami/desktop-changes` 与 `@sokami/desktop-composer`（`ctx.composer`）配合，支持在 Diff 审查页划选代码行添加行内批注并暂存为输入框引用芯片，随下一次发送原样序列化进 `user.message` 落盘。
3. **工作台双区域容器 + 按项目分组标签 + 外部 IDE 联动**：
   - `desktop-shell` 提供 `workbench.aside`（右侧，宽 320–960px，默认 480px，保证主区 ≥ 432px；空间不足时自动浮层覆盖）与 `workbench.bottom`（底部抽屉，高 140–520px，默认 260px）。
   - `@sokami/desktop-panel` 管理按项目分组的标签页（`view.panel.layout`），提供顶栏「打开」外部 IDE 拆分按钮与设置「工作台」页（`settings.workbench.section` 插槽）。
   - 外部 IDE 探测与拉起落在 `apps/desktop` 主进程 + `desktop-native`：Windows 侧使用语言无关正则解析注册表（兼容中文 `(默认)`）、无 `-products *` 的 `vswhere.exe` 并校验 `devenv.exe`、JetBrains Toolbox/Program Files 与 PATH 扫描，拉起前强制大小写不敏感剥离 `ELECTRON_RUN_AS_NODE`。
4. **项目文件树与 CodeMirror 6 轻编辑**：
   - 共享库 `@sokami/text-io` 统一封装 UTF-8/BOM/CRLF 编解码、二进制嗅探、SHA-256 与 Windows 重试原子写，供 `host-tool-files`、`host-changes`、`host-workspace` 复用。
   - `@sokami/host-workspace` 使用 `chokidar@6.0.0` 做 `depth: 0` 局部监听与随应用分发的 `@vscode/ripgrep@1.18.0` 搜文件名，`writeFile` 强制 `baseHash` 乐观并发校验。
   - `@sokami/desktop-files`（`ctx.files`）显式拼装 CodeMirror 6 扩展（锁定 `@codemirror/view@6.44.0` 单实例，避免 pnpm 下多实例私有字段冲突），通过 CSS 变量实现明暗主题零重建切换，支持冲突保存弹窗、未保存关闭守卫、代码选区引用、诊断波浪线渲染与直跳外部 IDE `file:line:col`。
5. **内置多标签 PTY 终端与后台任务统一视图**：
   - `@sokami/host-terminals` 基于 `node-pty@1.1.0`（`useConptyDll: true` + `ready_datapipe` 就绪守卫）与 `@xterm/headless@6.0.0` + `@xterm/addon-serialize@0.14.0` 维护无头终端屏幕，支持切换/重载秒级恢复；并在退出清理中主动释放 `node-pty` Windows 内部 `_conoutSocketWorker` 与 socket 句柄以规避上游退出挂起问题。
   - `@sokami/desktop-terminal` 懒加载 `@xterm/xterm@6.0.0`（独立 423 kB chunk），支持 `Ctrl+\`` 底部抽屉与停靠到右侧面板无缝切换，并与 `host-tool-shell` 后台长任务统一管理。
6. **完整 Git 工作流 + 两层代码诊断反馈闭环**：
   - `@sokami/host-git` + `@sokami/desktop-git` 调用系统 `git`（`GIT_TERMINAL_PROMPT=0`、`GIT_OPTIONAL_LOCKS=0`），实现状态、文件与单块暂存/取消暂存（`git apply --cached --unidiff-zero --recount`）、丢弃、AI 生成提交说明、提交、分支切换/创建、Fetch/Pull/Push、Worktree 列表/创建/安全移除。
   - `@sokami/host-diagnostics` 采用两层统一架构：**Tier 1（默认零配置）**自动探测项目与 PATH 静态检查工具（`biome` `--reporter=rdjson`、`oxlint`、`eslint`、`ruff`、`tsc`、`cargo check`、`go vet` 及自定义命令），经 `ctx.tools.addPostExecuteHook` 在 `edit`/`write` 后将错误摘要注入 `tool.result` 文本与 `details.diagnostics`；**Tier 2（可选 `@sokami/host-lsp`）** 默认关闭（`lsp.enabled: false`），仅以字节精确 `Content-Length` Stdio 协议连接本机已安装或用户配置的语言服务器，永不自动下载二进制。`@sokami/desktop-diagnostics` 呈现「问题」面板并实时同步到文件树角标、CM6 波浪线与 Composer 修复引用，`@sokami/desktop-tools` 内联显示前 3 条诊断报错。

### 已交付单元（5 个纵向切片）

| 切片 | 单元 | 交付内容 |
|---|---|---|
| **Slice 2A** | `packages/text-io`、`apps/desktop`、`desktop-native`、`desktop-shell`、`desktop-panel`、`desktop-conversation` | 共享文本编解码与原子写；外部 IDE 探测与拉起；右侧/底部可调分屏容器；按项目分组标签容器与「工作台」设置页；`conversation.turn.footer` 插槽 |
| **Slice 2B** | `host-sessions`、`host-tools`、`host-changes`、`ui-desktop`、`desktop-changes`、`desktop-composer` | 轮次与工具前后钩子；双轨快照持久化与可反悔 Undo/Redo；`DiffView`（统一/分栏+Shiki）；轮次改动卡、PR 审查页与行内批注引用 |
| **Slice 2C** | `host-workspace`、`desktop-files` | 目录列表、读写（`baseHash`）、局部监听、文件名搜索；文件树、CodeMirror 6 轻编辑、选区引用与外部 IDE 跳转 |
| **Slice 2D** | `host-terminals`、`desktop-terminal`、`apps/desktop`（打包） | `node-pty` + `@xterm/headless` 多标签 PTY 与后台任务统一管理；懒加载 `xterm.js` 抽屉/停靠终端；`node-pty` `asarUnpack` 打包配置 |
| **Slice 2E** | `host-git`、`desktop-git`、`host-diagnostics`、`host-lsp`、`desktop-diagnostics`、`desktop-tools` | 完整 Git 工作流（含按块暂存、AI Commit、Worktree）；两层代码诊断引擎、可选 Stdio LSP、问题面板、文件树角标、CM6 波浪线与工具卡内联报错 |

### 本机 Windows 边界实测证据（2026-11-27）

实测环境：Windows x64、Node 24.22.2、Electron 45.3.2，探针与验收脚本位于 `F:\work\sokami\stage2-probes\` 与 `F:\work\sokami\stage2-verify\`。

1. **PTY 双运行时与退出清理**：`node-pty@1.1.0` + `@xterm/headless@6.0.0` + `@xterm/addon-serialize@0.14.0` 在 Node 24.22.2 与 Electron 45.3.2 下均免编译运行；实测发现上游 `node-pty@1.1.0` 在 `useConptyDll: true` 且退出无尾随输出时会残留 `_conoutSocketWorker` 导致进程无法退出，已在 `plugins/host/terminals/src/pty-session.ts` 通过 `releaseWindowsHandles()` 彻底修复并经单测与实机 CDP 回归验证。
2. **Git 加固快照与按块暂存**：在开启 `core.splitIndex=true` 的真仓库上执行私有索引快照后，原仓库 `.git/index`、`.git/objects`、`sharedindex.*` 字节级零改动；`git apply --cached --unidiff-zero --recount -` 与 `-R` 单块暂存/取消暂存均返回 0。
3. **外部 IDE 探测**：`vswhere` 省略 `-products *` 并校验 `devenv.exe` 以排除 `SSMS.exe` 误报；语言无关正则兼容中文 Windows `(默认)` 注册表项并准确命中非默认盘的 `Code.exe`、`Antigravity.exe`、`wt.exe`。
4. **单实例 CodeMirror 6 与零重建挂载**：通过锁定 `@codemirror/view@6.44.0` 消除 pnpm 双副本；通过 `useRef` 隔离 `PanelShell` 传入的 `updateTab` 回调，防止击键时触发编辑器重建。

## 参考实现

路径相对 `.references/`，对应 [`docs/references.md`](../../../../docs/references.md) 中的本地检出提交。

- **DSH**（`4b399c39`）：`dsh/packages/deliverables/workspace-changes/`（双轨改动追踪模型与 100ms diff 降级）、`dsh/packages/client/ui-deliverables/` 与 `client-ui-forge/`（审查视图与行内批注）、`dsh/packages/client/ui-sidebar-files/`（目录逐层展开与局部监听）、`dsh/docs/subsystems/terminal.zh.md`（`@xterm/headless` 重连与背压）、`dsh/packages/lsp/`（显式配置 Stdio LSP 客户端，不自动下载）。
- **OpenCode**（`acce96c3`）：`opencode/packages/core/src/snapshot.ts`（`--no-split-index` 与 `--no-renames` 加固）、`opencode/packages/core/src/session/revert.ts`（暂存回退语义对照）；其 v1 自动下载 33 个 LSP 后在 v2 暂缓的经验直接促使 Sokami 选择 Tier 1 静态检查优先 + Tier 2 可选已装 LSP。
- **T3 Code**（`c8b4a49b`）：`t3code/apps/server/src/checkpointing/`（`lfs.storage` 与 `GIT_QUARANTINE_PATH` 隔离）、`t3code/apps/server/src/git/`（按块暂存与 Worktree）、`t3code/apps/server/src/terminal/`（`node-pty` Windows `ready_datapipe` 规避 `node-pty#885`）、`t3code/apps/server/src/open.ts`（外部编辑器探测与 `ELECTRON_RUN_AS_NODE` 剥离）。
- **Codex**（`ebd0765a`）：`codex/codex-rs/core/src/turn_diff_tracker.rs`（100ms 逐行 diff 超时退化策略）。
- **PI-Desktop**（`eaabecf2`）：`pi-desktop/docs/adr/0043-message-owned-review-snapshots-and-rollback.md`（独立于当前 Git 状态的持久化快照与 SHA-256 冲突校验）。

## 曾考虑的替代方案

- **仅记录文件工具写入、不追踪命令改动**：会漏掉 `biome --write`、代码生成器、`pnpm install` 锁文件等常见命令改动。加固后的私有 Git 树快照对原仓库零污染且耗时低，因此采用双轨合并（非 Git 仓库平滑降级为文件工具轨）。
- **冲突时禁止强制撤销**：遇到用户刚随手加了空行或格式化器碰过文件时无法一键回退，体验割裂；改为“冲突详情弹窗 + 二次确认先拍磁盘覆盖备份再写回”，兼顾安全与可反悔。
- **默认自动下载重型 LSP**：OpenCode 踩坑证明内存占用高且极易与 Shell 修改失步；改为 Tier 1 零配置静态检查优先 + Tier 2 已装/自配 LSP 增强。
- **使用 CodeMirror `basicSetup` / `@codemirror/language-data`**：会引入高亮冲突、错判 `.ts` 后缀与包体积膨胀；改为显式拼装扩展与按后缀动态导入核心语言包。

## 后果

- **收益**：桌面端完整补齐“编辑 → 审查与批注 → 可反悔回滚 → 轻编辑 → 内置终端 → 按块 Git 提交 → 自动诊断修复”闭环；全部能力保持 Host 与 GUI 彻底分包，未来远程客户端可直接复用 `changes/*`、`workspace/*`、`terminal/*`、`git/*`、`diagnostics/*`、`lsp/*` 协议。
- **代价与运维约束**：
  - `apps/desktop` 打包产物需通过 `asarUnpack` 解包 `node-pty` 与 `@vscode/ripgrep` 并剔除非 win32/x64 预编译包，升级 `node-pty` 时须复测 ConPTY 句柄退出清理。
  - CodeMirror 6 升级时须保持 `@codemirror/view` 与传递依赖精确版本一致，避免 pnpm 拆出双实例。
  - Tier 1 静态诊断与 Tier 2 LSP 依赖项目本地 `node_modules/.bin` 或系统 `PATH` 已安装工具；无任何工具时静默降级并在「问题」面板提示可用检查器状态。
