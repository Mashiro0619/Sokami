# Android 应用

拍照时相机将原图写入应用缓存中本次授权的 URI。应用按相册附件的规则缩放、校正方向、转成 JPEG，再删除拍照临时文件。相册附图和相册识码先读取宽高，再按需采样。粘贴的图片和长文本转成附件后最多 2 MiB，超限时保留原草稿并提示。

`apps/android/` 是 Sokami 纯原生 Android 应用的 Gradle 根工程与应用模块（`com.mashiro.sokami`，Gradle `9.8.2` + AGP `9.5.3` Built-in Kotlin + Kotlin `2.5.0` + Java `21` + Compose Alpha BOM `2026.12.00` + Material 3 Expressive `1.6.0-alpha02` + Navigation 3 `1.3.0-alpha06` + Adaptive `1.4.0-alpha03`，`compileSdk = 37.2` / `buildToolsVersion = 37.0.0` / `minSdk = 34` / `targetSdk = 36`，**不包含 `package.json`、也不在手机上运行 Node.js**）。

应用内通过统一 `SessionBackend` 抽象无缝切换双后端（顶栏 `Clover4Leaf` ↔ `Gem` 弹簧变形切换）：

1. **手机本机独立引擎（`LocalAndroidBackend`）**：纯 Kotlin 协程直跑，四协议模型流式对话、7 家模型服务预设与 `/models` 远端发现 + 三点连通性诊断（TTFT / `tok/s`）、Android Keystore AES-256-GCM 密钥与敏感结果加密、SQLite `SCHEMA_VERSION = 9` + FTS5（含 `parent_session_id`、无锁 WAL 并发读与独立 `writeLock`、事务外加解密、草稿态延迟新建会话、置顶/归档/标签/压缩检查点/透明记忆库/自定义提示词与命名预设/自动标题与阈值自动压缩/每会话草稿/会话隔离磁盘附件懒加载/时间线回退与崩溃恢复）、对齐桌面端的六维上下文检查器与实时会话工作台（统计 / 工作区文件浏览器与 `@文件` 文本/图片引用 / Diff / 任务清单）、内置 `/` 斜杠快捷指令与带审批及反注入护栏的 `memory_list`/`memory_save`/`memory_delete` 记忆工具、5 档权限与交互审批 / `ask_user` / `propose_plan` / `todo_write`、可撤销文件整理与软回收站（`.sokami-trash/` + 可选 SAF 目录）、SSRF 防护 `web_fetch`、真实免 Root 系统能力（L0/L1 无障碍滑动/长按/截图 + L2 Shizuku `uid=2000` AIDL `UserService` 后台虚拟屏与纯 Kotlin SPAKE2 + TLS 1.3 无线 ADB 兜底 + OEM 保活医生 + 可选悬浮急停/快捷审批胶囊）、Markdown `SKILL.md`（支持精选模板一键填入与 YAML frontmatter 粘贴导入）与带 `Mcp-Session-Id` / 自定义请求头 / 工具缓存 / 确认开关的 Streamable HTTP 远程 MCP（支持一键导入 `mcpServers` JSON）。
2. **远程连接电脑端 Host（`RemoteDesktopBackend`）**：支持 CameraX 原生 `CameraXViewfinder` + ZXing 扫码配对（`sokami://pair` 矢量二维码、闪光灯与相册识码兜底）与 8 位一次性配对码（`/api/pair`）或 Bearer 令牌直连桌面 / 无界面 Host 的 `/ws` JSON-RPC 2.0 服务，完整消费 `afterSeq` 增量同步、WAL 离线缓存、桌面项目选择器、六维上下文检查器（`session/inspectContext` / `session/refreshPrompt` / 自定义重点压缩）、时间线回退（`session/rewind`）与实时统计/压缩检查点/切换标记同步、变更 Diff 与图片预览、`todo_write` 实时任务清单、重发/编辑/队列管理、工具审批、澄清问答、Plan 审阅、权限模式与 Swarm 消息板/任务看板。

## 工程结构

远程端按页读取历史。点击会话顶部的「加载更早的消息」可向前浏览，较大条目需要单独点开。网络异常时可在当前会话重试，其他会话仍可切换。

浮窗在审批期间保留全局停止，并显示本机或远程、会话、风险和目标。点按说明可进入对应会话核对完整内容。只有普通低风险和中风险审批可在通知或浮窗中直接允许一次。

本机和远程的后台通知区分完成、失败、中断和状态未确认，并标明后端与会话。远程端按会话和轮次合并列表与正文两路通知。打开已有历史不会补发过去的提醒。

远程连接和 MCP 握手使用当前 APK 的 `BuildConfig.VERSION_NAME` 作为客户端版本。Host RPC 和 MCP 协议版本各自独立，配对时缺少 Host 版本不会推断出版本号。

- `settings.gradle.kts` / `build.gradle.kts` / `gradle/libs.versions.toml` / `gradlew(.bat)`：Gradle `9.8.2` Wrapper 与 AGP `9.5.3` Built-in Kotlin，静态 `include` [原生模块](../../plugins/android/README.md)（`:core`、`:ui`、`:remote`、`:local-tools`、`:local-agent`）。
- `app/src/main/kotlin/com/mashiro/sokami/`：
  - `MainActivity`（零闪烁边到边壳层与 Android 12+ 原生 Splash、引用计数 `shellBlurDepth` 浮层模糊、深浅双主题系统栏、动态快捷方式 / `ACTION_SEND` / `ACTION_SEND_MULTIPLE` / `ACTION_PROCESS_TEXT` 分享与文本直达、API 33+ `LocaleManager` 双语同步、`SokamiAppShell` Navigation 3 挂载）、`vm/MainShellViewModel.kt`（跨旋转保留草稿串行状态机、`appScope` 不可中断发送、防抖 `flatMapLatest` 检索与每会话 4 附件上限）、`SokamiApplication`（双后端、后台 I/O 异步冷启、L2 服务与 `ForegroundLeaseCoordinator` 装配、Android 16 `POST_PROMOTED_NOTIFICATIONS` Live Updates 进度通知与后台轮次完成提醒）。
  - `ui/QrScannerScreen.kt`：纯 Compose `CameraXViewfinder` + ZXing 实时二维码扫描器（预览缓冲复用、`inSampleSize` 安全相册识码与暗底高对比胶囊）。
  - `service/`：`AgentForegroundService`（合并本机/远程前台租约、Android 16 `NotificationCompat.ProgressStyle` 实况更新与锁屏通知操作）、`ApprovalActionReceiver`、`SokamiAccessibilityService`（无障碍树、点击/输入/滑动/长按/API 34+ 截图）、`SokamiNotificationListenerService`、`AdbPairingNotifier`（Android 无线调试通知直回 6 位配对码）、`FloatingControlOverlayService`（可选 `SYSTEM_ALERT_WINDOW` 悬浮急停与快捷审批胶囊，带 `OverlayVisibilityGuard` 引用计数隐藏守卫）。
- `app/src/main/res/`：`values/themes.xml`（Light `#ECEEF2` 窗口与原生 Splash 背景）与 `values-night/themes.xml`（Dark `#0E0E11` 窗口与原生 Splash 背景）、`xml/{network_security_config,data_extraction_rules,accessibility_service_config,locales_config,shortcuts}.xml`（含 `New Chat` 与 `Scan Desktop QR` 长按快捷方式）；`app/src/main/{baseline-prof,startup-prof}.txt` 为冷启与 120Hz 聊天热路径提供 29 条 `HSPL` ART Baseline Profile 规则。
- `app/proguard-rules.pro`：R8 Release 混淆保留规则（覆盖 `kotlinx.serialization`、`SokamiRoute` Navigation 3 路由、`SokamiShellUserService` / `ISokamiShellService` Shizuku AIDL Binder，并在 Release 剔除 `Log.v/d`）。
- `app/src/test/kotlin/com/mashiro/sokami/`：`StringParityTest.kt`（校验 `values/strings.xml` 与 `values-zh-rCN/strings.xml` 728 项双语键与 `%s`/`%d`/`%f` 占位符 100% 一致）与 `AppPhase6UnitTest.kt`（覆盖 `MainShellViewModel` 草稿竞态、附件限额、`@文件` 引用、防抖搜索与失败恢复）。

## 构建与测试

任意已配置 JDK 21 与 Android SDK 37.2（`ANDROID_HOME`）的环境进入 `apps/android` 运行 `./gradlew` / `.\gradlew.bat` 即可构建；维护者本机为遵循仓库 C 盘空间保护规则，可选将 Android SDK、AVD 与 Gradle 缓存统一指向 `F:\work\sokami\`：

```powershell
# 可选（维护者本机多盘符约定，外部环境直接确保 ANDROID_HOME 与 JDK 21 就绪即可）：
# . .\scripts\env.ps1
# $env:ANDROID_HOME = 'F:\work\sokami\cache\android\sdk'
# $env:ANDROID_SDK_ROOT = $env:ANDROID_HOME
# $env:GRADLE_OPTS = '-Djava.io.tmpdir=F:\work\sokami\tmp'
Set-Location apps\android
.\gradlew.bat --no-daemon testDebugUnitTest :app:assembleDebug :app:assembleRelease
```

APK 输出位于 `apps/android/app/build/outputs/apk/debug/app-debug.apk` 与 `apps/android/app/build/outputs/apk/release/app-release-unsigned.apk`（启用签名后为 `app-release.apk`，`6.56 MiB`；已启用 R8 混淆、`shrinkResources`、`localeFilters = ["en", "zh-rCN"]`、`google_sans_flex.ttf` 3 轴固化并保留完整 `wght`/`opsz`、ART Baseline Profile 且彻底移除 25 MiB `material-icons-extended` 依赖，构建产物与 `local.properties` 已由 `.gitignore` 排除）。

### 可选 Release 签名

未配置任何签名字段时，`:app:assembleRelease` 默认产出未签名 APK；**一旦填写其中任意一项则四项必填**，缺失或密钥库路径不存在会在 Gradle 配置期直接失败：

- **本机构建**：在未入库的 `apps/android/local.properties` 填写 `sokami.release.storeFile`、`sokami.release.storePassword`、`sokami.release.keyAlias`、`sokami.release.keyPassword`（Windows 路径反斜杠需写成 `\\` 或 `/`）。
- **环境变量 / CI**：优先读取 `ANDROID_KEYSTORE_PATH`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`；[`.github/workflows/release.yml`](../../.github/workflows/release.yml) 在配置了 `ANDROID_KEYSTORE_BASE64` 与其余三项 Secrets 时自动解码签名并在构建结束后清理临时 `.jks`。

完整架构决策与选型见 [Android MD3E 1.6 旗舰重构与免 Root L2 系统能力](../../.agents/notes/implemented/architecture/2026-12-09-android-md3e-flagship-redesign.md)、早期提案 [Android 架构记录](../../.agents/notes/proposed/architecture/2026-11-16-android.md) 与[路线图](../../docs/product/roadmap.md)。

## 桌面端为远程协同保持的性质

| 性质 | 归属 |
|---|---|
| 协议消息只放 JSON 能表示的值，连接语义与传输无关 | [通信协议](../../docs/subsystems/protocol.md#请求与通知) |
| Skills（Markdown）与远程 MCP 遵循开放标准 | [产品定义](../../docs/product/overview.md#能力范围) |
| 同一个概念在各平台上名称、状态、文案一致 | [设计规范](../../docs/design/README.md#概念在各平台的对应) |
