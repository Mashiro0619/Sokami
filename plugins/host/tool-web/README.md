# `@sokami/host-tool-web`

为 Agent 提供轻量化、可随时开关的 `web_fetch` 网页抓取工具，内置纵深 SSRF 防护与 HTML→Markdown 清洗。

## 职责与边界

- **动态按设置注册**：通过 `ctx.tools.registerDynamicProvider` 按设置 `tools.webFetch.enabled`（默认 `true`）决定是否向模型暴露 `web_fetch`。
- **纵深 SSRF 防护**：仅允许 `http:` / `https:`，拒绝 URL 内嵌凭据；强制 `redirect: "manual"`（最多 10 跳），**每一跳均解析 DNS** 并拒绝环回、RFC1918 私网、链路本地、云元数据（`169.254.169.254`）、CGNAT（`100.64.0.0/10`）、IPv6 ULA/链路本地及 IPv4-mapped IPv6 地址（仅 `tools.webFetch.allowLocalhost` 显式开启时放行本地回环）。
- **流式大小与超时上限**：默认超时 30s（上限 120s），响应体流式读取上限 5 MiB，拒绝二进制大文件，输出经 `host-tools` 预算截断与资源卸载。

## 设置项

- `tools.webFetch.enabled: boolean`（默认 `true`）
- `tools.webFetch.allowLocalhost: boolean`（默认 `false`）
