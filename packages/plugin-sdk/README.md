# `@sokami/plugin-sdk`

Sokami 外部与捆绑插件的官方类型与定义 SDK，统一承载 Host 端（`@sokami/plugin-sdk/host`）与桌面 GUI 端（`@sokami/plugin-sdk/desktop`）插件契约，替代外部插件中重复手写的 `*Like` 结构接口。

## 导出入口

- `@sokami/plugin-sdk`：清单类型（`SokamiManifest`、`SokamiPluginPermission`）及透传工厂 `defineHostPlugin` / `defineDesktopPlugin`。
- `@sokami/plugin-sdk/host`：`SokamiHostContext`、`SokamiTurnRunContext`、`SokamiMessageHandle`、`SokamiActivityHandle`、`SokamiPermissions`、`SokamiSessions`、`SokamiStorage`、`SokamiRpc`、`SokamiSettings`、`SokamiCredentials`、`SokamiTools`、`SokamiPlatform`、`SokamiLogger`。
- `@sokami/plugin-sdk/desktop`：`SokamiDesktopContext`、`SokamiTarget`、`SokamiSessionSummary`、`SokamiExecutorMessageItem`、`SokamiExecutorActivityItem`、`SokamiTranslateFn`。

## 运行时共享

`@sokami/plugin-sdk`、`@sokami/plugin-sdk/host`、`@sokami/plugin-sdk/desktop` 均已登记在 Host 运行时单例表与桌面渲染进程共享模块表中，外部零构建插件可直接 `import` / `import type` 而无需自行打包。
