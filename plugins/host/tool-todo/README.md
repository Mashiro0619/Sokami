# `@sokami/host-tool-todo`

无状态、纯事件溯源的会话内任务清单元工具插件，向 `ctx.tools` 注册内置工具 `todo_write`。

## 职责与边界

- **包名与插件名**：`@sokami/host-tool-todo`，导出的 `name` 为 `"tool-todo"`，仅依赖 `tools`（不提供新服务、不新增 SQLite 表、不注册 RPC 方法）。
- **工具契约**：
  - 名称：`todo_write`（`category: "meta"`，`concurrency: "exclusive"`）。
  - 参数：`{ todos: Array<{ content: string, status: "pending" | "in_progress" | "completed" }>, explanation?: string }`（`strictObject`，全量替换语义；传入 `[]` 清空当前清单）。
  - 校验上限（`TodoLimits`）：最多 **32** 项；`content` 折叠连续空白并 `trim` 后 1–240 字符且不可重复；`explanation` 最多 400 字符；允许多项同时为 `in_progress` 以匹配并行执行。
  - 返回：`content` 仅包含紧凑确认回执（`"Updated todo list: ..."` / `"Todo list cleared."`），完整规范化快照写入 `details: { todos, counts, explanation? }` 随 `tool.result` 落库。
- **权限与缓存稳定性**：`todo_write` 列入 [`@sokami/host-permissions`](../permissions/README.md) 显式白名单 `META_EXEMPT_TOOLS`，5 档权限模式均自动放行且保持工具声明 Schema 稳定（不破坏 Prompt Cache）；在 Plan 模式下通过提示词引导使用 `propose_plan` 提交最终审阅计划。
- **投影与压缩保留**：零额外 DB 表，由 [`@sokami/host-sessions`](../sessions/README.md) 的纯函数 `foldSessionTodos(events)` 折叠最新有效 `tool.result.details` 随 `SessionContent.todos` 返回并在 `session/rewound` 中同步推送；仅当全部条目均已 `completed` 时在下一非重试 `turn.started` 自动清空，未完成清单跨轮次保留，并在 3 条压缩路径（`prefix_replay`、`serialized_transcript`、后台热预压缩）末尾注入 `Active task checklist`。

## 配置

无配置项（`Config = z.strictObject({})`）。
