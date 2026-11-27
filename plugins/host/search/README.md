# `@sokami/host-search`

独立衍生 SQLite FTS5 全文检索插件（`<dataDir>/search-index.db`），支持中英混合分词（Unicode61 + CJK Bigram）、工具输出封顶索引（16 KiB 头尾截断）、增量事件同步与面向模型的 `session_search` 动态工具。

## 职责

- 维护独立衍生数据库 `<dataDir>/search-index.db`（`application_id = 0x534B4D53`，`user_version = 1`，WAL 模式），不修改主库 `sokami.db`；若索引损坏或版本不匹配自动重建。
- 启动后按每批 20 个会话异步分片回填，不阻塞 Host 启动；监听 `sessions/eventAppended` 与 `sessions/deleted` 实时增量更新。
- 通过 `ctx.tools.registerDynamicProvider` 注册受 `search.modelToolEnabled`（默认 `true`）控制的 `session_search` 只读工具，自动过滤调用方当前进行中的 `turnId`。
- 暴露 RPC：`search/query`、`search/rebuild`、`search/status`，命中片段采用 `\uFDD0`/`\uFDD1` 非字符哨兵包裹高亮区间。
