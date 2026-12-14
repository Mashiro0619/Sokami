# @sokami/host-plugin-manager

Host 外部插件运行时与生命周期管理插件：负责 `<根目录>/plugins/` 下的零构建 TypeScript/TSX/CSS 编译（`rolldown@1.2.19`）、Node 24 `module.registerHooks` 单例共享、双端事务性热重载（HMR）与跨端失败回滚、按需 `pnpm`/`npm`/`git` 依赖与仓库安装（含 `pnpm-workspace.yaml` `allowBuilds` AST 审批与 29 项 `GIT_*`/`SSH_*` 环境变量清洗）、崩溃循环安全模式，以及 2 个受强制审批保护的收敛型 Agent 插件工具（`plugin_inspect`、`plugin_manage`）。

## 服务

提供 `ctx.pluginManager`（`PluginManagerService`）。

- `bootExternalPlugins()`：在第一方插件装配并 `started.resolve` 之后执行第二阶段装配；安全模式（`ctx.platform.disablePlugins`）下跳过加载并标记 `safe_mode`；加载完成后上报 `host/bootStable`。
- `list()` / `getSummary(id)` / `discoverBundledPlugins()` / `getDesktopManifest(connection?)`：读取已安装外部插件状态、随应用捆绑的官方扩展（`extensions/`）及桌面端编译产物清单。
- `inspect(source)`：只读校验 `local`、`link`、`archive`（`.zip`/ZIP64、`.tgz`/USTAR/PAX/GNU longname）、`git`、`bundled` 来源的 `package.json` `sokami` 清单（`manifestVersion: 1`、`id` 保留名、可选 `permissions`、SemVer 兼容性与预打包二进制扫描）。
- `install(params)` / `cancelInstall(jobId)`：串行（`KeyedMutex`）安装或链接插件、按需执行受控依赖/Git 拉取、编译 Host ESM 与 Desktop CJS-in-ESM 及 CSS 产物并立即热加载。
- `reload(id, { precheckOnly? })`：先编译候选修订 `rev-<N>`。`precheckOnly: true` 仅在内存中验证清单、平台兼容和 Rolldown 打包，不写文件、不切换插件。`plugin_inspect(action: "precheck")` 明示 `typeChecked: false` 与 `mounted: false`。TypeScript 类型由插件项目独立检查，运行时 API 需实际调用验证。
- `setEnabled(id, enabled)` / `checkUpdate(id)` / `update(params)` / `revert(id)` / `uninstall(id, { deleteData? })` / `cancelUninstall(id)`：启停、检查/应用/回退更新与卸载；`deleteData: true` 时同步清理 `ext_<safeId>__*` SQLite 表/视图/触发器、`ext.<id>.*` 与 `view.ext.<id>.*` 设置键及 `credentials/ext.<id>`。
- `approveBuilds(id, packages, jobId?)`：经 `yaml` AST 守卫写入 `pnpm-workspace.yaml` `allowBuilds`（拒绝锚点、别名、通配符、含凭据 Git URL 与非布尔值）并校验过期审批（`plugin.stale_approval`）。
- `setCompatibilityExemption(id, exempt, acceptRisk?)` / `scaffold(params)` / `syncTypes()` / `reportDesktop(connection, params)`：兼容豁免、脚手架生成、`.sokami-types/` 声明导出与渲染进程加载回执。

本地插件升级后可用 `plugin/syncTypes` 刷新 [Host SDK](../../../packages/plugin-sdk/README.md) 声明。导出的 `stopExecutions` 支持校验轮次、标记定时任务超时和读取停止回执状态。

## 依赖的服务

`platform`、`rpc`、`storage`、`settings`、`credentials`、`tools`。

## RPC 与通知

方法（全部经 Zod `z.strictObject` 校验，类型见 `src/protocol.ts`）：

- `plugin/list`、`plugin/desktopManifest`、`plugin/inspect`、`plugin/install`、`plugin/cancelInstall`、`plugin/installBundled`
- `plugin/reload`、`plugin/setEnabled`、`plugin/checkUpdate`、`plugin/update`、`plugin/revert`
- `plugin/uninstall`、`plugin/cancelUninstall`、`plugin/setCompatibilityExemption`、`plugin/approveBuilds`
- `plugin/scaffold`、`plugin/syncTypes`、`plugin/reportDesktop`

通知：

- `plugin/changed`：插件列表或单个插件状态变化。
- `plugin/installProgress`：安装/更新/构建审批的流式进度与日志行。
- `plugin/desktopSync`：驱动渲染进程按 `deployment` 的先后顺序加载或卸载指定修订的入口与样式。

## 热重载与恢复

构建预检、首次装载和热重载均经 `ctx.platform.compilePlugin` 启动一次性编译进程。子进程重新读取清单、比对入口和样式，编译双方源码后返回结果。Host 等子进程正常退出才发布修订。预检不落盘，热重载编译失败保留旧实例。进程退出会回收编译器的原生内存，实际插件仍与当前 Host 或渲染进程共享权限。

本地窗口调用 `plugin/desktopManifest` 注册连接，断开即退出确认集合。Host 在编译前固定参与窗口，仅向这些窗口分发候选部署。等待期间新窗口读取已发布版本。主进程只允许当前与候选两个修订的 JS 和 CSS。每个窗口用 `plugin/reportDesktop` 回传插件 ID、代码修订、部署代次和挂载结果。重复、过期及其他连接的回执不计入本轮确认。

`plugin/reload` 和开发链接自动重载共用同一流程。Host 先挂载候选代码，参与窗口全部确认后提交注册表，再把新版本发给期间加入的窗口。任一参与窗口失败、断开或超过 30 秒未确认，Host 尝试恢复原插件和路由，用更高的部署代次通知在线窗口恢复原代码，并再次等待确认。恢复不完整会标记失败。回滚限于编译入口、样式和注册的生命周期资源，无法撤销插件对外部文件或服务的写入。新装与升级仍分别报告安装和实际挂载状态。

同一 Host 进程累计尝试热加载最多 128 次，新增 Host 与桌面入口的编译字节合计上限为 32 MiB，失败的挂载也计入。该上限控制不同 ESM URL 累积的代码量，不代表堆内存上限。达到限制或已加载原生模块无法替换时，保留当前代码并标记待重启。用户从桌面重启后按磁盘源码重新装配。

## Agent 工具

向 `ctx.tools` 注册 2 个收敛后的核心工具：`plugin_inspect`（只读 `list` / `inspect` / `precheck`；仅远程 `git` 来源探测触发 `forceAsk: true`）与 `plugin_manage`（写操作 `scaffold` / `install` / `reload` / `set_enabled` / `uninstall` / `approve_builds` / `sync_types`，全部声明 `category: "write"`、`kind: "meta"`、`forceAsk: true` 并附带 `forceAskReason` 与 `nextStep` 提示）。压缩包解压采用流式 `yauzl` + `tar-stream`，`.module.css` 作用域化采用 PostCSS AST，开发链接模式（`kind: "link"`）内置 `chokidar` 防抖自动 HMR 监听，失败处理见上文热重载流程。

## 单例与隔离约定

- Host 单例表（`node:module` `registerHooks` + ES2022 字符串导出别名以兼容 Zod v4 保留字导出）：`@deepseek-ai/cordis`、`@sokami/contracts`、`zod`、`@sokami/process-tree`、`@sokami/text-io`。
- 插件自带的第三方 npm 包从 `<realPluginDir>/package.json` 就近解析；不自动扫描项目仓库内的 `.sokami/plugins/`。
- 拥有目录：`<根目录>/plugins/`（`registry.json`、`compatibility.json`、`.compiled/routes.json`、`.compiled/<id>/rev-<N>/`、`.staging/`、`.trash/`、`.sokami-types/`）。

## 配置

`Config` 为空对象 `z.strictObject({})`。

## 检查

```powershell
node --test plugins/host/plugin-manager/src/plugin-manager.test.ts
```
