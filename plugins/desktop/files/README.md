# @sokami/desktop-files

项目文件树（按需展开 + 快速筛选）与 CodeMirror 6 轻量代码编辑器，提供 `ctx.files`。

- 依赖服务：`host`、`panel`、`composer`、`projects`、`native`、`commands`、`i18n`。
- 消费协议：[`@sokami/host-workspace`](../../host/workspace/README.md) 的 `workspace/list`、`workspace/readFile`、`workspace/writeFile`、`workspace/findFiles`、`workspace/watch`、`workspace/unwatch` 与 `workspace/changed` 通知（只 `import type` `./protocol`）。
- 注册内容：
  - `ctx.panel` 标签类型 `"files.tree"`（图标 `FolderTree`，快速启动器 `order: 20`）：延迟展开目录树、ripgrep 文件名搜索、右键菜单与诊断角标。
  - `ctx.panel` 标签类型 `"files.editor"`（图标 `FileCode2`）：显式装配的 CodeMirror 6 编辑器、CSS 变量零重建切主题、`baseHash` 冲突确认、未保存关闭守卫、代码选区引用到 `ctx.composer`、`file:line:col` 跳转外部 IDE。`ctx.files.openFile(projectId: ProjectId | null, relPath, options?)` 支持 `line`、`col` 与 `sessionId`，兼容项目、Git Worktree、分屏与无项目独立会话。
  - 命令 `files.quickOpen`（`Ctrl+P`）：打开并聚焦文件树快速搜索。
