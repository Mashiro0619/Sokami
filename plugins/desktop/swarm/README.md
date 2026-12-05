# `@sokami/desktop-swarm`

桌面端多 Agent Swarm 协作面板插件。与轻量级 `subagents` 并存，为当前会话（或其根会话）提供团队管理、共享消息板、点对点 `@mention` 实时插话、任务看板、成员模型热切换与 Git Worktree 审查合并界面。

## 扩展点与服务

- 提供服务：`ctx.swarm`（`open()`、`reload()`）
- 注册工作台标签类型：`swarm`（图标 `Users`，快捷入口 `order: 58`）
- 注册命令：`swarm.open`
- 注册插槽：`composer.header`（`id: "swarm-badge"`，仅在当前会话关联有 Swarm 团队时显示状态胶囊）

## 依赖的 Host 协议

- `@sokami/host-swarm/protocol`：`swarm/get`、`swarm/create`、`swarm/setTitle`、`swarm/addMember`、`swarm/setMemberModel`、`swarm/stopMember`、`swarm/killMember`、`swarm/postMessage`、`swarm/createTask`、`swarm/updateTask`、`swarm/deleteTask`、`swarm/close` 及通知 `swarm/updated`
- `@sokami/host-git/protocol`：`git/inspectWorktree`、`git/integrateWorktree`
