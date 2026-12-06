# Agent Note: 选择性吸收 shadcn ai-elements 模式与 todo_write 纯事件溯源设计

Status: implemented

## 问题

2026-12-06 盘点 `ui.shadcn.com/docs/ai-elements` 目录后，需要明确哪些 AI 交互模式能真正补齐 Sokami 的高频缺口，哪些已被现有能力覆盖或属于过度包装；同时，`Task` 实时任务清单涉及模型工具契约、持久化投影、权限放行、Prompt Cache 稳定性、上下文压缩保留以及 Desktop / Web / Android 三端同步，必须横向交叉对照参考项目源码后再落盘，避免引入冗余 DB 表或破坏既有约束。

## 决策

全部 UI 复用 `@sokami/ui-desktop` 既有官方 shadcn `base-nova` 原语（`Trace`、`CodeBlock`、`Card`、`Collapsible`、`ScrollArea`、`Spinner`、`Marker`、`AlertDialog`、`Button`），**零新增 npm 依赖**，按以下 4 项核心能力直达终态：

1. **可跳转多运行时堆栈（`Stack Trace`）**：
   - 在 `plugins/desktop/tools/src/stack-trace.ts` 实现纯解析器，覆盖 7 类运行时（JS/V8/ESM `file:///`、Python Traceback、Go panic/goroutine、Rust 1.73+/legacy panic 与 backtrace、JVM、PowerShell 中英文、.NET/C#），带扫描上限（`MAX_SCAN_LINES = 2000`、`MAX_FRAMES = 120`）、连续内部/框架帧自动折叠与严格工作区包含校验（拒绝路径穿越、工作区外路径与 JVM 裸文件名）。
   - 扩展 `ctx.files.openFile(projectId: ProjectId | null, relPath, options?)` 支持 `sessionId`，兼容项目、Git Worktree、分屏与无项目独立会话；`tool-call-card` 中的内联诊断路径同步升级为可点击跳转链接。
2. **多框架测试结果折叠（`Test Results`）**：
   - 在 `plugins/desktop/tools/src/test-results.ts` 实现纯解析器，覆盖 `node --test`（spec 与 TAP）、Vitest、Jest、Pytest、Go `go test`、Cargo `cargo test`、Gradle/JUnit（`MAX_SCAN_LINES = 6000`、`MAX_CASES = 1000`、`MAX_ERROR_CHARS = 8000`）。
   - `TestResultsView` 提供「仅看失败」筛选、原始日志切换、套件文件跳转，自动展开失败套件及 ≤3 条失败用例，并在失败详情内嵌 `<StackTraceView embedded />`；折叠态 `TraceDescription` 显示聚合徽章，按需「加载完整输出」后自动重新解析。
3. **纯事件溯源任务清单（`todo_write`）**：
   - 新增独立 Host 插件 [`@sokami/host-tool-todo`](../../../../plugins/host/tool-todo/README.md)，注册 `todo_write`（`category: "meta"`、`concurrency: "exclusive"`），采用**全量替换快照语义**（`{ todos: [{ content, status }], explanation? }`，3 状态 `pending | in_progress | completed`，最多 32 项唯一非空条目，`content` ≤ 240 字符，`explanation` ≤ 400 字符，允许多项并行 `in_progress`，传 `[]` 清空）。
   - **零新增 SQLite 表**：完整快照写入 `tool.result.details`，`host-sessions` 通过纯函数 `foldSessionTodos(events)` 投影为 `SessionContent.todos`（并在 `session/rewound` 中附带 `todos`）。自动跳过重试废弃轮次与失败/拒绝调用；遇到 `[]`、`plan.adopted(clearContext: true)` 或「全部已完成时的下一非重试 `turn.started`」清空，未完成清单跨轮保留。
   - **Prompt Cache 与权限**：将 `"todo_write"` 加入 `host-permissions` 显式白名单 `META_EXEMPT_TOOLS`（不按通用 `kind: "meta"` 放行，防止外部 MCP/插件伪造），5 档模式均自动放行且保持工具 Schema 稳定；在 Plan 模式下通过提示词区分 `todo_write` 与 `propose_plan`。
   - **压缩保留**：`formatActiveTodosFooter` 在全部 3 条压缩路径（`prefix_replay`、`serialized_transcript`、后台热预压缩）末尾保留当前未完成清单。
   - **全端双界面同步**：桌面端提供输入框上方停靠条 `TodoDock`（`composer.notice` `order: 30`，空闲态静态展示绝不无限转圈，采用 DSH 式不可截断 `+N` 并行后缀）与时间线内联 `TodoToolRow`（带相对上一快照的增量 Diff）；Web 端（`TodoStrip` + 内联卡片）与 Android 端（`TodoDockStrip` + `LocalAndroidBackend` 原生 `todo_write` 元工具，复用已落库的 `ToolCall.argumentsJson` 零迁移推导）保持一致。
4. **新会话快捷建议（`Suggestion`）与检查点恢复（`Checkpoint`）**：
   - `NewSessionView` 在欢迎标题下方渲染横向 `scroll-fade-x no-scrollbar` 胶囊建议（区分项目态 4 条 / 通用态 4 条）；点击默认**填入输入框并聚焦**（经可选子插件 `conversation-composer` 调 `ctx.composer.insertText` + `focus`），不直接代发。
   - `host-sessions` 新增仅限本地的 `session/rewind`（保留 `throughTurnId`，通过只追加 `session.rewound` 抹除后续轮次，严禁跨越 `activeWindowBoundarySeq` 压缩边界）。
   - `host-changes` 新增仅限本地的 `changes/undoAfterTurn` 原子多轮净撤销：将 `selectSessionTurnsStmt` 排序由 `updated_at ASC` 修正为 `rowid ASC`（避免历史单轮撤销/恢复打乱时序）；阶段 1 全局预检全部唯一规范路径（含跨轮连续性 `prev.afterHash === next.beforeHash` 与 live 磁盘 SHA-256），非 `force` 下遇任意冲突零写盘中止；阶段 2 TOCTOU 复核、强制覆盖前 fail-closed 备份与原子写盘。
   - `desktop-changes` 在 `conversation.turn.footer`（`order: 20`）注册安静的 `<Marker variant="separator">` `CheckpointMarker`（仅出现于已结束、非末轮且有文件改动的轮次），提供悬停/聚焦/触控 `分叉` 与 `恢复`；因 `host-changes` 会在收到 `session.rewound` 时自动裁剪被抹除轮次的快照，恢复流程**严格先调用 `changes/undoAfterTurn` 再调用 `session/rewind`**，并在冲突弹窗提供「仅回退对话（保留磁盘文件）」降级路径。

## 参考实现

横向核对 5 个本地参考仓库真实源码（提交哈希见 [`docs/references.md`](../../../../docs/references.md#本地版本)）：

| 维度 | Codex（`ebd0765a`） | DSH（`4b399c39`） | OpenCode v2（`acce96c3`） | T3 Code（`c8b4a49b`） | Pi（`660831bf`） |
|---|---|---|---|---|---|
| 内置状态与工具名 | `update_plan`（默认关闭） | `todo_write`（预设全开，无读工具） | `todowrite`（实验 flag 默认关闭，无读工具） | 仅适配器归一化为 `todo_list` | 核心无内置，仅示例扩展 |
| 语义与状态 | 全量替换；3 状态 + `explanation?` | 全量替换；3 状态；必填 `allowParallelInProgress` | 全量替换；4 状态（含 `cancelled`） | 3 状态（`pending\|running\|completed`，丢弃 `cancelled`） | 示例为增量 patch |
| 校验与锁 | `exclusive` 写锁；无去重/上限校验；Plan 模式硬拒绝 | 拒绝空白与重复 `content`；Plan 模式保留 Schema 稳缓存 | 允许并行多项 `in_progress` | 按 `id && text` 匹配耗时 | — |
| 持久化与投影 | `EventMsg::PlanUpdate` 不落盘，仅工具调用进 rollout | 专用 log-only 事件 + `todos` projection（下轮清空） | 零服务端 DB，客户端找末条完成调用 | 领域事件落 SQLite，过滤历史已结算轮次 | 工具 `details` 快照 |
| 界面形态 | TUI 历史卡片 | 双界面：`TodoPanel` 停靠条 + `TodoRow`（`+{activeExtra}` 与 Diff） | 隐藏内联行，仅运行且未全完成时显示 `SessionTodoPill` | 仅安静内联行 | — |

核对过的关键路径（相对 `.references/`）：
- Codex：`codex/codex-rs/core/src/tools/handlers/plan.rs`、`codex/codex-rs/core/src/tools/handlers/plan_spec.rs`
- DSH：`dsh/packages/todo/tool-todo/src/index.ts`、`dsh/packages/client/ui-tool/src/client/tool/toolviews/todo-row.tsx`、`dsh/packages/client/ui-tool/src/client/tool/toolviews/plan-summary.ts`、`dsh/packages/client/ui-tool/src/client/tool/models/todo-diff-model.ts`
- OpenCode：`opencode/packages/core/src/tool/plugin/todo.ts`、`opencode/packages/app/src/session/composer/todos.ts`、`opencode/packages/app/src/session/composer/todo-pill.tsx`
- T3 Code：`t3code/apps/server/src/orchestration-v2/ProjectionStore.ts`、`t3code/apps/server/src/orchestration-v2/threadHistoryPaging.ts`

## 曾考虑的替代方案

- **直接安装 `ai-elements` 外部组件包**：`ai-elements` 绑定 AI SDK v5 `UIMessage` / 特定 Tailwind 样式且与 Sokami 既有 `base-nova` 原语、`slot` 架构和无图标极简 Trace 风格重复，落选。
- **为 `todo_write` 单独建 SQLite 表与 `todo_read` 工具**：`tool.result.details` 已随会话事件持久落库并受 `session.rewound` / `session/fork` 一致性保护；单建表会引入双写漂移，而 `todo_read` 在模型上下文中已有全量替换调用与压缩尾注时只浪费步数与 Token，落选。
- **新增每轮下轮开始无条件清空清单（DSH 做法）**：用户打断或跨轮追问修改时正在执行的 5 步任务会突然消失，因此改为**仅当全部 `completed` 时在下一非重试轮次清空**，未完成任务跨轮保留。
- **顺手落地 `Sources` 引用折叠与 `SubagentToolRow` / `MODEL_LIST_FORMAT` 微调（提案备选 5/6）**：当前 Sokami 没有内置多源网页搜索返回数组（`web_fetch` 仅抓单页 URL），且子代理时间线与模型选择器已满足现有需要；经项目所有者审阅计划后按推荐默认暂缓。
- **点击新会话快捷建议直接发送**：容易误触消耗付费 Token 或在未选好模型/权限模式时启动轮次，因此采用「填入输入框并聚焦」默认行为。
- **复刻 OpenCode 4 状态（`cancelled`）**：模型可直接从全量列表中移除取消项并在 `explanation` 中说明，3 状态（`pending | in_progress | completed`）更简洁且与 Codex/DSH/T3 Code 一致，落选。

## 后果

- **收益**：零新依赖补齐堆栈跳转、多框架测试折叠、跨端实时任务清单、新会话快捷建议与原子多轮检查点恢复；`todo_write` 天然支持分叉、重试过滤、回退投影与三端重启恢复且不破坏 Prompt Cache；`changes/undoAfterTurn` 消除跨轮手工编辑导致的静默覆盖风险。
- **代价与限制**：
  - 堆栈与测试结果解析依赖启发式正则与行/条数上限（防超长输出卡顿），极端自定义格式自动退回原始日志查看。
  - `session/rewind` 与 `changes/undoAfterTurn` 保持仅限本地 RPC（`allowRemote: false`），远程客户端仅实时接收 `session/rewound`（含 `todos`）投影更新，不暴露远程破坏性文件回退。
  - 默认 Host 组合插件数由 31 增至 32（含固定挂载 `platform`、`rpc` 共 34 个）。
