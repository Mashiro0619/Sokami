# @sokami/host-changes

Host 插件 `changes` 负责每轮工作区改动的双轨追踪、按内容寻址的持久化快照、结构化差异计算，以及带冲突检测与覆盖前备份的可反悔撤销/恢复。

- 包名 `@sokami/host-changes`，导出的 `name` 是 `"changes"`，提供服务 `ctx.changes`。
- 依赖的服务：`storage`、`rpc`、`sessions`、`tools`、`platform`。
- 双轨合并：
  - **Git 轨**：在轮次首个写入/执行工具运行前懒加载拍摄私有索引树快照，在 `sessions/turnFinishing` 拍摄结束树快照并用 `--no-renames` 对比；显式隔离 `core.hooksPath`、`core.splitIndex`、`core.fsmonitor`、`core.autocrlf`、`lfs.storage` 与 `GIT_QUARANTINE_PATH`，在轮始与轮末收集并经 `GIT_CONFIG_COUNT` 全量禁用 `filter.*` / `filter.lfs.*`（含 `required=false`、大小写敏感/带点/含 `=` 子节名，失败闭环），不触碰原仓库 `.git/`。写树使用 `--attr-source=<emptyTree>` 与 `-c core.attributesFile=<NUL>` 保真未跟踪/轮前脏文件原始字节（含 CRLF 与 `working-tree-encoding`）；冻结 `base-index` 按变动路径分片查询并经 `git check-attr --stdin -z` 识别过滤/LFS 属性（配合 LFS 指针校验防写回指针）；仅对继承自 `base-index` 的 blob 按 `--attr-source=<startTree/endTree>` 经 `git cat-file --filters --path` 还原历史换行/编码格式（失败闭环不回退未过滤字节），`after` 优先经 `lstat` 读取普通文件原始字节，blob 缺失/读取失败或穿越符号链接一律 fail-closed 记为 `incomplete` 或 `oversized`。
  - **文件工具轨**：通过 `ctx.tools.addPreExecuteHook` 在 `edit`/`write` 写盘前捕获原字节，规范化 Windows `\\?\<drive>:\` / `\\?\UNC\` 扩展前缀并展开多层 8.3 短路径；仅记录在首个非 `write`/`edit` 变更工具（如 `shell`）执行前捕获的基线（`beforeExternalMutation`），并与 Git 轨按规范绝对路径去重合并（保留 `oversized` 标记防止 LFS 指针覆写）。
- 持久化与清理：元数据存入 SQLite（`changes_turn`、`changes_file`、`changes_action`，迁移 `0002` 修复工作区内旧版 `..*` 与 POSIX 冒号文件名如 `a:b.txt`，并将越界及 Windows NTFS ADS 旧版 `git`/`both` 快照标记为不可撤销），原始字节按 SHA-256 存于 `<dataDir>/changes/<sessionId>/`（单文件默认上限 2 MiB、`Config.maxFileBytes` 最大 16 MiB，单会话上限 256 MiB）。撤销/恢复双阶段按完整路径段校验记录的真实工作区根（兼容既有 junction 与盘符根，拦截后续根目录/祖先目录重定向、符号链接及 Windows NTFS ADS）。删除会话经 `sessions/deleted` 自动清理，启动时清理孤儿目录。
- 轮次撤销通过 `changes/undo` 和 `changes/redo` 检查磁盘版本，强制撤销前保留被覆盖内容，备份失败则跳过该文件。工具声称修改的路径和实际落盘字节哈希一致时，标明文件工具或命令来源。Git 同期观测且无法归属的变更单独标记，批量撤销跳过这些文件，用户仍可指定文件操作。
- 已配对的远程客户端可调用 `changes/list`、`changes/listSession` 和 `changes/diff`。文件撤销、恢复和恢复副本仅向本地客户端开放。`changes/updated` 同步轮次变更，`changes/pruned` 清除已回退轮次，`changes/restoreUpdated` 提示重新读取恢复状态。

## 检查点

默认仅回退对话，直接使用 [Sessions](../sessions/README.md) 的 `session/rewind`。同时恢复文件的流程由 Host 协调。

1. `changes/prepareRestore` 根据保留轮次计算完整的活动历史范围，返回路径、来源、磁盘版本、冲突和不可用原因。轮次之间的修改也需确认。未知来源的文件保留原状。
2. `changes/restoreCheckpoint` 取得会话和规范路径锁，重新核对预检版本、工作目录、快照完整性与磁盘内容。显式允许覆盖只适用于相同版本。存在无法还原的目标、未确认的冲突或备份失败时，在写入前终止。
3. 迁移 `0003` 的 `changes_restore` 和 `changes_restore_file` 记录保留轮次、每个文件的原始版本和目标版本，空哈希表示文件不存在。每次写入前再次核验内容并记录进度。所有写入完成后，在会话回退事务中标记副本可用。回退清理只回收未引用的内容，进一步回退时把副本移至仍保留的检查点。
4. 历史提交失败时，按相反顺序撤销已写入的文件。进程退出或补偿遇到新修改时，`changes/getRestoreStatus` 显示中断状态。重启不自动覆盖工作目录。
5. `changes/recoverPreviousFiles` 仅将目标版本恢复为操作前版本，已恢复的文件跳过，出现其他版本即停止并保留副本。成功后将文件列表记入上下文，释放该次副本。删除整个会话会一并删除副本。
