# Android 原生模块

Android 端的原生模块位置：用 Kotlin 与 Jetpack Compose 写的本机引擎与界面模块，与桌面端在产品概念、状态和文案上对齐，不依赖 Node.js，不是 pnpm 包，也不在 Cordis 里。这个目录里只有这份说明；Android 的阶段划分在[路线图](../../docs/product/roadmap.md)。

- 应用入口（Gradle 根工程、Activity、`ForegroundService` 与模块装配）在 [`apps/android/`](../../apps/android/README.md)。
- 模块按 `core`（`SessionBackend` 抽象、纯 Kotlin 本机引擎与远程 JSON-RPC 客户端）、`ui`（Material 3 视觉系统）以及各功能界面模块拆分；功能模块之间不互相依赖，由应用模块在编译期按清单静态装配（[Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md#界面模块)）。
- 远程连接电脑端桌面 Host 时，`core` 中的远程客户端经加密 JSON-RPC 消费桌面 Host 协议；本机独立运行时直接调用 Kotlin 本机引擎与 Android 系统能力（文件、无障碍、通知、剪贴板、Shizuku / 无线 ADB）。
- 界面按[设计规范](../../docs/design/README.md#概念在各平台的对应)实现：概念、状态、文案与桌面一致，布局和控件用 Material 3 原生方式，不用 `@sokami/ui-desktop`。
