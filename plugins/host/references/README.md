# @sokami/host-references

Host 插件：为输入区的 `@` 模糊引用提供有界项目文件/目录索引（上限 50,000 条、自动跳过 `.git`/`.references`/`node_modules`/`dist` 与根 `.gitignore` 忽略目录［单文件上限 256 KiB，遇到 `!` 取反规则不提前剪枝］、stale-while-revalidate 缓存、支持 `@dir` 下钻与非负分段模糊打分）、基于 `sessions_summary` 的会话搜索，以及供 `mcp` 等插件挂载的外部引用扩展点（`ctx.references.registerExternalProvider`）。

## 服务（`ctx.references`）

- `registerExternalProvider(id, provider)`：注册可撤销的外部 `@` 引用提供者（如 MCP Resources），查询时并发调用并带单提供者超时隔离与取消信号。

## 协议（`./protocol`）

| 方法 | 说明 |
|---|---|
| `reference/listFiles` | 模糊搜索文件与目录，支持 `sessionId`（优先 Worktree 路径，其次项目路径或独立会话工作区）与 `projectId`，支持 `dirPrefix` 钻取 |
| `reference/listSessions` | 按标题模糊搜索其他未归档的根会话摘要（自动排除子智能体与已归档会话） |
| `reference/listExternal` | 并发查询所有已注册外部提供者并聚合打分、去重与公平截断 |
