# `@sokami/desktop-memory`

桌面端透明 Markdown 记忆设置页插件（对应 Host 插件 `@sokami/host-memory`）。

## 职责

- 在 `settings.page` 插槽注册 `memory` 设置页（`order: 30`，`icon: "Brain"`）。
- 分标签展示与在线编辑全局记忆与当前项目记忆，支持查看自动生成的 `MEMORY.md` 索引并在资源管理器中定位文件/目录。
- 展示删除生成的防复活墓碑列表并支持单条清除。
- 提供默认关闭的后台自动提炼开关（`memory.distillationEnabled`）、提炼模型选择器（`memory.distillationModel`）与“从当前会话提炼”手动触发按钮。

## 依赖与边界

- 仅经 `ctx.host.request` / `ctx.host.onNotification` 调用 `@sokami/host-memory` 协议，不直接读写磁盘。
- 所有界面文案定义在 [zh-CN.ts](src/locales/zh-CN.ts)。
