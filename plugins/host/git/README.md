# @sokami/host-git

完整 Git 工作流 Host 插件：状态查询、文件与代码块（Hunk）级暂存/取消暂存、丢弃修改、AI 生成提交说明、提交、分支切换/创建、远程拉取/推送与 Git Worktree 管理。

- 依赖服务：`projects`、`models`、`settings`、`rpc`。
- Windows 加固：所有 `git` 调用显式关闭路径引号转义（`-c core.quotepath=false`）、禁用终端密码弹窗（`GIT_TERMINAL_PROMPT=0`）、只读查询加 `GIT_OPTIONAL_LOCKS=0`；代码块暂存/取消暂存经 `git apply --cached --unidiff-zero --recount` 精确写入索引；移除 Worktree 时自动以 `commonDir` 作为工作目录，避免 Windows 目录占用锁。
