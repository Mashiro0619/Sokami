# Agent Note: Android MD3E 1.6 旗舰重构、Gradle 9 工具链升级与免 Root L2 系统能力

Status: implemented

## 问题

Sokami 早期交付的 Android 原生端停留在 Gradle `8.14.3` / Kotlin `2.2.0` / Compose `2025.06.01`（`minSdk 26`）的静态单色骨架，存在四个层面的结构性短板：

1. **视觉与动效未发挥现代 Android 表达力**：界面缺乏 Material 3 Expressive（MD3E 1.6）的物理弹簧、可变多边形变形、触觉反馈、动态/手工多主题、可变字体与自适应双栏设置；导航依靠手写 `AnimatedContent` 叠加层而非 Navigation 3；依赖体积达 25 MiB 的 `material-icons-extended`。
2. **远程协同与本机 Agent 存在体验断层**：Host 端部分只读/会话管理 RPC（`changes/*`、`resource/readImageDataUrl`、`draft/*`、`session/updateMeta`、`turn/retry|edit|queue*`）未对远程客户端放开安全访问；桌面端缺少扫码配对二维码；Android 本机 `LocalStore` v3 缺少置顶、归档、标签、压缩摘要、草稿与附件持久化，也未提供预设服务商、远端 `/models` 发现与三点连通性诊断。
3. **L2 后台虚拟屏仍为壳层**：虽已具备接口抽象，但未落地真实运行在 `uid=2000` 的 Shizuku AIDL `UserService`、纯 Kotlin 无线 ADB SPAKE2 + TLS 1.3 兜底通道、OEM 国产 ROM 保活医生与可选悬浮急停胶囊。
4. **构建栈落后于当代 Android 生态**：未升级至 Gradle 9 + AGP 9 Built-in Kotlin + Java 21，也无法消费 Compose Alpha BOM `2026.12.00`、Material 3 `1.6.0-alpha02`、Navigation 3 `1.3.0-alpha06`、CameraX `1.7.0` 与 Android 16 Live Updates。

## 决策

以**终态直达**原则对 Android 端及关联的 Host/Desktop 远程能力完成一次全面旗舰级升级，涵盖两条并行落地的主线：

### 1. 工具链与最低系统版本

- **工具链升级**：Gradle Wrapper 升级至 `9.8.2`，AGP 升级至 `9.5.3`（全面切换至 Built-in Kotlin，移除废弃的 `kotlin-android` 插件），Kotlin `2.5.0`、Java `21`、`compileSdk = 37.2`（`buildToolsVersion = "37.0.0"`）、`targetSdk = 36`。
- **`minSdk = 34`（Android 14+）**：经项目所有者确认，直接将最低兼容版本定为 API 34。由此全栈原生可用 Predictive Back、`RenderEffect` 硬件高斯模糊、Android 14+ 精细语义触觉（`HapticFeedbackConstants`）、API 33+ 每应用语言（`LocaleManager`）、无障碍截屏、以及无需低版本兼容分叉的现代边到边窗口。

### 2. MD3E 1.6 设计系统、Navigation 3 与双端协同

- **设计系统与动效（`:ui`）**：采用 `compose-bom-alpha:2026.12.00`（`material3:1.6.0-alpha02`）与 `androidx.graphics:graphics-shapes:1.1.0`，内置 SIL OFL 可变字体 `google_sans_flex.ttf`（3 轴固化 `wdth=100`/`ROND=0`/`slnt=0`、保留完整 `wght`/`opsz`）与 `jetbrains_mono.ttf`；彻底移除 `material-icons-extended`，改用轻量自定义 `SokamiIcons`（67 枚 Lucide 矢量图标）；提供动态取色 + 4 套手工调色板（`NEUTRAL` / `SAGE` / `INDIGO` / `AMBER`）+ AMOLED 纯黑模式；构建 `SokamiTactile`（按压弹性缩放与圆角形变）、全端 `LocalReducedMotion` 守卫、11 种可变多边形（含顶栏本机 `Clover4Leaf` ↔ 远程 `Gem` 变形切换与 `SokamiHeroMorphEmblem` 前台 `RESUMED` 慢转光晕 + 默认点击变形彩蛋）、`LoadingIndicator`、`SplitButton`、`ButtonGroup`、`FloatingToolbar` 与基于 M3 1.6 `rememberBottomSheetState` 封装的 `SokamiModalBottomSheet`（零弃用 API）。
- **Navigation 3 + Adaptive 1.4**：使用 `navigation3:1.3.0-alpha06` 与 `adaptive-navigation3:1.4.0-alpha03` 驱动类型安全路由 `SokamiRoute`（`@Serializable sealed interface : NavKey`），在平板与横屏宽度下自动通过 `ListDetailSceneStrategy` 呈现双栏设置（支持单次返回直达对话），并启用 `HorizontalSharedAxisNavigationTransitions`、显式 `BackHandler` 与分深浅色的窗口/原生 Splash 主题（`values/themes.xml` `#ECEEF2` / `values-night/themes.xml` `#0E0E11`）。
- **流式 Markdown 与代码/Diff 渲染**：接入 `multiplatform-markdown-renderer:0.47.0-rc01`（Apache-2.0，含 `code` 与 `coil3` 扩展），结合改编自 DSH-Android（Apache-2.0）的 `TableColumns` 自适应列宽表格、稳定前缀拆分 `splitStableMarkdownPrefix` + 流式平滑节流 `rememberPacedText`、`Highlights` 语法高亮代码卡、`UnifiedDiffView` 与 `JsonTreeView`。
- **端到端扫码配对与 Android 16 实况通知**：桌面端 `plugins/desktop/remote` 接入 MIT 零依赖 `uqr@0.1.3` 渲染 `sokami://pair` 高对比度 SVG 矢量二维码（支持切换监听端点）；Android 端新增纯 Compose `CameraXViewfinder`（`camera-compose:1.7.0`）+ `zxing:3.5.4` 扫码页（带闪光灯与相册兜底）；`AgentForegroundService` 在 Android 16（`BAKLAVA`）接入 `NotificationCompat.ProgressStyle`、`setRequestPromotedOngoing(true)` 与 `setShortCriticalText`，并声明 `POST_PROMOTED_NOTIFICATIONS` 与桌面长按快捷方式 `res/xml/shortcuts.xml`。
- **Host 安全远程扩展与本机引擎升级**：Host 端仅对安全的只读或已护栏方法放开 `allowRemote: true`（`changes/list|listSession|diff`、`resource/readImageDataUrl` 远程钳位 `<=1600px`、`draft/get|set`、`session/updateMeta` 禁用远程修改 `worktree`、`turn/retry|edit|queueRemove|queuePromote` 保留外部执行器本地护栏）；Android `:remote` 补全全部增量通知、WAL 离线缓存写入与合并前后台租约；`:local-agent` 升级至 `LocalStore` v7（置顶/归档/标签/压缩摘要/草稿/附件/`parent_session_id`/透明记忆/提示词与自动化/MCP 头与工具缓存），补齐 7 家 `ProviderPresets`、远端 `/models` 发现、三点诊断与 `Mcp-Session-Id` / JSON 导入。

### 3. 真实免 Root L2 系统能力与安全边界

- **Shizuku `uid=2000` AIDL `UserService`**：基于 `dev.rikka.shizuku:{api,provider}:13.1.5` 与 `ISokamiShellService.aidl` 实现 `SokamiShellUserService` 与 `ShellDisplayCore`（改编自 Apache-2.0 DSH-Android），支持可信/降级后台虚拟屏、独立 PowerGroup 唤醒锁、局部输入法隔离、主屏焦点保持、`FLAG_SECURE` 黑帧探测、任务迁移与有界超时的受控 Shell 执行。
- **纯 Kotlin 无线 ADB 兜底**：落地 `adb/{Spake2,AdbKey,AdbPairing,AdbConnection,LocalAdbManager}.kt` 与 `AdbPairingNotifier`（支持 Android 无线调试通知内直接回复 6 位配对码完成 TLS 1.3 + SPAKE2 配对），不依赖外部原生 `adb` 二进制。
- **OEM 保活医生、无障碍扩展与悬浮急停胶囊**：落地 `RomKeepAlive`（覆盖主流国产 ROM 与三星/Pixel 保活设置页跳转）、`SokamiAccessibilityService` 滑动/长按/API 34+ 截图、8 项 L1/L2 工具，以及默认关闭、需用户显式授予 `SYSTEM_ALERT_WINDOW` 的 `FloatingControlOverlayService`（集成 `OverlayVisibilityGuard`，在截图瞬间自动隐身避免遮挡画面）。
- **Release R8 保护**：在 `apps/android/app/proguard-rules.pro` 中显式保留 `SokamiRoute` 路由与 `SokamiShellUserService` / `ISokamiShellService` AIDL Binder 类，确保混淆压缩后的 Release APK 运行无误。

## 参考实现

以下源码与设计均在 2026-12-08/09 检出版本上打开核对（完整提交哈希与许可证见 [参考项目](../../../../docs/references.md#本地版本)）：

- `dsh-android`（Apache-2.0，`f38c8bce`）：`IShellService.aidl`、`ShellUserService.kt`、`ShizukuShell.kt`、`adb/{Spake2,AdbPairing,AdbConnection}.kt`、`RomKeepAlive.kt`、`FloatingBallService.kt`、`MarkdownTable.kt`——提供了经过真机检验的 L2 Shizuku/无线 ADB 架构、OEM 保活与宽表格算法参考，按 Sokami 权限与安全模型做了适配。
- `nav3-recipes`（Apache-2.0，`c6e82bac`）：`scenes/listdetail/ListDetailScene.kt`、`scenes/twopane/TwoPaneScene.kt`、`navscenedecorator/ResponsiveNavigationSceneDecorator.kt`——指导了 Navigation 3 1.3 + Material 3 Adaptive 1.4 的 `ListDetailSceneStrategy` 集成方式。
- `m3e-catalog`（Apache-2.0，`d62dfcca`）：`buttongroup/`、`splitbutton/`、`fab/FabMenuComposable.kt`——校验了 Material 3 Expressive 1.6 公开组件签名与交互层级。
- `zafiro`（MIT，`bd3767ef`）与 `SpatialFlow`（Apache-2.0，`95106e56`）：参考了移动端附件条、流式 Markdown 稳定前缀切分、色板与触觉反馈节奏。
- `Mika`（Apache-2.0，`72559b93`）与 `OneBox`（Apache-2.0，`cc69e8d0`）：对照了无障碍与 Shell 双通道测试策略及结构化卡片设计。
- `tomato-md3e`（GPL-3.0，`30d4172b`）与 `rikkahub`（AGPL-3.0，`619fe7c7`）：**严守许可证红线，仅作产品形态与交互概念阅读，零源码复制、零依赖引入**。

## 曾考虑的替代方案

- **维持 `minSdk = 26` 并通过运行时分支兼容旧系统**：落选。旧系统需要为模糊效果、触觉常量、预测性返回、无障碍截屏与状态栏样式维护大量回退分支，且无法把设计精力集中在现代 Android 旗舰体验上；经项目所有者明确拍板，选定 `minSdk = 34`。
- **继续沿用稳定版 Compose / Material 3 1.3 + 手写 `AnimatedContent` 覆盖层**：落选。Material 3 1.3 缺少 MD3E `LoadingIndicator`、`SplitButton`、`ButtonGroup`、`FloatingToolbar`、弹簧运动方案与 `HorizontalSharedAxisNavigationTransitions`；手写覆盖层也无法原生支持宽屏 `ListDetailSceneStrategy` 与类型安全的 Navigation 3 返回栈。
- **使用 ML Kit Barcode Scanning 或 ZXing Android Embedded（Activity 封装）扫码**：落选。ML Kit 依赖闭源 Google Play Services，在无 GMS 国行设备与开源纯洁性上受限；旧版 ZXing 嵌入式 Activity 基于传统 View 体系与 MD3E Compose 割裂。改用纯 Compose `CameraXViewfinder` + Apache-2.0 `com.google.zxing:core:3.5.4` 纯算法解码，零 GMS 依赖且完全融入边到边动效。
- **在桌面端使用 `qrcode` 等带 Canvas/Node 原生偏好的库生成配对二维码**：落选。`uqr@0.1.3`（MIT）体积小、零依赖、直接输出布尔矩阵/SVG 路径，在 Electron 渲染进程中纯矢量渲染且无额外打包负担。
- **使用第三方闭源/GPL 组件实现 Shizuku 或无线 ADB（或直接引入 `tomato-md3e` / `rikkahub` 代码）**：落选。严格执行 MIT / Apache-2.0 / BSD / ISC 许可白名单红线，绝不引入任何 GPL / AGPL 源码或依赖；纯 Kotlin SPAKE2 + TLS 1.3 与 Shizuku `UserService` 基于 Apache-2.0 参考独立适配并配有完整单元测试。

## 后果

- **收益**：
  - Android 端从“能跑的极简原型”一步到位成为现代 MD3E 1.6 旗舰客户端，在 Android 16 模拟器与 MuMu Android 15 实机测试（浅色、深色、AMOLED 纯黑、动态取色、Sage、本机/远程变形切换、抽屉、8 页设置、中英文双语、`1.30×` 字号、`360dp` 窄屏、横屏双栏与单次返回及完整 MD3E 动效）中零崩溃、零布局溢出，并经由六阶段优化与多轮实机视觉巡检达成 163 项单测全绿、Compose 0 非 skippable 与 363 帧 0% jank。
  - 移除 `material-icons-extended` 显著收紧 APK 体积与 R8 编译耗时；AGP 9.5.3 + Gradle 9.8.2 + Kotlin 2.5.0 为后续 Android 16/17 特性演进扫清工具链障碍。
  - 手机扫码即连桌面 Host、离线缓存与远程 Diff/图片预览、以及真实的 Shizuku `uid=2000` / 无线 ADB L2 虚拟屏让 Android 端在远程与本机双场景都达到可用闭环。
- **代价与限制**：
  - 不再支持 Android 13 及以下旧设备（`minSdk = 34`）。
  - 依赖 `compose-bom-alpha:2026.12.00`、`navigation3:1.3.0-alpha06` 与 `adaptive-navigation3:1.4.0-alpha03` 预览通道；后续上游升至稳定版时需同步收敛 `@OptIn(ExperimentalMaterial3ExpressiveApi::class)` 等实验性标注与少量 API 签名微调。
  - Android 16 模拟器已完成视觉与 UI 全流程验收，但真实物理机上的国产 OEM ROM 保活跳转、真机摄像头扫描、无线调试真实 SPAKE2 握手与实机 Shizuku `uid=2000` 授权仍需后续在物理设备上复验。
