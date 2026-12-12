# `@sokami/host-sandbox`

该插件为 Agent Shell、本机 stdio MCP 与命令 Hook 准备子进程。工作区写隔离、工具权限决策与网络策略分别生效。适用入口见[安全基线](../../../docs/subsystems/security.md#执行入口与隔离)。

## 写隔离与网络

- **Tier 1 — 零 UAC OS 写隔离**：
  - **Windows**：由独立原生 Win32 引导器 `sokami-win-sandbox.exe`（随 `extraResources` 打包至 `resources/sandbox/`，脱离 `ELECTRON_RUN_AS_NODE` 依赖并在 `electronFuses.runAsNode: false` 下原生可用）直接落地 DSH 架构的 `CreateRestrictedToken`（`WRITE_RESTRICTED`）+ Low Mandatory Integrity Level（`S-1-16-4096`）+ 确定性工作区/临时目录能力 SID（`S-1-4-a-b` / `S-1-4-a-b-1`）NTFS ACL 授权 + 对 `.git/hooks`、`.git/config`、`.mcp.json`、`.sokami` 等敏感子路径及 `.git` 目录本身的 `DENY_ACCESS` 写/删拒绝项 + `CreateProcessAsUserW` + Kill-on-Close Job Object，同时为每个会话分配私有临时目录（隔离 `TEMP`/`TMP`）。
  - **macOS**：生成 Seatbelt v1（`sandbox-exec`）策略，限制写操作在工作区与会话私有临时目录内并锁定 `.git/hooks`、`.git/config`、`.mcp.json` 与凭据目录。
  - **Linux**：生成 `bwrap`（Bubblewrap）挂载隔离参数，只读根文件系统 + 写绑定工作区与私有临时目录（并只读覆盖 `.git/hooks`、`.git/config`、`.mcp.json` 及 Worktree `.git` 文件/指向目录）+ 可选 `--unshare-net`。
- **Tier 2 — 可实例化出口网络代理与凭证哨兵（借鉴 `sandbox-runtime`，Apache-2.0，多会话实例隔离）**：
  - 每会话独立回环 HTTP / CONNECT 代理，带 Basic 令牌鉴权（`srt.<session>:<token>`）。
  - 单次解析 DNS 钉住（`createPinnedLookup`）SSRF 防护，阻断私网、云元数据（IPv4/IPv6 与过渡前缀）及宿主机本机接口 IP。
  - `CredentialSentinelRegistry`：内存态占位令牌（`fake_value_<uuid>`）按每凭证 `injectHosts` 白名单在出口代理能读取的 HTTP 请求头与请求体中按需替换。HTTPS 的 CONNECT 隧道不解析加密正文。

## 设置项与 RPC

- 设置项：`sandbox.mode`（`"off" | "workspace-write" | "read-only"`，默认 `"workspace-write"`）、`sandbox.networkProxyEnabled`（默认 `false`）、`sandbox.allowedDomains`、`sandbox.deniedDomains`。
- RPC `sandbox/status` 报告 `mode`、`backend`、`available`、可选的 `reason` 和 `networkProxyEnabled`。探测结果在当前服务实例内缓存。

## 执行与失败

`prepareShellExecution` 按会话准备命令，`prepareProcessExecution` 为 Hook 或 MCP 准备进程。启用时私有临时目录和工作区分别处理。Windows 后端拒绝 UNC 工作区，Agent Shell 拒绝在启用隔离时使用 WSL。后端不可用或准备失败时向调用方报告错误。`off` 模式返回原命令，不通过该插件注入代理。

启用网络代理后，服务向子进程传入代理环境变量。域名和地址规则约束经过代理的请求，不能据此断言所有出站通信都经过代理。Linux 在只读模式使用独立网络命名空间，当前不支持与回环代理组合。macOS 的系统策略由 [`posix-sandbox.ts`](src/posix-sandbox.ts) 生成。具体启动参数见 [`service.ts`](src/service.ts)。

验证时分别检查配置、后端探测和实际进程行为。用隔离工作区核对同一文件的允许与拒绝操作、临时目录、取消后资源释放和代理开关。[定向测试](src/sandbox.test.ts)不能代替各平台实机验证。
