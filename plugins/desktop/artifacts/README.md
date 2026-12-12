# @sokami/desktop-artifacts

右侧工作台交互式 HTML / SVG Artifact 大屏预览插件。所有预览均运行在严格无同源（无 `allow-same-origin`）的 `sandbox` `<iframe>` 中，默认禁用一切外联请求（`default-src 'none'; connect-src 'none'`），SVG 进一步降权为 `sandbox=""` 与 `script-src 'none'`。

## 注册项

- **工作台标签类型**（`ctx.panel.registerKind`）：`kind: "artifact"`，支持预览 / 源码 / 分栏视图、画布明暗切换（跟随主题 / 浅色 / 深色）、重新运行、复制源码、原生另存为下载、HTML 表单交互（`allow-forms` + `form-action 'none'`）、运行时报错捕获与「发给 AI 修复」引用，以及 HTML 显式用户开关「允许外联」（默认关闭，开启时展示警告标识）。
- **命令**（`ctx.commands`）：`artifacts.open`（`{ kind: "html" | "svg", title: string, code: string }`），供对话 `Markdown` 一键投送至右侧工作台。
- **服务**：提供 `ctx.artifacts`（`open(artifact)`）。

## 依赖的服务

`panel`、`commands`、`composer`、`native`、`i18n`。

## 配置

`Config` 为空对象 `z.strictObject({})`。
