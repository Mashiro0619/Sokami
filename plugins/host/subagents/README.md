# `@sokami/host-subagents`

Sokami 的异步并行子 Agent 编排引擎与托管 Worktree 隔离会话服务。

## 核心设计

- **一等子会话模型**：每个子 Agent 都是一个完整的 Sokami 子会话（`kind: "subagent"`、`parentSessionId`、`agentRole`、`delegationDepth`），独立拥有模型、思考等级、权限上限与可选的托管 Git Worktree。
- **权限单调不变量**：子 Agent 权限等级不得高于父会话（`plan < ask < workspace_auto < auto_review < full_access`），例如 `plan` 父会话仅可派发只读 `plan` 子 Agent。
- **5 个异步协作工具**：
  - `spawn_agent`：立即非阻塞返回子会话 ID 与 Worktree 信息；到达 `subagents.maxDepth`（默认 `2`）时由 `DynamicToolProvider` 自动隐藏；受 `subagents.maxConcurrent`（默认 `5`）保护。
  - `send_agent_message`：对运行中子 Agent 实时 `steer` 或对已完成子 Agent 发送 `followup`。
  - `wait_agents`：事件驱动等待（零轮询），支持 `any` / `all` 模式与超时上限（默认 60s，上限 300s），父会话被中断时立即返回。
  - `list_agents` / `stop_agent`：查看实时状态（含是否等待审批）与优雅中断。
- **父会话邮箱（Mailbox）**：子 Agent 终态写入结构化回执；父会话运行中于工具批次边界写入 `context.message(source: "subagent-result")`，父会话空闲时 500ms 防抖合并唤醒一轮总结。
- **中断与删除策略**：中断父会话保留运行中子 Agent（支持一键「停止全部子 Agent」）；删除父会话时级联停止并删除子会话。
