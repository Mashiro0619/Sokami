# @sokami/host-lsp

可选的 Tier 2 LSP 客户端 Host 插件：通过标准 stdio `Content-Length` JSON-RPC 按需连接本机已安装或用户配置的语言服务器，为 `@sokami/host-diagnostics` 补充精准的语义诊断。

## 设计原则

- **默认关闭（`lsp.enabled = false`）**，永不自动下载或安装任何语言服务器二进制。
- 仅探测项目 `node_modules/.bin`、系统 `PATH` 中已存在的可执行文件，或用户通过 `lsp.servers` 显式配置的命令。
- 严格的字节级 `Content-Length` 帧编解码（兼容多字节 UTF-8 字符跨 chunk 拆分）。
- 支持 Pull Diagnostics（`textDocument/diagnostic`）与 Push Diagnostics（`textDocument/publishDiagnostics`）。
- 15 分钟空闲自动回收，插件卸载时优雅发送 `shutdown`/`exit` 并终止子进程。

## RPC 方法与设置

- `lsp/status`：查询指定项目可用的与运行中的语言服务器状态。
- `lsp/restart`：关闭指定项目的所有运行中语言服务器实例。
- 设置：`lsp.enabled`（布尔，默认 `false`）、`lsp.servers`（自定义服务器映射，默认 `{}`）。
