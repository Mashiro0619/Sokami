# Android 应用

`apps/android/` 是 Sokami 纯原生 Android 应用的 Gradle 根工程与应用模块（`com.mashiro.sokami`，Kotlin `2.2.0` + Jetpack Compose BOM `2025.06.01` + Material 3，`minSdk = 26` / `targetSdk = 35` / `compileSdk = 35`，**不包含 `package.json`、也不在手机上运行 Node.js**）。

应用内通过统一 `SessionBackend` 抽象无缝切换双后端：

1. **手机本机独立引擎（`LocalAndroidBackend`）**：纯 Kotlin 协程直跑，四协议模型流式对话、Android Keystore AES-256-GCM 密钥与敏感结果加密、SQLite + FTS5（含 CJK 回退与崩溃恢复）、5 档权限与交互审批 / `ask_user` / `propose_plan` / `todo_write`（复用已落库 `ToolCall.argumentsJson` 零迁移投影）、可撤销文件整理与软回收站（`.sokami-trash/` + 可选 SAF 目录）、SSRF 防护 `web_fetch`、免 Root 系统能力（无障碍、通知、剪贴板、Shizuku/无线 ADB 探测）、Markdown `SKILL.md` 与 Streamable HTTP 远程 MCP。
2. **远程连接电脑端 Host（`RemoteDesktopBackend`）**：通过 `http(s)` 一次性配对码（`/api/pair`）或 Bearer 令牌连接桌面 / 无界面 Host 的 `/ws` JSON-RPC 2.0 服务，实时同步会话流、`todo_write` 实时任务清单（`TodoDockStrip` + 内联行）、工具审批、澄清问答、Plan 审阅、权限模式与 Swarm 消息板/任务看板。

## 工程结构

- `settings.gradle.kts` / `build.gradle.kts` / `gradle/libs.versions.toml` / `gradlew(.bat)`：官方 Gradle `8.14.3` Wrapper（离线可用），静态 `include` [原生模块](../../plugins/android/README.md)（`:core`、`:ui`、`:remote`、`:local-tools`、`:local-agent`）。
- `app/src/main/kotlin/com/mashiro/sokami/`：`MainActivity`（边到边布局、系统返回键 `BackHandler`、API 33+ `LocaleManager` 双语同步、分享文本接收与通知直达）、`SokamiApplication`、`AppContainer` 与 `service/`（`AgentForegroundService`、`SokamiAccessibilityService`、`SokamiNotificationListenerService`）。
- `app/src/main/res/xml/`：`network_security_config.xml`、`data_extraction_rules.xml`、`accessibility_service_config.xml`、`locales_config.xml`（`en-US` / `zh-CN`）。
- `app/src/test/kotlin/com/mashiro/sokami/StringParityTest.kt`：校验 `values/strings.xml` 与 `values-zh-rCN/strings.xml` 的键集与占位符 100% 一致（当前 256 项，0 闲置）。

## 构建与测试

遵循仓库 C 盘空间保护规则，大体积 Android SDK/AVD 建议安装在 F 盘，并将 Gradle 与 Android 缓存统一指向 `F:\work\sokami\`（若本机已有预装 SDK，按实际目录设置 `ANDROID_HOME`）：

```powershell
. .\scripts\env.ps1
$env:JAVA_HOME = 'D:\Soft\Android Studio\jbr'
$env:ANDROID_HOME = 'F:\work\sokami\android-sdk' # 或本机已有 Android SDK 路径
$env:GRADLE_USER_HOME = 'F:\work\sokami\cache\gradle'
$env:ANDROID_USER_HOME = 'F:\work\sokami\cache\android'
Set-Location apps\android
.\gradlew.bat --no-daemon :core:testDebugUnitTest :remote:testDebugUnitTest :local-tools:testDebugUnitTest :local-agent:testDebugUnitTest :ui:testDebugUnitTest :app:testDebugUnitTest :app:assembleDebug :app:assembleRelease
```

APK 输出位于 `apps/android/app/build/outputs/apk/debug/app-debug.apk` 与 `apps/android/app/build/outputs/apk/release/app-release-unsigned.apk`（启用签名后为 `app-release.apk`；已启用 R8 混淆与 `shrinkResources`，构建产物与 `local.properties` 已由 `.gitignore` 排除）。

### 可选 Release 签名

未配置任何签名字段时，`:app:assembleRelease` 默认产出未签名 APK；**一旦填写其中任意一项则四项必填**，缺失或密钥库路径不存在会在 Gradle 配置期直接失败：

- **本机构建**：在未入库的 `apps/android/local.properties` 填写 `sokami.release.storeFile`、`sokami.release.storePassword`、`sokami.release.keyAlias`、`sokami.release.keyPassword`（Windows 路径反斜杠需写成 `\\` 或 `/`）。
- **环境变量 / CI**：优先读取 `ANDROID_KEYSTORE_PATH`、`ANDROID_KEYSTORE_PASSWORD`、`ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`；[`.github/workflows/release.yml`](../../.github/workflows/release.yml) 在配置了 `ANDROID_KEYSTORE_BASE64` 与其余三项 Secrets 时自动解码签名并在构建结束后清理临时 `.jks`。

完整背景与选型见 [Android 架构记录](../../.agents/notes/proposed/architecture/2026-11-16-android.md) 与[路线图](../../docs/product/roadmap.md)。

## 桌面端为远程协同保持的性质

| 性质 | 归属 |
|---|---|
| 协议消息只放 JSON 能表示的值，连接语义与传输无关 | [通信协议](../../docs/subsystems/protocol.md#请求与通知) |
| Skills（Markdown）与远程 MCP 遵循开放标准 | [产品定义](../../docs/product/overview.md#能力范围) |
| 同一个概念在各平台上名称、状态、文案一致 | [设计规范](../../docs/design/README.md#概念在各平台的对应) |
