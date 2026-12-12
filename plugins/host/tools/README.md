# @sokami/host-tools

Host 工具注册表、统一执行管线、输出截断落盘与 Windows 路径安全守卫。提供 `ctx.tools`。

- 启用检索时，超过 4 KiB 且可索引的文本先保存不可变资源，随后按会话、轮次、步骤、调用和内容哈希生成句柄。资源写入失败时保留正常预算内的原文，确需截断会明确告知原文不可用。非文本内容保持原有类型。
- 依赖的服务：`resources`（可选，用于将超长工具输出自动落盘为 `res_` 资源）。
- 提供的服务：`ctx.tools`（[`ToolService`](src/service.ts)）。
- 共享路径守卫（[`path-guard.ts`](src/path-guard.ts)）：
  - 拒绝 NUL 字节、Windows 驱动器相对路径（`\foo`、`C:foo`）、Win32 设备路径（`\\.\`、`\\?\GLOBALROOT`、`\\?\Volume{...}`）、NTFS ADS 冒号（`:`）、保留设备名（`CON`/`PRN`/`AUX`/`NUL`/`COM0-9`/`LPT0-9`）、末尾点/空格及默认 UNC 路径。
  - 双重校验词法路径与 `realpathSync.native`（含 Windows 8.3 短文件名 `(dev, ino)` 兜底、缺失目录父节点非目录检查）。
  - 默认保护 `.git`（含 worktree `gitdir:` 指向目标）、`.sokami`、Sokami 数据目录（放行当前无项目会话专属工作区）、`.agents`/`.claude`/`.codex`、`.env*`（放行 `.env.example` 等模板）与常见私钥/凭据目录。
- 预执行守卫链：`ctx.tools.addGuard(guard)` 供权限系统挂接（如 `@sokami/host-permissions`），任意守卫抛错一律 fail-closed 拒绝执行。
- 稳定工具排序：`listModelDefinitions` / `resolveModelDefinitions` 采用区域无关 UTF-16 码点比较，并支持 `baselineOrder` 锚定已声明工具顺序、仅将新激活工具追加至尾部以保护 Prompt Cache 前缀。

工具结果上的可选 `onPersist()` 只在 Host 内部使用。在成功结果写入的同一 SQLite 事务中同步执行，供子 Agent 邮箱确认收件。未完成或中断的结果不触发确认，回调不属于模型输入或事件正文。
