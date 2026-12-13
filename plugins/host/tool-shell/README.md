# @sokami/host-tool-shell

`git/collectWorktreeUsage` 报告运行中的后台任务、所属会话和工作目录。

处理 `git/prepareWorktreeRemoval` 时，工作目录位于目标树内的运行中后台任务会返回任务和会话标识，任务结束前禁止移除。

后台命令通过 `registerExecutionProvider` 向 [Host 执行协调](../sessions/README.md#执行协调)登记。总览停止会等待对应命令退出，保留已结束任务的输出供查看。

Windows 优先的命令执行与后台任务管理插件。往 `ctx.tools` 注册 `shell`、`shell_status`、`shell_wait`、`shell_kill`，并声明 `shell/listJobs`、`shell/killJob`、`shell/readJobOutput`、`shell/dismissJob`、`shell/promoteCall`、`shell/killCall` RPC 与 `shell/jobUpdated`、`shell/jobRemoved` 通知。

- **智能 Shell 探测与无噪声执行**：Windows 下默认自动选择 `pwsh.exe`（PowerShell 7+）→ `powershell.exe`（Windows PowerShell 5.1），同时支持在设置 `tool-shell.preference` 中切换为 `git-bash` 或 `wsl`，并通过 `tool-shell.loadProfile`（默认 `false`，即 `-NoProfile`）控制是否加载 PowerShell `$PROFILE`；`shell` 工具描述使用静态常量 `STATIC_SHELL_TOOL_DESCRIPTION` 以保护 Prompt Cache 前缀，当前生效 Shell 与语法约束通过可选 `sessions` 上下文源 `environment-shell`（`refreshWhenChanged: true`）按需注入。PowerShell 命令统一通过双文件 UTF-8 BOM `-File` 包装执行，彻底消除 PS 5.1 `#< CLIXML` 与中文乱码、避免 `Write-Error` 泄漏包装脚本源码，并在管道（如 `2>&1 | Select-Object` / `Out-String`）和后续语句之后仍无条件透传非零原生 `$LASTEXITCODE`。
- **停止与退出**。Windows 优先使用设置了 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job Object 管理进程树。前台与后台的终止请求复用实际退出信号。子进程退出并排空输出后才发出一次终态通知。等待超过 2 秒返回 `shell.stop_unconfirmed`，保留运行记录并继续等待，不能在此期间移除。会话删除和插件卸载还会拦住尚在准备阶段的命令。
- **超时自动后台化与前台手动控制**：前台等待超过 `tool-shell.autoBackgroundMs`（默认 30 秒，可配置）或用户在 UI 中调用 `shell/promoteCall`（支持可选 `sessionId` 精准路由，避免并发会话 `callId` 碰撞）时，不强杀命令，转为受管后台任务 `job_...` 并按 250ms 节流推送 `shell/jobUpdated` 实时尾部输出；用户也可经 `shell/killCall`（同样支持可选 `sessionId`）终止单个前台命令、经 `shell/readJobOutput` 读取当前保留内容、经 `shell/dismissJob` 关闭已结束任务。

前台与后台输出以解码后的 UTF-8 字节计量。每个任务保留最后 512 KiB，通知只携带最新 4 KiB，两者都从完整字符开始。`outputBytes` 为累计量，`retainedBytes` 为当前保留量。工具结果发生截断时附带实际范围。

`exitSignal` 记录系统终止信号。任务被显式终止、收到信号、正常退出和退出码未知分别表达。`shell_wait` 等待超时返回 `timedOut: true` 和当时的运行状态，后台进程继续运行。
