# `@sokami/desktop-mcp`

Sokami 的 MCP 服务器管理与内置 `web_fetch` 工具开关桌面插件。

## 职责与边界

- 注册「设置 → MCP 服务器」页面（`settings.page`，`key: "mcp"`）：
  - 添加/删除全局 Stdio 与 Streamable HTTP MCP 服务器；
  - 展示项目 `.mcp.json` 待信任审批横幅（含命令/URL 与 SHA-256 摘要校验）；
  - 切换服务器启用状态、连接重连、OAuth 2.1 登录与注销；
  - 配置全局延迟加载阈值 `mcp.deferThreshold` 及单服务器 `auto / eager / deferred` 策略；
  - 展开逐个开关单个 MCP 工具；
  - 切换内置 `web_fetch` 启用状态、`allowLocalhost` 本地回环与 `allowTunFakeIp`（`198.18.0.0/15`）选项。
- 向 `ctx.composer.registerSlashProvider` 注册已连接 MCP 服务器的 Prompts（`/mcp:<server>:<prompt>`）。
