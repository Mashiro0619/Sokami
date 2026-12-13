# `@sokami/desktop-swarm`

桌面端多 Agent Swarm 协作面板插件。与轻量级 `subagents` 并存，为当前会话（或其根会话）提供团队管理、共享消息板、点对点 `@mention` 实时插话、任务看板、成员模型热切换与 Git Worktree 审查合并界面。

停止成员会同时停止其轮次和后台任务，撤销当时排队的唤醒。消息板保留原文，新发的 `@提及` 可以再次唤醒该成员。结束团队时，确认框说明将停止全部 Worker 及其后台任务，取消团队待投递的唤醒，保留协调者会话和独立终端。退出未确认时团队仍可重试。

## 扩展点与服务

- 提供服务：`ctx.swarm`（`open()`、`reload()`）
- 注册工作台标签类型：`swarm`（图标 `Users`，快捷入口 `order: 58`）
- 注册命令：`swarm.open`
- 注册插槽：`composer.header`（`id: "swarm-badge"`，仅在当前会话关联有 Swarm 团队时显示状态胶囊）

## 协作记录与工作区

消息板每页 32 条。点击“更早消息”按最早可见序号向前读取，成员、任务和新消息保留最新快照。筛选只作用于已加载的消息。提及按消息发布时记录的名称着色，代码与邮箱中的同名文本不着色。

消息板发言草稿按桌面窗口和团队保存在本机，切换团队、关闭并重新打开面板或刷新当前窗口时恢复。结束窗口会话后不再保留。重试未确认的相同发言会复用原请求 ID，成功回执只清空对应版本。

花名册按当前会话绑定展示工作区、分支、目录与共同使用该工作区的团队成员。无法确认的绑定单列。此处只列团队成员，移除工作树时 Git 服务还会核对团队外会话、未保存文档、终端和后台进程。

## 依赖的 Host 协议

- `@sokami/host-swarm/protocol`：`swarm/get`、`swarm/create`、`swarm/setTitle`、`swarm/addMember`、`swarm/setMemberModel`、`swarm/stopMember`、`swarm/killMember`、`swarm/postMessage`、`swarm/createTask`、`swarm/updateTask`、`swarm/deleteTask`、`swarm/close` 及通知 `swarm/updated`
- `@sokami/host-git/protocol`：`git/inspectWorktree`、`git/integrateWorktree`
