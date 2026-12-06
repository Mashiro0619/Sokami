# `@sokami/host-remote`

可选的 Host 远程 WebSocket/WSS JSON-RPC 服务与轻量 Web 端静态资源托管插件。**默认关闭**（`remote.enabled = false`），仅在用户显式开启后监听。

## 职责与边界

- 依赖服务：`platform`、`storage`、`settings`、`rpc`。
- 提供服务：`ctx.remote`（`RemoteService`）。
- 仅运行在 Host 进程内，不接触 Electron、DOM 或 React；复用 `ctx.rpc.attachClient()` 将已认证 WebSocket 连接接入现有 JSON-RPC 2.0 Hub（与桌面窗口共享同一协议：`initialize`、流式对话、审批、`ask_user`、计划、Swarm）。
- 静态 Web 端目录由 `ctx.platform.paths().webRoot` 传入（桌面打包态为 `resources/web`，开发态为 `apps/web/dist`）。

## 安全机制

- **配对码**：8 位无歧义 Crockford Base32（`XXXX-XXXX`，40 bit CSPRNG），单次有效，默认 5 分钟过期，仅在内存保存 SHA-256 摘要并使用 `timingSafeEqual` 校验。
- **防暴力破解**：`/api/pair` 按来源 IP（5 分钟内 5 次失败返回 `429` + `Retry-After`）与全局（5 分钟内 20 次失败自动作废当前配对码）双层滑动窗口限流；`/ws` 认证失败按 IP 限流（1 分钟 15 次）。
- **设备令牌**：`skm_<43 base64url>`（256 bit CSPRNG），SQLite `remote_device`（`STRICT`）表**仅存 SHA-256 十六进制摘要**，永不落盘明文。
- **禁止 URL 传令牌**：`/ws` 仅接受 `Authorization: Bearer <token>` 请求头或浏览器 `Sec-WebSocket-Protocol: sokami-rpc, bearer.<token>` 子协议（服务端仅回显 `sokami-rpc`，绝不回显令牌）；携带 `?token=` / `?access_token=` 一律返回 `400`。
- **Origin 校验**：存在 `Origin` 请求头时仅允许同源或 `remote.allowedOrigins` 中显式列出的 `http(s)` 源（拒绝 `*`、`null` 及带路径/凭据的源）。
- **即时撤销**：`remote/revokeDevice` / `remote/revokeAll` 立即以关闭码 `4001` 断开该设备所有活跃 WebSocket 连接并阻止重连。
- **TLS 失败即关闭**：配置了 `remote.tlsCertPath` 或 `remote.tlsKeyPath` 任一项但文件缺失/无效时拒绝启动，绝不静默回退为明文 HTTP。
- **静态资源隔离**：对 `webRoot` 执行 `realpathSync` 边界校验，拒绝路径穿越与符号链接逃逸，并统一附加 `CSP`、`X-Content-Type-Options: nosniff`、`X-Frame-Options: DENY`、`Referrer-Policy: no-referrer`。

## 设置项

| 键 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `remote.enabled` | `boolean` | `false` | 是否启用远程服务 |
| `remote.host` | `string` | `"127.0.0.1"` | 监听地址（显式填 `0.0.0.0` 或 Tailscale IP 才对外暴露） |
| `remote.port` | `number` | `7420` | 监听端口（`1..65535`） |
| `remote.serveWeb` | `boolean` | `true` | 是否同时托管轻量 Web 端静态页面 |
| `remote.tlsCertPath` | `string` | `""` | PEM 证书路径（与私钥同时配置开启 HTTPS/WSS） |
| `remote.tlsKeyPath` | `string` | `""` | PEM 私钥路径 |
| `remote.allowedOrigins` | `string[]` | `[]` | 额外允许的跨源浏览器 `Origin` 列表（空表示仅同源） |

## RPC 与通知

- 方法：`remote/status`（远程连接自动剥离 `activePairingCode` 提示）、`remote/updateConfig`（仅本机，原子批量更新网络/TLS/Origin 并等待监听收敛）、`remote/createPairingCode`（仅本机）、`remote/cancelPairingCode`（仅本机）、`remote/listDevices`（仅本机）、`remote/revokeDevice`（仅本机）、`remote/revokeAll`（仅本机）。
- 权限边界：经 `ctx.rpc.attachClient()` 接入的远程连接统一标记 `origin: "remote"`，禁止调用 `modelProvider/revealApiKey`、修改 `remote.*` 设置或执行配对/撤销管理操作。
- 通知：`remote/updated`（向本机与远程分别广播最新 `RemoteStatus`，远程侧不含 `activePairingCode`）。
- HTTP 端点：`GET /api/health`、`GET /api/auth-check`（校验 `Authorization: Bearer` 区分 `401` 撤销与 `503`/`429` 临时错误）、`POST /api/pair`、`GET /ws`（Upgrade），以及可选静态 Web UI。
