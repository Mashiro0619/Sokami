# 当前状态

## 全仓整改

基线 `2f1bc79`。按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)推进，295 项处置、证据和回归范围见[整改追踪表](remediation.md)。

## 未完成

优先处理检查点手改备份、工作区归属、文档保存与退出、凭据清除和移动端写入。再核对长历史同步、大目录性能、任务停止和各端实际交互。源码复核与安装包、设备验收分别记录。

## 没有实际运行过的

- 真实物理显示器 150% DPI 缩放（已通过 CDP `deviceScaleFactor: 1.5` 验收）与真实微软拼音输入法肉眼候选框组字交互（已通过 CDP `isComposing` / `keyCode: 229` 守卫验收）。
- 干净 Windows 虚拟机上的 NSIS 真实安装 / 升级 / 卸载图形向导点击。
- Google Gemini 官方原厂接口的真实付费 Key 多步工具链、思考签名带回与真实断网恢复（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 及同会话中途切协议均已通过真实付费模型 `deepseek-v4.1-flash` 端到端实战验收）。
- 上游 npm 适配器包（`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`）的真实联网安装与外部 CLI 真实轮次（本机被动探测到 `codex-cli 0.172.0` 与 `2.1.289 (Claude Code)`；双代 ACP 协议已通过 `fake-acp-server.mjs` 全链路实测）。
- POSIX 真机下的 `pathKey` 与 `process.kill(-pid)`（Windows 上已通过参数化单测与源码校验）。
- 跨机非 loopback LAN / HTTPS / Tailscale WSS 远程配对（已通过 `127.0.0.1` 无界面 Host 与 `adb reverse` 实测）。
- Android `arm64-v8a` 物理真机上的真实相机扫码、SAF 目录授权、无障碍节点操控、通知监听、国产 OEM ROM 保活页跳转、无线调试真实 SPAKE2 握手与 Shizuku `uid=2000` 授权（已在 Android 16 模拟器与 MuMu 15.0 完成多轮实机视觉、横屏双栏与单次返回、`1.30×` 字号、`360dp` 窄屏、深浅双色排版与交互精修验收、SQLite v6→v7 原位升级、Release 冷启与 `gfxinfo` 363 帧 0% jank 压测、真实流式富 Markdown 对话及桌面 Host ↔ Android ↔ Web 三向联调验收，并通过 6 模块 `163 / 163` 单测、`lintVitalRelease`、Compose 0 非 skippable 校验与已签名 Release APK 构建及 `apksigner` Scheme v3 验签）。

## 等项目所有者回答

推送和发布由项目所有者另行决定。当前整改在本地 main 进行。

## 材料位置

[设计与取舍](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)记录技术决策和验收条件。[参考项目](references.md)列出对应版本和源码入口。
