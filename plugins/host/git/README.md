# @sokami/host-git

`git/generateCommitMessage` 先记录仓库路径、基线提交与暂存树的指纹，再从固定的 Git 对象提取文件统计和差异片段。每个文本文件平分剩余字符预算，模型请求会注明列出的文件数与节选数。只有收到 `completed` 终态并复查指纹一致后，才返回提交说明、`snapshot` 和覆盖范围。直接使用生成稿时，`git/commit` 带回 `expectedSnapshot`，提交前发现暂存内容变化则拒绝并要求重新核对。

`git/diff` 返回 `text`、`empty`、`binary` 或 `too_large`。未暂存补丁为空时，通过 `git ls-files --others --exclude-standard -z` 核对指定路径。只有实际未跟踪文件才生成整份新增预览。超过 2 MiB 时返回大小、预览上限和经工作树边界验证的绝对路径，供本地外部编辑器打开。

清理工作树时，`git/prepareWorktreeRemoval` 的 `onCheck` 检查在预检和实际移除前执行。检查期间新增的未保存文件和后台任务也会阻止清理。

普通移除和托管工作树清理都在仓库写锁内发出 `git/prepareWorktreeRemoval`。会话、已注册项目、交互终端和后台任务可登记占用，拒绝时返回 `git.worktree_busy` 和占用清单。传入 `force` 不能绕过占用。清理仍有绑定的工作树时，`git/cleanupManagedWorktree` 必须提供 `ownerSessionId`。移除成功由 Host 解除所有者绑定，失败则保留。

完整 Git 工作流 Host 插件：状态查询、文件与代码块（Hunk）级暂存/取消暂存、丢弃修改、AI 生成提交说明、提交、分支切换/创建、远程拉取/推送与 Git Worktree 管理。

- 依赖服务：`projects`、`models`、`settings`、`rpc`。
- Windows 加固：所有 `git` 调用显式关闭路径引号转义（`-c core.quotepath=false`）、禁用终端密码弹窗（`GIT_TERMINAL_PROMPT=0`）、默认注入 `GIT_SSH_COMMAND="ssh -o BatchMode=yes"`（未显式配置时）避免 SSH 认证交互卡死、只读查询加 `GIT_OPTIONAL_LOCKS=0`，冲突与变更路径采集统一使用 `-z` 零截断；`git/diff` 显式传 `--no-ext-diff --src-prefix=a/ --dst-prefix=b/` 且在原始行中保留 CRLF 的 `\r` 字节并为每个代码块返回稳定 `hash`，`git/stageHunk` / `git/unstageHunk` / `git/discardHunk` 校验 `hunkHash` 后经 `git apply --unidiff-zero --recount` 应用，差异变化时返回 `git.stale_hunk` 防止误操作其他块；`git/generateCommitMessage` 在模型超时、中止或仅输出思考导致空正文时显式报错，不返回空串覆写草稿；Worktree 合回（`git/integrateWorktree`）对受管 `sokami/*` Worktree 的未提交/未跟踪改动在 `merge`/`squash`/`cherry_pick` 前自动无签名提交到临时分支（并在结果返回 `autoCommitted: true`），在 `patch` 时通过临时 `GIT_INDEX_FILE` 直接提取含工作区与未跟踪文件的完整补丁而不改动 Worktree（非受管用户分支仍拒绝脏工作区，未解决冲突一律拒绝）；`git/cleanupManagedWorktree` 在清理前先停 `git fsmonitor--daemon stop`、优先同卷原子 `rename` 到 `<commonDir>/sokami-trash/` 并异步后台清空、`--force` 清理前自动记录可恢复备份引用 `refs/sokami-backup/<branch>`，并内置 6 步 Squash 感知合入检测级联（`same_commit` → `ancestor` → `no_added_changes` → `trees_match` → `merge_adds_nothing` → `patch_id_match`）与原子 CAS `update-ref -d` 安全删枝（`squash`/`cherry_pick` 合回后无需 `forceDeleteBranch` 也可可靠清理）；受管 Worktree 默认创建在主仓同卷兄弟池 `<dirname(mainRoot)>/.sokami-worktrees/<projectId>/<shortId>`（兼容历史 `<dataDir>/worktrees` 清理），分配 `10000..=19999` 确定性 `hashPort`，并支持 `.worktreeinclude` 按 COW + 保留 `mtime` 复制被忽略的本地配置与缓存文件；先以无工作区 `git merge-tree --write-tree` 预检冲突，失败回滚使用 `--literal-pathspecs`、16 KiB 路径分片、文件/目录互换拓扑连通分量与 Windows 纯大小写改名 `(dev, ino)` 及磁盘真实大小写校验（覆盖 `squash` 与 `patch`），仅还原该次操作实际写入且未被后续改动的路径；保留冲突或回滚/`--abort` 失败时停留在 `targetBranch`（保留 `SQUASH_MSG` 并在返回 `message` 说明），不切回原分支串污；移除 Worktree 时自动以 `commonDir` 作为工作目录，避免 Windows 目录占用锁。
- 远程/程序化 RPC 契约：`git/createManagedWorktree` 供远程客户端或上层插件按需直接申请受管 Worktree（桌面端默认经 `subagents/createWorktreeSession` 一步创建并绑定会话）。
