# `@sokami/host-subagents`

子会话借用的工作树始终由原会话持有。清理工具只接受拥有独立工作树的目标，须先释放共享会话与所有运行占用。强制清理不能代替停止任务或解绑借用者。存在备份时，`cleanup_agent_worktree` 在结果和工具详情中提供 `backupPath` 和 `backupRef`，恢复方法见 [Git 工作树备份](../git/README.md#移除与备份)。

Sokami 的异步并行子 Agent 编排引擎与托管 Worktree 隔离会话服务。

## 结果回执

子会话的完成回执按会话和轮次去重。父会话收到回执后，在 `context.message` 或成功的 `wait_agents` 结果写入的同一事务中确认。父轮失败、用户中断与自动投递重试耗尽都保留未确认内容。仅在后续排队轮次实际开始时替代前一轮等待中的通知。

`subagents/list` 通过 `deliveryFailure` 标明未送达原因。桌面子 Agent 面板可调用仅本地的 `subagents/retryDelivery`，按子会话重新排队并返回条数。已消费或已送达的回执不会再次发送。父子会话删除同步移除关联回执。

## 停止子 Agent

`subagents/stop` 和 `stop_agent` 只停止指定子会话的轮次、压缩及其后台任务。回执仍在等待、任一项失败或未确认、会话仍在运行时，返回 `subagents.stop_unconfirmed`，不能按已停止处理。

`subagents/stopAll` 按父会话收集普通子 Agent 及其后代，由 [Host 执行协调](../sessions/README.md#执行协调)停止这些会话拥有的任务。每项独立返回退出结果。父轮保留，Swarm 成员由团队入口或总览管理。

子 Agent 的待投递结果属于接收它的父会话。总览「停止全部」或停止父会话的执行任务时，已排队和已进入父轮缓冲但尚未提交的唤醒按 `job` 暂停。回执原文和 `parent_interrupted` 标记一起保留，重启后仍需在子 Agent 面板显式重投。停止之后新到的结果和手动重投的结果不受原停止请求影响。

## 核心设计

- **一等子会话模型**：每个子 Agent 都是一个完整的 Sokami 子会话（`kind: "subagent"`、`parentSessionId`、`agentRole`、`delegationDepth`），独立拥有模型、思考等级、权限上限与可选的托管 Git Worktree。
- **权限单调不变量**：子 Agent 权限等级不得高于父会话（`plan < ask < workspace_auto < auto_review < full_access`），例如 `plan` 父会话仅可派发只读 `plan` 子 Agent。
- **异步协作工具（6 个核心 + 按需 1 个回收工具）**：
  - `spawn_agent`：立即非阻塞返回子会话 ID 与 Worktree 信息；为使父子会话共享完全一致的工具前缀 KV Cache，6 个核心协作工具在所有委派深度保持统一声明，到达 `subagents.maxDepth`（默认 `2`）时在 `execute()` 内硬拒绝并经尾部 `subagent-policy` 上下文消息告知约束；支持 `inheritContext: "fresh" | "fork"`（默认 `"fresh"`，`"fork"` 经 `createSubagentFork` 复制父会话在当前步之前的平衡历史前缀以复用热缓存）；受 `subagents.maxConcurrent`（默认 `5`）保护；未指定 `model` 时优先使用 `subagents.defaultModel`（默认 `null`，即继承父会话模型）；若显式请求的模型未匹配到已配置模型，则回退并在结果中返回 `warning`。
  - `send_agent_message`：对运行中子 Agent 实时 `steer` 或对已完成/已中断子 Agent 发送 `followup`（保留上下文与 Worktree 原地续跑）。
  - `wait_agents`：事件驱动等待（零轮询），支持 `any` / `all` 模式与超时上限（默认 60s，上限 300s）；父会话被中断或收到用户中途插入（`steerSignal`）时立即返回当前快照并保留后台运行中子 Agent；当子 Agent 以 `interrupted` 或 `failed` 结束时显式返回 `interruptReason` / `error`、`hasIncomplete: true` 与续跑提示。
  - `read_agent_result` 读取直属普通子 Agent 在指定轮次的最后一条文本回复。用 `wait_agents` 返回的 `agentSessionId` 和 `turnId`，或 `list_agents` 的 `sessionId` 和 `replyTurnId`。按返回的 `nextOffset` 继续读取直到为空。继承、已回退、运行中和非直属会话的结果不可读。
  - `list_agents` / `stop_agent`：查看实时状态（含是否等待审批、中断原因与失败错误）与优雅中断。
  - `cleanup_agent_worktree`：仅在当前会话存在挂载 Worktree 的子 Agent 时动态暴露；在合回分支后安全移除受管 Worktree、清理 `git worktree list`、可选删除 `sokami/*` 分支并解除子会话绑定。
- **父会话邮箱（Mailbox）**：子 Agent 终态写入结构化回执并持久化至 SQLite `subagent_mailbox_outbox`；父会话运行中于工具批次边界写入 `context.message(source: "subagent-result")`，父会话空闲时 500ms 防抖合并唤醒一轮总结；Host 重启后自动重放未投递回执并对已投递/已消费回执去重。
- **中断与删除策略**：中断父会话保留运行中子 Agent（支持一键「停止全部子 Agent」）；删除父会话时级联停止并删除子会话。
