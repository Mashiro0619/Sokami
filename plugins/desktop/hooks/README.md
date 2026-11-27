# `@sokami/desktop-hooks`

Sokami 的生命周期 Hooks 桌面设置与审计日志插件。

## 职责与边界

- 注册「设置 → 生命周期钩子」页面（`settings.page`，`key: "hooks"`）：
  - 切换 Hooks 总开关（`hooks.enabled`）与 `.claude/settings.json` 兼容开关（`hooks.compatClaudeSettings`）；
  - 分组查看与编辑全局 Hooks（可视化添加/启停/删除与 JSON 编辑模式）；
  - 展示项目 `.sokami/hooks.json` 与 `.claude/settings.json` 的 SHA-256 摘要信任横幅（支持一键信任与撤销）；
  - 支持对任意规则点击「测试运行」查看真实退出码、耗时、stdout/stderr 与判定结果；
  - 实时展示最近 200 条 Hook 运行审计日志。
