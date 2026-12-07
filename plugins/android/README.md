# Android 原生模块

`plugins/android/` 存放纯原生 Kotlin + Jetpack Compose 库模块，由 [`apps/android/`](../../apps/android/README.md) 的 Gradle 根工程在编译期静态装配。**本目录下不包含任何 `package.json`**，不依赖 Node.js，也不进入 pnpm workspace 或 Cordis。

## 模块清单

| Gradle 模块 | 路径 | 职责 |
|---|---|---|
| `:core` | `plugins/android/core/` | 统一 `SessionBackend` 契约与状态模型、`SessionReducer`、`SecretStore`（Android Keystore AES-256-GCM）、`SecretRedactor`、`UrlSecurity`（SSRF 网段拦截与受守卫 `SocketFactory`）、线性时间 `MarkdownParser`、`SessionExporter`（强制脱敏占位与动态反引号围栏）、`MarkdownSkillLoader`、`StreamableHttpMcpClient` |
| `:ui` | `plugins/android/ui/` | Material 3 单色 Zinc 深浅双主题（`SokamiTheme`）、`MarkdownText`、`MessageTimeline` / `ApprovalPromptBar` / `ComposerBar`、`SessionDrawerContent` / `NewSessionDialog` / `SwarmBoardView`、`SettingsScreen` 与完整中英双语资源（`values/` + `values-zh-rCN/`，256 项一致） |
| `:remote` | `plugins/android/remote/` | 远程桌面 / 无界面 Host 客户端：`RemotePairApi`（`/api/health`、`/api/pair`、`/api/auth-check`）、`SokamiRemoteSocketClient`（`/ws` JSON-RPC 2.0、带代际围栏与 `4001` 撤销识别的断线重连）、`RemoteProtocolCodec`、`RemoteDesktopBackend`（完整覆盖 22 个出站 RPC 方法） |
| `:local-tools` | `plugins/android/local-tools/` | `LocalToolRegistry`（权限撤销立即隐藏并阻断执行）、`SafeWebFetchTool`（IP 字面量 + `SocketFactory` + `Dns` + `Proxy.NO_PROXY` + 逐跳重定向防 SSRF）、`WorkspaceFileOrganizer` & `SafTreeHelper`（预览、批量移动、`.sokami-trash/` 软回收站与整批撤回）、`DeviceBridges`（无障碍、通知、剪贴板、设备信息、Shizuku/无线 ADB 诚实探测） |
| `:local-agent` | `plugins/android/local-agent/` | `LocalStore`（SQLite `SCHEMA_VERSION = 3` + FTS5 与 CJK `LIKE` 回退、非级联安全 `upsertTurn`、启动崩溃恢复与未完成条目收尾）、`MultiProtocolModelClient`（四协议 SSE 流式解析、思考签名与并发工具响应批处理、禁用自动重定向）、`ContextCompactor`、`LocalAndroidBackend`（多步 Agent 循环、Steer/Queue、孤立 `ToolCallRef` 恢复、敏感结果密文落盘、外部工具输出 `<untrusted_tool_output>` 边界包裹） |

界面遵循[设计规范](../../docs/design/README.md#概念在各平台的对应)：概念、状态、文案与桌面端/Web 端一致，布局和控件使用原生 Jetpack Compose + Material 3。详细背景见 [Android 架构记录](../../.agents/notes/proposed/architecture/2026-11-16-android.md)。
