# @sokami/ext-acp（官方捆绑外部插件）

首个随 Sokami 捆绑分发的零构建外部 Cordis 插件（位于 `extensions/acp/`，打包时经 `apps/desktop/package.json` `extraResources` 复制到 `resources/extensions/acp/`），通过真实的 `@sokami/host-plugin-manager` 编译与双端 HMR 机制加载。实现双代 **ACP（Agent Client Protocol）v1 + v2** stdio NDJSON 客户端，用于接入本机 **Codex**、**Claude Agent** 或任意自定义外部编码 Agent，并在同一会话内与 Sokami 原生 Agent 无缝换手。

## 架构与核心能力

- **零构建双端入口**：`src/host.ts`（Host 端）与 `src/desktop.tsx` + `src/desktop.css`（桌面端），基于官方 `@sokami/plugin-sdk` 类型契约与 `@agentclientprotocol/sdk` 运行时单例，不在 `package.json` 声明 `dependencies`。
- **双代 ACP v1 + v2 协议**（`src/acp-client.ts`）：
  - 基于官方 `@agentclientprotocol/sdk`（`ndJsonStream`、`RequestError`、`MessageTooLargeError`、标准协议方法常量）实现 NDJSON 帧解析、单行上限（16 MiB）与 JSON-RPC 批处理拒收，并在进程退出时吸收 EPIPE 以透出真实退出码与 `stderr`。
  - 有符号 32 位安全请求 ID（自 `2 ** 30` 起步），支持双向 `$/cancel_request` 取消传播。
  - 兼容式 `initialize` 同时发送 v2（`info`/`capabilities`）与 v1（`clientInfo`/`clientCapabilities`）；针对 Antigravity 返回 `protocolVersion: 2` 但携带 v1 `agentInfo` 的特例，严格以 `"info" in response` 判定 v2。
  - 修复并支持 v1 `session/set_config_option`（`configId`）、v2 `subject.toolCall` 权限回填、`UsageUpdate.{used,size,cost}`、v2 `Notice.{severity,title,message}`、v2 过期 `state_update: idle` 竞态防误结、v2 无重放 `session/resume` 与 v1 `session/resume` → `session/load` 优先降级、v1 `null` 不变 vs v2 `null` 清空语义、v1 `oldText/newText` 与 v2 `git_patch` Diff、`acpx` 风格重连硬失败区分（认证/限流/参数错误不误删线程）以及 `codex-acp` 显式拒绝选项回填。
  - 内置 `ACP_AGENT_CATALOG` 22 个主流 ACP 代理预设（通过 `ext/acp/catalog` 暴露）。
  - Windows 安全拉起：`detached: false`、Win32 Job Object 进程树托管（`@sokami/process-tree`）与环境变量清洗（剥离 `ELECTRON_RUN_AS_NODE`、`SOKAMI_*` 及未显式配置的 API Key 变量）。
- **便携式上下文交接**（`src/handoff.ts`）：
  - 默认 `16_000` token 预算（悲观 1 UTF-8 字节/token，可配 `1_000`–`128_000`），仅挑选完整 `user`/`assistant` 文本消息（不做 LLM 摘要，不含思考、原生工具态与附件），绝不截断当前用户消息。
  - 优先级：末条用户 → 末条助手 → 首条用户 → 其余按新到旧，最终按原始时间顺序输出并带归属头。
  - 前导 `/command` 自动延迟内联交接并记录去重轮次 ID；`ext_acp__thread` 维护三态 `pending` / `inline` / `delivered` 与 `last_synced_turn_id`（同会话换回既有 ACP 线程时自动增量补充期间轮次，压缩/回滚截断后重建干净线程；若上一轮中途崩溃停留在 `inline`，下轮自动重建原生线程并重做交接）。
- **进程池与数据归属**：按 `(sessionId, agentId)` 隔离 ACP 子进程（温池复用已加载线程跳过重复 `resume`）并设 5 分钟空闲自动关闭；托管适配器安装于 `<dataDir>/ext/acp/adapters/`；卸载且勾选清空数据时自动删除 `ext_acp__agent`、`ext_acp__thread` 表与 `ext.acp.*` 设置键。
- **命名与认证原则**：官方预设展示为 **Codex** 与 **Claude Agent**（不使用「Claude Code」），不做应用内订阅登录，直接复用本机 CLI 登录态或用户显式填写的环境变量。

## RPC 方法与通知

- 方法：`ext/acp/list`、`ext/acp/create`、`ext/acp/update`（乐观 `revision` 校验）、`ext/acp/delete`、`ext/acp/detect`（纯只读 `PATH` 与托管适配器探测）、`ext/acp/check`、`ext/acp/options`、`ext/acp/installAdapter`、`ext/acp/cancelInstall`、`ext/acp/getSessionState`、`ext/acp/setSessionPermissionTier`、`ext/acp/clearFailure`。
- 通知：`ext/acp/agentsChanged`、`ext/acp/sessionTierChanged`、`ext/acp/failure`、`ext/acp/failureCleared`、`ext/acp/installProgress`。

## 适配器安装与验证

`ext/acp/check` 缺少命令和 Agent ID 时返回 `reason: "missingTarget"`，卸载中返回 `reason: "unloading"`。桌面根据原因显示本地化提示。适配器的握手错误保留原始诊断。运行中的 Agent 拒绝删除并返回 `acp.agent_busy`。

`ext/acp/installAdapter` 为 Codex 或 Claude Agent 创建安装任务，返回 `installId`。每种预设同时只安装一次。取消和超时请求会终止包管理器进程树，收到进程退出后更新状态。插件卸载时等待活动安装结束。

`ext/acp/installProgress` 按安装 ID 与预设发送进度。运行阶段区分启动、包管理器原始输出和入口检查。失败原因区分缺少包管理器、启动错误、超时、异常退出和入口无效。界面按当前语言显示状态及错误，并保留最近 60 条进度记录。

只有安装进程正常退出，包名与清单 `bin` 匹配，目标文件可读且命令入口有效时才报告 `completed` 并返回 `adapterPath`。Windows 的 npm 与 pnpm 命令脚本还须解析到清单指定的目标。只读检测使用同一套入口检查。未检测到命令时仍可手动配置，一键添加在检测到可用入口后开放。此阶段不启动适配器，用户点击检查或首次使用时才进行协议握手。

## 桌面端插槽

- `settings.page`（`key: "ext.acp"`，`icon: "Bot"`，自动归入设置「扩展」分组）：只读探测与适配器安装、已配置 Agent 列表（握手测试、编辑、删除、启停）、默认权限档位与交接预算。
- `composer.controls`（`id: "acp-executor"`，`order: 5`）：执行者切换器（`Sokami 原生` / ACP Agent，支持新会话草稿 `beforeFirstTurn` 原子应用）与 3 档权限选择器（`逐次确认` / `工作区自动` / `全部自动`）。
- `composer.notice`（`id: "acp-failure-notice"`，`order: 20`）：轮次失败后的恢复提示条（一键「换回 Sokami 继续」/「打开 ACP 设置」）。
- `conversation.item`（`key: "executorMessage"`、`key: "executorActivity"`）：流式消息、可折叠思考、交接摘要条、用量、活动卡片、输出尾窗与 Diff 预览。

## 检查

```powershell
node --test extensions/acp/src/acp.test.ts
```
