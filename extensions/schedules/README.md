# `@sokami/ext-schedules`

Sokami 官方捆绑零构建外部插件：零依赖、夏令时（DST）安全的 SQLite Cron 定时调度器。

## 核心设计与安全护栏

- **零依赖 DST 安全 5 段 Cron 引擎**：支持标准 `分 时 日 月 周`（含 `*`、`*/n`、`a-b`、`a-b/n`、列表及 `@hourly`/`@daily`/`@weekly`/`@monthly` 宏）与任意 IANA 时区（通过 `Intl.DateTimeFormat` 计算真实本地壁钟时间，快速拒绝 2 月 31 日等非法日期，支持跨世纪 8 年闰年窗口，自动跳过春季缺失小时并避免秋季回拨重复触发）。
- **真实 Agent 会话调度与显式权限模式（绝不 `autoApprove: true`）**：定时触发时通过 `ctx.sessions.create` + `ctx.permissions.initSessionMode` + `ctx.sessions.startTurn` 执行真实 Agent 轮次并采集最终助手输出；每个任务必须显式指定 Sokami 权限模式（默认 `plan`，可选 `ask` / `workspace_auto` / `auto_review`），严禁绕过权限护栏静默提权。
- **Webhook SSRF 防护**：投递结果至 Webhook 前强制校验 `https:`、阻断回环/RFC1918/链路本地/云元数据/IPv6 映射地址并做 DNS 解析校验、`redirect: "manual"` 与超时保护。
- **SQLite 持久化、重启恢复与退避重试**：表前缀 `ext_schedules__*`（迁移命名空间 `ext.schedules`）记录任务定义、下次执行时间、防重入锁与运行历史，启动时自动将遗留 `running` 记录收敛为中断失败。
