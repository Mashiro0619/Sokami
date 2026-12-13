# `@sokami/host-swarm`

成员清理托管工作树时向 Git 声明所属会话。即使选择强制清理，只要仍有其他会话绑定、终端或后台任务占用，Host 就保留工作树并报告占用。

完整多 Agent Swarm 协作 Host 插件（与轻量 `spawn_agent` 并存）：基于 SQLite 持久化团队、成员、共享消息板与任务看板，复用 `ctx.sessions`、`ctx.permissions`（单调权限夹紧）与 `ctx.git`（托管 Worktree 隔离）。

## 核心机制

停止成员和总览停止都通过 [Host 执行协调](../sessions/README.md#执行协调)停止选中会话的轮次、压缩和后台任务。待投递的唤醒按成员和消息截止序号登记为 `job`。停止时只移除这一区间的投递记录，消息板保留原文，重启后不重放已停唤醒。新的 `@提及` 可以再次唤醒成员。

关闭团队时暂停新成员与唤醒，取消团队待投递的唤醒，停止所有 Worker 及其后台任务，保留协调者会话及独立终端。逐项核对执行回执和持久化终态。任一成员未确认退出时，返回 `swarm.member_busy` 和成员名，保留团队供重试。单个成员停止失败时同样保留成员、工作树及真实运行状态。

- **共享消息板与 `@mention` 同级唤醒**：支持 `@worker`、`@coordinator`、`@all` 公开广播（自动忽略代码块、行内代码与邮箱），支持 `channel`/`threadId`/`requestId`（幂等去重）与 Worker 之间直接同级协作和用户随时插话；350ms 防抖合批投递为 `source: "swarm-board"` 上下文，并在 SQLite `swarm_delivery_outbox` 持久化待投递区间，Host 重启后自动重放未达通知不丢失。
- **共享任务看板与切片分发**：`pending` / `in_progress` / `blocked` / `done` / `failed`、依赖 ID、认领与负责人、`n` 副本或 `tasks: [...]` 分片派工（自动生成 `<name>-1..k`）。
- **工作区隔离与历史分叉**：`workspace: "inherit"` 共享目录，`"share"` / `"branch"` 自动创建托管 Git Worktree（`sokami/swarm-<name>-*` 分支），支持 `fork` 继承协调者或任意成员的平衡对话前缀。
- **动态切换模型**：成员处于 `waiting` / `stopped` 时可切换模型并保留完整上下文。
- **停滞看门狗**：定时检测存在未完成任务但全员静默超时（默认 `swarm.stallThresholdSec = 180` 秒）的团队，向 `@coordinator` 发布公开提醒（`0` 可关闭）。

## Agent 工具（4 个）

- `swarm_manage`：`title` / `status` / `models` / `add` / `model` / `stop` / `integrate` / `kill` / `close`
- `swarm_post`：向共享消息板发言并唤醒被 `@mention` 成员（支持可选 `channel`、`threadId`、`requestId`）
- `swarm_read_board`：读取消息板增量记录与花名册/任务概览
- `swarm_task`：`list` / `create` / `claim` / `update` / `delete`

## 设置项

- `swarm.enabled`（`boolean`，默认 `true`）
- `swarm.maxWorkers`（`number`，默认 `8`，范围 `1..24`）
- `swarm.stallThresholdSec`（`number`，默认 `180`，`0` 关闭）
