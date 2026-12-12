# @sokami/desktop-files

工作副本脏状态变化和重连时，通过 `workspace/setDocumentClaims` 更新 Host 的工作树占用。IndexedDB 的路径索引允许只读出待恢复文件身份，不必解码全部正文。延后处理的副本继续占用相应工作树，恢复、导出或明确丢弃后释放原记录。

项目文件树（按需展开 + 快速筛选）与 CodeMirror 6 轻量代码编辑器，提供 `ctx.files`。

- 依赖服务：`host`、`slots`、`panel`、`composer`、`projects`、`native`、`commands`、`i18n`。
- 消费协议：[`@sokami/host-workspace`](../../host/workspace/README.md) 的 `workspace/list`、`workspace/readFile`、`workspace/writeFile`、`workspace/findFiles`、`workspace/watch`、`workspace/unwatch` 与 `workspace/changed` 通知（只 `import type` `./protocol`）。
- 注册内容：
  - `ctx.panel` 标签类型 `"files.tree"`（图标 `FolderTree`，快速启动器 `order: 20`）：延迟展开目录树、ripgrep 文件名搜索、右键菜单与诊断角标。
  - `ctx.panel` 标签类型 `"files.editor"`（图标 `FileCode2`）：显式装配的 CodeMirror 6 编辑器、CSS 变量零重建切主题、工作副本与磁盘版本冲突确认、未保存关闭守卫、代码选区引用到 `ctx.composer`、`file:line:col` 跳转外部 IDE。`ctx.files.openFile(projectId: ProjectId | null, relPath, options?)` 支持 `line`、`col` 与 `sessionId`，兼容项目、Git Worktree、分屏与无项目独立会话。
  - 命令 `files.quickOpen`（`Ctrl+P`）：打开并聚焦文件树快速搜索。输入时使用[工作区文件名索引](../../host/workspace/README.md#文件名检索)，先展示已找到的候选，再等当前索引完成。输入、连接或工作区变化后立即清除旧选择并取消上一次请求。超时、容量限制和检索失败均可重试。

文件树、编辑器和恢复入口通过 `ctx.panel.scopeIdFor` 选择[工作区面板组](../panel/README.md#布局与工作区)。窗口按项目或会话与相对路径保存工作副本，记录读入时的规范绝对路径。编辑使用 CodeMirror `Text`，后台标签只保留编辑状态，切换项目或关闭面板不会丢失未保存内容。保存时固定当前修订，回包仅确认该修订。重新读取失败时保留原始内容和版本。冲突时可对照原始、磁盘和本地版本合并，覆盖前复核磁盘版本。文件被删除后可重新创建。另存副本只允许新文件，原标签仍保留未保存状态。

关闭单个标签时由面板询问。关闭窗口、退出、安装更新和切换数据目录时，由主进程汇总相应窗口的未保存文件。移除项目或删除独立会话会跨窗口核对受影响的工作副本。保存失败、用户取消、确认期间继续编辑或窗口未回应时中止。隐藏到托盘仍保留编辑现场。

本机工作副本存放在当前 Electron 数据目录下的 IndexedDB。首次编辑立即安排备份，连续输入按 350 ms 合并，切到后台时主动刷新。窗口通过 Web Locks 标记活跃副本。上次退出时留下的代码在下次启动时提供预览、恢复到编辑器、另存为新文件、稍后处理和确认放弃。恢复不写原文件，仍用原始磁盘版本校验保存。存储失败会提示手动保存。进程突然中断时，尚未提交到 IndexedDB 的最后一次修改可能无法恢复。

文件树将可见目录展开成扁平行，按视口渲染，靠近底部自动续页。也可用 End 到达续页按钮并按 Enter。方向键在可操作行之间移动，空目录右键不进入相邻目录。折叠祖先后保留展开意图，停止订阅不可见子目录，重连时重新列目录。

已打开的文件被删除、变为二进制或超限时，编辑器保留当前文本并显示磁盘状态及原始版本时间。路径改变时禁止写回。重新创建须明确确认且目标仍不存在。

同一窗口合并文件树和活动编辑器的目录需求，根目录和活动文档父目录优先。仅采用当前一批 Host 回执，未确认目录在树上显示数量，编辑器显示实时监视失败并允许重试。保存仍须复核磁盘版本。

编辑器与文件树角标按完整规范路径匹配诊断。只有主项目接受仅提供相对路径的结果。具有相同相对路径的其他工作树不会继承主项目的诊断。

代码引用采用创建时的界面语言。编辑器选区和改动批注使用相同的 Markdown 围栏规则，包含反引号和波浪线示例的选区不会提前结束代码块。
