# `@sokami/host-memory`

Sokami 的透明 Markdown 分层记忆插件，内置防复活墓碑（Anti-Resurrection Tombstone）与可选后台提炼流水线。

## 磁盘透明布局与安全边界

- **全局记忆**：`<dataDir>/memory/`（`MEMORY.md` 简洁索引 + `<slug>.md` 主题文件）。
- **项目记忆**：`<dataDir>/projects/<projectId>/memory/`（与用户 Git 仓库分离，零污染）。
- 所有读写均强制拒绝符号链接/Junction 逃逸与路径穿越。

## 核心机制

- **常驻索引 + 变更刷新 + 按需加载**：`ctx.sessions.registerContextSource("memory-index", { refreshWhenChanged: true })` 注入全局 + 项目 `MEMORY.md`（每份硬限 160 行 / 6 KiB），并在记忆发生增删改时于下一轮按 diff 刷新（无变更时不重复追加，全部清空时追加清空提示）；`memory/list` 发现目录内 `.md` 与 `MEMORY.md` 不一致时自动重建索引，支持 `ensureDir: true` 供打开目录前按需创建；模型通过 `memory_list` / `memory_read` / `memory_save` / `memory_delete` 按需操作（为与根会话共享 Prompt Cache 工具前缀，子 Agent 同样声明 `memory_save` / `memory_delete`，但在 `execute()` 中硬拒绝写入 `outcome: "denied"`）。
- **防复活墓碑**：删除任一记忆即向 SQLite 表 `memory_tombstone` 写入 `(scope, project_id, slug, content_hash)`；后台提炼同时在提示词约束与落盘前哈希校验两层拦截已删记忆复生；用户可在设置页查看或清除墓碑。
- **可选后台提炼**：设置 `memory.distillationEnabled` 默认关闭（Opt-in），跳过 `kind === "subagent"` 子会话并排除已被 `session.rewound` 裁掉的历史事件；提炼提示词附带现有 `MEMORY.md` 索引以避免重复覆盖，`maxOutputTokens` 设为 `4096`；亦支持随时在界面手动触发对当前会话的提炼。
