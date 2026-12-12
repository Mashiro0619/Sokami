# 当前状态

## 全仓整改

基线 `2f1bc79`。按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)推进，295 项处置、证据和回归范围见[整改追踪表](remediation.md)。

## 本轮验收与剩余工作

[性能与跨端验收](remediation-validation.md)给出具体机器、冷暖条件、采样数、压力数据和未通过的指标。4,300 轮已能跨 144 页完整回读，10 万文件热检在桌面两条入口均达到 P95 100 ms 内。重开第 4,240 轮后连续两帧锚点稳定 P95 91.4 ms。50 万文件热查六组 Host P95 均低于 50 ms。未建投影的远程首屏、大批量 Git 读取、冷缩略图与并发资源峰值仍开放。

已在独立 Host 与 Electron 环境验证检查点手改找回、文档冲突和崩溃恢复、凭据提交回滚、数据目录迁移及跨端草稿版本冲突。独立会话默认保存并保留，导出校验后可删除，远程不能删除含文件的目录。Android 模拟器复测了相册附件进程重启恢复、长表格、系统 SAF、阅读锚点和跨后端切换。多端真实协作、磁盘耗尽、旧库异常中断和签名分发仍待完整验证。

已验证子 Agent 回执事务回滚与重投、遗失检索库重建、三窗口插件部署回滚和无界面 Host 启动后的扩展首包。三种真实模型协议已在同一会话完成读、改、复查、回退及重启后找回手改。首发并发重试、丢失回包、队列阻断与远程草稿转交均有隔离验证。迁移时新库丢失重建、发布前中断、源文件被占用已复测。索引回填已逐会话核对水位。手动全量重建耗时增加，仍测到 Host 调度长尾。长期运行、历史版本升级、物理设备联机与签发验收继续开放。

## 本轮未完成的实机验收

- 真实物理显示器 150% DPI 缩放（已通过 CDP `deviceScaleFactor: 1.5` 验收）与真实微软拼音输入法肉眼候选框组字交互（已通过 CDP `isComposing` / `keyCode: 229` 守卫验收）。
- 干净 Windows 虚拟机上的 NSIS 真实安装 / 升级 / 卸载图形向导点击。
- Gemini 官方接口、多步工具链与断网恢复。本轮仅验证另外三种协议，详见[真实模型记录](remediation-validation.md#真实模型消息交付与恢复)。
- 上游 npm 适配器包（`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`）的真实联网安装与外部 CLI 真实轮次（本机被动探测到 `codex-cli 0.172.0` 与 `2.1.289 (Claude Code)`；双代 ACP 协议已通过 `fake-acp-server.mjs` 全链路实测）。
- POSIX 真机下的 `pathKey` 与 `process.kill(-pid)`（Windows 上已通过参数化单测与源码校验）。
- 跨机非 loopback LAN / HTTPS / Tailscale WSS 远程配对（已通过 `127.0.0.1` 无界面 Host 与 `adb reverse` 实测）。
- Android `arm64-v8a` 物理设备、真实相机与不同厂商的 SAF 提供方、无障碍和通知权限、不同厂商后台保活、无线调试、Shizuku 及正式签名升级。

## 提交与分发

推送和发布由项目所有者另行决定。当前整改在本地 main 进行。

## 材料位置

[设计与取舍](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)记录技术决策和验收条件。[参考项目](references.md)列出对应版本和源码入口。
