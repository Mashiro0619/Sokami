# `@sokami/host-browser`

纯 Node/TS 的内置隔离浏览器 Host 插件：通过 `ctx.platform.browserCall()` / `ctx.platform.onBrowserEvent()` 转发到桌面壳的独立分区 `WebContentsView`（`persist:sokami-browser` 或无痕分区，无 `preload`、无 `window.sokami`、进程内常驻 CDP 1.3 且绝不开放远程调试 TCP 端口），零 Electron/DOM 依赖；无头 Host 环境下自动返回 `browser.unavailable`。

## 设置项

- `browser.enabled`（`boolean`，默认 `true`）：动态控制是否向模型暴露 7 个浏览器自动化工具。

## RPC 方法与通知

- 方法：`browser/listTabs`、`browser/createTab`、`browser/activateTab`、`browser/closeTab`、`browser/navigate`、`browser/diagnostics`、`browser/clearData`、`browser/screenshot`、`browser/openDevTools`（全部默认仅允许本地连接调用，`allowRemote: false`）。
- 通知：`browser/tabsChanged`、`browser/reveal`。

`browser/listTabs` 与 `browser/tabsChanged` 返回同一主进程内单调递增的 `revision`。标签摘要及 `browser/diagnostics` 返回当前页面的 `navigationRevision`。同网址重载也会使旧代次失效。历史诊断的 `navigationIndex` 仅用于选择日志分桶。截图跨越导航时拒绝返回，避免把旧页面内容误认为当前页面。

## Agent 工具（7 个）

| 工具名 | 类别 | 并发 | 说明 |
| --- | --- | --- | --- |
| `browser_tabs` | `write` | `exclusive` | 列出、新建（支持无痕）、激活、关闭内置浏览器标签 |
| `browser_navigate` | `write` | `exclusive` | 导航到 `http(s)://`（含本地开发服务）或后退/前进/刷新/停止，严格拦截危险协议与云元数据地址 |
| `browser_snapshot` | `read` | `exclusive` | 常驻 CDP 1.3 统一 AXTree + `backendDOMNodeId`/`loaderId` 持久 `@eN` 引用、Shadow DOM 与 OOPIF 内联、光标可交互扫描、`aria-modal` 裁剪、消歧提示与增量 Diff 快照 |
| `browser_act` | `write` | `exclusive` | 基于 `DOM.getContentQuads` + `DOM.getNodeForLocation` 命中遮挡检测与 `WaitForHelper` 执行 `click` / `dblclick` / `hover` / `fill` / `fill_form` / `type` / `press` / `select` / `scroll` / `wait`（含 `waitForNetworkIdle`）/ `dialog` / `upload`（强制人工审批）/ `downloads` |
| `browser_eval` | `execute` | `exclusive` | 在页面上下文执行有界 JS 表达式并安全序列化返回值（`forceAsk: true`，默认需人工确认） |
| `browser_diagnostics` | `write` | `exclusive` | 按导航分桶读取/清空控制台日志（累计严重度过滤）、网络错误、脱敏网络请求与响应体（`requestId`）、Chromium Audits 问题、待处理弹窗与隔离下载台账 |
| `browser_screenshot` | `read` | `shared` | 通过 CDP `Page.captureScreenshot` 支持离屏、整页（`fullPage`，16384px 保护）、元素裁剪（`ref`/`selector`）与 Set-of-Marks 编号标注（`annotate`）截图并写入 `ctx.resources` |
