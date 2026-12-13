# @sokami/host-terminals

`git/collectWorktreeUsage` 按工作目录报告尚未退出的交互终端，查看占用不会关闭或锁定终端。

工作树清理前，仍在其目录内运行的终端会报告占用。清理持锁期间暂停在该目录创建终端。

内置交互式多标签 PTY 终端服务，基于 `node-pty@1.1.0`（Windows ConPTY DLL）与 `@xterm/headless` + `@xterm/addon-serialize` 快照重连。

- 依赖服务：`projects`、`settings`、`rpc`（可选接入 `sessions`，当 `terminal/create` 携带 `sessionId` 时优先使用会话 Git Worktree 或自动创建 `<dataDir>/workspaces/<sessionId>` 作为初始 `cwd`）。
- Windows 加固策略：
  - 启用 `useConpty: true`、`useConptyDll: true`，等待 `_socket.once("ready_datapipe")` 后再发送输入或调整尺寸，自动清除 `ELECTRON_RUN_AS_NODE`。
  - 使用 `taskkill /PID /T` 请求退出，必要时再用 `/F`。收到退出事件或确认 PID 已消失才报告退出。超时仍无法确认时，保留终端及工作树占用并返回 `terminal.stop_unconfirmed`，可重试。

## 本地窗口协议

仅本地窗口可调用终端 RPC。可见标签通过 `terminal/attach` 订阅该终端并取得屏幕、至多 2,000 行回滚记录及输出序号 `seq`。快照在解析器处理完对应数据时生成。输出按 16 ms 合并，设置高低水位控制背压。只有订阅窗口收到 `terminal/data`，每帧带终端内递增的 `seq`。隐藏时调用 `terminal/detach`，断开连接自动取消订阅，重新显示时重新附着。

`terminal/kill` 停止进程并保留可读快照。`terminal/close` 还会释放终端，完成后向各本地窗口广播一次 `terminal/removed`。项目或会话移除也走同一关闭流程。

`terminal/updated`、列表和附着快照共享进程状态。只有 `running` 接受输入。发起停止时转为 `stopping`，超时未确认时转为 `unconfirmed` 并允许重试。两种状态都继续占用工作树。确认进程退出后才转为 `exited` 并发出 `terminal/exit`，退出码未知时为 `null`。
