# `@sokami/host-skills`

Host 技能插件：Sokami 托管目录与项目级 `SKILL.md` 发现、外部工具技能只读探测与按需显式导入、容错 Frontmatter 解析、热监听、按需加载 `skill` 工具与 `/` 显式触发注入。

## 生效目录优先级（低 → 高，同名高优先级覆盖）

1. 插件 / 内置目录（`ctx.skills.registerRoot()`）
2. Sokami 托管全局目录：`<dataDir>/skills`（仅包含用户显式放入或显式导入的技能）
3. 用户配置自定义目录（设置 `skills.extraDirs`）
4. 当前项目目录（需经 SHA-256 Trust-by-Digest 显式信任后才生效；`key` 使用仓库相对路径以便与 Git Worktree 共享摘要，摘要同时覆盖 `SKILL.md` 与全部附属文件）：`<cwd>/.codex/skills` → `<cwd>/.claude/skills` → `<cwd>/.agents/skills` → `<cwd>/.sokami/skills`

## 本地与外部技能显式导入（绝不自动导入或启用）

- **本地直接导入（`skills/importLocal`）**：支持用户直接选择任意本地技能文件夹（单个含 `SKILL.md` 的目录，或包含多个技能子目录的父目录）、单个 `SKILL.md` / `.md` 文件，或 `.zip` / `.skill` 压缩包（零额外依赖纯 TypeScript + `node:zlib` 解压，支持 ZIP64 与无尾 `/` 的 DOS/POSIX 目录项，带 Zip-Slip、符号链接、Windows 非法字符与 NTFS ADS `:`、CRC-32 及解压体积炸弹防护），校验后原子复制到 `<dataDir>/skills/<name>` 托管目录。
- **外部工具技能只读发现（`skills/list` + `skills/import`）**：`skills/list` 额外以只读方式扫描本机外部工具目录（`~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.gemini/antigravity/skills`、`~/.gemini/skills`、`~/.config/opencode/skills`），按 `(name, contentHash)` 去重折叠后返回 `externalCandidates`。外部技能默认**不会**注入模型上下文或 `/` 菜单，仅在用户主动调用 `skills/import` 后安全复制到 `<dataDir>/skills/<name>` 生效；移除时调用 `skills/remove` 仅删除 Sokami 托管副本，不触碰外部目录。

## 服务与协议

- 服务：`ctx.skills`（`registerRoot`、`list`、`get`、`readCompanionFile`、`importExternal`、`importLocal`、`removeManaged`、`trustProject`、`revokeProjectTrust`）
- 上下文源：`skills-catalog`（`refreshWhenChanged: true`，按变更刷新紧凑摘要目录，上限 12 KiB，不预载正文）；`/` 显式触发支持跳过消息前导 Markdown 引用块（`> ...`），并记录会话级手动调用以便 `disable-model-invocation: true` 技能在用户主动触发后仍可读取附属文件（重启/Fork 后可从会话事件重建）
- 工具：`skill`（按名称加载 `SKILL.md` 正文或受目录边界约束的 companion 文件）
- RPC：`skills/list`、`skills/get`（支持可选 `key` 精确预览未信任/被覆盖条目，避免与同名全局技能混淆）、`skills/setEnabled`、`skills/setExtraDirs`、`skills/refresh`、`skills/trustProject`、`skills/revokeProjectTrust`、`skills/import`、`skills/importLocal`、`skills/remove`；通知：`skills/updated`
