# @sokami/host-diagnostics

双层代码诊断 Host 插件：Tier 1 零配置调用项目或环境已有静态检查工具（Biome、Oxlint、ESLint、Ruff、TypeScript `tsc`、Cargo、Go vet 及自定义命令），可选合并 Tier 2 `@sokami/host-lsp` 语义诊断。

## 工作机制

- **命令解析与执行授权分离**：`detectProjectRunners` 只做只读探测（含项目本地 `node_modules/.bin` 与 Python `.venv/Scripts`、`venv/Scripts`）并标记每个检查器来源（`origin: "project" | "path" | "custom"`）及 `requiresTrust`；`authorizeDiagnosticRunners` 在执行前独立校验授权。未通过 `diagnostics/setProjectTrust` 显式信任项目（绑定项目 ID 与规范化真实路径，兼容盘符根目录与 UNC 路径）前，**不执行**项目本地可执行文件、加载项目代码或 JS 插件的检查器（`oxlint`、`eslint`、`tsc`、`cargo`、`go`、`custom`）及 Tier 2 LSP，并将被拦截的检查器记录在快照的 `blockedProjectRunners` 中；撤销信任（`trusted = false`）时等待 `ctx.lsp.stopProject` 真正完成并对在途诊断与 LSP 启动施加代际围栏。
- **子进程与参数加固**：子进程环境仅保留绝对 `PATH` 路径段（去外层引号）并在 Windows 注入 `NoDefaultCurrentDirectoryInExePath=1`（`diagnostics.customCommand` 会将已存在的项目 `node_modules/.bin` 与 `.venv/Scripts` 前置到 `PATH`）；Windows 按 `PATH` 目录顺序与 `.exe > .com > .cmd > .bat` 优先级直接扫描可执行文件，优先解包标准 npm（含尾部 `& "%_prog%"` 形式）/pnpm（透传 `@SET "NODE_PATH=..."`）`cmd-shim` 直启 `node.exe` 或目标 `.exe`（回退 `cmd.exe /d /v:off /s /c` 时双写末尾反斜杠，允许引号内安全的 `()` 路径并拒绝 `[&|<>^!"%\r\n\0]`）；单文件诊断在文件参数前统一追加 `--` 并为 `-` 开头文件名加 `./` 前缀；`ruff check` 始终传递 `--no-fix --no-fix-only`，未信任项目额外传递 `--no-cache --isolated`；检查器超时或非零退出且未解析出诊断项时通过快照 `runnerErrors` 显式上报。
- **编辑/保存/撤销后自动诊断**：当 AI `edit` / `write` 成功执行、内置编辑器保存（`workspace/fileWritten`）或手动 Undo/Redo（`changes/applied`）且 `diagnostics.enabled` 与 `diagnostics.autoAfterEdit` 开启时，仅在满足执行授权的前提下运行快速单文件检查器及可选 LSP，更新项目快照并广播 `diagnostics/updated`。
- **按需项目级检查（`diagnostics/run`）**：并行运行项目可用的 Tier 1 检查器与已打开文件的 Tier 2 LSP 复检（`ctx.lsp.recheckOpenFiles`）并合并快照；项目移除或重定位（`projects/relocated`）时清理旧快照与信任记录；若目标项目未信任且包含需授权的项目检查器，返回 `diagnostics.project_untrusted` 拒绝静默执行。

## RPC 方法、通知与设置

- 方法：`diagnostics/list`、`diagnostics/run`、`diagnostics/runners`、`diagnostics/setProjectTrust`
- 通知：`diagnostics/updated`
- 设置：`diagnostics.enabled`（默认 `true`）、`diagnostics.autoAfterEdit`（默认 `true`）、`diagnostics.customCommand`（默认 `""`）、`diagnostics.trustedProjects`（默认 `{}`，按项目 ID 记录已授权项目的规范化真实路径，项目移除时同步清理）
