# Android 应用

Android 应用的位置：一个 Kotlin 应用，在手机本机启动同一份 Host，并承担[平台](../../docs/glossary.md)的角色。Android 排在 v0.6 之后（[路线图](../../docs/product/roadmap.md)），这个目录里只有这份说明，没有工程。

## 进入 Android 阶段时这里放什么

- Gradle 工程：应用模块、Host 的运行环境、与 Host 之间的两条连接（平台连接与 GUI 连接，[传输](../../docs/subsystems/protocol.md#传输)是 stdio）。
- 平台连接的另一端：实现 `platform/credential/encrypt`、`platform/credential/decrypt`，接收 `host/startFailed`，发出 `host/shutdown`（[平台连接](../../docs/subsystems/protocol.md#平台连接)）。
- 界面不在这里，在 [`plugins/android/`](../../plugins/android/README.md)。

Host 是这个应用的子进程，运行在应用自带的 Linux 环境里（PRoot，不需要 Root）。进程模型、后台运行的限制，以及这个方案里没有运行过的前提，见 [Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md)。

## 现在的设计为它保持的性质

下面几条各有归属，这里只指出在哪。改动其中任何一条之前，先看它对 Android 意味着什么。

| 性质 | 归属 |
|---|---|
| Host 插件只用 Node API，不碰 Electron、DOM、React | [插件规则](../../plugins/AGENTS.md#边界) |
| Host 进程级的资源只在入口处理，换平台只换入口这一层 | [`apps/host`](../host/README.md) |
| 协议消息只放 JSON 能表示的值，同一份协议能以 JSON 文本传输 | [请求与通知](../../docs/subsystems/protocol.md#请求与通知) |
| Host 自己做不了、又不需要窗口的事走平台连接；需要窗口的系统能力在界面一侧 | [平台连接](../../docs/subsystems/protocol.md#平台连接) |
| 协议里的数据类型能机械翻译成 Kotlin | [命名](../../docs/subsystems/protocol.md#命名) |
| Host 进程不向标准输出写任何东西（开发时的输出端除外） | [`apps/host`](../host/README.md#开发时的标准输出) |
| 同一个概念在各平台上名称、状态、文案一致 | [设计规范](../../docs/design/README.md#概念在各平台的对应) |

`.gitignore` 里已有这个目录下 Gradle 的本机配置与构建产物的排除项；`plugins/android/` 的排除项在那里有工程时再加。
