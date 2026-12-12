# `@sokami/ext-channels`

Sokami 官方捆绑零构建外部插件：纯 Node、零重型第三方 SDK 的多平台 IM 频道网关。

## 能力与安全边界

- **6 大平台纯 Node 真实协议驱动与入站路由**：飞书（Feishu/Lark，2h OAuth2 令牌换取）、微信 iLink（`ilinkai.weixin.qq.com/ilink/bot/sendmessage`）、钉钉（DingTalk OAuth2 + HMAC 验签）、Telegram Bot（含长轮询 `TelegramPoller`：响应截断或解析失败时减半 `batchLimit`，单条 >1 MiB 更新解析 `update_id` 推进位点防止卡死）、Discord Bot（含 `/users/@me/channels` DM 建立）、QQ 机器人（2h OAuth2 令牌换取），全驱动带 IPv4/IPv6+DNS SSRF 防护、重定向阻断、HTTP 200 业务错误校验与令牌脱敏；经 `ext/channels/handleInbound` 与 `TelegramPoller` 实时驱动 `ctx.sessions` 会话轮次并将回复回传至原频道。所有密钥加密存于 `ctx.credentials`，SQLite 仅保存脱敏配置与会话映射（表前缀 `ext_channels__*`，迁移命名空间 `ext.channels`，v3 记录 `last_sender_id`）。
- **严格访问控制（`StrictAccessPolicy`）**：私聊默认 `allowlist`（失败关闭，绝不默认向公网开放），支持 6 位一次性配对码（`pairing`）；群聊默认 `disabled` 或 `mention_only`。
- **防抖合批（`MediaCoalescer`）**：将同一会话短时间内连续到达的文字与媒体附件按 1500ms 窗口合并为单轮 Agent 提示。
- **移动端双向审批中继（`ImApprovalRelay`）**：直接订阅 `permissions/approvalRequested` 与 `permissions/pendingChanged` 事件，签发 40-bit CSPRNG Crockford Base32 一次性审批码并精确绑定至发起会话的 `(channelId, peerId)`，支持在 IM 端通过 `/approve <code>` / `/deny <code>`（含群聊 `/approve@bot <code>` 与 `@bot /approve <code>`）响应 `ctx.permissions.respondApproval`；回传前强制校验显式 `allowFrom` 白名单（含核对 DM 绑定 `last_sender_id` 防止移出白名单后继续收到命令摘要）与群聊 `groupPolicy === "allowlist"` + `groupAllowFrom` 门禁（禁止在 `open`/`mention_only` 下转发或审批），未授权发送者静默丢弃。
- **工作区限制的 `MEDIA:` 附件回传**：解析模型输出中的 `MEDIA:<path>` 指令，强制校验原始路径与 `realpath` 严格位于当前工作区内，阻断目录逃逸、符号链接、`.git/config`、`.ssh/config`、`.aws/credentials`、`.env` 与超大文件。
