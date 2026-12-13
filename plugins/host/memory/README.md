# `@sokami/host-memory`

记忆蒸馏在模型返回用量时立即交给会话服务登记，后续解析失败或内容未被采用也保留已经发生的消耗。删除会话后不重建该会话。

Sokami 的透明 Markdown 分层记忆插件，内置防复活墓碑（Anti-Resurrection Tombstone）与可选后台提炼流水线。

## 磁盘透明布局与安全边界

- **全局记忆**：`<dataDir>/memory/`（`MEMORY.md` 简洁索引 + `<slug>.md` 主题文件）。
- **项目记忆**：`<dataDir>/projects/<projectId>/memory/`（与用户 Git 仓库分离，零污染）。
- 所有读写均强制拒绝符号链接/Junction 逃逸与路径穿越。

## 核心机制

- **常驻索引 + 变更刷新 + 全量检索**：`ctx.sessions.registerContextSource("memory-index", { refreshWhenChanged: true })` 注入全局 + 项目 `MEMORY.md`（每份硬限 160 行 / 6 KiB），并在记忆增删改时同步到 `@sokami/host-search`（`search-index.db`）；模型通过 `memory_list` / `memory_search`（FTS5 + 可选远程 `/v1/embeddings` 混合加权 RRF，突破 160 行上限）/ `memory_read` / `memory_save` / `memory_delete` 按需操作（子 Agent 同样声明 `memory_save` / `memory_delete` 以共享 Prompt Cache 工具前缀，但在 `execute()` 中硬拒绝写入 `outcome: "denied"`）。
- **防复活墓碑**：删除任一记忆即向 SQLite 表 `memory_tombstone` 写入 `(scope, project_id, slug, content_hash)`；后台提炼同时在提示词约束与落盘前哈希校验两层拦截已删记忆复生；用户可在设置页查看或清除墓碑。
- **可选后台提炼**：设置 `memory.distillationEnabled` 默认关闭（Opt-in），跳过 `kind === "subagent"` 子会话并排除已被 `session.rewound` 裁掉的历史事件；提炼提示词附带现有 `MEMORY.md` 索引以避免重复覆盖，`maxOutputTokens` 设为 `4096`；亦支持随时在界面手动触发对当前会话的提炼。
- **提炼进度**按活动消息顺序分批，每批最多 16,000 个 UTF-16 码元。长消息按完整字符拆分，所有片段完成才推进该条进度。响应未正常结束、正文无效或任一记忆保存失败时，保留已写入主题，下次从未确认消息重新提炼。删除会话、回退历史或重试轮次都会取消旧请求并拒收迟到结果。
- 模型请求只需要最新的目录内容。冷读先按修改时间和主题名排序，最多解析 160 个主题的正文。剩余主题计入省略数和搜索保留范围，完整列表和全文同步仍遍历所有主题。
- 完整列表和搜索同步分段让出 Host。启动和索引重建在后台扫描；`memory_search` 与 `search/queryMemories` 等待所查范围的同步，共用同一进行中的扫描。只有成功入库的文件才记为已同步。扫描期间写入或删除会重查该范围，取消单次查询不影响其他等待者。文件暂时不可读或索引失败时，本次搜索报告错误，下次查询重试。
- 大目录最多保留 8 个只读目录监听，复用时重验路径、可见主题和索引文件的身份与时间戳。写入、删除、显式刷新和目录变化使缓存失效。监听不可用时重新扫描，漏掉的外部变更在 30 秒后的下一次读取重新核对。服务卸载时释放监听。主题摘要缓存独立限制为 4,096 条。标题与说明合计超过 2,048 个 UTF-16 单元时不缓存该条。目录省略数按符合命名规则的普通主题文件统计，临时读失败不会被当作文件已删除。
