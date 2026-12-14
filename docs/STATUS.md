# 当前状态

## 全仓整改

基线 `2f1bc79`。按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)推进，295 项处置、证据和回归范围见[整改追踪表](remediation.md)。

## 验收交接

当前 295 项中，230 项在表内场景修复并验证，6 项按产品决定调整，1 项撤回，58 项开放。[第四轮复核](remediation-validation.md#第四轮验收复核)关闭 #76、#77、#84、#167、#210 和 #228。跨设备、长时压力与平台安装的验收条件见[追踪表](remediation.md)最后一列。

**先检查隔离环境。** 第二轮曾有测试写入个人数据目录。新版必须在测试子进程设置 `SOKAMI_TEST_ROOT` 及其下的各数据路径，见[测试](testing.md)。旧产物不识别该变量，缺少隔离条件时禁止启动。不得访问个人数据或沿用失误脚本。

### 仍开放的 P0

| 编号 | 剩余验证 | 通过条件 |
|---|---|---|
| #8 | 完整 Host 强退及[数据库写满](remediation-validation.md#第六轮检查点故障验证)已有恢复证据。还需在 F 盘专用可丢弃的受限测试卷模拟第二份备份满盘，禁止填满宿主盘 | 未提交任何覆盖，原文件、恢复副本及历史均可找回 |
| #174、#177 | 新 APK 在首发已受理且未回包时切断连接，重连前分别停在空白页、切走和输入新内容。实体机与桌面、Web 交叉改稿及断网 | 仅原操作产生一轮，空白页进入成功会话，新输入和已切换页面不受打扰。两件附件和批注完整，同文新修订不被旧回执清除 |
| #265 | 隔离副本 DPAPI 迁移和后续使用已过。还需在干净系统实际安装、升级和迁移 | 数据库、插件、凭据和附件可用。拒绝迁移时保留旧根与无关文件 |

### 后续验证

[第五轮桌面与 Web 验证](remediation-validation.md#第五轮草稿同步复核)及[第六轮 Android 验证](remediation-validation.md#第六轮-android-首发和附件)已覆盖旧发送回执与改稿并发。#114、#174、#177 仍需实体手机和跨设备断网验证。各端产物见[本地构建](remediation-validation.md#当前可供复查的本地构建)。

1. #156、#285 在专用 Windows 环境核对原生通知中心、响铃、点击及释放，再做四小时资源复测。按[逐进程采样](testing.md#windows-桌面资源采样)区分主进程通知、渲染进程句柄与已退出的编译进程。
2. #5、#6 继续测跨机弱网、冷导航和大历史切换。计算首行时间及随后两帧，单独记录 Host 重建与浏览器资源加载。
3. #15 待物理键盘和输入法。#174、#177 待跨设备弱网和离线合并。#219、#224 待实体机与多来源审批。其他未验项按[场景 A 至 G](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md#必须走完的真实开发任务)补证。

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
