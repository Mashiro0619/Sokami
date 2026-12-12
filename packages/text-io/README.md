# @sokami/text-io

共享的文本格式识别、哈希与原子写盘库，供 Host 插件（`host-tool-files`、`host-changes`、`host-workspace`）复用，不依赖任何第三方运行时包。

## 导出

- `isLikelyBinary(buf, sampleBytes = 8192)`：在前 `sampleBytes` 字节中检测 NUL（`0x00`），判断是否为二进制内容。
- `detectTextFormat(raw)`：识别 UTF-8 BOM（`\uFEFF`）、主导换行符（`"\r\n"` 或 `"\n"`）、是否混合换行符，并返回去除 BOM 后的正文。
- `encodeTextWithFormat(text, format)`：将文本按指定 `hasBom` 与 `eol` 重新编码，避免在 Windows 上无意改写文件原有的 BOM 或 CRLF/LF。
- `sha256Hex(data)`：计算字节或 UTF-8 字符串的 SHA-256 十六进制摘要。
- `runWithFileLocks(paths, task)` 按真实路径一次排队，同一 Host 中涉及相同文件的读取、检查和提交依次执行。调用方须把整个操作放在一次调用内，不能在回调中重入相同路径。外部程序不参与队列，提交前仍需核对版本。
- `atomicWriteBytes(targetPath, data)` 和 `atomicWriteUtf8(targetPath, content)` 先写同目录临时文件，再以重命名提交。同步和异步写入都保留原文件的 POSIX 读写和执行权限。Windows 上瞬态占用会退避重试，仍无法替换时返回错误，保留原文件，清理临时文件。
- `atomicWriteUtf8Sync(targetPath, content)`：同步版原子 UTF-8 写盘（CSPRNG + PID 同目录临时文件、Windows 瞬态锁 `Atomics.wait` 退避重试、失败自动清理临时文件），供配置与记忆文件同步写入复用。
- `pathKey(targetPath, platform?)` / `canonicalPathKey(targetPath)` / `isWithinPath(target, root, options?)`：跨平台路径比较与包含判断——Windows 下统一 `/`、解包 `\\?\` 与 `\\?\UNC\` 扩展长度前缀（保留 `Volume{...}` 与 `\\.\` 设备路径）、保留盘符根 `c:/`、拒判空串与裸 `//` 并转小写；POSIX 下保留文件名中的字面 `\` 并折叠纯斜杠根为 `/`；`canonicalPathKey` 对不存在目标向上追溯最近存在祖先做 `realpathSync.native`；`isWithinPath` 在非 `canonicalize` 模式下先 `normalize` 消解 `..`。
- `slicePrefixSafe(text, maxLen)` / `sliceSuffixSafe(text, maxLen)`：不切裂 UTF-16 代理对的前/后缀安全截断（`Math.floor` 归整并对 `NaN` / `<= 0` 返回空串）。

`atomicWriteBytes` 和 `atomicWriteUtf8` 的 `createOnly` 模式用同目录临时文件和硬链接发布完整内容。目标已出现或文件系统不支持硬链接时返回失败，保留已有文件。`beforePublish` 在临时文件就绪后、每次发布前执行，包括 Windows 重试。调用方在这里校验目标路径和版本，校验失败即中止。进程内写锁无法约束外部编辑器，版本检查和系统重命名之间仍有竞争窗口。
