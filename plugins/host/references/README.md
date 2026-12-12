# @sokami/host-references

输入区的 `@` 引用通过 [工作区文件名索引](../workspace/README.md#文件名检索) 查询文件和目录。引用额外排除构建输出、工具缓存和本地配置目录，保留目录下钻和文件名优先排序。会话按摘要标题搜索，MCP 和其他外部资源由提供者注册。

## 服务（`ctx.references`）

- `registerExternalProvider(id, provider)`：注册可撤销的外部 `@` 引用提供者（如 MCP Resources），查询时并发调用并带单提供者超时隔离与取消信号。

## 协议（`./protocol`）

| 方法 | 说明 |
|---|---|
| `reference/listFiles` | 模糊搜索文件与目录，支持 `sessionId`（优先 Worktree 路径，其次项目路径或独立会话工作区）与 `projectId`，支持 `dirPrefix` 钻取。`preview`、`refresh`、`partial` 和 `truncated` 沿用工作区索引契约 |
| `reference/listSessions` | 按标题模糊搜索其他未归档的根会话摘要（自动排除子智能体与已归档会话） |
| `reference/listExternal` | 并发查询已注册提供者，打分去重并限制总数。个别提供者失败或超时会返回 `failed: true` 和成功来源的候选项。取消查询会通知提供者停止 |
