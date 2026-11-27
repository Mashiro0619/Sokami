# @sokami/host-changes

Host 插件 `changes` 负责每轮工作区改动的双轨追踪、按内容寻址的持久化快照、结构化差异计算，以及带冲突检测与覆盖前备份的可反悔撤销/恢复。

- 包名 `@sokami/host-changes`，导出的 `name` 是 `"changes"`，提供服务 `ctx.changes`。
- 依赖的服务：`storage`、`rpc`、`sessions`、`tools`、`projects`、`platform`。
- 双轨合并：
  - **Git 轨**：在轮次首个写入/执行工具运行前懒加载拍摄私有索引树快照，在 `sessions/turnFinishing` 拍摄结束树快照并用 `--no-renames` 对比；显式隔离 `core.hooksPath`、`core.splitIndex`、`core.fsmonitor`、`core.autocrlf`、`lfs.storage` 与 `GIT_QUARANTINE_PATH`，不触碰原仓库 `.git/`。
  - **文件工具轨**：通过 `ctx.tools.addPreExecuteHook` 在 `edit`/`write` 写盘前捕获原字节；无 Git 或跨目录写入时仍能准确记录，并与 Git 轨按规范绝对路径去重合并。
- 持久化与清理：元数据存入 SQLite（`changes_turn`、`changes_file`、`changes_action`），原始字节按 SHA-256 存于 `<dataDir>/changes/<sessionId>/`（单文件默认上限 2 MiB，单会话上限 256 MiB）。删除会话经 `sessions/deleted` 自动清理，启动时清理孤儿目录。
- 可反悔 Undo / Redo：默认校验磁盘 SHA-256，内容不符返回 `conflict` 且不动文件；传入 `force: true` 时先将磁盘当前内容备份至内容库（记入 `override_hash`）再写回，后续 Redo 可完整还原被覆盖的磁盘字节。每次实际改写后经 `ctx.sessions.appendContextMessage(sessionId, { source: "workspace-changes", text })` 写入会话事件。
- RPC 方法：`changes/list`、`changes/listSession`、`changes/diff`、`changes/undo`、`changes/redo`；通知：`changes/updated`。
