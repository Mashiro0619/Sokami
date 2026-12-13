# `@sokami/plugin-sdk`

Sokami 外部与捆绑插件的官方类型与定义 SDK，统一承载 Host 端（`@sokami/plugin-sdk/host`）与桌面 GUI 端（`@sokami/plugin-sdk/desktop`）插件契约，替代外部插件中重复手写的 `*Like` 结构接口。

## 导出入口

- `@sokami/plugin-sdk`：清单类型（`SokamiManifest`、`SokamiPluginPermission`）及透传工厂 `defineHostPlugin` / `defineDesktopPlugin`。
- `@sokami/plugin-sdk/host`：`SokamiHostContext`、`SokamiTurnRunContext`、`SokamiMessageHandle`、`SokamiActivityHandle`、`SokamiPermissions`、`SokamiSessions`、`SokamiStorage`、`SokamiRpc`、`SokamiSettings`、`SokamiCredentials`、`SokamiTools`、`SokamiPlatform`、`SokamiLogger`。
- `@sokami/plugin-sdk/desktop`：`SokamiDesktopContext`、`SokamiTarget`、`SokamiSessionSummary`、`SokamiExecutorMessageItem`、`SokamiExecutorActivityItem`、`SokamiTranslateFn`。

跨重启协调任务时，用 `ctx.sessions.getSummary(id)?.lastTurn` 核对轮次和状态。调用 `ctx.sessions.stopExecutions({ scope: "session", sessionId, expectedTurnId, includeDescendants: true })` 停止指定轮次及其后代。Host 在停止前核对 `expectedTurnId`，避免误停后来的轮次。只有首次提交仍在启动且尚未产生任何轮次时才传 `null`，省略该字段则不核对轮次。

定时任务超时可以在上述请求中传 `reason: "schedule_timeout"`。中断来源以实际轮次的 `interruptReason` 为准。只有回执 `status` 为 `settled` 且所有目标均为 `stopped` 或 `alreadyEnded` 时，才可释放运行占用。

## 运行时共享

`@sokami/plugin-sdk`、`@sokami/plugin-sdk/host`、`@sokami/plugin-sdk/desktop` 均已登记在 Host 运行时单例表与桌面渲染进程共享模块表中，外部零构建插件可直接 `import` / `import type` 而无需自行打包。
