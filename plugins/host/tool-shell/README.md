# @sokami/host-tool-shell

Windows 优先的命令执行与后台任务管理插件。往 `ctx.tools` 注册 `shell`、`shell_status`、`shell_wait`、`shell_kill`，并声明 `shell/listJobs`、`shell/killJob` RPC 与 `shell/jobUpdated` 通知。

- **智能 Shell 探测与无噪声执行**：Windows 下默认自动选择 `pwsh.exe`（PowerShell 7+）→ `powershell.exe`（Windows PowerShell 5.1），同时支持在设置 `tool-shell.preference` 中切换为 `git-bash` 或 `wsl`；`shell` 工具描述动态暴露当前生效的 Shell 与 PS 5.1 语法约束（不支持 `&&`/`||`，且默认已捕获 stdout/stderr 无需 `2>&1`）。PowerShell 命令统一通过双文件 UTF-8 BOM `-File` 包装执行，彻底消除 PS 5.1 `#< CLIXML` 与中文乱码、避免 `Write-Error` 泄漏包装脚本源码，并在管道（如 `2>&1 | Select-Object` / `Out-String`）和后续语句之后仍无条件透传非零原生 `$LASTEXITCODE`。
- **Win32 Job Object 进程树强杀**：所有子进程经 `koffi` 挂载至带 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` 的 Win32 Job Object；取消、终止或 Host 异常退出时内核自动清理整棵进程树（无孤儿孙进程）。
- **超时自动后台化**：前台等待超过 `timeoutMs`（默认 30 秒，可配置）且进程仍在运行时，不强杀命令，自动转为受管后台任务 `job_...`，返回已捕获日志与操作提示，支持模型及桌面界面继续监控、等待或终止。
