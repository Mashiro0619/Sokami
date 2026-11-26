# Android 应用

Android 应用的位置：一个纯原生 Kotlin + Jetpack Compose 应用，内置“手机本机纯 Kotlin 独立引擎（文件整理与免 Root 系统能力）+ 远程连接电脑端桌面 Host”双后端，不在手机上运行 Node.js。这个目录里只有这份说明，没有工程。Android 的阶段划分在[路线图](../../docs/product/roadmap.md)。

## 进入 Android 阶段时这里放什么

- Gradle 根工程与应用模块：Activity、承载本机 Agent 协程的 `ForegroundService`、系统权限与设备工具装配、远程桌面连接入口。
- 功能界面与核心引擎模块位于 [`plugins/android/`](../../plugins/android/README.md)，由这里的 Gradle 工程通过 `include` 收纳。

完整双后端架构、选型取舍与验收标准见 [Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md)。

## 桌面端为远程协同保持的性质

下面几条各有归属，改动时注意保持对 Android 远程连接桌面 Host 的兼容：

| 性质 | 归属 |
|---|---|
| 协议消息只放 JSON 能表示的值，连接语义与传输无关 | [通信协议](../../docs/subsystems/protocol.md#请求与通知) |
| Skills（Markdown）与远程 MCP 遵循开放标准 | [产品定义](../../docs/product/overview.md#能力范围) |
| 同一个概念在各平台上名称、状态、文案一致 | [设计规范](../../docs/design/README.md#概念在各平台的对应) |

`.gitignore` 里已有这个目录下 Gradle 的本机配置与构建产物的排除项；`plugins/android/` 的排除项在那里有工程时再加。
