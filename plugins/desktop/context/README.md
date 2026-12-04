# @sokami/desktop-context

桌面 GUI 插件：提供底部微缩上下文环形进度条与紧凑 Popover、完整上下文检查器弹窗、三层提示词与规则编辑器设置页，以及对话设置中的自动标题/自动压缩/辅助模型配置区块。

## 注册的插槽

| 插槽 | 标识 / 键 | 用途 |
|---|---|---|
| `composer.controls` | `id: "context-ring"` | 微缩环形上下文进度指示与 6 维度 Popover（支持一键压缩、刷新提示词、打开检查器） |
| `shell.overlay` | `id: "context-inspector"` | 完整上下文检查器弹窗（6 维度构成、最近一次 Prompt Cache 击穿归因提示、已加载 `AGENTS.md`/`CLAUDE.md`、实时重建预览、带焦点的手动压缩） |
| `settings.page` | `key: "prompts"` | 三层可自定义提示词编辑器（`system` / `compaction` / `title`、全局/项目/命名预设、`append` / `replace`、重置默认） |
| `settings.chat.section` | `id: "context-and-aux-models"` | 自动标题开关与标题模型、自动压缩开关与阈值滑块（50%–95%）、压缩辅助模型与思考强度选择、空闲自适应缓存保活开关（`sessions.cacheWarmingEnabled`，默认关闭） |
