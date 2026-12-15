# 当前状态

## 全仓整改

- 原 295 项基线（`2f1bc79`）按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)推进：239 项在表内场景修复并验证，6 项按产品决定调整，1 项撤回，49 项保留在跨物理设备、真机/跨平台系统、受限满盘测试卷或正式签名发布边界，明细见[整改追踪表](remediation.md)。
- 2026-12-15 在 `33b5ff1e` 之上开展全仓 47 参考仓深度安全与可靠性审计，新增入账 **Wave 0 全部 7 项 P0（`F-P0-01`–`07`）** 与 **Wave 1 全部 18 组切片（覆盖 `F-P1-*`、`F-P2-25/26`）**。截至本轮，Wave 0 与 Wave 1 全部代码整改、对抗性回归单测、参考仓登记修复、CI/CD 供应链 SHA 锁定与根 `pnpm test` 扩展测试覆盖均已完成并验证，提交记录见[整改追踪表 · Wave 0 + Wave 1](remediation.md#2026-12-15-全仓开源对标深度审计整改wave-0--wave-1)。

## 验收交接

**先检查隔离环境。** 第二轮曾有测试写入个人数据目录。新版必须在测试子进程设置 `SOKAMI_TEST_ROOT` 及其下的各数据路径，见[测试](testing.md)。旧产物不识别该变量，缺少隔离条件时禁止启动。不得访问个人数据或沿用失误脚本。

### 仍开放的 P0（跨物理环境 / 正式发布边界）

| 编号 | 剩余验证 | 通过条件 |
|---|---|---|
| #8 | 完整 Host 强退及[数据库写满](remediation-validation.md#第六轮检查点故障验证)已有恢复证据。还需在 F 盘专用可丢弃的受限测试卷模拟第二份备份满盘，禁止填满宿主盘 | 未提交任何覆盖，原文件、恢复副本及历史均可找回 |
| #174、#177 | `draft.conflict` 脱敏损坏根因（`F-P1-04`）已于 `0b569781` 修复并单测通过。仍需新 APK 在首发已受理且未回包时切断连接，及实体机与桌面、Web 交叉改稿断网实测 | 仅原操作产生一轮，空白页进入成功会话，新输入和已切换页面不受打扰。两件附件和批注完整，同文新修订不被旧回执清除 |
| #265 | 隔离副本 DPAPI 迁移与 Headless 盐值兼容（`4359e7b3`）已过。还需在干净系统实际安装、升级和迁移 | 数据库、插件、凭据和附件可用。拒绝迁移时保留旧根与无关文件 |

### 后续验证

[第七轮整改复核](remediation-validation.md#第七轮整改复核)已完成 Windows 原生 WinRT 通知零泄漏与 4 窗 4 小时无人值守长测（#156、#285 关闭）、百标签编辑器优化、跨服务前台优先调度、全 17 设置页双语/视觉矩阵、150 ms WAN 模拟代理与三协议真实 API 实测，以及 Android 字符级高亮、大缓存优化与 24 MiB 剪贴板有界流加固。本轮补充完成了 Wave 0/Wave 1 全量单测（含 `packages/safe-net` 与 `extensions/**/*.test.ts`）、Android 六模块 Gradle 单测、文档/参考仓一致性检查及 Windows 三件套打包与隔离启动冒烟。

1. #5、#6、#63、#114、#174、#177 待跨物理设备（实体 Android 手机 + 桌面 + Web）真实跨网断线合流验收。
2. #15 待物理键盘和输入法，#28/#45/#146/#250/#272 待 macOS/Linux 真机，#198/#219/#224 等 Android 交互项待实体手机，#265/#270/#271/#274/#275 待干净 Windows VM 安装与正式签名发布演练。

## 本轮未完成的实机验收

- 真实物理显示器 150% DPI 缩放（已通过 CDP `deviceScaleFactor: 1.5` 验收）与真实微软拼音输入法肉眼候选框组字交互（已通过 CDP `isComposing` / `keyCode: 229` 守卫验收）。
- 干净 Windows 虚拟机上的 NSIS 真实安装 / 升级 / 卸载图形向导点击。
- Gemini 官方接口、多步工具链与断网恢复。本轮仅验证另外三种协议，详见[真实模型记录](remediation-validation.md#真实模型消息交付与恢复)。
- 上游 npm 适配器包（`@agentclientprotocol/codex-acp`、`@agentclientprotocol/claude-agent-acp`）的真实联网安装与外部 CLI 真实轮次（本机被动探测到 `codex-cli 0.172.0` 与 `2.1.289 (Claude Code)`；双代 ACP 协议已通过 `fake-acp-server.mjs` 全链路实测）。
- POSIX 真机下的 `pathKey` 与 `process.kill(-pid)`（Windows 上已通过参数化单测与源码校验）。
- 跨机非 loopback LAN / HTTPS / Tailscale WSS 远程配对（已通过 `127.0.0.1` 无界面 Host 与 `adb reverse` 实测）。
- Android `arm64-v8a` 物理设备、真实相机与不同厂商的 SAF 提供方、无障碍和通知权限、不同厂商后台保活（`REQUEST_IGNORE_BATTERY_OPTIMIZATIONS` + FGS 复用悬浮窗已单测验证）、无线调试、Shizuku 及正式签名升级。

## 提交与分发

推送和发布由项目所有者另行决定。当前整改在本地 `main` 进行。

## 材料位置

[设计与取舍](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)记录技术决策和验收条件。[参考项目](references.md)列出 47 份本地参考仓版本与源码入口。
