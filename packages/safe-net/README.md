# @sokami/safe-net

共享的零第三方依赖出站代理与 SSRF 防护网络层（纯 Node 标准库），统一供 Host 插件、零构建扩展与桌面主进程消费：

- **出站代理统一解析**：支持 `system`（环境变量 + Windows WinINET 注册表代理）、`custom`（`http:`/`https:`/`socks5:`/`socks5h:`）与 `direct`，完整遵守 `NO_PROXY` / `ProxyOverride`；
- **目标 SSRF 校验与受信任代理连接解耦**：目标 URL 先经严格协议、凭据、元数据主机名及 IP 网段分类校验；经代理出口时连接用户配置的受信任代理（如 `127.0.0.1:7890`）不被私网目标规则误杀，直连出口强制执行 DNS 解析（fail-closed）并钉死已校验 IP 建立 TCP 连接（消除 DNS Rebinding TOCTOU），且直连 IP 字面量不发 TLS SNI（RFC 6066 §3）；
- **子进程代理与 Electron `session.setProxy` 适配**：提供 `resolveProxyEnvVars()`（含 Windows WinINET 与 `NO_PROXY`）和 `buildElectronProxyConfig()`。
