# `@sokami/app-web`

轻量、响应式的 Sokami 浏览器 Web 端，复用 `@sokami/rpc/browser` 与桌面端完全一致的 JSON-RPC 2.0 协议连接桌面 Host 或无界面守护进程（`apps/host/src/headless.ts`）。

## 能力

打开会话时首先显示 Host 返回的最近一页，不等待权限、审批或排队项。首屏和向前翻页受 30 轮与 256 KiB 响应预算约束，同一轮也可以拆页。向上滚动到“加载更早的消息”继续读取，保留当前可见条目的位置。过大条目先展示预览，主动读取时再按版本分块获取全文。流式增量按条目合并，只有对应消息重新渲染。

同一 Host 最近访问的已结束会话在内存中最多保留 8 份。缓存预算按每页与每份独立条目通知各预留 256 KiB 估算，合计不超过 16 MiB 的预留量。退出登录、移除会话时释放相应缓存。重新进入或重连时，已完成历史按事件序号续读，运行中的会话重新取得活动快照。订阅通知另用连续进度核对。历史回退、游标过期或通知断档只重订阅当前会话，读取失败后仍可切换或重试。

审批只在 Host 返回 `canAllowSession` 时提供本会话授权。远程连接不提供永久授权。

已建会话的草稿按修订同步文本、附件、代码引用和审查批注。展开引用可以查看原文并移除。发送、插话和排队使用同一份引用顺序，编辑正文不会覆盖附件或引用。冲突时保留本机版本并展示 Host 版本。

- **配对与令牌认证**：采用 `base-rhea` 柔和圆角卡片（`rounded-3xl`）与胶囊控件，支持 `input-otp` 8 格（`XXXX — XXXX`，自动规范化粘贴）一次性配对码（`POST /api/pair`）与 `skm_...` 设备令牌直连；WebSocket 经 `Sec-WebSocket-Protocol: sokami-rpc, bearer.<token>` 传令牌（绝不进入 URL 查询参数）。默认仅存 `sessionStorage`，勾选「记住令牌」后写入 `localStorage`。
- **断线自动重连与撤销感知**：指数退避重连（1s–15s + 抖动），重连后自动刷新会话/模型/待审批列表并重新 `session/subscribe`；收到 `4001` 撤销关闭码时立即清除本地令牌并退回配对页。
- **实时对话与交互审批**：与桌面端、Android 端一致的草稿态延迟新建会话（点击「新建会话」仅在顶栏选择项目/模型/思考强度/权限模式，发出首条消息时再真实创建会话）；离线 Markdown + `shadcn/typeset` 零优先级流式排版 + KaTeX 数学公式（严格 DOM 白名单消毒、零外联 CDN）、柔和圆角代码块与胶囊一键复制、思考块折叠、工具调用流式预览、`todo_write` 实时任务清单停靠条（`TodoStrip`）与内联清单卡片（随 `turn/started`、`item/upsert`、`session/rewound` 同步）、Steer / Queue / Stop、工具审批（含 ACP 自定义选项与 Guardian 说明）、`ask_user` 澄清与计划评审。
- **Swarm 协作视图**：实时成员状态、`@mention` 快捷插入与高亮、共享消息板发言与任务看板状态切换。
- **中英文 & 深浅双主题**：内置 `zh-CN` / `en-US` 即时切换与深浅主题切换，适配手机抽屉与桌面分栏。

## 构建与托管

Web 握手中的客户端版本取自本目录的 `package.json`。线协议版本取自 `@sokami/contracts`，与客户端版本独立。

- 独立构建：`pnpm --filter @sokami/app-web run build`（输出 `apps/web/dist/`）。
- Windows 打包（`package:win`）会自动构建 `apps/web` 并打入 `resources/web/`，由 `@sokami/host-remote` 在 `remote.serveWeb = true` 时直接托管。

## 会话和草稿

新会话草稿以当前浏览器、Host 地址和项目为范围。已有会话按[草稿协议](../../docs/subsystems/sessions.md#草稿)同步文本和附件引用，离线改动暂存在浏览器存储。首次读取前不发送，冲突时同时展示同步版与输入框中的本机版。首发期间切换页面或未收到回执时保留 Host 会话，请先核对实际消息再重发。调整思考强度保留会话协议。
