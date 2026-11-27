# `@sokami/process-tree`

跨 Host 插件共享的子进程树生命周期控制与子进程环境变量清洗库。

## 能力

- `attachProcessTreeGuard(pid, options?)`：Windows 下通过 `koffi` FFI 创建独立 Win32 Job Object（配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），确保主动 `terminate()` 或宿主意外崩溃时由内核原子终止整个子进程树（含脱离的孙进程）；`koffi` 不可用时回退至 `taskkill.exe /F /T`，POSIX 下使用负 PID 进程组信号。
- `scrubbedChildEnv(extra?, baseEnv?)`：为外部命令子进程（MCP Stdio 服务器、生命周期 Hooks）剥离 `SOKAMI_*`、`ELECTRON_RUN_AS_NODE` 以及凭据命名的宿主环境变量，再合并调用方显式声明的 `extra` 环境变量。
