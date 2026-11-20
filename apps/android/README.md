# Android 应用

Android 应用的位置：一个 Kotlin 应用，在手机本机承载同一份 Host，并承担[平台](../../docs/glossary.md)的角色。这个目录里只有这份说明，没有工程。Android 的阶段划分在[路线图](../../docs/product/roadmap.md)，第一步是探针。

## 进入 Android 阶段时这里放什么

- Gradle 工程：应用模块、Host 的承载、与 Host 之间的两条连接（平台连接与 GUI 连接）。
- 平台连接的另一端：实现 `platform/credential/encrypt`、`platform/credential/decrypt`，接收 `host/startFailed`，发出 `host/shutdown`（[平台连接](../../docs/subsystems/protocol.md#平台连接)）；提案里还把手机的系统能力作为工具提供给 Host。
- 界面不在这里，在 [`plugins/android/`](../../plugins/android/README.md)。

Host 怎样在手机上运行还没有定论。提案是 Node 直接跑在 Android 的原生环境里，作为子进程或嵌入应用进程，由探针二选一；它依赖一件没有验证过的事（一个带 `node:sqlite` 的 Bionic Node 构建）。定位、各项决定的状态和探针的内容见 [Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md)。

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
