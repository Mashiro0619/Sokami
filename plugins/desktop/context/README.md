# @sokami/desktop-context

桌面 GUI 插件：提供底部上下文用量胶囊（`{percent}% 上下文`）与悬停/点击 `Popover`（官方 `Progress` 条与单列构成明细）、完整上下文检查器弹窗、三层提示词与规则编辑器设置页，以及对话设置中的自动标题/自动压缩/辅助模型配置区块。

## 用量与检查器

首屏历史就绪后等待 600 毫秒再按需拉取上下文用量。快速切走会取消尚未启动的查询，回到相同序号的会话复用用量缓存。重连、提示词更新、手动刷新和主动打开检查器会重新查询。已打开的检查器只在切换目标会话时重置加载状态，历史翻页和普通条目更新不打断查看。

## 注册的插槽

| 插槽 | 标识 / 键 | 用途 |
|---|---|---|
| `composer.controls` | `id: "context-ring"` | 上下文用量胶囊与悬停/点击 `Popover`（官方 `Progress` 进度条、非零维度单列明细，支持一键压缩、刷新提示词、打开检查器） |
| `shell.overlay` | `id: "context-inspector"` | 完整上下文检查器弹窗（CSP 安全 Recharts 6 维度横向 `BarChart` + 对应色点拆解卡、最近一次 Prompt Cache 击穿归因提示、已加载 `AGENTS.md`/`CLAUDE.md`、实时重建预览、带焦点的手动压缩） |
| `settings.page` | `key: "prompts"` | 三层可自定义提示词编辑器（`system` / `compaction` / `title`、全局/项目/命名预设、`append` / `replace`、重置默认） |
| `settings.chat.section` | `id: "context-and-aux-models"` | 自动标题开关与标题模型、自动压缩开关与阈值滑块（50%–95%）、压缩辅助模型与思考强度选择、空闲自适应缓存保活开关（`sessions.cacheWarmingEnabled`，默认关闭） |
