# `@sokami/process-tree`

跨 Host 插件共享的子进程树生命周期控制、安全可执行文件探测、Windows 垫片解包与环境变量清洗库。

## 能力

- `attachProcessTreeGuard(pid, options?)`：Windows 下通过 `koffi` FFI 创建独立 Win32 Job Object（配置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`），确保主动 `terminate()` 或宿主意外崩溃时由内核原子终止整个子进程树（含脱离的孙进程）；`koffi` 不可用或绑定失败时回退至 `%SystemRoot%\System32\taskkill.exe /F /T`（带 `buildSafePathEnv()`，启动失败或非零退出时兜底 `process.kill(pid, "SIGKILL")`）；POSIX 下使用负 PID 进程组信号。支持 `options.isExited` 在直接子进程已回收后跳过基于 PID 的 fallback 强杀，避免 PID 复用误杀。
- `scrubbedChildEnv(extra?, baseEnv?, caseInsensitive?)`：为外部命令子进程（MCP Stdio 服务器、生命周期 Hooks）剥离 `SOKAMI_*`、`ELECTRON_RUN_AS_NODE` 以及凭据命名的宿主环境变量，在 Windows 下按大小写无关去重后合并调用方显式声明的 `extra` 环境变量。
- **启动与探测（`src/launch.ts`，由包根统一再导出）**：
  - `WIN_EXE_PRIORITY`（`.exe` > `.com` > `.cmd` > `.bat`）、`splitAbsolutePathSegments(pathValue, platform?)`、`buildSafePathEnv(baseEnv?, platform?)`（Windows 注入 `NoDefaultCurrentDirectoryInExePath=1` 并剥离相对 `PATH` 段）。
  - `projectLocalBinDirs(projectRoot, platform?)`、`resolveProjectOrPathBinary(bin, projectRoot, cache?)`、`findExecutableOnPath(name)`（Windows 直接扫描绝对 `PATH` 避免 `where.exe` 先搜 CWD，缓存按 `(PATH, name)` 隔离）、`findGitBash()`。
  - `resolveSafeSubprocessLaunch(command, args, platform?)`（无 shell 直接解包 npm/pnpm `.cmd`/`.bat` Node 或 `.exe` 垫片，兼容 `%~dp0[\\/]*` 与 `NODE_PATH` 展开，无法解包时严格拒绝对含危险元字符的参数回退 `cmd.exe /d /v:off /s /c`）。
  - `chunkArgvPaths(paths, maxChars = 16_000)`：按 Windows 32 KiB 命令行上限安全分片路径列表。
