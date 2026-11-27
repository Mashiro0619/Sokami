# @sokami/host-workspace

工作区文件树列举、带乐观锁的安全文本读写、ripgrep 文件名快速搜索与浅层目录监听。

- 依赖服务：`projects`、`tools`、`rpc`。
- 安全边界：所有路径操作经 `ctx.tools.validatePath` 与 `ctx.tools.isWithinRoot` 校验，严格限制在已注册项目的真实目录内；禁止符号链接/联接点越狱、NTFS ADS、Windows 保留设备名和 UNC 路径。
- 读写编码：复用 `@sokami/text-io` 保持原文件 UTF-8 BOM 与 CRLF/LF 行尾，并经 `baseHash` 检测外部修改冲突。
- 监听策略：仅对前端已展开目录建立 `chokidar` 浅层监听（`depth: 0`），绝不递归全量监听 `node_modules` 等大目录；按 120ms 防抖批量推送 `workspace/changed` 通知。
