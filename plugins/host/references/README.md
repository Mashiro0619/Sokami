# @sokami/host-references

Host 插件：为输入区的 `@` 模糊引用提供有界项目文件/目录索引（上限 50,000 条、自动跳过 `.git`/`node_modules`/`dist` 等忽略目录、stale-while-revalidate 缓存、支持 `@dir` 下钻与分段模糊打分）及基于 `sessions_summary` 的会话搜索。

## 协议（`./protocol`）

| 方法 | 说明 |
|---|---|
| `reference/listFiles` | 模糊搜索项目内文件与目录，支持 `dirPrefix` 钻取 |
| `reference/listSessions` | 按标题模糊搜索其他会话摘要 |
