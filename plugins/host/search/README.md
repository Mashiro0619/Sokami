# `@sokami/host-search`

独立衍生 SQLite FTS5 全文检索插件（`<dataDir>/search-index.db`），支持中英混合分词（Unicode61 + CJK Bigram）、工具输出封顶索引（16 KiB 头尾截断）、增量事件同步与面向模型的 `session_search` 动态工具。

## 职责

- 维护独立衍生数据库 `<dataDir>/search-index.db`（`application_id = 0x534B4D53`，`user_version = 6`，WAL 模式），不修改主库 `sokami.db`；若索引损坏或版本不匹配自动重建。
- 在 FTS5 索引列中自动分离中英/数字黏连边界（如 `在独立worktree里`）且保留原文用于高亮摘要；所有非保留英文/数字词元（含单字如 `6`）均支持词首前缀匹配，标题额外支持 Unicode 大小写不敏感子串兜底匹配；高亮边界对齐词首前缀语义，避免正文单词内部字母被误染；多词查询优先匹配单条消息（精确 AND），零命中时自动回退至同会话跨消息共现检索（仍严格遵守项目范围与 `excludeTurnId` 隔离）。
- 启动后按每批 20 个会话异步分片回填，不阻塞 Host 启动；监听 `sessions/eventAppended` 与 `sessions/deleted` 实时增量更新（含首条消息默认标题入库与归档状态同步），并在全量与增量索引中排除 `session.rewound` 裁掉及被 `retryOf` 取代的废弃轮次。
- 通过 `ctx.tools.registerDynamicProvider` 注册受 `search.modelToolEnabled`（默认 `true`）控制的 `session_search` 只读工具，自动过滤调用方当前进行中的 `turnId`，默认 `includeArchived: false`、`includeSubagents: false`（支持按需传参开启）。
- 暴露 RPC：`search/query`（支持 `projectId`、`sessionId`、`includeToolOutputs`、`includeArchived`、`includeSubagents`、精细 `kinds` 过滤与 `hasMore` 标志）、`search/rebuild`、`search/status`；每条命中同时提供单行 `snippet` 与保留换行的多行 `preview`（均以 `\uFDD0`/`\uFDD1` 非字符哨兵包裹高亮区间），同会话跨消息共现回退命中标明 `matchMode: "session"`。
