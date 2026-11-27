# @sokami/host-terminals

内置交互式多标签 PTY 终端服务，基于 `node-pty@1.1.0`（Windows ConPTY DLL）与 `@xterm/headless` + `@xterm/addon-serialize` 快照重连。

- 依赖服务：`projects`、`settings`、`rpc`。
- Windows 加固策略：
  - 启用 `useConpty: true`、`useConptyDll: true`，等待 `_socket.once("ready_datapipe")` 后再发送输入或调整尺寸，自动清除 `ELECTRON_RUN_AS_NODE`。
  - 输出按 16ms 合并批量推送 `terminal/data`，并设背压水位（`pty.pause()` / `pty.resume()`），避免高速输出阻塞 RPC。
  - 前端刷新、重连或切换底栏/侧栏停靠位时，经 `terminal/attach` 取回 `@xterm/headless` 序列化的实时屏幕快照，不丢状态。
  - 关闭或 Host 卸载时使用 `taskkill /PID /T` -> 超时 `/F` + `settleExitIfGone()` 兜底退出，不遗留孤儿进程。
