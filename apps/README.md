# 应用入口

`apps/` 下是应用的入口。入口只做启动与装配，不含业务：业务能力是 [Host 插件](../plugins/host/README.md)，界面是[桌面 GUI 插件](../plugins/desktop/README.md)，装配哪些插件由[组合](../profiles/README.md)决定。

| 应用 | 包 | 是什么 |
|---|---|---|
| [`desktop/`](desktop/README.md) | `@sokami/app-desktop` | Electron 壳：主进程、preload、渲染入口，以及整个桌面应用的构建与打包 |
| [`host/`](host/README.md) | `@sokami/app-host` | Host 进程的入口：收下启动参数与连接，装配 Host 插件，报告装配的结果，按平台的要求退出（另含无界面守护进程入口 `src/headless.ts`） |
| [`web/`](web/README.md) | `@sokami/app-web` | 轻量响应式浏览器 Web 端：经 WebSocket/WSS 复用同一套 JSON-RPC 2.0 协议连接桌面或无界面 Host |
| [`android/`](android/README.md) | — | 纯原生 Kotlin + Jetpack Compose Android 应用入口（Gradle 根工程、Activity、`ForegroundService`、系统能力装配与双后端切换，无 `package.json`） |

对这一层成立的规则：

- 入口是唯一接触进程级资源的地方：`apps/host` 碰 `process.parentPort`、标准输出、未捕获的异常；`apps/desktop` 的主进程碰 Electron，preload 碰 `ipcRenderer`，渲染入口碰 `window.sokami`。插件都不碰，它们从入口交来的链接对象得到需要的东西。
- 入口里没有业务逻辑，也没有可由用户补丁修改的配置。一段代码要读写业务数据、要被别的插件使用、或者要能停用，它就是插件，不放在这里（[新行为放在哪](../docs/architecture.md#新行为放在哪)）。
- 入口固定挂载四个插件并实现它们的另一端：Host 的 `platform`、`rpc`，桌面的 `native`、`connection`（[组合](../docs/subsystems/plugins.md#组合)）。
- 入口之间不互相 import 运行时代码。主进程只 `import type` `@sokami/app-host/messages`，用来构造发给 Host 的进程消息。
