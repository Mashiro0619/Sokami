# `@sokami/desktop-search`

桌面端全量会话检索插件（对应 Host 插件 `@sokami/host-search`）。

## 职责

- 提供服务 `ctx.search`（`open(initialQuery?)`、`close()`）并注册全局命令 `search.open`（默认快捷键 `Ctrl+Shift+F`）。
- 在 `shell.overlay` 挂载全文检索模态框，支持中英混合防抖检索、全部/当前项目筛选、是否包含工具输出、`\uFDD0`/`\uFDD1` 高亮片段渲染、键盘上下选择跳转以及重建索引。
- 在检索面板内提供 `search.modelToolEnabled`（`session_search` 模型工具）开关。
- 在 `workbench.sidebar.top` 提供检索入口按钮。
