# @sokami/desktop-files

项目文件树（按需展开 + 快速筛选）与 CodeMirror 6 轻量代码编辑器，提供 `ctx.files`。

- 依赖服务：`host`、`panel`、`composer`、`projects`、`native`、`commands`、`i18n`。
- 消费协议：[`@sokami/host-workspace`](../../host/workspace/README.md) 的 `workspace/list`、`workspace/readFile`、`workspace/writeFile`、`workspace/findFiles`、`workspace/watch`、`workspace/unwatch` 与 `workspace/changed` 通知（只 `import type` `./protocol`）。
- 注册内容：
  - `ctx.panel` 标签类型 `"files.tree"`（图标 `FolderTree`，快速启动器 `order: 20`）：延迟展开目录树、ripgrep 文件名搜索、右键菜单与诊断角标。
  - `ctx.panel` 标签类型 `"files.editor"`（图标 `FileCode2`）：显式装配的 CodeMirror 6 编辑器、CSS 变量零重建切主题、工作副本与磁盘版本冲突确认、未保存关闭守卫、代码选区引用到 `ctx.composer`、`file:line:col` 跳转外部 IDE。`ctx.files.openFile(projectId: ProjectId | null, relPath, options?)` 支持 `line`、`col` 与 `sessionId`，兼容项目、Git Worktree、分屏与无项目独立会话。
  - 命令 `files.quickOpen`（`Ctrl+P`）：打开并聚焦文件树快速搜索。

窗口按项目或会话与相对路径保存工作副本，记录读入时的规范绝对路径。编辑使用 CodeMirror `Text`，后台标签只保留编辑状态，切换项目或关闭面板不会丢失未保存内容。保存时固定当前修订，回包仅确认该修订。重新读取失败时保留原始内容和版本。冲突时可对照原始、磁盘和本地版本合并，覆盖前复核磁盘版本。文件被删除后可重新创建。另存副本只允许新文件，原标签仍保留未保存状态。

关闭单个标签时由面板询问。关闭窗口、退出、安装更新和切换数据目录时，由主进程汇总相应窗口的未保存文件。移除项目或删除独立会话会跨窗口核对受影响的工作副本。保存失败、用户取消、确认期间继续编辑或窗口未回应时中止。隐藏到托盘仍保留编辑现场。
