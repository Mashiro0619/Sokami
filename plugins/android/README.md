# Android 的界面

Android 界面的位置：用 Kotlin 与 Jetpack Compose 写的原生界面，与 [`plugins/desktop/`](../desktop/README.md) 对等，消费同一套 Host 协议。它不是 pnpm 包，也不在 Cordis 里。这个目录里只有这份说明；Android 的阶段划分在[路线图](../../docs/product/roadmap.md)。

- 应用本身（Gradle 工程、Host 的承载、平台连接的另一端）在 [`apps/android/`](../../apps/android/README.md)。
- Host 插件原样复用：界面经 GUI 连接调用同一组方法、接收同一组通知（[协议](../../docs/subsystems/protocol.md)）。Host 插件的 `./protocol` 是 TypeScript 类型，Kotlin 一侧的类型由脚本从它生成，不手写。
- 界面按[设计规范](../../docs/design/README.md#概念在各平台的对应)实现：概念、状态、文案与桌面一致，布局和控件用 Android 自己的方式。视觉系统是 Android 自己的 UI 模块，不用 `@sokami/ui-desktop`。
- 一个功能一个 Gradle 模块，功能模块之间不互相依赖，由应用模块在编译期按清单装配；Gradle 根在 `apps/android/`，这里的目录不进 pnpm 工作区；组件只做 Material 3 一套，不预先做可插拔的控件接口层（[Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md#界面模块)）。
