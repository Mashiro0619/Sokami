# @sokami/host-diagnostics

代码诊断 Host 插件：Tier 1 零配置调用项目或环境已有静态检查工具（Biome、Oxlint、ESLint、Ruff、TypeScript `tsc`、Cargo、Go vet 及自定义命令），并在编辑后自动向模型反馈错误摘要。

## 工作机制

同一工作区和同一组检查器的并发项目检查复用一次运行。不同检查组合在该工作区内按顺序运行，保留未选检查器的诊断和故障。所有工作区的项目检查与单文件检查共享 3 个执行名额。优先处理编辑反馈，连续调度 3 个文件后给等待中的项目检查一个机会。

同一路径产生更新版本时停止旧单文件检查。禁用诊断、移除或迁移项目、撤销工作区信任时，取消对应的检查器进程并丢弃过期结果。

- **命令解析与执行授权分离**：`detectProjectRunners` 只做只读探测（含项目本地 `node_modules/.bin` 与 Python `.venv/Scripts`、`venv/Scripts`）并标记每个检查器来源（`origin: "project" | "path" | "custom"`）及 `requiresTrust`；`authorizeDiagnosticRunners` 在执行前独立校验授权。未通过 `diagnostics/setProjectTrust` 显式信任项目（绑定项目 ID 与规范化真实路径，兼容盘符根目录与 UNC 路径）前，**不执行**项目本地可执行文件与加载项目代码或 JS 插件的检查器（`oxlint`、`eslint`、`tsc`、`cargo`、`go`、`custom`），并将被拦截的检查器记录在快照的 `blockedProjectRunners` 中；撤销信任（`trusted = false`）时对在途诊断施加代际围栏，丢弃过期结果。
- **子进程与参数加固**：子进程环境仅保留绝对 `PATH` 路径段（去外层引号）并在 Windows 注入 `NoDefaultCurrentDirectoryInExePath=1`（`diagnostics.customCommand` 会将已存在的项目 `node_modules/.bin` 与 `.venv/Scripts` 前置到 `PATH`）；Windows 按 `PATH` 目录顺序与 `.exe > .com > .cmd > .bat` 优先级直接扫描可执行文件，优先解包标准 npm（含尾部 `& "%_prog%"` 形式）/pnpm（透传 `@SET "NODE_PATH=..."`）`cmd-shim` 直启 `node.exe` 或目标 `.exe`（回退 `cmd.exe /d /v:off /s /c` 时双写末尾反斜杠，允许引号内安全的 `()` 路径并拒绝 `[&|<>^!"%\r\n\0]`）；单文件诊断在文件参数前统一追加 `--` 并为 `-` 开头文件名加 `./` 前缀；`ruff check` 始终传递 `--no-fix --no-fix-only`，未信任项目额外传递 `--no-cache --isolated`。
- **编辑/保存/撤销后自动诊断**：当 AI `edit` / `write` 成功执行、内置编辑器保存（`workspace/fileWritten`）或手动 Undo/Redo（`changes/applied`）且 `diagnostics.enabled` 与 `diagnostics.autoAfterEdit` 开启时，仅在满足执行授权的前提下运行快速单文件检查器，更新项目快照并广播 `diagnostics/updated`。
- **按需项目级检查（`diagnostics/run`）**：并行运行项目可用的 Tier 1 检查器并合并快照；项目移除或重定位（`projects/relocated`）时清理旧快照与信任记录；若目标项目未信任且包含需授权的项目检查器，返回 `diagnostics.project_untrusted` 拒绝静默执行。

## RPC 方法、通知与设置

- 方法：`diagnostics/list`、`diagnostics/run`、`diagnostics/runners`、`diagnostics/setProjectTrust`
- 通知：`diagnostics/updated`
- 设置：`diagnostics.enabled`（默认 `true`）、`diagnostics.autoAfterEdit`（默认 `true`）、`diagnostics.customCommand`（默认 `""`）、`diagnostics.trustedProjects`（默认 `{}`，由插件专属写入，按项目与工作树分别记录已授权的规范化真实路径，项目移除时同步清理）

## 工作区、进度与故障

四个方法都接收 `projectId`。检查受管工作树时另传 `sessionId`，由 Host 校验项目归属和工作树绑定，再解析执行目录。解绑后旧请求失败。主目录和不同工作树分别授权，借用同一工作树的会话共享检查结果。快照携带 `workspacePath` 和 Host 实例内单调递增的 `revision`。

文件级检查按路径去重，最多并发检查三个文件，每组最多六个文件，`coverage` 记录本批总数、已检查、待处理和未完成数量。检查前后核对文件身份、大小与修改时间，2 MiB 以内另核对内容散列。后发检查取得同路径的结果写入权，不同文件合并到提交时的快照。整项目扫描避开并发文件检查涉及的路径。

仅在解析出有效诊断时将特定非零退出码视作发现问题。Biome、Oxlint、[ESLint](https://eslint.org/docs/latest/use/command-line-interface#exit-codes)、[Ruff](https://docs.astral.sh/ruff/linter/#exit-codes) 和 Go vet 接受 1，TypeScript 接受 1 或 2，[Cargo](https://doc.rust-lang.org/cargo/commands/cargo-check.html#exit-status) 接受 101。自定义命令要求正常退出。超时、中断、输出超过 4 MiB、报告无效、执行失败或文件被改写时通过 `runnerErrors` 说明原因。受影响的旧诊断保留并设置 `stale`，成功复查后替换。
