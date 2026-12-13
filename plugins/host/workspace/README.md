# @sokami/host-workspace

`git/collectWorktreeUsage` 汇总各窗口未保存、离线和待恢复的文档路径，不读取文档正文。

`workspace/setDocumentClaims` 接收本地窗口的未保存文件或待恢复文件路径，按工作副本所有者分别替换。连接中断时保留占用，重连后由窗口重报，明确清空才释放。Git 清理工作树和[删除会话](../../../docs/subsystems/sessions.md#删除)时都检查这些路径。Host 只接收路径，文档正文留在本机窗口。

工作区文件树列举、带乐观锁的安全文本读写、ripgrep 文件名快速搜索与浅层目录监听。

- 依赖服务：`projects`、`tools`、`rpc`（可选接入 `sessions`，用于按 `sessionId` 解析 Git Worktree 与无项目独立会话 `<dataDir>/workspaces/<sessionId>` 根目录，后者在首次列举/写入/监听时自动创建）。
- 安全边界：所有路径操作经 `ctx.tools.validatePath` 与 `ctx.tools.isWithinRoot` 校验，严格限制在已注册项目、会话 Worktree 或独立会话工作区的真实目录内；禁止符号链接/联接点越狱、NTFS ADS、Windows 保留设备名和 UNC 路径。
- `workspace/list` 按目录优先、自然名称和精确名称排序，每页最多 200 条，只返回名称、路径、类型和弱化标记。`total` 给出总数，`next` 为空表示读完。续页仍需传入原目录与过滤条件。目录版本变化时 `offset` 回到 0，客户端替换旧页。分页缓存最多 32 个目录、合计 50 万个名称，首次扫描不逐文件查询大小和修改时间。 每页的 `directoryVersion` 标识目录本身，使用路径、设备、文件编号、修改时间和状态变更时间生成。分页游标还区分过滤条件。
- 读写编码：复用 `@sokami/text-io` 保持原文件 UTF-8 BOM 与 CRLF/LF 行尾，`readFile` 与 `writeFile` 均经 `lstat` + `O_NOFOLLOW` + `fstat` 分块有界读取（上限 `maxReadBytes`，默认 2 MiB），`writeFile` 同时校验保存前文件与待写入字节数不超过 `maxReadBytes` 防止自锁；编辑器必须提供读入时的规范绝对路径 `expectedPath`、原格式 `format` 与 `version`（文件字节 SHA-256 或已确认不存在）。路径变化拒写，内容或存在性不符返回含 `diskVersion` 和磁盘正文的冲突。同一规范路径的编辑器、文件工具和检查点写入共享进程内锁。确认覆盖时仍复核用户看到的版本，文件被删除后需明确选择重新创建。
- `workspace/watch` 按连接替换该工作区的目录集。每个工作区的所有窗口共用 64 个目录名额，同一目录只计一次。旧监听关闭完成后才分配新名额，断线重连和工作区重新定位时同样适用。先保留根目录，再按各窗口提交的顺序轮流分配，编辑器所在目录应排在展开的树节点前。返回 `watched` 只含 Chokidar 已就绪的目录。`versions` 按相对路径给出就绪后采样的目录版本，读取不到时值为 `null`。`workspace/watchFailed` 通知窗口移除因超额或异常失效的目录，下次提交目录集时重新申请。`workspace/unwatch` 和断连只释放当前连接的请求。
- 监听策略：仅对前端已展开目录与当前打开编辑器的父目录建立 `chokidar` 浅层监听（`depth: 0`），按完整路径段过滤越界路径（兼容 `..*` 文件名），绝不递归全量监听 `node_modules` 等大目录；按 120ms 防抖批量推送 `workspace/changed` 通知（携带 `projectId` 与可选 `sessionId`）。
- 独立会话使用 `workspace/exportSession` 导出到已有空目录。先在目标旁创建临时目录并逐项复制，保留符号链接，拒绝源与目标重叠。复制错误或取消不写入选定目录。发布前重新核对目标目录身份及空状态。POSIX 通过重命名整体替换，Windows 先移开原空目录再切换，失败时尝试恢复原目录。回移受阻时错误中列出原目录的保留位置。
- `ctx.sessions.registerWorkspaceExporter` 复用同一导出流程处理[导出后删除](../../../docs/subsystems/sessions.md#删除)。单独调用导出不会删除原工作区。会话服务在导出后和清理源目录前两次核对用户选择的目标、实际路径、根目录身份、完整目录版本与内容。文件不能与原件共用同一个文件实体。链接逐跳核实，外部引用不能依赖会话临时数据。无法证明副本独立时保留源目录。
- 暂存阶段逐项登记独占创建的文件和目录。失败清理只移除身份仍匹配的文件和已空目录。发现被替换的目录、被改写的文件或其他程序新增的内容时，保留暂存目录并通过 `details.retainedPath` 提供位置。

`workspace/readFile` 在合法工作区内区分 `text`、`binary`、`too_large` 和 `missing`。文件消失时返回原相对路径和规范绝对目标，工作区不可访问与实际读取失败仍返回错误。

保存会在临时文件就绪后、每次替换前重查目标与磁盘版本。若此时外部编辑器写入了新内容，重新读取后返回冲突，保留工作副本。目标原先不存在时使用[仅新建模式](../../../packages/text-io/README.md)，避免覆盖刚刚重建的文件。

## 文件名检索

`workspace/findFiles` 与 [`reference/listFiles`](../references/README.md) 通过同一工作区服务解析项目、工作树或独立会话的真实根目录。文件树仍按目录列举，保留被忽略文件的可见性。两个检索入口共用相对路径、浅层监听和失效处理。快速打开只返回文件，引用也能下钻到含有可见文件的目录。

Host 首次检索启动独立 Worker。相同根目录的并发请求只启动一次 ripgrep，按 NUL 分隔读取完整路径，遵循忽略文件并排除 `.git`、`.references` 和 `node_modules`。索引在 Worker 内维护，SQLite 内存表记录路径到排序数据的对应关系。每次查询只保留最相关的前 K 项。查询取消时停止该请求的排名，最后一位使用者离开 350 ms 后终止尚未完成的扫描。

缓存按最近使用顺序保留至多 6 个根目录，路径、SQLite 记录和排名数据合计估算上限 320 MiB，不等于进程 RSS 上限。Worker 批量写入索引，每 4,096 项共用一组字符位图、文件名偏移、可见性与空查询分数。查询先用位图排除肯定不匹配的路径，再按原规则评分。删除文件或子目录时释放对应路径引用，索引到期时关闭数据库，连续 30 秒没有查询则退出 Worker。新增文件、忽略规则改变、Agent 报告工作区改动或项目重新定位时，废弃受影响的索引。没有监听的外部改动在下次刷新或 30 秒有效期结束后的查询中发现。

传入 `preview: true` 可以先取正在构建的索引结果。返回 `partial: "indexing"` 时，同一个查询再请求一次并省略 `preview`，即可等待现有扫描完成。达到内存预算或 30 秒扫描时限分别返回 `partial: "budget"`、`partial: "timeout"`，可用 `refresh: true` 重新枚举。只有 `truncated: true` 而未返回 `partial` 时，表示索引完整且命中超过返回条数。进程启动失败或异常退出按错误返回。

写入文本遇到容量限制时，`workspace.io_failed` 的 `details` 给出 `reason`（`diskTooLarge` 或 `contentTooLarge`）、`sizeBytes` 和 `maxBytes`。空间不足或系统拒绝替换文件时，`reason` 分别为 `diskFull`、`blocked`。其他磁盘错误保持通用失败。
