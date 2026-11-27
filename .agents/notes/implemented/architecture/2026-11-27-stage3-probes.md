# Stage 3 Phase 0 技术探针实测结论

- **日期**：2026-11-27
- **环境**：Windows 11, Node `v24.22.2`, pnpm `12.21.0`, React `19.3.1`, Zod `4.6.7`
- **探针目录**：`F:\work\sokami\stage3-probes\`（不入库）

## 1. MCP 客户端 SDK 选型

- 实测安装 `@modelcontextprotocol/client@2.4.0`（对比全量 `@modelcontextprotocol/sdk@1.32.2`）。
- `@modelcontextprotocol/client@2.4.0` 仅拉取 13 个轻量依赖，包含 `zod@^4.2.0`（与 Sokami `zod@4.6.7` 零版本分裂）、`cross-spawn@^7.0.5`（原生支持 Windows `.cmd`/`.bat` 启动）、`pkce-challenge@^5.0.0`、`jose@^6.1.3`、`eventsource@^3.0.2`。
- Node 24.22.2 ESM 直接导入验证通过：
  - `@modelcontextprotocol/client`: `Client`, `StreamableHTTPClientTransport`
  - `@modelcontextprotocol/client/stdio`: `StdioClientTransport`
- **结论**：`@sokami/host-mcp` 精确锁版本采用 `@modelcontextprotocol/client@2.4.0`，并在 Stdio 启动后立即将子进程 PID 绑定至 `@sokami/process-tree` 的 Win32 Job Object，保证断开/崩溃零孤儿进程。

## 2. SQLite FTS5 中英混合检索与 CTE 性能

- 实测在 `node:sqlite` (`DatabaseSync`) 构造 10,000 条中英混合消息 + `tool_output` 文档，使用 `tokenize = 'unicode61 remove_diacritics 2'` 搭配 `cjk_bigrams` 辅助列与 CTE 先 `ORDER BY rank LIMIT 20` 方案：
  - 10,000 条批量写入：**65.5 ms**
  - 2 字中文查询（`"审批"`、`"分屏"`）：**0.21 ~ 0.59 ms**
  - 4 字中文查询（`"权限审批"`）：**0.61 ms**
  - 中英混合查询（`"Win32 权限"`）：**0.11 ms**
  - 英文/代码标识符查询（`"host-tools"`）：**4.87 ms**
- **关键实测发现**：当查询命中 `cjk_bigrams` 辅助列时，外层 `JOIN` 无法让 FTS5 `snippet()` 对原 `content` 列插入高亮标记。因此检索采用**两段式设计**：FTS5 CTE 负责亚毫秒级 `bm25()` 召回与排序，随后由宿主读取原文本并基于查询词精确截取片段、插入 `\uFDD0` / `\uFDD1` 零冲突高亮标记，确保中英混合高亮 100% 准确。

## 3. UI 与解析依赖版本核对

- `cmdk@1.1.1`：`peerDependencies` 为 `react: ^18 || ^19`，兼容当前 React `19.3.1`。
- `htmlparser2@12.0.0`：纯 JS 流式 HTML 解析器，无浏览器依赖，用于 `web_fetch` 的轻量 HTML → Markdown/Text 转换。
- `yaml@2.9.1`：标准 YAML 1.2 解析器，配合 Codex 风格单行未引号冒号修复，用于 Skills 与 Memory Frontmatter 解析。
