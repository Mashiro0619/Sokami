# @sokami/host-diagnostics

双层代码诊断 Host 插件：Tier 1 零配置调用项目或环境已有静态检查工具（Biome、Oxlint、ESLint、Ruff、TypeScript `tsc`、Cargo、Go vet 及自定义命令），可选合并 Tier 2 `@sokami/host-lsp` 语义诊断。

## 工作机制

- **编辑后自动诊断（`ctx.tools.addPostExecuteHook`）**：当 `edit` / `write` 工具成功执行且 `diagnostics.enabled` 与 `diagnostics.autoAfterEdit` 开启时，对被修改文件运行快速单文件检查器及可选 LSP，将错误摘要附加到 `tool.result` 文本（供模型立即自修复并持久化到会话事件）与 `details.diagnostics`（供桌面端工具卡片内联展示前 3 条错误），并广播 `diagnostics/updated`。
- **按需项目级检查（`diagnostics/run`）**：运行项目可用的全量检查器并刷新项目问题快照。

## RPC 方法、通知与设置

- 方法：`diagnostics/list`、`diagnostics/run`、`diagnostics/runners`
- 通知：`diagnostics/updated`
- 设置：`diagnostics.enabled`（默认 `true`）、`diagnostics.autoAfterEdit`（默认 `true`）、`diagnostics.customCommand`（默认 `""`）
