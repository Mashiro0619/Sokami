# `@sokami/desktop-browser`

右侧工作台内置隔离浏览器面板插件（标签类型 `browser`），承接 `@sokami/host-browser` RPC/通知与主进程独立分区 `WebContentsView` 视口同步。

## 能力

- **多标签浏览**：新建常规 / 无痕（关闭即清空存储）标签、切换、关闭、加载指示、错误计数徽章。
- **地址栏与导航**：后退、前进、刷新/停止、地址栏自动补全（`localhost` / `127.0.0.1` / `[::1]` 默认 `http://`，其余默认 `https://`）、空白页本地开发端口快捷入口。
- **浮层遮挡守卫**：通过 `ResizeObserver` + `IntersectionObserver` + `MutationObserver` 检测弹窗、菜单、浮层、设置页与折叠状态；遮挡前自动抓取静态截图缓存并隐藏原生 `WebContentsView`，防止 Windows 原生子视图穿透遮挡 UI。
- **诊断面板与“发给 AI 修复”**：查看/筛选/清空控制台日志、网络错误与页面加载错误，一键生成结构化诊断引用注入聊天输入框（`ctx.composer.addQuote`）。
- **命令**：`browser.open`（打开/聚焦内置浏览器）、`browser.openUrl`（在内置浏览器中打开指定链接，接入对话 Markdown 链接右键菜单）。
- **设置**：`view.browser.autoReveal`（默认 `true`，Agent 导航时自动展开工作台浏览器标签）。
