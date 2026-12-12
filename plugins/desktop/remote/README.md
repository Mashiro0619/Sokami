# `@sokami/desktop-remote`

桌面端「远程访问 / Remote Access」设置页插件，向 `settings.page` 插槽注册 `remote` 页面。

## 功能

- 实时展示 `@sokami/host-remote` 监听状态、TLS 标识、活跃连接数、已配对设备数与可复制的访问地址（自动区分本机 / Tailscale / 局域网）。
- 当绑定非本机地址且未配置 TLS 时展示醒目安全警示。
- 开关远程服务与轻量 Web 端静态托管；编辑监听地址（含本机 / 全部网卡快捷预设）、端口、PEM 证书/私钥路径与额外允许的浏览器 `Origin` 列表，带未保存离开保护（`registerPageGuard`）。
- 生成一次性 8 位配对码与矢量二维码：以官方只读 `InputOTP` 两组 4 格（`XXXX — XXXX`）呈现，并用 MIT 零依赖 `uqr@0.1.3` 实时渲染高对比度 `sokami://pair` SVG 矢量二维码（支持切换本机 / 局域网 / Tailscale 端点供 Android 原生扫码器一扫即连），含 5 分钟实时倒计时、一键复制配对码或「地址 + 配对码」、手动作废。
- 查看已配对设备：基于 `DataTable`（TanStack Table v9）支持按列排序与名称/IP 全局搜索筛选、切换显示已撤销历史，并支持单台或全部即时撤销（带确认弹窗）。
- 完整提供 `zh-CN` 与 `en-US` 双语词典。

## 依赖

- 注入服务：`host`、`settings`、`slots`、`i18n`。
- 仅 `import type` `@sokami/host-remote/protocol` 与桌面插件类型（全部声明在 `devDependencies`）。
