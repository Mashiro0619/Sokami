# `@sokami/host-sandbox`

OS 内核级沙箱与可实例化出口网络代理插件（零 UAC，服务 `@sokami/host-tool-shell`、`@sokami/host-mcp`、`@sokami/host-hooks` 与并发 Worktree 隔离）。

## 两层防线

- **Tier 1 — 零 UAC OS 写隔离**：
  - **Windows**：由独立原生 Win32 引导器 `sokami-win-sandbox.exe`（随 `extraResources` 打包至 `resources/sandbox/`，脱离 `ELECTRON_RUN_AS_NODE` 依赖并在 `electronFuses.runAsNode: false` 下原生可用）直接落地 DSH 架构的 `CreateRestrictedToken`（`WRITE_RESTRICTED`）+ Low Mandatory Integrity Level（`S-1-16-4096`）+ 确定性工作区/临时目录能力 SID（`S-1-4-a-b` / `S-1-4-a-b-1`）NTFS ACL 授权 + 对 `.git/hooks`、`.git/config`、`.mcp.json`、`.sokami` 等敏感子路径及 `.git` 目录本身的 `DENY_ACCESS` 写/删拒绝项 + `CreateProcessAsUserW` + Kill-on-Close Job Object，同时为每个会话分配私有临时目录（隔离 `TEMP`/`TMP`）。
  - **macOS**：生成 Seatbelt v1（`sandbox-exec`）策略，限制写操作在工作区与会话私有临时目录内并锁定 `.git/hooks`、`.git/config`、`.mcp.json` 与凭据目录。
  - **Linux**：生成 `bwrap`（Bubblewrap）挂载隔离参数，只读根文件系统 + 写绑定工作区与私有临时目录（并只读覆盖 `.git/hooks`、`.git/config`、`.mcp.json` 及 Worktree `.git` 文件/指向目录）+ 可选 `--unshare-net`。
- **Tier 2 — 可实例化出口网络代理与凭证哨兵（借鉴 `sandbox-runtime`，Apache-2.0，多会话实例隔离）**：
  - 每会话独立回环 HTTP / CONNECT 代理，带 Basic 令牌鉴权（`srt.<session>:<token>`）。
  - 单次解析 DNS 钉住（`createPinnedLookup`）SSRF 防护，阻断私网、云元数据（IPv4/IPv6 与过渡前缀）及宿主机本机接口 IP。
  - `CredentialSentinelRegistry`：内存态等长假令牌（`fake_value_<uuid>`）按每凭证 `injectHosts` 白名单在出口代理按需替换请求头与流式请求体，杜绝跨主机凭证泄露。

## 设置项与 RPC

- 设置项：`sandbox.mode`（`"off" | "workspace-write" | "read-only"`，默认 `"workspace-write"`）、`sandbox.networkProxyEnabled`（默认 `false`）、`sandbox.allowedDomains`、`sandbox.deniedDomains`。
- RPC：`sandbox/status`。
