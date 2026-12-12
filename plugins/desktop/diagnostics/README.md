# @sokami/desktop-diagnostics

桌面端「问题（Diagnostics）」工作台插件：聚合展示 Tier 1 静态检查诊断结果，同步驱动文件树错误徽标与 CodeMirror 6 编辑器波浪线，可以把诊断添加到当前输入框，由用户确认后发送。

## 注册的扩展

- **面板标签（`ctx.panel`）**：`diagnostics.problems`（图标 `AlertTriangle`，入口顺序 `40`，仅在绑定项目时启用，徽标实时显示错误数）。当项目包含需授权的本地或代码级检查器且尚未信任时，展示信任提示条与「信任并检查」按钮，已信任项目支持随时「撤销信任」。
- **设置分区（`settings.workbench.section`）**：顺序 `30`，提供诊断开关、AI 编辑后自动检查与自定义检查命令。
- **跨插件联动**：
  - 每次诊断快照更新时同步调用 `ctx.files.setProjectDiagnostics()`，驱动文件树与编辑器内联波浪线。
  - 点击诊断行经 `ctx.files.openFile()` 跳转到精确行列；单项与批量引用通过 `ctx.composer.addQuote()` 加入草稿。批量最多引用项目中的前 20 个错误，按钮、成功提示与引用都标出实际数量和总数。引用标题和请求文字跟随创建时的界面语言，保留工具原始诊断。
