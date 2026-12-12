# @sokami/host-tool-files

内置文件读写与代码检索工具插件，往 `ctx.tools` 注册 6 个结构化编程工具：

`write` 和 `edit` 与桌面保存、检查点恢复共用 [Host 的文件写入队列](../../../packages/text-io/README.md)。排队后重新确认目标路径，临时文件就绪后在每次发布前核对路径、内容哈希与取消状态。新建文件时若目标已出现则停止。写入成功后，`details.beforeWriteHash` 和 `details.writtenHash` 分别记录写入前后的 SHA-256，前者为 `null` 表示此前没有文件。Host 用它们识别同轮多次写入之间的外部修改。

检索按完整记录流式处理。目录搜索先排除受保护路径，再对可见结果计算匹配和输出上限。命中上限或有无法解码的内容时提示搜索不完整。文件名以 NUL 分隔，保留首尾空格，含换行的文件名使用 JSON 转义。

| 工具 | 并发 | 说明 |
|---|---|---|
| `read` | `shared` | 1-based 分页读取文本文件（带行号）；自动识别 PNG/JPEG/GIF/WebP 图像并在模型支持视觉时按上限经 `ctx.resources` 缩放返回 |
| `list` | `shared` | 有界目录遍历，默认跳过 `.git`/`node_modules`/`dist`/`out` |
| `glob` | `shared` | 基于内嵌 `@vscode/ripgrep`（`rg --files --hidden`）的高速文件模式匹配，包含 `.gitignore`/`.github/**` 等无害点文件并严格过滤 `.git`/`.sokami` 与受保护凭据文件 |
| `grep` | `shared` | 基于内嵌 `@vscode/ripgrep`（`rg --json --hidden`）的内容检索，支持正则/字面量/上下文行/glob 过滤，包含无害点文件并严格过滤受保护文件 |
| `write` | `exclusive` | 原子写入 UTF-8 文件并自动创建父目录 |
| `edit` | `exclusive` | 原子精确替换（扁平必填 `path`/`oldText`/`newText`，可选 `replaceAll`），支持精确→行归一化模糊回退，保留原文件 UTF-8 BOM 与 CRLF/LF，返回 unified diff |
