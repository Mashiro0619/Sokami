# `@sokami/host-browser`

纯 Node/TS 的内置隔离浏览器 Host 插件：通过 `ctx.platform.browserCall()` / `ctx.platform.onBrowserEvent()` 转发到桌面壳的独立分区 `WebContentsView`（`persist:sokami-browser` 或无痕分区，无 `preload`、无 `window.sokami`），零 Electron/DOM 依赖；无头 Host 环境下自动返回 `browser.unavailable`。

## 设置项

- `browser.enabled`（`boolean`，默认 `true`）：动态控制是否向模型暴露 7 个浏览器自动化工具。

## RPC 方法与通知

- 方法：`browser/listTabs`、`browser/createTab`、`browser/activateTab`、`browser/closeTab`、`browser/navigate`、`browser/diagnostics`、`browser/clearData`、`browser/screenshot`、`browser/openDevTools`（全部默认仅允许本地连接调用，`allowRemote: false`）。
- 通知：`browser/tabsChanged`、`browser/reveal`。

## Agent 工具（7 个）

| 工具名 | 类别 | 并发 | 说明 |
| --- | --- | --- | --- |
| `browser_tabs` | `read` | `exclusive` | 列出、新建（支持无痕）、激活、关闭内置浏览器标签 |
| `browser_navigate` | `read` | `exclusive` | 导航到 `http(s)://`（含本地开发服务）或后退/前进/刷新/停止，严格拦截危险协议与云元数据地址 |
| `browser_snapshot` | `read` | `exclusive` | 采集 Chromium 无障碍树（AXTree）、隔离世界 `@eN` 交互元素引用（不污染页面 DOM）与紧凑正文 |
| `browser_act` | `write` | `exclusive` | 基于 `@eN` / CSS 选择器 / 坐标执行 click、dblclick、hover、fill、type、press、select、scroll、wait |
| `browser_eval` | `execute` | `exclusive` | 在页面上下文执行有界 JS 表达式并安全序列化返回值（`forceAsk: true`，默认需人工确认） |
| `browser_diagnostics` | `read` | `exclusive` | 读取或清空控制台日志、网络错误（`>=400` / 失败）与页面加载/拦截错误 |
| `browser_screenshot` | `read` | `shared` | 截取当前视口 PNG/JPEG 并写入 `ctx.resources`；视觉模型直接收到 `image` 内容块 |
