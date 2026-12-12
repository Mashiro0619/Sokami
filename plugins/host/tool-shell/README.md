# @sokami/host-tool-shell

处理 `git/prepareWorktreeRemoval` 时，工作目录位于目标树内的运行中后台任务会返回任务和会话标识，任务结束前禁止移除。

Windows 优先的命令执行与后台任务管理插件。往 `ctx.tools` 注册 `shell`、`shell_status`、`shell_wait`、`shell_kill`，并声明 `shell/listJobs`、`shell/killJob`、`shell/readJobOutput`、`shell/dismissJob`、`shell/promoteCall`、`shell/killCall` RPC 与 `shell/jobUpdated`、`shell/jobRemoved` 通知。

- **智能 Shell 探测与无噪声执行**：Windows 下默认自动选择 `pwsh.exe`（PowerShell 7+）→ `powershell.exe`（Windows PowerShell 5.1），同时支持在设置 `tool-shell.preference` 中切换为 `git-bash` 或 `wsl`，并通过 `tool-shell.loadProfile`（默认 `false`，即 `-NoProfile`）控制是否加载 PowerShell `$PROFILE`；`shell` 工具描述使用静态常量 `STATIC_SHELL_TOOL_DESCRIPTION` 以保护 Prompt Cache 前缀，当前生效 Shell 与语法约束通过可选 `sessions` 上下文源 `environment-shell`（`refreshWhenChanged: true`）按需注入。PowerShell 命令统一通过双文件 UTF-8 BOM `-File` 包装执行，彻底消除 PS 5.1 `#< CLIXML` 与中文乱码、避免 `Write-Error` 泄漏包装脚本源码，并在管道（如 `2>&1 | Select-Object` / `Out-String`）和后续语句之后仍无条件透传非零原生 `$LASTEXITCODE`。
- **停止与退出**。Windows 优先使用设置了 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Job Object 管理进程树。前台与后台的终止请求复用实际退出信号。子进程退出并排空输出后才发出一次终态通知。等待超过 2 秒返回 `shell.stop_unconfirmed`，保留运行记录并继续等待，不能在此期间移除。会话删除和插件卸载还会拦住尚在准备阶段的命令。
- **超时自动后台化与前台手动控制**：前台等待超过 `tool-shell.autoBackgroundMs`（默认 30 秒，可配置）或用户在 UI 中调用 `shell/promoteCall`（支持可选 `sessionId` 精准路由，避免并发会话 `callId` 碰撞）时，不强杀命令，转为受管后台任务 `job_...` 并按 250ms 节流推送 `shell/jobUpdated` 实时尾部输出；用户也可经 `shell/killCall`（同样支持可选 `sessionId`）终止单个前台命令、经 `shell/readJobOutput` 读取完整滚动缓冲、经 `shell/dismissJob` 关闭已结束任务。
