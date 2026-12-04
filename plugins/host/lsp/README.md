# @sokami/host-lsp

可选的 Tier 2 LSP 客户端 Host 插件：通过标准 stdio `Content-Length` JSON-RPC 按需连接本机已安装或用户配置的语言服务器，为 `@sokami/host-diagnostics` 补充精准的语义诊断。

## 设计原则

- **默认关闭（`lsp.enabled = false`）**，永不自动下载或安装任何语言服务器二进制。
- 仅探测项目 `node_modules/.bin`、Python 虚拟环境（`.venv/Scripts`、`venv/Scripts`）、系统绝对 `PATH` 路径段中已存在的可执行文件（Windows 按目录顺序与 `.exe > .com > .cmd > .bat` 优先级直接扫描），或用户通过 `lsp.servers` 显式配置的命令；启动 Windows `.cmd`/`.bat` 垫片时优先解包直启（支持标准 npm `& "%_prog%"` 尾部与 pnpm `NODE_PATH` 透传），回退 `cmd.exe /d /v:off /s /c` 并注入 `NoDefaultCurrentDirectoryInExePath=1` 与净化 `PATH`。
- 严格的字节级 `Content-Length` 帧编解码（兼容多字节 UTF-8 字符跨 chunk 拆分）。
- 支持 Pull Diagnostics（`textDocument/diagnostic`）与 Push Diagnostics（`textDocument/publishDiagnostics`，默认等待 12 秒；超时不返回修改前旧诊断）；子进程异常退出时清空 `openDocs` 与缓存诊断，重启后重新发送 `didOpen`。
- 15 分钟空闲自动回收；关闭 `lsp.enabled`、修改 `lsp.servers` 或触发 `projects/removed` / `projects/relocated` 时立即停止旧进程并递增根目录代际围栏阻止在途 `diagnoseFile` 竞态拉起服务，插件卸载时优雅发送 `shutdown`/`exit` 并终止子进程。

## RPC 方法与设置

- `lsp/status`：查询指定项目可用的与运行中的语言服务器状态。
- `lsp/restart`：关闭指定项目的所有运行中语言服务器实例。
- 设置：`lsp.enabled`（布尔，默认 `false`）、`lsp.servers`（自定义服务器映射，默认 `{}`）。
