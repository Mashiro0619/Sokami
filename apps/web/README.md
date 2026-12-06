# `@sokami/app-web`

轻量、响应式的 Sokami 浏览器 Web 端，复用 `@sokami/rpc/browser` 与桌面端完全一致的 JSON-RPC 2.0 协议连接桌面 Host 或无界面守护进程（`apps/host/src/headless.ts`）。

## 能力

- **配对与令牌认证**：支持 8 位一次性配对码（`POST /api/pair`）与 `skm_...` 设备令牌直连；WebSocket 经 `Sec-WebSocket-Protocol: sokami-rpc, bearer.<token>` 传令牌（绝不进入 URL 查询参数）。默认仅存 `sessionStorage`，勾选「记住令牌」后写入 `localStorage`。
- **断线自动重连与撤销感知**：指数退避重连（1s–15s + 抖动），重连后自动刷新会话/模型/待审批列表并重新 `session/subscribe`；收到 `4001` 撤销关闭码时立即清除本地令牌并退回配对页。
- **实时对话与交互审批**：离线 Markdown + KaTeX 数学公式（严格 DOM 白名单消毒、零外联 CDN）、代码块一键复制、思考块折叠、工具调用流式预览、Steer / Queue / Stop、工具审批（含 ACP 自定义选项与 Guardian 说明）、`ask_user` 澄清与计划评审。
- **Swarm 协作视图**：实时成员状态、`@mention` 快捷插入与高亮、共享消息板发言与任务看板状态切换。
- **中英文 & 深浅双主题**：内置 `zh-CN` / `en-US` 即时切换与深浅主题切换，适配手机抽屉与桌面分栏。

## 构建与托管

- 独立构建：`pnpm --filter @sokami/app-web run build`（输出 `apps/web/dist/`）。
- Windows 打包（`package:win`）会自动构建 `apps/web` 并打入 `resources/web/`，由 `@sokami/host-remote` 在 `remote.serveWeb = true` 时直接托管。
