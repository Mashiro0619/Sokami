# `@sokami/host-mcp`

Sokami 的现代 MCP（Model Context Protocol）客户端 Host 插件，基于 `@modelcontextprotocol/client@2.4.0`，支持 Stdio 与 Streamable HTTP 双传输层、OAuth 2.1 + PKCE、按需延迟工具加载、Resources、Prompts 与 `.mcp.json` 按摘要信任门禁。

## 职责与边界

- **多源配置与信任门禁**：
  - 全局配置：`<dataDir>/mcp.json`（兼容标准 `{ "mcpServers": { ... } }` 格式，附加 Sokami 元字段）。
  - 项目配置：自动发现 `<project>/.mcp.json`，对其规范化配置计算 SHA-256 摘要并存入 SQLite 表 `mcp_project_trust`；未经用户显式信任或配置文件变更后，绝不自动启动。
- **双传输层与进程树安全**：
  - Stdio 经 `@sokami/process-tree` 清洗凭据环境变量（支持 `${secret:<credId>}` 凭据注入）并在启动后立即绑定 Win32 Job Object，断开或关闭 Host 时零残留进程。
  - Streamable HTTP 支持自定义 Headers、`${secret:...}` 注入与 OAuth 2.1 + PKCE 本地 `127.0.0.1` 回调登录（令牌经 `@sokami/host-credentials` 加密存储）。
- **按需 / 延迟工具加载**：
  - 按 `mcp.deferThreshold`（默认 `20`）与每服务器 `toolLoading`（`"auto" | "eager" | "deferred"`）自动切换延迟模式：仅向模型注入紧凑 `mcp-catalog` 目录 + `mcp_load_tools` 按需激活工具，防止数十个 MCP 工具撑爆上下文。
- **完整能力接入**：Tools（透传 `ToolAnnotations` 至权限守卫）、Resources（`mcp_list_resources` / `mcp_read_resource` + 注册 `@mcp:` 外部引用提供者）、Prompts（`mcp/listPrompts` / `mcp/getPrompt`）、以及 `notifications/*/list_changed` 5 秒冷却防抖热重载。
