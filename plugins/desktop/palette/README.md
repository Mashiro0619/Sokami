# `@sokami/desktop-palette`

桌面端全局命令面板（`Ctrl+K`）与自定义快捷键设置页插件。

## 职责

- 注册命令 `palette.open`（默认 `Ctrl+K`），在 `shell.overlay` 挂载基于 `@sokami/ui-desktop/components/command`（`cmdk`）的统一命令面板，聚合命令、最近会话、项目与全文搜索入口，严格忽略 IME 组字期间的 Enter。
- 在 `settings.page` 注册 `shortcuts` 设置页（`order: 32`，`icon: "Keyboard"`），支持按分类浏览与检索全部命令、按键录制、保留键拦截、实时冲突检测与一键替换/恢复默认。
