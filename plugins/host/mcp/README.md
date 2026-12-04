# `@sokami/host-mcp`

Sokami 的现代 MCP（Model Context Protocol）客户端 Host 插件，基于 `@modelcontextprotocol/client@2.4.0`，支持 Stdio 与 Streamable HTTP 双传输层、OAuth 2.1 + PKCE、按需延迟工具加载、Resources、Prompts 与 `.mcp.json` 按摘要信任门禁。

## 职责与边界

- **多源配置与信任门禁**：
  - 全局配置：`<dataDir>/mcp.json`（兼容标准 `{ "mcpServers": { ... } }` 格式，附加 Sokami 元字段）。
  - 项目配置：自动发现 `<project>/.mcp.json`（兼容 `"oauth": null` 且对 trim 后重名键优先保留精确键名），对其规范化配置（含 `enabled`、排序后的 `disabledTools` 与规范化 `oauth` 字段）计算 SHA-256 摘要并存入 SQLite 表 `mcp_project_trust`；未经用户显式信任或配置文件变更后，绝不自动启动。
- **双传输层与进程树安全**：
  - Stdio 经 `@sokami/process-tree` 清洗凭据环境变量（支持 `${secret:<credId>}` 凭据注入，经 `mcp/storeSecret` RPC 加密入库并绑定单服务器 ACL 授权），连接失败时附带收集到的 `stderr` 尾部日志，启动后立即绑定 Win32 Job Object，断开、项目重定位（`projects/relocated`）或关闭 Host 时零残留进程。
  - Streamable HTTP 支持自定义 Headers、`${secret:...}` 注入与 OAuth 2.1 + PKCE 本地 `127.0.0.1` 回调登录（`oauth.enabled === false` 时完全禁用 OAuth）；自定义静态请求头经 `createOriginScopedFetch` 仅发往精确归一化的 MCP 端点路径并禁止 `.well-known` 路径段与跨源重定向泄漏。令牌经 `@sokami/host-credentials` 加密存储，存储键按 `(endpoint, clientId, scopes)` 绑定，实现 SEP-2352 `discoveryState` 与 `issuer`（容忍末尾单 `/`）往返校验；被动连接通过 `createPassiveAuthProvider` 在已有 `refresh_token` 时自动刷新并阻止非预期 DCR，未授权或回调拒绝/超时统一上报 `auth_required` 与错误说明；每次 `startOAuth` 使用独立 Provider 实例并清理过期 `discoveryState`（带代际/失效围栏、`credential_id` 条件清理、`AbortController` 与 30 秒令牌交换超时）；仅在配置源可用且解析成功时在服务锁内复核并清理已移除/改址服务的孤儿凭据。
- **按需 / 延迟工具加载**：
  - 按 `mcp.deferThreshold`（默认 `20`）与每服务器 `toolLoading`（`"auto" | "eager" | "deferred"`）自动切换延迟模式：仅向模型注入紧凑 `mcp-catalog` 目录（`refreshWhenChanged: true`，随连接/热重载按变更刷新）+ `mcp_load_tools` 按需激活工具（单次最多激活 15 个并在超出时提示剩余数量；激活集持久化至 SQLite `mcp_session_activated_tools` 并在 Fork 缓存未命中时从会话事件重建）。为保护 Prompt Cache 前缀，首条用户消息前置钩子内短暂等待在途连接（上限 1800ms，无连接锁时 0ms 快路径），按会话锁定 `toolLoading: "auto"` 模式，并在存在已启用且受信任服务时稳定声明 `mcp_load_tools` 与资源工具。
- **完整能力接入**：Tools（透传 `ToolAnnotations` 至权限守卫）、Resources（`mcp_list_resources` / `mcp_read_resource` + `mcp/listResources` / `mcp/readResource` 设置页浏览预览 + 注册 `@mcp:` 外部引用提供者并在 `addBeforeUserMessageHook` 自动解析 `@mcp:<server>:<uri>` 注入 `context.message(source: "mcp-resource")`）、Prompts（`mcp/listPrompts` / `mcp/getPrompt`）、以及 `notifications/*/list_changed` 5 秒冷却防抖热重载。
