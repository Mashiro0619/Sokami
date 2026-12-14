# 当前状态

## 全仓整改

基线 `2f1bc79`。按[整改设计](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md)推进，295 项处置、证据和回归范围见[整改追踪表](remediation.md)。

## 验收交接

当前 295 项中，223 项在表内场景修复并验证，6 项按产品决定调整，1 项撤回，65 项开放。[第二轮复核](remediation-validation.md#第二轮验收复核)关闭 #9、#49、#56、#102、#113、#119、#230、#269。其余按[追踪表](remediation.md)最后一列验收。

**先检查隔离环境。** 第二轮曾有测试写入个人数据目录。新版必须在测试子进程设置 `SOKAMI_TEST_ROOT` 及其下的各数据路径，见[测试](testing.md)。旧产物不识别该变量，缺少隔离条件时禁止启动。不得访问个人数据或沿用失误脚本。

### 仍开放的 P0

| 编号 | 剩余验证 | 通过条件 |
|---|---|---|
| #8 | 完整 Host 中途强退已有恢复证据。还需在 F 盘专用可丢弃的受限测试卷模拟第二份备份满盘，禁止填满宿主盘 | 未提交任何覆盖，原文件、恢复副本及历史均可找回 |
| #174、#177 | 新 APK 在首发已受理且未回包时切断连接，重连前分别停在空白页、切走和输入新内容。实体机与桌面、Web 交叉改稿及断网 | 仅原操作产生一轮，空白页进入成功会话，新输入和已切换页面不受打扰。两件附件和批注完整，同文新修订不被旧回执清除 |
| #265 | 隔离副本 DPAPI 迁移和后续使用已过。还需在干净系统实际安装、升级和迁移 | 数据库、插件、凭据和附件可用。拒绝迁移时保留旧根与无关文件 |

### 下一轮验收

现有[本地构建](remediation-validation.md#当前可供复查的本地构建)来自 `fd084296`，后续应用代码到 `366c5cbf`。项目所有者另行分派耗时验证和构建。按同一基线记录代码提交、环境、产物摘要和阻塞条件。

1. 优先用新 APK 回归 #224、#219。API 36 远程运行中等待审批，叠加两件附件和输入法，重复横竖屏切换。原包 4/4 无响应。验证可读完整说明、能操作审批和停止，滚动不反复抢回焦点。接着验 #174 和 #177。
2. 按[开发环境](development.md)复跑检查、Android 测试及 Windows 三种打包。Electron 测试脚本要指定测试文件。对新包验证 #15、#262 的默认开关键、改绑、解绑、Esc 透传与点击高度。便携版按实际窗口核对退出和子进程回收。安装环境独立验收。
3. 按[逐进程采样](testing.md#windows-桌面资源采样)对照 #156、#285 的通知与热重载。#130 在 20 张 4K 图翻页、关闭、空闲、内存压力后分别记录 GPU 进程私有内存。先定位增长来源。
4. #6 复用 90,005 事件的万轮样本。#76 按 `search/status` 返回的 `status` 对象计时，#77 走完整 Agent。#84 复核短窗口多协议输入、压缩次数与等待。定时任务使用 `ext/schedules/upsert` 创建，使用 `ext/schedules/history` 读取结果。
5. 其他按[场景 A 至 G](../.agents/notes/proposed/architecture/2026-12-12-sokami-reliability.md#必须走完的真实开发任务)补证，分开记录本机、CI、真机与外部服务结果。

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
