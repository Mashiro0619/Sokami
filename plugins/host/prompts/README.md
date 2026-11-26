# @sokami/host-prompts

Host 插件：提供三层可自定义提示词体系（内置默认 → 全局 → 项目级 / 命名预设，支持 `system` / `compaction` / `title` / `tool:<name>`）以及 `AGENTS.md` / `AGENTS.override.md` / `CLAUDE.md` 根链与嵌套子目录按需发现。

## 服务与依赖

- **提供服务**：`ctx.prompts`（`PromptService`）。
- **必须注入**：`storage`、`rpc`。

## 协议（`./protocol`）

| 方法 / 通知 | 说明 |
|---|---|
| `prompt/list` | 列出默认模板、各层自定义条目、当前激活预设与全部预设名 |
| `prompt/set` | 保存全局/项目/预设层模板（`append` 或 `replace`） |
| `prompt/reset` | 清除指定层的覆写，回落到下层模板 |
| `prompt/setActivePreset` | 切换全局或项目级激活预设 |
| `prompt/discoverRules` | 探测指定项目根目录的根链 `AGENTS.md`/`CLAUDE.md` |
| `prompt/updated`（通知） | 提示词修订哈希变化时广播 |
