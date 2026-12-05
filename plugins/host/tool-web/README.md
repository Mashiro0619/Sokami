# `@sokami/host-tool-web`

为 Agent 提供轻量化、可随时开关的 `web_fetch` 网页抓取工具，内置纵深 SSRF 防护与 HTML→Markdown 清洗。

## 职责与边界

- **动态按设置注册**：通过 `ctx.tools.registerDynamicProvider` 按设置 `tool-web.enabled`（默认 `true`）决定是否向模型暴露 `web_fetch`。
- **共享出站代理与纵深 SSRF 防护**：优先复用 `ctx.models.fetchViaGlobalProxy` 走全局/系统出站代理（`models.proxy*`），走代理前默认执行本地 DNS SSRF 预检，直连时走固定 IP TCP 连接防 DNS Rebinding；仅允许 `http:` / `https:`，拒绝 URL 内嵌凭据；强制 `redirect: "manual"`（最多 10 跳），静态阻断 `metadata.google.internal` / `metadata.goog` / `*.internal`，严格拦截环回（含 `localhost.localdomain` / `ip6-localhost`）、RFC1918 私网、链路本地、云元数据（`169.254.169.254`）、CGNAT（`100.64.0.0/10`）、IPv6 ULA/链路本地及 IPv4-mapped IPv6 地址（仅 `tool-web.allowLocalhost` 显式开启时放行本地回环）；TUN Fake-IP 网段（`198.18.0.0/15`）默认拦截，仅在显式开启 `tool-web.allowTunFakeIp` 时对域名 DNS 解析结果放行（IP 字面量始终拦截）。
- **编码识别与流式上限**：自动按 HTTP `Content-Type` `charset=` 与 HTML `<meta charset>` 解码（支持 GBK/GB18030/Shift_JIS 等）；默认超时 30s（上限 120s），响应体流式读取上限 5 MiB，拒绝二进制大文件，输出经 `host-tools` 预算截断与资源卸载。

## 设置项

- `tool-web.enabled: boolean`（默认 `true`）
- `tool-web.allowLocalhost: boolean`（默认 `false`）
- `tool-web.allowTunFakeIp: boolean`（默认 `false`）
