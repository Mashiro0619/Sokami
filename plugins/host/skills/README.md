# `@sokami/host-skills`

Host 技能插件：Sokami 托管目录与项目级 `SKILL.md` 发现、外部工具技能只读探测与按需显式导入、容错 Frontmatter 解析、热监听、按需加载 `skill` 工具与 `/` 显式触发注入。

## 生效目录优先级（低 → 高，同名高优先级覆盖）

1. 插件 / 内置目录（`ctx.skills.registerRoot()`）
2. Sokami 托管全局目录：`<dataDir>/skills`（仅包含用户显式放入或显式导入的技能）
3. 用户配置自定义目录（设置 `skills.extraDirs`）
4. 当前项目目录（需经 SHA-256 Trust-by-Digest 显式信任后才生效）：`<cwd>/.codex/skills` → `<cwd>/.claude/skills` → `<cwd>/.agents/skills` → `<cwd>/.sokami/skills`

## 外部工具技能只读发现（绝不自动导入或启用）

`skills/list` 额外以只读方式扫描本机外部工具目录（`~/.agents/skills`、`~/.claude/skills`、`~/.codex/skills`、`~/.cursor/skills`、`~/.gemini/antigravity/skills`、`~/.gemini/skills`、`~/.config/opencode/skills`），按 `(name, contentHash)` 去重折叠后返回 `externalCandidates`。外部技能默认**不会**注入模型上下文或 `/` 菜单，仅在用户主动调用 `skills/import` 后安全复制到 `<dataDir>/skills/<name>` 生效；移除时调用 `skills/remove` 仅删除 Sokami 托管副本，不触碰外部目录。

## 服务与协议

- 服务：`ctx.skills`（`registerRoot`、`list`、`get`、`readCompanionFile`、`importExternal`、`removeManaged`、`trustProject`、`revokeProjectTrust`）
- 上下文源：`skills-catalog`（会话窗口首步注入紧凑摘要目录，上限 12 KiB，不预载正文）
- 工具：`skill`（按名称加载 `SKILL.md` 正文或受目录边界约束的 companion 文件）
- RPC：`skills/list`、`skills/get`、`skills/setEnabled`、`skills/setExtraDirs`、`skills/refresh`、`skills/trustProject`、`skills/revokeProjectTrust`、`skills/import`、`skills/remove`；通知：`skills/updated`
