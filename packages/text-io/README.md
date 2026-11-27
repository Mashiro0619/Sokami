# @sokami/text-io

共享的文本格式识别、哈希与原子写盘库，供 Host 插件（`host-tool-files`、`host-changes`、`host-workspace`）复用，不依赖任何第三方运行时包。

## 导出

- `isLikelyBinary(buf, sampleBytes = 8192)`：在前 `sampleBytes` 字节中检测 NUL（`0x00`），判断是否为二进制内容。
- `detectTextFormat(raw)`：识别 UTF-8 BOM（`\uFEFF`）、主导换行符（`"\r\n"` 或 `"\n"`）、是否混合换行符，并返回去除 BOM 后的正文。
- `encodeTextWithFormat(text, format)`：将文本按指定 `hasBom` 与 `eol` 重新编码，避免在 Windows 上无意改写文件原有的 BOM 或 CRLF/LF。
- `sha256Hex(data)`：计算字节或 UTF-8 字符串的 SHA-256 十六进制摘要。
- `atomicWriteBytes(targetPath, data)` / `atomicWriteUtf8(targetPath, content)`：先创建父目录并写入同目录临时文件，再执行重命名；在 Windows 上遇到瞬态 `EPERM`/`EBUSY` 时退避重试，失败时清理临时文件。
