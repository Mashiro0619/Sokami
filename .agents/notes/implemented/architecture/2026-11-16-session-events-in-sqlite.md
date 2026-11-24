# Agent Note: 会话事件存 SQLite

Status: implemented

## 问题

会话的历史是一串仅追加的事件，它是会话状态的唯一事实来源：界面显示的、发给模型的，都从它重建。这串事件存在哪里有两种成熟的做法：每个会话一个 JSONL 文件作事实来源，另用索引支撑列表与检索（Codex、DSH）；或者事件直接存进数据库的表里。旧稿选了后者，但没有留下与前者的对比。

## 决策

事件存在 SQLite 的 `sessions_event` 表里，和会话摘要 `sessions_summary`（投影）、草稿 `sessions_draft` 在同一个库 `data/sokami.db`。三张表归 Host 插件 `sessions`。

- 追加事件只有一个入口，`sessions` 的 `store.write()`。它在一个事务里分配序号、插入事件、把这批事件作用到摘要上、把摘要整行写回：事件和摘要一起成功，或一起不发生。
- 序号 `seq` 在每个会话里从 1 起连续，主键是 `(session_id, seq)`。
- 读一个会话就是按主键读出它的全部事件，逐条校验，再折叠：订阅时折叠成轮次与条目，发送和重试时折叠成请求的历史。没有“取某个序号之后的事件”的查询，`session/subscribe` 的 `afterSeq` 只让响应变小，读出的仍是全部事件。
- 删除会话在一个事务里删掉它的事件、摘要和草稿。
- 只有 Host 进程读写这个库。

表结构与规则在[存储](../../../../docs/subsystems/storage.md#会话事件)，事件类型与不变量在[会话](../../../../docs/subsystems/sessions.md)，实现在 [Host `sessions` 的 README](../../../../plugins/host/sessions/README.md#数据)。

理由：

- 事件和投影一起成功或一起不发生。追加一条事件并更新会话的标题、状态、最后活动时间是一个事务，重开时不需要扫描文件来修复索引。
- 按会话读取从主键的索引进入，不需要另建索引。
- 只有一个写入者。JSONL 的主要好处是可以被多个进程追加、被外部工具直接读；Sokami 只有 Host 写，界面经 Host 读。
- 少一种持久格式。不需要另外设计文件命名、写入锁、压缩、格式版本和文件迁移。

## 参考实现

路径相对 `.references/`。Codex 的提交是 `ee344ca`，DSH 的提交是 `39163dd3`。

- `codex/codex-rs/rollout/src/`：Codex 以每个会话一个 rollout JSONL 文件为事实来源（`recorder.rs`、`rollout_file_name.rs`）。围绕这些文件另有：仅追加的会话名称索引 `session_index.jsonl` 及其锁文件（`session_index.rs`，文件头注明写入者必须共用同一套文件锁协议）、从文件末尾向前扫描 JSONL 的 `reverse_jsonl_scanner.rs`、写入锁 `writer_lock.rs`、压缩 `compression.rs`，以及一个 SQLite 状态库，初始化时按需从 rollout 回填元数据（`state_db.rs`）。
- `dsh/packages/session/`：DSH 的持久化是一个可替换的 seam，随产品交付的后端是 JSONL（`session-persistence-jsonl`）；投影和投影缓存是单独的包（`session-projection`、`session-projection-cache`）；会话文件格式的每次升级各有一个迁移包（`session-format-v0-to-v1` 到 `session-format-v3-to-v4`）。

两个项目都为“文件是事实、索引是派生”付出了额外的机制：锁、回填、缓存、格式迁移。

## 验证

v0.1.0 验收时（2026-11-24）用应用自己的代码测了一个很长的会话。运行时是 Electron 45.3.2 内嵌的 Node 24.22.2，SQLite 3.53.4；连接由 Host `storage` 的 `openDatabase()` 打开（WAL，`synchronous = NORMAL`，页 4096 字节），事务经真实的 `StorageService`，读写经 `sessions` 真实的 `createSessionStore()`、`decodeEvent()`、`foldContent()`、`historyMessages()`。数据库是应用正常退出后留下的 `sokami.db` 的复制品。会话由脚本经 `store.write()` 写入，事务的划分与服务相同：2000 个轮次，每个轮次一次接受（三条事件）、一次结束（两条事件），十分之一的回复是 64 KB，其余 2 KB。写完后这个会话有 10 001 条事件，正文共 17.7 MB。脚本与输出在 `F:\work\sokami\w09-wrap\`（`m2-open.mjs`、`m2-open.log`）。下面是第一次运行的数字；第二次运行（`m2-open-2.log`）里读的各项相差不到 10 毫秒。

写入，单位毫秒：

| 操作 | 次数 | p50 | p99 | 最大 |
|---|---|---|---|---|
| 接受一条消息：三条事件加摘要 | 2000 | 0.044 | 1.9 | 11.8 |
| 轮次结束，2 KB 的回复 | 1800 | 0.052 | 0.65 | 11.3 |
| 轮次结束，64 KB 的回复 | 200 | 0.26 | 11.2 | 11.3 |

写入没有随会话变长而变慢：第二次运行比较了头尾各十分之一，接受一条消息的中位数开头是 0.062 毫秒，末尾是 0.049 毫秒。

读这个会话，每项 20 次，单位毫秒：

| 操作 | p50 | 最大 |
|---|---|---|
| 读出并校验全部事件（`store.events()`） | 118 | 137 |
| 折叠成 2000 个轮次（`foldContent()`） | 1.6 | 10.6 |
| 把折叠的结果序列化，12.2 MB | 13 | 20 |
| 打开会话：以上三步连着做 | 135 | 157 |
| 带 `afterSeq` 回到会话，响应里只有 1 个轮次 | 124 | 135 |
| 发送之前构建历史：`store.events()` 加 `historyMessages()` | 118 | 128 |

- “打开会话”是 `session/subscribe` 在 Host 这一侧的代价。序列化用 `v8.serialize()` 代替端口上的结构化克隆，是近似。界面那一侧（反序列化、渲染 2000 个轮次）没有测：对话记录不做虚拟列表（[桌面 `conversation` 的 README](../../../../plugins/desktop/conversation/README.md)），而桌面前端之后要重做。
- 118 毫秒里大部分是 SQLite 读出 17.7 MB 的正文：不经应用代码直接执行同一条语句是 92 毫秒（[SQLite 在 Host 进程内同步调用](2026-11-16-sqlite-in-host-process.md#验证)），其余是逐条 `JSON.parse` 与校验。

存储层其余的读，同一个会话：

| 操作 | p50 | 最大 |
|---|---|---|
| `lastSeq()`、`summary()`、`firstUserMessage()`、对第一个轮次的 `hasTurn()`（各 2000 次） | 不到 0.01 ms | 0.13 ms |
| `summaries()`，库里 12 个会话（200 次） | 0.026 ms | 0.073 ms |
| `titleMarks()`（200 次） | 6.0 ms | 9.8 ms |
| `hasTurn()`，最后一个轮次或不存在的轮次（各 200 次） | 6 ms | 9.6 ms |
| `remove()` 删除这个会话（1 次） | 19 ms | — |

`EXPLAIN QUERY PLAN` 对 `store.ts` 里读取和删除 `sessions_event` 的六条语句给出的都是 `SEARCH sessions_event USING INDEX sqlite_autoindex_sessions_event_1 (session_id=?)`（取最后序号的那条是 `COVERING INDEX`），没有对这张表的 `SCAN`。`sessions_summary` 按会话取是主键的 `SEARCH`；取全部会话是 `SCAN`，它本来就要全部的行。

同一份数据上另外确认：10 001 条事件的 `seq` 是 1 到 10 001，没有空洞；库里的摘要行等于 `foldSummary()` 对全部事件算出的结果。删掉这个会话并做完检查点之后文件还是 20.1 MB。

## 曾考虑的替代方案

**每个会话一个 JSONL 文件作事实来源，SQLite 只做索引。** 这是 Codex 和 DSH 的做法。落选原因：事件文件与索引是两处存储，两者之间总有不一致的窗口，需要扫描、回填和锁来修复，“参考实现”一节列出的就是这些机制；还要多维护一种持久格式。它换来的是多个进程可以共享会话文件、文本工具可以直接查看。前者对 Sokami 不成立，后者用导出弥补，导出还没有排进版本（[路线图](../../../../docs/product/roadmap.md#还没有排进版本的能力)）。

## 后果

- 摘要与事件不会对不上，重开时没有要修复的索引。Host `sessions` 有一条贯穿的测试：一个会话和它中途分出去的一个分叉合起来经过全部十种事件，会话自己还经过一次中途回滚的结束事务、一次卸载、一次被强行结束的 Host，每一步之后摘要行都等于从库里全部事件重算的结果，`seq` 从 1 起连续。被强行结束的 Host 在测试里由复制得到：轮次运行中把 `sokami.db` 与 `sokami.db-wal` 复制到别处再启动。真应用里做过一次：流式过程中 `taskkill /F`，重开后这个轮次是“已中断”（[v0.1.0 的 W07](../../../../docs/versions/v0.1.0.md#w07-会话与对话)）。
- 删除一个会话后库里没有它的事件、摘要和草稿，三者在一个事务里删除，有测试；把删草稿的那一行去掉，测试失败。
- 读一个会话的代价随它的全部事件增长，而且每次都是全部：打开、带 `afterSeq` 回来、发送每一条消息、重试，各读一遍。上面那个会话每次约 0.12 到 0.15 秒，其间 Host 不做别的事，所有会话的模型流都停在那里（[SQLite 在 Host 进程内同步调用](2026-11-16-sqlite-in-host-process.md#后果)）。v0.1 的会话长不到这么大，这是从规则推出来的，不是测出来的：没有压缩，没有被取代的历史全部进请求，历史超过模型的上下文窗口之后轮次以 `model.context_overflow` 失败。v0.2 有了压缩和工具之后这个上限就没有了；表的主键支持按 `seq` 的范围读，从压缩点读起不需要改表。
- `titleMarks()` 和 `hasTurn()` 按 `type`、`turn_id` 过滤，这两列不在索引里：它们沿主键的索引走过这个会话的行，逐行回表，直到找到为止。一万条事件时是 6 毫秒，没有为它们加索引。`titleMarks()` 在自动标题开着时每个以 `completed` 结束的轮次调用一次，标题回来时再调用一次；`hasTurn()` 每次重试调用一次，另外只在停止的出错路径上调用。
- 表是普通的 rowid 表，主键是另一棵索引，读一条事件要先查索引再回表。没有用 `WITHOUT ROWID`，理由在[存储](../../../../docs/subsystems/storage.md#会话事件)。
- 不能用文本工具直接查看、搜索、比较一个会话，排查问题要用 SQLite 客户端。
- 所有会话在一个数据库文件里，文件损坏影响全部会话。进程被强行结束不丢已提交的事务，见上面第一条；操作系统崩溃或断电时的保证是 SQLite 文档给出的，没有在这里测（[存储](../../../../docs/subsystems/storage.md#数据库)）。备份是关闭应用后复制整个数据目录（[备份与导出](../../../../docs/subsystems/storage.md#备份与导出)）。
- 大内容进库会让数据库变大。v0.1 的助手消息最多几十 KB；v0.2 起，附件、命令的完整输出这类大块内容存成资源文件，事件里只放资源 ID 和预览片段（[资源](../../../../docs/subsystems/storage.md#资源v02-起)）。
- 删除会话后数据库文件不会缩小，空出的页留给以后的写入。没有自动 `VACUUM`。
- 多个进程不能直接读写会话数据，这是有意放弃的。出现别的入口（例如命令行）时，它连接同一个 Host，而不是共享文件。
