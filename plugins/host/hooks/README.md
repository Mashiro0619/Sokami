# `@sokami/host-hooks`

Sokami 的生命周期 Hooks 引擎，在 8 个核心生命周期触发点执行用户配置或经信任授权的项目脚本钩子。

## 8 个生命周期事件

1. `SessionStart`：会话创建后触发。
2. `UserPromptSubmit`：用户消息进入模型前触发，支持阻断或注入 `additionalContext`。
3. `PreToolUse`：工具权限检查之前触发，支持 `deny`、`ask`（强制人工确认）、`updatedInput`（改写后强制重新走路径与权限校验）与 `additionalContext`，遵守单调安全不变量。
4. `PostToolUse`：工具成功返回后触发，可将自动化格式化/检查结果经 `additionalContext` 反馈给模型。
5. `PostToolUseFailure`：工具失败后触发。
6. `PermissionRequest`：审批弹出时触发外部通知/审计脚本。
7. `Stop`：回合即将结束前触发，可阻断并要求继续修正（内置 `stopHookActive` 单轮防死循环保护）。
8. `PreCompact`：上下文压缩前触发。

## 配置分层与安全边界

- 全局配置：`<dataDir>/hooks.json`
- 项目配置：`<project>/.sokami/hooks.json` 及默认兼容读取 `<project>/.claude/settings.json` 的 `hooks` 段（设置 `hooks.compatClaudeSettings` 可关闭）。
- **强制按摘要信任门禁（Trust-by-SHA256-Digest）**：项目级 Hooks 在用户显式确认当前配置 SHA-256 摘要之前绝不执行；配置变更后自动失效并要求重新确认。
- **输入输出契约**：stdin JSON 同时携带 Sokami `camelCase` 与 Claude Code 标准 `snake_case` 字段（`hook_event_name`、`session_id`、`project_dir`、`tool_name`、`tool_input`、`tool_response`、`stop_hook_active`、`permission_mode`）；`exit 0` 时的纯文本 `stdout` 按 `additionalContext` 注入（上限 8192 字符），但非对象 JSON 字面量、前置杂讯混合尾行 `{...}` JSON、或 `failClosed: true` 的门禁事件（`PreToolUse`/`Stop`）输出非 JSON/截断 stdout 均视为 `parseError` 并触发 fail-closed 拒绝；`SessionStart`、`PermissionRequest` 与 `Stop` 的 `additionalContext` 均写入对应会话的 `context.message`；`hooks/testRun` 按事件类型自动生成对应样例负载。
- 所有 Hook 子进程均使用 `windowsHide: true`、清洗后的环境变量与 `@sokami/process-tree` Win32 Job Object 托管。
