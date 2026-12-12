# @sokami/host-changes

`changes/diff` 接收连接层的取消信号，在读取快照前后和计算差异前检查取消状态。已经进入同步计算的差异仍受计算超时约束。

Host 插件 `changes` 负责每轮工作区改动的双轨追踪、按内容寻址的持久化快照、结构化差异计算，以及带冲突检测与覆盖前备份的可反悔撤销/恢复。

- 包名 `@sokami/host-changes`，导出的 `name` 是 `"changes"`，提供服务 `ctx.changes`。
- 依赖的服务：`storage`、`rpc`、`sessions`、`tools`、`platform`。
- 双轨合并：
  - **Git 轨**在首个写入或执行工具前拍摄私有索引快照，在 `sessions/turnFinishing` 比较结束树。快照使用独立索引、对象隔离区与 LFS 路径，关闭钩子、分离索引、文件监视器和已配置的过滤器。冻结的原始索引用于辨别已跟踪文件与轮前脏文件。符号链接、不可还原的过滤结果、对象丢失和超限文件不参与写回。
  - `git cat-file --batch-command` 每批读取最多 1,024 个对象的大小，原始字节按最多 512 项或 4 MiB 预读。单个较大对象单独处理。需要按 `.gitattributes`、换行或编码规则还原的路径，使用对应轮次树的 `--batch --filters -Z`。过滤后的实际长度可与 Git 原始长度不同，因此按二进制边界核验路径和对象。以空白开头的文件名走独立 `--path`。
  - 逐文件写入内容库并保留元数据，检查单件与会话预算后再读取正文。迁移 `0004` 将 Git 基线失败和比较失败分别记入 `trackingFailure`，即使没有文件列表也能识别失败。跨越这些轮次时仍可仅回退对话，联合恢复会被拒绝。
- 持久化与清理：元数据存入 SQLite（`changes_turn`、`changes_file`、`changes_action`，迁移 `0002` 修复工作区内旧版 `..*` 与 POSIX 冒号文件名如 `a:b.txt`，并将越界及 Windows NTFS ADS 旧版 `git`/`both` 快照标记为不可撤销），原始字节按 SHA-256 存于 `<dataDir>/changes/<sessionId>/`（单文件默认上限 2 MiB、`Config.maxFileBytes` 最大 16 MiB，单会话上限 256 MiB）。撤销/恢复双阶段按完整路径段校验记录的真实工作区根（兼容既有 junction 与盘符根，拦截后续根目录/祖先目录重定向、符号链接及 Windows NTFS ADS）。删除会话经 `sessions/deleted` 自动清理，启动时清理孤儿目录。
- 轮次撤销通过 `changes/undo` 和 `changes/redo` 检查磁盘版本。强制覆盖前先保存并校验本批冲突副本，再登记恢复操作，任一备份失败都不开始写入。成功撤销时，同一事务把副本交给本轮的 `override_hash`。若随后回退对话，清理轮次前会把尚未找回的副本转移至保留的检查点。强制恢复时覆盖的新手改直接保留在本轮检查点。写盘后状态提交失败或进程中断时仍可从恢复记录找回。
- 工具声称修改的路径和实际落盘字节哈希一致时，标明文件工具或命令来源。Git 同期观测且无法归属的变更单独标记，批量撤销跳过这些文件，用户仍可指定文件操作。
- 已配对的远程客户端可调用 `changes/list`、`changes/listSession` 和 `changes/diff`。文件撤销、恢复和恢复副本仅向本地客户端开放。`changes/updated` 同步轮次变更，`changes/pruned` 清除已回退轮次，`changes/restoreUpdated` 提示重新读取恢复状态。

## 检查点

默认仅回退对话，直接使用 [Sessions](../sessions/README.md) 的 `session/rewind`。同时恢复文件的流程由 Host 协调。

1. `changes/prepareRestore` 根据保留轮次计算完整的活动历史范围，返回路径、来源、磁盘版本、冲突和不可用原因。轮次之间的修改也需确认。未知来源的文件保留原状。
2. `changes/restoreCheckpoint` 取得会话和规范路径锁，重新核对预检版本、工作目录、快照完整性与磁盘内容。显式允许覆盖只适用于相同版本。存在无法还原的目标、未确认的冲突或备份失败时，在写入前终止。检查点、补偿和单轮撤销与恢复都会在[发布临时文件](../../../packages/text-io/README.md)前再次检查路径和磁盘版本。原先不存在的文件只允许新建。
3. 迁移 `0003` 的 `changes_restore` 和 `changes_restore_file` 记录保留轮次、每个文件的原始版本和目标版本，空哈希表示文件不存在。每次写入前再次核验内容并记录进度。所有写入完成后，在会话回退事务中标记副本可用。回退清理只回收未引用的内容，进一步回退时把副本移至仍保留的检查点。
4. 历史提交失败时，按相反顺序撤销已写入的文件。进程退出或补偿遇到新修改时，`changes/getRestoreStatus` 显示中断状态。重启不自动覆盖工作目录。
5. `changes/recoverPreviousFiles` 仅将目标版本恢复为操作前版本，已恢复的文件跳过，出现其他版本即停止并保留副本。成功后将文件列表记入上下文，释放该次副本。删除整个会话会一并删除副本。
