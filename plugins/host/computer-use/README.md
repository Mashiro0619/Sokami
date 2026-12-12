# `@sokami/host-computer-use`

第一方桌面级 Computer Use Host 插件，基于官方开源 [`vercel-labs/agent-desktop`](https://github.com/vercel-labs/agent-desktop)（Apache-2.0）的原生无障碍树 CLI 驱动（Windows UI Automation / macOS AX API / Linux AT-SPI）。

## 核心架构与安全护栏

- **按需引擎管理（不打包进安装包）**：自动按 `computer-use.binaryPath` 设置 → `<dataDir>/computer-use/bin/<version>/agent-desktop(.exe)` 托管目录 → `PATH` 顺序解析原生二进制，并提供 `computerUse/installBinary` 与 `computerUse/doctor` RPC 供桌面端设置页一键检查与安装（带 SHA-256 校验）。
- **纯内存会话级授权（默认 OFF，零 Prompt Cache 污染）**：仅当用户在当前会话显式开启桌面操控授权时，才动态向模型暴露 5 个工具（`desktop_apps`、`desktop_snapshot`、`desktop_act`、`desktop_batch`、`desktop_screenshot`）；未开启时返回空工具集，完全不污染正常编程会话的 KV Cache；授权永不落盘，重启归零，支持子 Agent 继承并在会话删除时自动清除。
- **硬防自点击（Anti-Self-Click）与敏感窗口黑名单**：经 `ctx.platform.getSelfWindowIdentity()` 获取 Sokami 自身所有进程 PID 与顶层窗口 HWND，硬拦截对自身窗口的任何快照与交互；同时内置密码管理器（1Password / Bitwarden / KeePass / KeePassXC / LastPass / Dashlane / Enpass / NordPass / ProtonPass）与系统认证/UAC 窗口（`CredentialUIBroker` / `consent` / `LogonUI` / `SecurityAgent`）强制黑名单。
- **默认无头（Headless），物理接管需逐次显式确认**：所有操作默认经无障碍 API 执行，不移动鼠标、不抢焦点；当 `agent-desktop` 返回 `POLICY_DENIED` 需要 `--headed` 物理输入时，自动经 `ctx.permissions.askExternal` 弹出单次审批，仅用户明确批准后对该单次动作附加 `--headed` 重试；`type`/`set-value` 文本经 `--stdin` 管道传入，避免出现在进程命令行参数中。
- **截图入库与视觉回退**：`desktop_screenshot` 捕获后直接经 `ctx.resources` 落库并返回 `resourceId`，当当前模型支持视觉输入时同时返回图片块供视觉定位。
