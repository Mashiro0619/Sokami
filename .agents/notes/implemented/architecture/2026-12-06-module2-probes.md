# Agent Note: 模块 2 本机 Windows 探针结论（Electron 45.3.2）

Status: implemented

## 问题

开工模块 2（富交互渲染 + 内置 `WebContentsView` 浏览器）前，在 Windows 11 x64 + Electron `45.3.2`（Node `24.22.2`）上实测关键安全与渲染边界，脚本位于 `F:\work\sokami\module2-probes\probe-browser.mjs`。

## 实测结论

1. **沙箱 `srcdoc` `<iframe>` CSP 边界**：
   - 宿主页面 CSP 从 `frame-src 'none'` 调整为 `frame-src 'self'` 后，`<iframe sandbox="allow-scripts" srcdoc="...">`（**不含 `allow-same-origin`**）可正常加载且宿主记录 **0 条** `securitypolicyviolation`（仍阻断一切 `http:`/`https:`/`file:` 外域 iframe）。
   - 子文档内联 `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'none'; ...">` 生效，实测 `location.origin === "null"`、`message.origin === "null"`、访问 `parent.document` 抛出跨域安全错误（`blocked`）。
   - SVG Artifact 进一步降权为 `sandbox=""` 与 `script-src 'none'`，彻底禁止脚本执行。
2. **Electron 45 `WebContentsView` 隔离与自动化**：
   - `session.fromPartition("persist:sokami-browser")` 与 `session.defaultSession` 完全隔离（`sameSession: false`）；不挂 `preload` 时 `typeof window.sokami === "undefined"`。
   - Electron 45 `webContents.on("console-message", (details) => ...)` 传入单一事件对象（`details.level` 为字符串 `"error"` / `"warning"` / `"info"` / `"debug"`），不再使用旧版多参数签名。
   - `webContents.debugger.attach("1.3")` + `Accessibility.getFullAXTree` 实测正常返回真实无障碍树（探针页 18 个节点）。
   - **关键坑点**：在未显示窗口（`show: false`）或未挂载/最小化视图上，`webContents.capturePage()` 抛出 `Current display surface not available for capture`，`Page.captureScreenshot` 也会阻塞直至合成器出帧；窗口可见挂载后两者均返回有效 PNG（`11,383` B）。因此 `browser-manager.ts` 在因模态/浮层遮挡隐藏 `WebContentsView` 前先缓存最后一张静态快照，并为所有截图调用设置显式超时与友好回退错误。
3. **离线依赖锁版**：
   - `katex@0.19.1`、`remark-math@6.0.0`、`rehype-katex@7.0.1`、`mermaid@12.4.1`、`@types/katex@0.16.8` 均已通过 `pnpm`（`F:\.pnpm-store`）安装并精确锁版，C 盘余量零消耗（保持 `6.01 GB`）。

## 决策

- `KaTeX` 离线 CSS 与 `.woff2` 字体直接由 Vite 打包进渲染进程产物，禁用 `trust: true` 并设 `maxExpand: 1000`、`maxSize: 50` 防宏炸弹与属性注入。
- `Mermaid` 采用懒加载 `import("mermaid")` + 串行渲染队列（防全局主题切换并发串台）+ `securityLevel: "strict"` + SVG DOM 二次清洗。
- 内置浏览器主进程由 `apps/desktop/src/main/browser-manager.ts` 持有，Host 侧由纯 Node 插件 `@sokami/host-browser` 经平台连接 `platform/browser/*` 转发并注册 7 个 Agent 自动化工具，桌面侧由 `@sokami/desktop-browser` 注册工作台标签、URL/诊断栏与浮层遮挡静态快照替换。
