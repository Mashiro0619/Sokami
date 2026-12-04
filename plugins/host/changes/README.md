# @sokami/host-changes

Host 插件 `changes` 负责每轮工作区改动的双轨追踪、按内容寻址的持久化快照、结构化差异计算，以及带冲突检测与覆盖前备份的可反悔撤销/恢复。

- 包名 `@sokami/host-changes`，导出的 `name` 是 `"changes"`，提供服务 `ctx.changes`。
- 依赖的服务：`storage`、`rpc`、`sessions`、`tools`、`platform`。
- 双轨合并：
  - **Git 轨**：在轮次首个写入/执行工具运行前懒加载拍摄私有索引树快照，在 `sessions/turnFinishing` 拍摄结束树快照并用 `--no-renames` 对比；显式隔离 `core.hooksPath`、`core.splitIndex`、`core.fsmonitor`、`core.autocrlf`、`lfs.storage` 与 `GIT_QUARANTINE_PATH`，在轮始与轮末收集并经 `GIT_CONFIG_COUNT` 全量禁用 `filter.*` / `filter.lfs.*`（含 `required=false`、大小写敏感/带点/含 `=` 子节名，失败闭环），不触碰原仓库 `.git/`。写树使用 `--attr-source=<emptyTree>` 与 `-c core.attributesFile=<NUL>` 保真未跟踪/轮前脏文件原始字节（含 CRLF 与 `working-tree-encoding`）；冻结 `base-index` 按变动路径分片查询并经 `git check-attr --stdin -z` 识别过滤/LFS 属性（配合 LFS 指针校验防写回指针）；仅对继承自 `base-index` 的 blob 按 `--attr-source=<startTree/endTree>` 经 `git cat-file --filters --path` 还原历史换行/编码格式（失败闭环不回退未过滤字节），`after` 优先经 `lstat` 读取普通文件原始字节，blob 缺失/读取失败或穿越符号链接一律 fail-closed 记为 `incomplete` 或 `oversized`。
  - **文件工具轨**：通过 `ctx.tools.addPreExecuteHook` 在 `edit`/`write` 写盘前捕获原字节，规范化 Windows `\\?\<drive>:\` / `\\?\UNC\` 扩展前缀并展开多层 8.3 短路径；仅记录在首个非 `write`/`edit` 变更工具（如 `shell`）执行前捕获的基线（`beforeExternalMutation`），并与 Git 轨按规范绝对路径去重合并（保留 `oversized` 标记防止 LFS 指针覆写）。
- 持久化与清理：元数据存入 SQLite（`changes_turn`、`changes_file`、`changes_action`，迁移 `0002` 修复工作区内旧版 `..*` 与 POSIX 冒号文件名如 `a:b.txt`，并将越界及 Windows NTFS ADS 旧版 `git`/`both` 快照标记为不可撤销），原始字节按 SHA-256 存于 `<dataDir>/changes/<sessionId>/`（单文件默认上限 2 MiB、`Config.maxFileBytes` 最大 16 MiB，单会话上限 256 MiB）。撤销/恢复双阶段按完整路径段校验记录的真实工作区根（兼容既有 junction 与盘符根，拦截后续根目录/祖先目录重定向、符号链接及 Windows NTFS ADS）。删除会话经 `sessions/deleted` 自动清理，启动时清理孤儿目录。
- 可反悔 Undo / Redo：默认校验磁盘 SHA-256，内容不符返回 `conflict` 且不动文件；传入 `force: true` 时先将磁盘当前内容备份至内容库（记入 `override_hash`）再写回，后续 Redo 可完整还原被覆盖的磁盘字节；若备份失败（如超限或写盘 I/O 错误），则拒绝覆写该文件、返回 `outcome: "unavailable"` 且不影响同批其他文件；阶段 2 通过 `try/finally` 确保已落盘项的状态更新、上下文消息写入（`source: "workspace-changes"`）与 `changes/updated` 通知一致提交。
- RPC 方法：`changes/list`、`changes/listSession`、`changes/diff`、`changes/undo`、`changes/redo`；通知：`changes/updated`、`changes/pruned`（会话原地编辑追加 `session.rewound` 时自动清理被抹除轮次的改动记录并通知桌面端同步）。
