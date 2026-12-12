# @sokami/desktop-plugin-manager

桌面 GUI 外部插件管理插件：在设置「工作区」分组下注册「插件」管理页，提供本地目录、开发链接、压缩包（`.zip`/`.tgz`）与 Git 四合一安装弹窗、官方捆绑扩展一键安装、双端热重载（HMR）、构建脚本（`allowBuilds`）审批、兼容豁免、脚手架创建、安全模式提示条与启动失败 Toast 引导。

## 依赖的服务

`host`、`slots`、`i18n`、`commands`、`native`。

## 消费的 Host 协议

`@sokami/host-plugin-manager/protocol` 的 `plugin/*` 方法与 `plugin/changed`、`plugin/installProgress`、`plugin/desktopSync` 通知（不直接 import Host 运行时代码）。

## 插槽与界面状态

- `settings.page`（`key: "plugins"`，`icon: "Puzzle"`，归入设置「工作区」分组）：
  - **安全模式提示条**：区分 `cli`、`manual`、`crash_guard` 三种原因，提供「以正常模式重启」。
  - **待重启提示条**：原生模块被占用或达到[热重载预算](../../host/plugin-manager/README.md#热重载与恢复)时，汇总需重启的插件并提供重启入口。
  - **官方捆绑扩展卡**：列出随应用 `resources/extensions/` 提供的扩展（如 `acp`）并支持一键安装。
  - **已安装插件列表**：展示版本、来源、实际 Host 修订、已发布桌面修订、部署代次、窗口挂载数与 `permissions` 自述标签。候选部署期间显示本轮确认进度，禁用重复操作。支持用 `Switch` 启停插件、点击热重载按钮或打开操作菜单（检查更新、回退、构建脚本审批、兼容豁免、打开目录、卸载）。
  - **破坏性确认弹窗**（`ConfirmDialog`，默认聚焦取消）：卸载（可选同时清空 `ext_<id>_*` 表、设置与凭据）、更新（展示新增 `permissions`）、`allowBuilds` 逐包批准与兼容豁免。
  - **安装弹窗**（`InstallDialog`）：4 标签（本地/链接/压缩包/Git）→ `plugin/inspect` 预检与同进程完全信任警告 → 单调 ID 实时日志流与取消按钮。
- 首次连接后若处于 `crash_guard` 安全模式或存在启动失败的外部插件，弹出一次性 Toast 引导直达 `settings.open({ page: "plugins" })`。

## 设置键与词典

- 无独立设置键。
- 词典键前缀：`plugin-manager.*`（`src/locales/zh-CN.ts`）。

## 配置

`Config` 为空对象 `z.strictObject({})`。

## 检查

```powershell
node --test plugins/desktop/plugin-manager/src/state.test.ts
```
