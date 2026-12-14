# `@sokami/host-search`

独立衍生 SQLite FTS5 全文检索插件（`<dataDir>/search-index.db`），支持中英混合分词（Unicode61 + CJK Bigram）、工具输出封顶索引（16 KiB 头尾截断）、增量事件同步与面向模型的 `session_search` 动态工具。

## 职责

- 本地 `search/query` 命中可定位的消息或工具输出时返回 `itemId`，用于在 `session/readWindow` 直接读取命中项。标题没有条目 ID，远程仍限制在消息和标题。

- 已配对远程设备只能通过 `search/sessionMessages` 提交 1–200 字符的查询。最多返回 40 条当前未归档主会话的标题、用户消息或助手正文命中，只含会话、轮次、消息 ID 和短摘录。结果的 `indexing` 表示回填尚未完成，`hasMore` 表示超出显示上限。工具输出、记忆、检索配置和本地 `search/query` 不对远程开放。

- 维护独立衍生数据库 `<dataDir>/search-index.db`（`application_id = 0x534B4D53`，`user_version = 8`，WAL 模式），不修改主库 `sokami.db`；版本 7 升级在事务内保留旧版索引独有的工具正文，失败时保留原库。损坏后重建只能恢复仍有事件或资源的内容。
- 标题子串补查使用只含标题的时间索引 `idx_search_raw_title_order`。已有索引库首次打开时补建，保留会话进度和工具正文。查询按时间倒序逐行检查，匹配数足以判断 `hasMore` 后停止，避免读取和排序全部消息正文。
- 全文索引升级为 `porter unicode61 remove_diacritics 2` + 无内容 `trigram`（加权 RRF 融合词干与中段子串召回）+ `fts5vocab` Levenshtein 拼写纠错兜底（`len >= 5`、`dist <= 2`），同时保留 CJK Bigram 精确短语、标题子串回退、同会话跨消息共现检索与代码围栏安全摘要（自动闭合未闭合的 ` ``` `）。
- 工具输出以 `(session_id, handle_id)` 定位。`tool.result` 提交后按会话顺序读取已授权的资源并核对 SHA-256，分叉共享同一不可变资源，重试、回退和删除会作废在途读取并撤下过期的全文、分块与召回行。索引丢失或回填中断后从活动事件重建。旧版只有索引副本的结果若已丢失，无法从预览恢复。
- 通过 `ctx.tools.registerOutputIndexer` 对超过 4096 字节的大工具输出做无损代码围栏分块（`search_tool_chunks`）与缩进感知行单元（`search_tool_units`）索引，附带 JSON/日志统计形态摘要与按会话 Lost-Bet 熔断器；提供 `tool_output_search` 动态工具支持检索与字节游标顺序翻页，并在上下文压缩后通过 `post-compaction-recall` 上下文源按当前用户输入做 `λ = 0.7` MMR（2048 B 预算）推式召回。
- 索引全部透明 Markdown 记忆（`search_memories_fts` + 可选 OpenAI 兼容远程 `/v1/embeddings` 加权 RRF 混合检索，设置项 `search.embeddingBaseUrl` / `search.embeddingModel` / `search.embeddingApiKey` 默认关闭），暴露 `search/queryMemories` RPC 供 `@sokami/host-memory` 的 `memory_search` 工具与桌面端调用。远程向量补建与检索共用范围条件，每批最多 32 条。项目查询只发送该项目的记忆，全局查询只发送全局记忆，混合查询在没有项目身份时只包含全局记忆。
- 启动先比对主库各会话末尾事件序号与索引库的已提交进度。只重建缺口、待补工具结果和中断的会话，并清理主库已删除的会话。空会话也记录进度。普通增量写入与进度一起提交，手动重建遍历全部会话。
- 手动全量重建时，先在同一事务内重建文档 Porter 索引、用 [FTS5 delete-all](https://www.sqlite.org/fts5.html#the_delete_all_command) 清空无内容的 trigram 索引、清空文档投影并使会话进度失效。事务失败时保留原索引。事务提交后按页回填，进程中断后依据进度恢复。该操作保留记忆、工具原文及分块表，工具结果仍按会话活动历史核对。普通启动和单会话修复只处理受影响的会话。
- 回退、重试和分叉先隔离受影响的会话，再按控制事件确定有效范围。读取控制事件时按序号分段，即使某一段没有命中也让出 Host 线程，继续检查后面的区间。这样没有回退记录的长会话也能在回填期间响应前台请求。
- 每页读取最多 64 条、512 KiB 正文，单条超限单独处理。每页之间让出 Host 线程，长重建期间由临时 Worker 做被动 WAL 检查点，业务写入仍在原连接。完成前复核新增事件，并在同一事务内更新活动工具结果、待补标记和会话进度。中断后从受影响的会话起点重建。
- `search/status` 与 `search/rebuild` 用 `indexing` 表示正在回填。回填或工具正文补建失败时 `ready` 为假。失败会话的未完成文档保持隐藏，其他会话仍可搜索。
- 通过 `ctx.tools.registerDynamicProvider` 注册受 `search.modelToolEnabled`（默认 `true`）控制的 `session_search` 只读工具，自动过滤调用方当前进行中的 `turnId`，默认 `includeArchived: false`、`includeSubagents: false`（支持按需传参开启）。
- 暴露 RPC：`search/query`（支持 `projectId`、`sessionId`、`includeToolOutputs`、`includeArchived`、`includeSubagents`、精细 `kinds` 过滤与 `hasMore` 标志）、`search/rebuild`、`search/status`；每条命中同时提供单行 `snippet` 与保留换行的多行 `preview`（均以 `\uFDD0`/`\uFDD1` 非字符哨兵包裹高亮区间），同会话跨消息共现回退命中标明 `matchMode: "session"`。
