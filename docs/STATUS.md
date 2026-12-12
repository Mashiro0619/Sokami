# 当前状态

## 全仓整改

基线 `2f1bc79`。按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)推进，295 项处置、证据和回归范围见[整改追踪表](remediation.md)。

## 本轮验收与剩余工作

[性能与跨端验收](remediation-validation.md)给出具体机器、冷暖条件、采样数、压力数据和未通过的指标。4,300 轮已能跨 144 页完整回读，10 万文件热检在桌面两条入口均达到 P95 100 ms 内。未建投影的远程首屏、桌面动态行高稳定时间、大批量 Git 读取和跨服务资源治理仍开放。

已在独立 Host 与 Electron 环境验证检查点手改找回、文档冲突和崩溃恢复、凭据提交回滚、数据目录迁移及跨端草稿版本冲突。Android 模拟器复测了相册附件进程重启恢复、长表格和阅读锚点。多端真实协作、磁盘耗尽、旧库异常中断和签名分发仍待完整验证。

已验证子 Agent 回执事务回滚与重投、遗失检索库重建、三窗口插件部署回滚和无界面 Host 启动后的扩展首包。当前重点包括草稿资源保留、队列阻断、首发幂等、模型输入预算与跨端权限能力。工作包仍按逐项证据追踪，不能由单次编译、构建或旧版验证关闭。

## 本轮未完成的实机验收

- 真实物理显示器 150% DPI 缩放（已通过 CDP `deviceScaleFactor: 1.5` 验收）与真实微软拼音输入法肉眼候选框组字交互（已通过 CDP `isComposing` / `keyCode: 229` 守卫验收）。
- 干净 Windows 虚拟机上的 NSIS 真实安装 / 升级 / 卸载图形向导点击。
- Google Gemini 官方原厂接口的真实付费 Key 多步工具链、思考签名带回与真实断网恢复（OpenAI Chat Completions、OpenAI Responses、Anthropic Messages 及同会话中途切协议均已通过真实付费模型 `deepseek-v4.1-flash` 端到端实战验收）。
- 上游 npm 适配器包（`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`）的真实联网安装与外部 CLI 真实轮次（本机被动探测到 `codex-cli 0.172.0` 与 `2.1.289 (Claude Code)`；双代 ACP 协议已通过 `fake-acp-server.mjs` 全链路实测）。
- POSIX 真机下的 `pathKey` 与 `process.kill(-pid)`（Windows 上已通过参数化单测与源码校验）。
- 跨机非 loopback LAN / HTTPS / Tailscale WSS 远程配对（已通过 `127.0.0.1` 无界面 Host 与 `adb reverse` 实测）。
- Android `arm64-v8a` 物理设备、真实相机与 SAF、无障碍和通知权限、不同厂商后台保活、无线调试、Shizuku 及正式签名升级。

## 等项目所有者回答

推送和发布由项目所有者另行决定。当前整改在本地 main 进行。

## 材料位置

[设计与取舍](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)记录技术决策和验收条件。[参考项目](references.md)列出对应版本和源码入口。
