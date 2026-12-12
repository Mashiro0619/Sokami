# Agent Note: 分发与外部插件

Status: proposed

## 问题

> [!IMPORTANT]
> 2026-12-05 `/grill-me` 已完成方向重校准（权威决定见 [方向重校准与终态直达路线图](../../implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md)）：本页中的**Windows 三件套分发、系统托盘、自定义 NSIS 卸载页、多形态更新、`electronFuses`、数据库备份与第三方许可证**继续有效（并新增多窗口与中英文切换，归入模块 4）；**外部插件**部分已升级为模块 1 的终态目标——**砍掉陌生第三方 npm 注册表发行、`@sokami/plugin-sdk` 对外发包与强制必填 `permissions` 校验**，改为「统一标准 Cordis 插件（本地目录 / Git / 压缩包）+ TS/TSX 零构建直载 + 双端真 HMR 热重载 + Agent 自写/重载工具（高风险审批与预检）+ 可选 `permissions`」，并直接用 ACP 外部 Agent 作为首个标杆插件验收。模块 1 开工时按该终态重写插件协议细节。

阶段 4 是 Sokami 面向真实桌面分发与第三方扩展的收口阶段，涵盖两条主线：一是 Windows 三件套（NSIS 安装包、单文件便携版、绿色 `.zip` 压缩包）的安装、升级、卸载、系统托盘、代码签名与加固、数据库版本备份及第三方开源许可证清单；二是外部插件的包格式、权限明示、标准依赖与 Git 仓库安装、双端加载与共享单例、启停更新回退卸载以及安全模式防崩溃。

本记录最初写于 2026-11-16，曾沿用旧版保守假设（`%APPDATA%\Sokami`、不做便携版、无搬迁界面、无托盘规格、禁止包管理器与 Git 仓库、无权限标签、误称凭据无所有者）。2026-11-25 蓝图与 2026-12-05 产品取舍访谈已全部对齐，现基于当前代码库与 DSH、Pi、Codex、OpenCode、PI-Desktop 真实源码交叉核对，整体升级为阶段 4 的唯一权威设计。每个流程均按用户经过写出：入口、状态、等待、失败落点与恢复路径。

## 提案

六项核心决定（含 2026-11-25 蓝图与 2026-12-05 拍板）：

1. 应用是单一更新单元：Electron 壳、Host 与全部第一方插件共享同一版本号与发布包；统一检查 GitHub Releases，仅 NSIS 安装版支持应用内下载、校验与静默覆盖安装，便携版与绿色 `.zip` 提示新版本并一键跳转下载页；退出时不顺带安装。
2. 关窗行为与系统托盘由后台活跃度驱动：默认「有后台任务时留托盘、无任务时直接退出」（设置可切换为「始终最小化到托盘」或「始终退出」），Windows 通知区图标运行期默认常驻并在退出前显式销毁。
3. 卸载默认保留业务数据（`~/.sokami` 或 `bootstrap.json` 指向的自定义目录）与 `Local State` DPAPI 密钥；自定义 NSIS 卸载页提供默认不勾选的「同时删除用户数据」选项及二次确认。
4. 外部插件仅支持全局托管安装（`<根目录>/plugins/`），不做项目仓库 `.sokami/plugins/` 自动发现；以预打包 ESM 零前置安装为主，含标准 `dependencies` 或 Git 来源时按需调用本机 `pnpm`/`npm` 与 `git`，默认禁用生命周期脚本，发现构建脚本时弹窗逐包批准；预打包路径拒绝 `.node`/`.dll`/`.exe` 二进制，通过包管理器经 `allowBuilds` 显式批准的 `.node` 不硬拦但不承诺 Electron ABI 兼容与自动编译（由用户自担风险）。
5. 清单必填 `sokami.permissions` 受控能力标签，安装与更新确认页同时醒目提示「外部插件与 Sokami 同进程运行、拥有完整系统权限，标签由作者自述而非硬隔离」；更新时高亮新增权限。
6. 外部插件的全部改动（安装、启停、更新、回退、卸载）均在整应用重启后生效；外部插件在第一方插件装配完成后执行第二阶段 `assemble()`，单个插件失败不阻塞应用启动，并提供 `--disable-plugins` / `--safe-mode`、连续启动崩溃自动降级与致命故障恢复对话框。

### 插件与归属

| 单元 | 切片 | 拥有什么 |
|---|---|---|
| `apps/desktop` 主进程 | 4A–4C | 系统托盘与关窗拦截（`tray.ts`）、更新状态机与多形态分发（`updater.ts`）、自定义 NSIS 脚本与 `electronFuses`、`sokami://app/plugins/` 与 `/shared/` 路由、安全模式参数与连续崩溃计数 |
| `apps/desktop` 构建脚本 | 4A | 构建期第三方开源许可证采集脚本（产出 `out/renderer/licenses.json`） |
| Host `platform` | 4A | 平台连接上的 `host/activity` 查询与 `host/activityChanged` 聚合推送（供 `sessions`、`tool-shell`、`terminals`、`plugin-manager` 登记活跃度） |
| Host `storage` | 4A | 应用版本变更前的 `VACUUM INTO` 自动备份与最近 2 份保留 |
| 桌面 `shell` | 4A | 关于页 `about.section` 扩展插槽、第三方开源许可证搜索弹窗、设置内「窗口与托盘」分组 |
| 桌面 `native` | 4A–4C | `ctx.native.tray`（同步关窗与托盘偏好）、`ctx.native.update`（更新状态镜像与操作）、`ctx.native.relaunch`（整应用重启，可选安全模式） |
| 桌面 `updates`（新，`@sokami/desktop-updates`） | 4B | 侧栏底部更新条、更新对话框（含不兼容外部插件提醒）、重启前活跃任务确认、关于页「更新」分组、更新后首启提示 |
| Host `credentials` | 4C | 扩展所有者正则支持 `ext.<id>`，新增内部 `purgeOwner(owner)` 供卸载清空凭据 |
| Host `settings` | 4C | 新增内部 `deleteByPrefix(prefix)` 供卸载清空插件设置键 |
| 桌面 `settings` | 4C | 为外部插件注册的设置页提供兜底导航分组「扩展」（`extensions`） |
| Host `plugin-manager`（新，`@sokami/host-plugin-manager`） | 4C–4D | `<根目录>/plugins/`、`registry.json`、`compatibility.json`、检查/安全解包/依赖与 Git 安装/构建脚本批准/卸载与 `.trash/` 延迟清理、`plugin/*` RPC 与通知 |
| `apps/host` 入口 | 4C | 接收 `paths.plugins` 与 `disablePlugins`、注册 Host 单例解析钩子、读取登记文件并执行第二阶段 `assemble()` |
| `apps/desktop` 渲染入口 | 4C | 共享模块发布、读取可加载桌面入口、`import()` 与第二阶段 `assemble()`、经 `plugin/reportDesktop` 回报状态 |
| 桌面 `plugin-manager`（新，`@sokami/desktop-plugin-manager`） | 4C–4D | 设置页「插件」、安装/更新/权限与构建脚本批准对话框、安全模式横幅、插件启动失败提示与精确版本豁免 |
| `@sokami/plugin-sdk`（新，`packages/plugin-sdk`） | 4D | 发布给插件作者的类型声明与 Vite 构建预设（含独立构建与 `.d.ts`） |

### 数据目录、安装形态与卸载

业务数据根目录与 Electron 运行时目录沿用现行分离设计（[存储](../../../../docs/subsystems/storage.md#目录)）：

- 业务根目录优先级：`SOKAMI_HOME` 环境变量 > `%LOCALAPPDATA%\Sokami\bootstrap.json` 的 `home` 字段 > 默认 `~/.sokami`。设置「关于」页已内置原子迁移、切换与 DPAPI `Local State` 交接重启流程。
- Electron 运行时目录位于 `%LOCALAPPDATA%\Sokami\runtime\<16位路径哈希>\`，保存 Chromium 缓存、单实例锁与 `Local State`（DPAPI 保护的 `os_crypt.encrypted_key`）。
- 打包脚本 `pnpm package:win` 同步产出三种 Windows x64 形态，主进程在启动时仿 Codex `InstallContext` 判定当前形态：

| `installMode` | 判定规则（设计决定，Phase 0 实测确认产物布局） | 支持应用内自动安装更新 |
|---|---|---|
| `unpackaged` | `!app.isPackaged` | 否 |
| `portable` | 已打包且 `PORTABLE_EXECUTABLE_FILE` 非空 | 否（只读检查 + 跳转下载页） |
| `nsis` | 已打包、非便携版、且安装目录存在 `resources/app-update.yml` 与 `Uninstall Sokami.exe` | 是（`NsisUpdater`） |
| `zip` | 已打包、非便携版、但不满足 `nsis` 条件（绿色解压目录） | 否（只读检查 + 跳转下载页） |

NSIS 安装与卸载规则：

- 延续 `oneClick: false`、`perMachine: false`、`allowToChangeInstallationDirectory: true`，并显式配置 `allowElevation: false`（按用户安装到 `%LOCALAPPDATA%\Programs\Sokami`，更新无 UAC 弹窗）。
- 通过 `apps/desktop/packaging/installer.nsh` 的 `customInstall` 在自定义用户安装目录上授予 `ALL RESTRICTED APPLICATION PACKAGES`（`*S-1-15-2-2`）只读与执行权限（`(OI)(CI)(RX)`），避免 Chromium 沙箱在非默认目录启动受阻（Phase 0 实测验证）。
- `deleteAppDataOnUninstall` 保持 `false`。常规卸载（`${IfNot} ${isUpdated}` 且非静默）通过自定义 `nsDialogs` 卸载页展示默认**不勾选**的复选框「同时删除用户数据（会话、设置、已保存密钥与外部插件）」，并在下方展示解析后的实际目录：
  - 优先读取 `%LOCALAPPDATA%\Sokami\bootstrap.json` 中的 `home`（严格校验为合法绝对目录且非盘符根、非系统目录、非用户主目录本身；格式异常时跳过自定义路径并提示手动清理），否则为 `%USERPROFILE%\.sokami`。
  - 未勾选（默认）：仅删除程序目录、快捷方式与更新下载缓存，保留业务根目录与 `%LOCALAPPDATA%\Sokami\runtime\`（确保重装后会话与 API Key 均可用）。
  - 勾选后：点击卸载时再弹一次 `MessageBox MB_YESNO|MB_ICONEXCLAMATION`（默认 `IDNO`）二次确认，确认后删除业务根目录与 `%LOCALAPPDATA%\Sokami\`（含 `bootstrap.json` 与 `runtime\`）。
- 升级覆盖流程（`${isUpdated}` 为真）跳过卸载页，绝不触碰业务数据或 `Local State`。

### 系统托盘与关闭行为

后台活跃度采用单一所有者汇总，避免渲染进程卡死或重载时误判：

- Host `platform` 维护活跃度提供者注册表，由 `sessions`（运行中主会话与子 Agent 轮次）、`tool-shell`（运行中后台长任务）、`terminals`（存活 PTY 终端）、`plugin-manager`（进行中的插件安装）登记计数与简短条目列表；仅在计数或状态变化时经平台连接推送 `host/activityChanged`，并支持按需请求 `host/activity`。
- 主进程缓存最近一份 Host 活跃度快照，并与主进程自身的 `updater` 下载状态合并，形成同步可读的当前活跃摘要。

```ts
// 示意：平台连接活跃度摘要
interface HostActivityItem {
  readonly kind: "turn" | "background_job" | "terminal" | "plugin_install";
  readonly label: string;
}

interface HostActivitySummary {
  readonly runningTurns: number;
  readonly backgroundJobs: number;
  readonly runningTerminals: number;
  readonly pluginInstalls: number;
  readonly items: readonly HostActivityItem[];
}
```

设置键与行为：

| 设置键 | 类型与默认值 | 语义 |
|---|---|---|
| `app.closeBehavior` | `"when_busy" \| "tray" \| "quit"`，默认 `"when_busy"` | `when_busy`：存在活跃后台任务（运行中轮次、后台命令、存活 PTY 终端、插件安装或更新下载）时隐藏窗口到托盘，无任务时退出；`tray`：始终隐藏到托盘；`quit`：始终退出（有活跃任务时先弹确认框） |
| `app.tray.alwaysShow` | `boolean`，默认 `true` | 运行期间常驻 Windows 托盘图标；关闭时仅在窗口隐藏到托盘期间创建图标 |

- 为保证 `window.on("close")` 同步决策且不依赖 Host 响应，上述两项偏好同步镜像到 `window-state.json`。
- 首次因关窗自动隐藏到托盘时，通过 Windows 原生通知提示用户「Sokami 仍在后台运行（附当前任务摘要），点击托盘图标可恢复窗口，右键可退出」，并在 `window-state.json` 记录 `trayNoticeShown: true`，后续不再重复打扰。
- 托盘图标使用多尺寸 `apps/desktop/build/icon.ico`（Phase 0 核对并补齐 `16/20/24/32/48/256` 帧）；悬浮提示动态显示 `Sokami` 或 `Sokami — N 项后台任务运行中`。
- 左键单击托盘图标恢复、显示、置前主窗口并清除任务栏闪烁；右键菜单全部使用 `apps/desktop/src/main/strings.ts` 中文文案：禁用态状态行、`打开 Sokami`、`检查更新`（就绪时为 `重启以更新到 <版本>`）、分隔线、`退出 Sokami`（有活跃任务时唤起窗口或原生确认框，确认后走 `before-quit` 单一退出路径）。
- `before-quit` 与致命退出路径中必须显式调用 `tray.destroy()`，避免 Windows 通知区残留幽灵图标。

### 更新与多形态分发

更新状态机由主进程拥有，桌面 `native` 暴露 `ctx.native.update` 只读镜像与四个操作：

```ts
// 示意
type InstallMode = "nsis" | "portable" | "zip" | "unpackaged";

type UpdateState =
  | { status: "unsupported"; reason: "unpackaged" | "unconfigured"; installMode: InstallMode }
  | { status: "idle"; installMode: InstallMode; checkedAt?: number }
  | { status: "checking"; installMode: InstallMode; manual: boolean }
  | {
      status: "available";
      installMode: InstallMode;
      revision: number;
      version: string;
      notesUrl: string;
      bytes?: number;
      canAutoInstall: boolean;
    }
  | { status: "downloading"; installMode: "nsis"; revision: number; version: string; percent: number }
  | { status: "ready"; installMode: "nsis"; revision: number; version: string; notesUrl: string }
  | {
      status: "error";
      installMode: InstallMode;
      stage: "check" | "download" | "verify";
      version?: string;
      message: string;
    };

interface NativeUpdate {
  readonly state: Source<UpdateState>;
  check(): Promise<void>;
  download(expectedRevision: number): Promise<void>;
  cancelDownload(): Promise<void>;
  install(expectedRevision: number): Promise<void>;
}
```

主进程协调器规则：

- `NsisUpdater` 显式关闭 `autoDownload = false`、`autoInstallOnAppQuit = false`，并在任何渠道设置之后重设 `allowDowngrade = false`（规避 `electron-updater` 渠道 setter 隐式放开降级的行为）；所有 HTTP 请求带 60 秒空闲超时，并遵循系统代理与严格 TLS 校验，不附带任何用户数据或安装标识。
- 严格用 `semver.gt(candidate, current)` 判定存在新版本；每次发现新候选版本递增单调 `revision` 令牌，`download` 与 `install` 校验 `expectedRevision`，防止过期的 UI 确认误触另一版本。
- `portable` 与 `zip` 形态不调用 `quitAndInstall`，仅通过只读 HTTPS 拉取同一发布源的 `latest.yml` 元数据（解析 `version`、`files[].size` 与对应 GitHub Release 地址），命中新版本时进入 `available` 且 `canAutoInstall: false`，界面提供「打开下载页」经 `shell.openExternal` 交给系统浏览器。
- 未配置发布源（构建时无 `publish` 仓库信息）时处于 `unsupported (unconfigured)`：自动检查静默跳过，关于页显示「当前构建未配置更新源」。测试构建可在打包期通过构建环境变量注入本地静态 HTTP 更新源；正式打包产物运行时不接受外部参数或环境变量覆写更新源地址。
- 轮询调度：设置键 `app.update.autoCheck`（默认 `true`）；开启时于启动 30 秒后检查一次，正常每 6 小时检查一次（带 ±20% 随机抖动与单调时钟），自动检查失败时按 10 → 20 → 40 → 60 分钟指数退避且不弹任何提示。关于页与托盘的手动检查复用进行中的检查，始终展示明确结果（检查中 / 已是最新版本与检查时间 / 失败原因与重试）。

用户经过与界面归属：

1. 发现新版本：仅在 `workbench.sidebar.bottom` 出现一行克制的「有新版本 `<版本>`」，不弹窗、不抢焦点、不自动下载。
2. 更新对话框：点击更新条或关于页按钮打开，展示版本号、包体大小、「查看更新内容」外链；若已装外部插件中有不满足目标版本 `engines.sokami` 的条目，明确列出「更新后这些插件将暂停加载，直到发布兼容版本」。NSIS 形态显示「下载」「稍后」，便携版 / `.zip` 显示「打开下载页」「稍后」。
3. 下载中：关闭对话框不影响下载，侧栏条实时显示「正在下载更新 42%」，支持取消。
4. 校验就绪：NSIS 下载完并通过 SHA-512（有签名时同时核对 `publisherName`）后变为「重启以更新」。点击时若存在活跃后台任务，先在确认框列出运行中对话、后台命令、存活终端与进行中的插件安装，按钮「停止并更新」「稍后」。
5. 安装与首启提示：确认后走完主进程退出流程（销毁托盘、等待 Host 优雅退出），调用 `quitAndInstall(true, true)` 静默覆盖安装并重新拉起。新版本首次启动检测到 `semver.gt(current, lastLaunchedVersion)` 时弹出右下角 Toast「已更新到 `<版本>`」，带「查看更新内容」动作。
6. 退出未点安装：因 `autoInstallOnAppQuit = false`，退出立刻结束，不触发安装器。

失败落点：

| 失败 | 用户看到什么 | 应用状态 |
|---|---|---|
| 自动检查失败 | 无任何界面打扰（仅写主进程日志） | 不变，进入指数退避 |
| 手动检查失败 | 关于页显示原因与「重试」 | 不变 |
| 下载失败或取消 | 侧栏条与关于页显示失败原因与「重试」 | 不变 |
| 校验失败（SHA-512 或发布者签名不符） | 「更新包未通过校验，已放弃安装」，附「打开下载页」 | 不变，丢弃缓存文件 |
| 升级后迁移失败 | 启动失败视图，标明插件名、迁移版本、错误与备份文件路径 | 数据库保持原样（见下节） |

- 主进程因此首次发出只读更新网络请求，落地切片 4B 时同步更新 [安全页](../../../../docs/subsystems/security.md#网络)。

### 签名与加固

- 代码签名按环境变量驱动：构建环境提供证书配置时自动签名，并启用 `publisherName` 校验；未提供时产出未签名包（更新完整性仍由 HTTPS 与 `latest.yml` SHA-512 保障，Windows SmartScreen 首次运行会提示确认）。证书选型与持有方在首次公开分发前由项目所有者确认。
- 通过 `electron-builder` 的 `electronFuses` 收紧打包可执行文件：
  - `runAsNode: false`（Host 运行在 Electron `utilityProcess`，不依赖 `ELECTRON_RUN_AS_NODE`）。
  - `enableNodeCliInspectArguments: false`（打包态禁用 `--inspect`）。
  - `onlyLoadAppFromAsar: true`（外部插件位于数据目录，由 Host 与 `sokami://app/plugins/` 协议处理器读取，不受限制）。
  - `enableEmbeddedAsarIntegrityValidation: true`（篡改 `app.asar` 拒绝启动）。
  - `enableCookieEncryption: true`。
  - `enableNodeOptionsEnvironmentVariable`：OpenCode 源码注释指出关闭该项可能连带剥离 `NODE_EXTRA_CA_CERTS`（影响企业根证书或终端子进程），Phase 0 在 Electron 45 Windows 实测后按数据拍板。

### 数据备份与版本升级

- 延续 [存储](../../../../docs/subsystems/storage.md#迁移) 的事务性迁移与 `storage.newer_schema` 拒绝降级机制。
- Host `storage` 新增版本元信息记录（`storage_meta` 或同等受控表，随 `storage` 自身 schema 管理），保存上次成功启动的 `appVersion`（经 `ctx.platform.appVersion` 读取）。
- 仅当 `sokami.db` 在本次打开前已存在、且记录的版本与当前 `appVersion` 不同时，在**任何**插件执行 `migrate()` 之前执行 `VACUUM INTO`：
  - 先写入 `<根目录>/data/backup/sokami-<旧版本>-<时间戳>.db.tmp`，成功后原子改名为 `.db`；失败则删除 `.tmp` 并抛出 `storage.backup_failed` 终止 Host 启动，绝不带着无备份的数据库跑迁移。
  - 按修改时间保留最近 2 份备份，自动清理更早的备份文件。
  - 仅备份 SQLite 数据库；凭据密文与内容寻址资源文件不被迁移修改，不重复复制。
- 迁移失败时启动失败视图展示「数据升级失败」、出错插件与迁移版本、脱敏错误原文、备份文件绝对路径，提供「打开数据文件夹」「复制详情」及「查看发布页」（配置了 `PROJECT_URL` 时）。恢复方式为手动装回上一版本并将备份覆盖 `sokami.db`。

### 第三方开源许可证与发布

- 新增构建期脚本采集 `main`、`host`、`preload`、`renderer` 实际打包模块与 `apps/desktop/package.json` 的外置 `dependencies`（含 `node-pty`、`koffi`、`@silvia-odwyer/photon-node`、`@vscode/ripgrep`、`web-tree-sitter`、`tree-sitter-*` 等），按 `(name, version)` 去重合并许可证类型、主页/仓库与完整许可证文本，输出 `out/renderer/licenses.json`（缺失关键许可证字段时构建告警或按规则显式登记）。
- 关于页法律信息分组新增「第三方开源许可证」行，点击后懒加载 `sokami://app/licenses.json` 并在官方 shadcn `Dialog`（配 `InputGroup` 搜索、`ScrollArea` 与可折叠条目）中展示；同时随安装包保留 Electron 自带的 `LICENSES.chromium.html` 并提供打开入口。
- 编写发布操作手册 `docs/cookbook/release-windows.md`，覆盖干净检出构建、干净 Windows 安装、带旧数据与凭据升级、保留数据卸载与清空数据卸载、便携版与绿色 `.zip` 冒烟。上传与公开由项目所有者执行。

### 外部插件的包与权限明示

外部插件是一个包含 `package.json` 的目录或其 `.tgz`（`npm pack` 产物），也可以是 Git 仓库。**仅支持全局安装到 `<根目录>/plugins/`，不扫描项目仓库内的 `.sokami/plugins/`**（项目级扩展继续走带 SHA-256 信任门禁的 Skills、`.mcp.json` 与 Hooks）。

```json
{
  "name": "sokami-plugin-weather",
  "version": "1.2.0",
  "description": "查询天气的工具",
  "engines": { "sokami": ">=0.1.0 <0.2.0" },
  "sokami": {
    "manifestVersion": 1,
    "id": "weather",
    "displayName": "天气",
    "icon": "./assets/icon.png",
    "platforms": ["win32"],
    "permissions": ["network", "tools", "ui"],
    "host": "./dist/host.js",
    "desktop": {
      "entry": "./dist/desktop.js",
      "styles": ["./dist/desktop.css"]
    }
  }
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `name`、`version` | 是 | 合法 npm 包名与 SemVer 版本 |
| `engines.sokami` | 是 | 合法 SemVer 范围；当前应用版本不在范围内且无精确豁免时拒绝安装或跳过加载 |
| `sokami.manifestVersion` | 是 | 固定 `1` |
| `sokami.id` | 是 | `^[a-z][a-z0-9-]{2,31}$`，在已安装插件中唯一，且不与任何第一方插件重名 |
| `sokami.permissions` | 是 | 去重后的受控能力枚举数组（允许空数组 `[]` 表示无额外敏感能力） |
| `sokami.host` | 与 `desktop` 至少其一 | Host 入口 ES 模块相对路径，导出 `name`（须为 `ext.<id>`）、`apply`，可选 `inject`、`Config` |
| `sokami.desktop` | 与 `host` 至少其一 | `{ entry, styles? }`，桌面入口 ES 模块与样式表相对路径 |
| `sokami.displayName` | 否 | 界面展示名，缺省取 `name` |
| `sokami.icon` | 否 | 包内图标相对路径（`.png`/`.svg`/`.webp`/`.jpg`，≤ 256 KiB，不执行 JS 读取，校验 `realpathSync` 不越界；SVG 仅经 `<img>` 展示） |
| `sokami.platforms` | 否 | `("win32" \| "darwin" \| "linux")[]`，缺省表示全平台 |

`sokami.permissions` 受控枚举：

| 标签 | 界面中文名 | 覆盖行为 |
|---|---|---|
| `filesystem` | 文件系统 | 读写本机文件或目录 |
| `network` | 网络访问 | 经 Host 发起外部网络请求 |
| `shell` | 命令与进程 | 启动子进程或执行系统命令 |
| `credentials` | 加密凭据 | 经 `ctx.credentials` 存取本插件专属密钥 |
| `storage` | 本地存储 | 经 `ctx.storage` / `ctx.settings` 建表或持久化设置 |
| `sessions` | 会话与上下文 | 读取会话事件、注入上下文源或参与轮次 |
| `tools` | 工具与钩子 | 向模型注册工具、命令或生命周期钩子 |
| `ui` | 桌面界面 | 向插槽、面板、命令面板或设置页注册组件 |

- 外部插件没有主进程入口；主进程是应用的信任根，不加载数据目录内的代码。
- 命名约定（同进程无法强制隔离，但卸载「同时删除数据」按此约定清理）：
  - Cordis 插件 / fiber 名称：`ext.<id>`。
  - SQLite 表名：`ext_<id 下划线>_<object>`；迁移所有者键：`ext.<id>`。
  - 加密凭据目录：`credentials/ext.<id>/<crd_id>`（由 `host-credentials` 按 `this.ctx.fiber.name` 自动归属）。
  - 设置键：`ext.<id>.<camelCase>`；命令与自定义插槽：`ext.<id>.<name>`。
  - RPC 方法与通知：`ext/<camelId>/<action>`；错误码：`ext.<camelId>.<reason>`。
  - 工具名遵循 [Host `tools`](../../../../plugins/host/tools/README.md) 规则且不与已有工具重名。

### 安装、标准依赖与构建脚本批准

支持四种来源，采用双轨安装策略：

| 来源 | 用户输入 | 安装模式 |
|---|---|---|
| 本地目录（复制）或 `.tgz` | 选择文件夹或 `.tgz` 文件 | 无 `dependencies` 走预打包零前置；含 `dependencies` 时按需调用本机 `pnpm`/`npm` |
| 开发链接（直挂） | 选择本地目录（位于插件页「更多」入口） | 不复制、不跑包管理器，直接从源目录加载（作者自行构建与管理依赖） |
| npm 注册表 | 包名（可选 `@版本` / `@标签`） | 先读元数据；无 `dependencies` 直接下载 `.tgz` + 校验 `dist.integrity` 解包；含 `dependencies` 调用本机 `pnpm`/`npm` 安装 |
| Git 仓库 | `https://` / `ssh://` / `github:` URL（可选 `ref` 分支/标签/提交） | 调用本机 `git` 浅克隆到暂存目录并解析固定 40 位 commit SHA；含 `dependencies` 或需构建时按需调用本机 `pnpm`/`npm` |

- **模式 1（预打包零前置，推荐）**：无需用户电脑安装 Node、`pnpm`、`npm` 或 `git`。压缩包 ≤ 50 MiB，解包后 ≤ 250 MiB、≤ 5,000 个文件；严格拒绝符号链接、硬链接、`..` 与绝对路径/Windows 盘符穿越；**严格拒绝 `.node`、`.dll`、`.exe` 原生二进制**（允许 `.wasm`）。
- **模式 2（标准依赖 / Git 仓库，按需调用本机工具链）**：
  - 经 `@sokami/process-tree` 绝对 `PATH` 探测本机 `pnpm`（优先）或 `npm`，Git 来源额外探测 `git`；全流程挂载 Win32 Job Object（`KILL_ON_JOB_CLOSE`），不经 `shell: true`。缺工具时返回 `plugin.toolchain_missing` 并附清晰安装提示。
  - **默认禁用生命周期脚本**：使用 `pnpm` 时在版本暂存目录写入严格 `pnpm-workspace.yaml`（`allowBuilds` 仅接受用户显式批准的精确包名或固定提交 Git 键，剥离 URL 凭据与通配符，拒绝 YAML 锚点与别名）；使用 `npm` 时强制 `--ignore-scripts` 并扫描依赖 `package.json` 的 `preinstall`/`install`/`postinstall`/`prepare` 汇总 `pendingBuilds`。若存在未批准构建脚本，安装暂停并返回 `plugin.build_approval_required` 及 `pendingBuilds` 列表，用户必须逐包勾选批准后重试。
  - **原生 `.node` 边界（贴近 DSH）**：不硬性拦截经 `allowBuilds` 显式批准后由包管理器产出的 `.node` 文件，但在批准弹窗与插件详情中明确提示「Sokami 不承诺 `.node` 原生模块的 Electron ABI 兼容与自动编译，Electron 升级后可能失效，由用户自担风险」。
  - **禁用 peer 自动安装**：传递 `--config.auto-install-peers=false`（`pnpm`）或 `--omit=peer` / `--legacy-peer-deps`（`npm`），防止拉入重复的 `@deepseek-ai/cordis` 或 `react`。
  - **Git 安全策略**：剥离 18 个 `GIT_*` 环境变量（如 `GIT_DIR`、`GIT_WORK_TREE`、`GIT_SSH_COMMAND`、`GIT_EXEC_PATH`、`GIT_CONFIG_*` 等），设置 `GIT_TERMINAL_PROMPT=0`、`ssh -o BatchMode=yes` 与 `-c core.hooksPath=NUL`（POSIX `/dev/null`）禁用仓库钩子与裸仓库陷阱；克隆后锁定 40 位完整 commit SHA 写入登记项，供更新校验与回退复用。
  - **代理与注册表**：复用 Host 全局出站代理配置；npm 默认官方源 `https://registry.npmjs.org/`，设置支持自定义主源与备选镜像（如 `https://registry.npmmirror.com/`），私有源不回落到公共源。
  - **体积与超时上限**：含 `node_modules` 的版本目录上限 500 MiB、20,000 个文件；单次子进程无输出空闲超时 600 秒，Git 连通性探测超时 5 秒。
- **原子暂存、文件锁与孤儿回收**：
  - 安装全程持有 `<根目录>/plugins/.lock` 排他锁，并在 `.run.json` 记录活动子进程 PID 与 `stagingDir`；所有下载、克隆、解包与装依赖都在 `<根目录>/plugins/.staging/<jobId>/` 内完成。
  - 校验清单、`expect: { name, version }`（防检查与安装之间包内容被替换）与入口文件存在后，原子改名为 `<根目录>/plugins/<id>/<version>/`，最后通过写临时文件再改名更新 `registry.json`。
  - 任意一步失败或取消：强杀子进程树、删除 `.staging/<jobId>/`，`registry.json` 保持不变。下次 Host 启动先清 `.staging/`、孤儿 `.run.json` 与未被引用的版本目录。

```ts
// 示意：<根目录>/plugins/registry.json，唯一写入者为 Host `plugin-manager`
interface PluginRegistry {
  readonly version: 1;
  readonly plugins: readonly InstalledPlugin[];
}

interface InstalledPlugin {
  readonly id: string;
  readonly name: string;
  readonly displayName?: string;
  readonly version: string;
  readonly previousVersion?: string;
  readonly enabled: boolean;
  readonly permissions: readonly PluginPermission[];
  readonly approvedBuilds?: readonly string[];
  readonly hasNativeAddon?: boolean;
  readonly removal?: { readonly deleteData: boolean };
  readonly source:
    | { readonly kind: "npm"; readonly registry: string; readonly integrity: string; readonly bundledOnly: boolean }
    | { readonly kind: "git"; readonly url: string; readonly ref?: string; readonly commit: string; readonly subdir?: string }
    | { readonly kind: "file"; readonly sha256: string; readonly bundledOnly: boolean }
    | { readonly kind: "link"; readonly path: string };
  readonly installedAt: number;
}
```

### 装配、共享单例与重启生效

- **Host 一侧**：第一方清单装配成功并允许握手后，若未处于安全模式，读取 `registry.json` 与 `compatibility.json`；在加载任何外部插件前先执行待卸载项与 `.trash/` 清理。对每个启用、平台匹配、版本兼容（或存在精确豁免）且未标记卸载的插件 `import()` 其 `host` 入口，包装为 `id = "ext.<id>"` 的条目调用第二次 `assemble()`。单条 `import()` 抛错、导出不合法、`apply` 抛错或 `inject` 缺服务均只记入该插件的运行态错误，不影响握手与其他插件。
- **Host 单例解析钩子**：通过 Node 24 内置 `node:module` `registerHooks`（Phase 0 在 Electron 45 `utilityProcess` 实测）拦截来自 `<根目录>/plugins/`（及开发链接源目录）对 `@deepseek-ai/cordis`、`@sokami/contracts`、`zod` 的解析，统一返回 Host 当前运行实例，防止 `Service` 注册或 `SokamiError` `instanceof` 因双副本失效。
- **桌面一侧**：第一方装配完成且连接就绪后调用 `plugin/list`；对 `host` 部分未失败且声明了 `desktop` 入口的启用插件，先加载其样式表 `<link>`，再 `import("sokami://app/plugins/<id>/<version>/<entry>")` 并执行第二次 `assemble()`，随后经 `plugin/reportDesktop` 把结果写回 Host，保持状态单一所有者。
- **启动不阻塞**：第一方就绪即显示窗口；`apply` 永不结算的外部插件仅停留在「正在启动」。未加载完的外部工具随 `tools.declared` 在后续步骤自然生效。
- **统一重启生效**：所有改动经 `ctx.native.relaunch()` 走完主进程退出流程并重拉整个应用（便携版复用 `resolveRelaunchOptions` 拉起外层封装 `.exe`）。

### 界面部分的加载与 CSP

- 主进程在 `sokami://app/` 协议处理器上新增两条受控路由：
  - `/plugins/<id>/<version>/<包内路径>`：映射到 `<根目录>/plugins/<id>/<version>/`；开发链接（`version === "dev"`）通过主进程维护的已登记绝对路径白名单表映射，**不依赖 Windows 管理员符号链接权限**。所有请求均做 `realpathSync` 越界校验，拒绝 `..`、`.staging`、`.trash`，仅放行 `.js`、`.mjs`、`.css`、`.json`、`.svg`、`.png`、`.jpg`、`.webp`、`.woff2`，响应头固定 `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`。
  - `/shared/<模块>.js`：构建期生成的薄转出模块，将渲染入口挂载的宿主单例原样导出，首批覆盖 `react`、`react/jsx-runtime`、`react-dom`、`@deepseek-ai/cordis`、`@sokami/ui-desktop`、`@sokami/store`。
- 与 CSP 关系：插件脚本与样式均位于 `sokami://app` 同源下，不放宽远程脚本、`eval` 或外部 `connect-src`；外部插件联网一律走其 Host 部分。
- 共享模块映射机制：Phase 0 实测 Electron 45 沙箱页内联 `<script type="importmap">` + CSP `'sha256-...'` 哈希；若任一环节不成立，改用 `@sokami/plugin-sdk` Vite 预设将裸导入直接改写为 `/shared/<模块>.js`（保持 `script-src 'self'` 零内联）。
- 样式与文案：插件自带编译后 CSS，复用 `@sokami/ui-desktop` CSS 变量令牌并使用 CSS Modules 或专属类前缀；文案经 `ctx.i18n` 注册。不支持插件 Web Worker、渲染进程 WASM 或 `<iframe>`。

### 管理：启停、更新、回退与卸载

设置页「插件」挂在 `workspace` 分组（紧随 `skills`、`mcp`、`hooks`）；外部插件自行注册的设置页落入兜底分组「扩展」（`extensions`），并接入设置全页搜索。

列表每项展示图标（可选）、名称、版本、简介、来源徽章（npm / Git / 本地 / 开发链接）、能力标签、包含部分（后台 / 界面）、原生 `.node` 提示（若有）、状态、启停开关与「更多」菜单。状态取值：`运行中`、`已停用`、`正在启动`、`启动失败`、`不兼容`、`重启后生效`（标明激活/停用/启用/更新/回退/移除）。

| 操作 | 用户经过 | 重启前可否撤销 |
|---|---|---|
| 安装 | 点击「安装插件」→ 选页签（npm / Git / 本地 / 开发链接）→ `plugin/inspect` → 确认页（能力标签 + `TrustBanner`，默认焦点在「取消」）→ 如遇构建脚本先逐包批准 → 安装进度（可取消）→ 列表标记「重启后生效」并显示顶部重启横幅 | 可直接撤销移除暂存项 |
| 启停 | 切换开关，顶部出现重启横幅 | 再切回即可 |
| 更新 | 手动触发（npm 查最新兼容版本；Git 输入/检测新 40 位 commit SHA），确认页高亮**新增权限标签**，新版本装入独立版本目录，保留至多 1 个 `previousVersion` | 「撤销更新」切回原版本 |
| 回到上一版本 | 「更多 → 回到 `<旧版本>`」；若旧代码遇到更高数据库迁移版本，按存储规则拒绝启动并提示 | — |
| 精确版本豁免 | 对 `不兼容` 插件可在「更多」查看要求的 `engines.sokami` 与当前版本，经风险确认（`acceptRisk: true`）写入 `<根目录>/plugins/compatibility.json` 精确映射到 `(id@version, appVersion)`；插件或应用升级后不继承 | 可随时撤销豁免 |
| 卸载 | 确认弹窗含默认不勾选的「同时删除此插件保存的数据（表、设置与加密凭据）」 | 「撤销卸载」 |

- 卸载与旧版本回收在下次 Host 启动、外部插件尚未 `import()` 前执行：删除对应版本目录与登记项；若勾选删除数据，一并删除 `ext_<id 下划线>_` 前缀表、`storage_migration` 的 `ext.<id>` 记录、`ext.<id>.` 前缀设置键及 `credentials/ext.<id>/` 加密凭据目录。
- 若 Windows 杀毒软件或句柄占用导致 `EBUSY`/`EPERM`，先改名移入 `<根目录>/plugins/.trash/<时间戳>-<随机串>`（不阻断启动），后续启动继续静默清扫。

### 失败恢复与安全模式

| 场景 | 用户看到什么 | 恢复路径 |
|---|---|---|
| 单个外部插件启动失败 | 应用正常打开；Toast 提示「插件“X”未能启动」，点击直达插件页查看脱敏错误详情 | 停用 / 卸载 / 回到上一版本 / 复制详情 |
| 外部插件致 Host 启动退出或握手超时 | 启动失败视图（检测到已装外部插件时多出「不加载插件并重试」按钮） | 主进程以单次安全模式重启 Host 并重载页面 |
| 连续 2 次启动阶段崩溃 | 主进程在第 3 次启动自动进入单次安全模式并弹提示横幅 | 在插件页停用、卸载或回退问题插件后正常重启 |
| 外部插件界面代码致渲染卡死或崩溃 | 主进程监听 `unresponsive` / `render-process-gone`，等待日志落盘（≤ 1 秒）后弹原生恢复对话框 | 「等待」「重启」「禁用外部插件并重启」 |
| 连启动失败视图都无法进入 | — | 命令行带 `--disable-plugins` 或 `--safe-mode` 启动 |

- 安全模式仅作用于当前这一次运行，**不改写 `registry.json`**。插件页顶部展示常驻横幅「安全模式：已暂停加载全部外部插件」，用户仍可停用、卸载、回退或撤销豁免，点击「恢复插件并重启」回到正常启动。
- 连续崩溃计数器保存在 `<runtime>/boot-guard.json`（不进 `registry.json`）；在第一阶段完成准备进入第二阶段前记 `pending = true`，握手成功且第二阶段装配稳定后（例如 5 秒无异常退出）清零。
- `compatibility.json` 文件损坏时降级为空豁免表并记 `warn` 日志，绝不阻断应用启动。

### 对插件作者公开什么

- `@sokami/plugin-sdk`（版本号跟随应用）导出 Host 与桌面 `Context`、公开服务类型、`@sokami/contracts` 公共类型、`@sokami/ui-desktop` 组件与令牌类型，以及一个 Vite 构建预设（Host 入口打成 ESM，桌面入口将共享模块设为 `external` 并启用 CSS Modules；保留是否打入第三方依赖的选项）。
- 不公开：其他插件的 SQLite 表、`@sokami/rpc` 与 `credentials.purgeOwner` / `settings.deleteByPrefix` 等内部接口、主进程与 preload 桥。
- 稳定性承诺：1.0 之前补丁版本保持公开接口兼容，次版本允许破坏性变更并在发布说明单列「插件接口变更」。
- 该包发布构建产物与 `.d.ts`，属于 [内部包直接使用源码](../../implemented/process/2026-11-16-source-first-packages.md) 预留的唯一例外。

### 协议与内部接口

Host `plugin-manager` 暴露的 RPC 方法：

| 方法 | 参数 | 返回 | 典型 `data.code` |
|---|---|---|---|
| `plugin/list` | `{}` | `{ plugins: PluginView[]; safeMode: boolean; safeModeReason?: "cli" \| "manual" \| "crash_guard"; toolchain: { pnpm: boolean; npm: boolean; git: boolean } }` | — |
| `plugin/inspect` | `{ source }` | `{ candidate: PluginCandidate }` | `plugin.not_found`、`plugin.network`、`plugin.not_a_plugin`、`plugin.incompatible`、`plugin.unsupported_platform`、`plugin.already_installed`、`plugin.id_taken`、`plugin.invalid_manifest`、`plugin.toolchain_missing` |
| `plugin/install` | `{ installId, source, expect: { name, version, commit? }, approvedBuilds?: string[], allowIncompatible?: boolean }` | `{ plugin: PluginView }` | 同上，及 `plugin.changed_since_inspect`、`plugin.integrity`、`plugin.too_large`、`plugin.unsafe_archive`、`plugin.native_disallowed`、`plugin.build_approval_required`、`plugin.busy`、`plugin.cancelled` |
| `plugin/cancelInstall` | `{ installId }` | `{}` | `plugin.not_running` |
| `plugin/setEnabled` | `{ id, enabled }` | `{ plugin: PluginView }` | `plugin.not_found` |
| `plugin/checkUpdate` | `{ id, ref? }` | `{ latest?: PluginCandidate }` | `plugin.not_found`、`plugin.network`、`plugin.not_updatable`、`plugin.toolchain_missing` |
| `plugin/revert` | `{ id }` | `{ plugin: PluginView }` | `plugin.not_found`、`plugin.no_previous` |
| `plugin/uninstall` | `{ id, deleteData }` | `{ plugin: PluginView }` | `plugin.not_found` |
| `plugin/cancelUninstall` | `{ id }` | `{ plugin: PluginView }` | `plugin.not_found` |
| `plugin/setCompatibilityExemption` | `{ id, version, enabled, acceptRisk }` | `{ plugin: PluginView }` | `plugin.not_found`、`plugin.invalid_manifest` |
| `plugin/reportDesktop` | `{ id, state, error? }` | `{}` | `plugin.not_found` |

- 通知：`plugin/changed`（`{}`）与 `plugin/installProgress`（`{ installId, stage: "checking" | "downloading" | "cloning" | "installing_deps" | "verifying" | "unpacking", percent?, logLine? }`）。
- `PluginCandidate` 含 `id`、`name`、`displayName`、`version`、`description`、`author`、`iconDataUrl?`、`permissions`、`addedPermissions?`（更新时相对当前版本的增量）、`enginesSokami`、`platforms?`、`hasHost`、`hasDesktop`、`requiresPackageManager`、`bytes?`、`resolvedSource`（不含 URL 凭据）。
- `PluginView` 合并登记项、`running: { version: string; host: PartState; desktop: PartState } | null`、`pending: "activate" | "disable" | "enable" | "update" | "revert" | "remove" | null`、`compatible: boolean`、`exempted: boolean`、`error?`。

### 从静态装配到可安装

第一方插件继续由 `profiles/desktop` 静态 `import` 打包并随应用整体更新，不可卸载；外部插件不进入 `profiles/` 清单与 `profile.patch.json`。两者唯一的衔接点是 `@sokami/profile-desktop` 导出的 `assemble(ctx, entries)`——已读源码确认 `assemble()` 仅跟踪本次挂载的 `fibers` 数组（`profiles/desktop/src/profile.ts`），天然支持对同一 `ctx` 执行第二阶段调用，不引入 Cordis YAML loader。

### 分切片实施与本机探针计划

按「先探针实测、再纵向切片、每片可运行可打包」顺序推进：

1. **Phase 0（本机 Windows 探针）**：实测 `electronFuses` 6 项开关与 7 个 `asarUnpack` 依赖及 `NODE_EXTRA_CA_CERTS` 影响；实测 `electron-updater` 打包形态、本地 HTTP 更新源差分/SHA-512 篡改拒绝、`allowDowngrade` 复位与三件套 `InstallContext` 文件布局；实测 Electron 45 沙箱 `sokami://app/` 下内联 `importmap` + CSP 哈希 vs `/shared/*.js` 路径改写；实测 `utilityProcess` 内 Node 24 `module.registerHooks` 单例拦截；核查 `apps/desktop/build/icon.ico` 多尺寸帧与 `icacls *S-1-15-2-2`。结论落盘至 `.agents/notes/implemented/architecture/`。
2. **Slice 4A（活跃度总线 + 系统托盘 + 开源许可证 + 数据库版本备份）**：平台连接 `host/activity` 与 `host/activityChanged`；Windows 托盘、首次隐藏提示与关窗策略设置；构建期 `licenses.json` 生成与关于页搜索弹窗 + `about.section` 插槽；`host-storage` 版本变更前 `VACUUM INTO` 自动备份（保留 2 份）。
3. **Slice 4B（NSIS 安装/卸载定制 + `electronFuses` + 多形态更新）**：`installer.nsh`（`allowElevation: false`、沙箱 ACL、卸载页默认不勾选清空数据 + `bootstrap.json` 校验 + 二次确认）；启用已验证 `electronFuses` 与可选代码签名；主进程 `updater.ts` + `ctx.native.update` + `@sokami/desktop-updates`。
4. **Slice 4C（外部插件底座 + 权限明示 + 双端两阶段装配 + 安全模式）**：`host-credentials` 支持 `ext.<id>` 与 `purgeOwner`、`host-settings` `deleteByPrefix`、`desktop-settings` `extensions` 兜底分组；`@sokami/host-plugin-manager`（预打包 `.tgz`/目录复制/开发直挂/npm 预打包、必填 `permissions`、安全解包、预打包禁 `.node`、`.trash/` 清理）；Host 单例钩子与两阶段 `assemble()`；`sokami://app/plugins/` 与 `/shared/` 路由；安全模式参数、连续 2 次崩溃自动降级与致命恢复对话框；`@sokami/desktop-plugin-manager`。
5. **Slice 4D（标准依赖 + Git 安装 + 构建脚本批准 + `@sokami/plugin-sdk` + 端到端验收）**：按需本机 `pnpm`/`npm` 与 `git` 安装器（锁、`.run.json` 孤儿清理、Job Object、600 s 超时、`allowBuilds` 逐包批准、禁 peer、18 个 `GIT_*` 剥离、40 位 SHA 锁定、代理与镜像回落、`.node` 风险提示）；`packages/plugin-sdk` 类型与 Vite 预设；真实示例插件打包态端到端验收；`docs/cookbook/release-windows.md` 与文档同步。

## 参考实现

以下均为 2026-12-05 打开本地 `.references/` 源码核对的结论（提交见 [参考项目](../../../../docs/references.md#本地版本)），与待 Phase 0 实测的项严格区分。

### DSH（提交 `4b399c39`，插件与 Electron 托盘/更新首要参考）

- [`dsh/packages/util/package-manifest/src/types.ts`](../../../../.references/dsh/packages/util/package-manifest/src/types.ts)、[`dsh/packages/boot/app-boot/src/package-meta.ts`](../../../../.references/dsh/packages/boot/app-boot/src/package-meta.ts)：`package.json` 扩展字段结构；不执行 JS 读取元信息与图标，图标上限 256 KiB 并经 `realpathSync` 校验越界。
- [`dsh/packages/boot/app-boot/src/profile-resolution/resolver.ts`](../../../../.references/dsh/packages/boot/app-boot/src/profile-resolution/resolver.ts)：ESM/CJS 双锚点解析钩子，确保外部插件共享宿主 `@deepseek-ai/cordis` 等单例，底层路径变更时抛 `ResolutionRestartRequired`。
- [`dsh/packages/boot/app-boot/src/plugin-compatibility.ts`](../../../../.references/dsh/packages/boot/app-boot/src/plugin-compatibility.ts)、[`profile-compatibility.ts`](../../../../.references/dsh/packages/boot/app-boot/src/profile-compatibility.ts)、[`compatibility-preflight.ts`](../../../../.references/dsh/packages/boot/app-boot/src/compatibility-preflight.ts)：启动前无执行兼容性检查；独立 `compatibility.json` 存放精确 `(包@版本 → 运行时版本)` 豁免，损坏时降级为空。
- [`dsh/packages/boot/plugin-manager/README.zh.md`](../../../../.references/dsh/packages/boot/plugin-manager/README.zh.md)、[`src/install-spec.ts`](../../../../.references/dsh/packages/boot/plugin-manager/src/install-spec.ts)、[`src/operations.ts`](../../../../.references/dsh/packages/boot/plugin-manager/src/operations.ts)、[`src/build-approval.ts`](../../../../.references/dsh/packages/boot/plugin-manager/src/build-approval.ts)：全局 profile 托管（不做项目级插件）；`withFileLock` + `.plugin-manager/run.json` 孤儿 PID + 环境清洗 + 子进程树清理 + 600 s 空闲超时 + `pinnedGitOrigin` 40 位 SHA；`pnpm-workspace.yaml` `allowBuilds` 非交互构建脚本逐包批准（去凭据、禁通配、拒 YAML 锚点/别名）；私有注册表不回落公共镜像。
- [`dsh/packages/extensions/cordis-host-runner/src/sandbox.ts`](../../../../.references/dsh/packages/extensions/cordis-host-runner/src/sandbox.ts)、[`cordis-client-runner/src/client/guard.ts`](../../../../.references/dsh/packages/extensions/cordis-client-runner/src/client/guard.ts)：明确声明 `node:vm` 与 `Proxy` 仅是 API 纪律而非安全隔离边界。
- [`dsh/apps/desktop/src/tray.ts`](../../../../.references/dsh/apps/desktop/src/tray.ts)、[`background-notice.ts`](../../../../.references/dsh/apps/desktop/src/background-notice.ts)、[`fatal-recovery.ts`](../../../../.references/dsh/apps/desktop/src/fatal-recovery.ts)、[`dsh/packages/boot/app-boot/src/profile-sanitize.ts`](../../../../.references/dsh/packages/boot/app-boot/src/profile-sanitize.ts)：Windows 常驻多尺寸 `.ico` 托盘与退出 `dispose()`；首次隐藏到托盘一次性提示；致命错误等 ≤ 1 秒日志落盘后弹原生恢复框提供「禁用第三方插件并重启」。
- [`dsh/apps/desktop/src/update-coordinator.ts`](../../../../.references/dsh/apps/desktop/src/update-coordinator.ts)、[`update-schedule.ts`](../../../../.references/dsh/apps/desktop/src/update-schedule.ts)、[`updates/electron-updater/channel.ts`](../../../../.references/dsh/apps/desktop/src/updates/electron-updater/channel.ts)、[`discard.ts`](../../../../.references/dsh/apps/desktop/src/updates/electron-updater/discard.ts)、[`scripts/electron-builder-config.mjs`](../../../../.references/dsh/apps/desktop/scripts/electron-builder-config.mjs)：`autoDownload = false`、`autoInstallOnAppQuit = false`、60 s HTTP 空闲超时、代际令牌防过期确认、严格 `semver.gt`、设置 `channel` 后重置 `allowDowngrade = false`、单调时钟 + 抖动 + 指数退避、NSIS `allowElevation: false`。

### Pi（提交 `660831bf`）

- [`pi/packages/coding-agent/src/core/package-manager.ts`](../../../../.references/pi/packages/coding-agent/src/core/package-manager.ts)：受管安装显式关闭 peer 自动安装（`--legacy-peer-deps` / `--omit=peer` / `--config.auto-install-peers=false`）；非交互 Git（`GIT_TERMINAL_PROMPT=0`、`ssh -o BatchMode=yes`）；反面教训是未禁用生命周期脚本且传入 `--config.strict-dep-builds=false`，Sokami 不采纳。
- [`pi/packages/coding-agent/src/cli/args.ts`](../../../../.references/pi/packages/coding-agent/src/cli/args.ts)：提供 CLI 禁用扩展开关（`--no-extensions`）。
- [`pi/packages/coding-agent/src/utils/windows-self-update.ts`](../../../../.references/pi/packages/coding-agent/src/utils/windows-self-update.ts)：Windows 上改名隔离被占用 `.node`/`.dll` 并在后续启动清理的思路。
- [`pi/packages/coding-agent/src/core/trust-manager.ts`](../../../../.references/pi/packages/coding-agent/src/core/trust-manager.ts)、[`core/extensions/loader.ts`](../../../../.references/pi/packages/coding-agent/src/core/extensions/loader.ts)：单目录 CLI 场景的项目 `.pi/extensions/` 目录信任库（Sokami 为多项目长驻桌面 Host，不采纳项目级代码插件）。

### Codex（提交 `ebd0765a`）

- [`codex/codex-rs/core-plugins/src/npm_source.rs`](../../../../.references/codex/codex-rs/core-plugins/src/npm_source.rs)、[`plugin_bundle_archive.rs`](../../../../.references/codex/codex-rs/plugin-materialization/src/plugin_bundle_archive.rs)：归档 50 MiB / 解包 250 MiB 上限，严格拒绝符号链接、硬链接、`..` 与 Windows 路径前缀穿越。
- [`codex/codex-rs/core-plugins/src/git_policy.rs`](../../../../.references/codex/codex-rs/core-plugins/src/git_policy.rs)：自动 Git 命令剥离 18 个 `GIT_*` 环境变量并禁用不安全裸仓库配置。
- [`codex/codex-rs/plugin-materialization/src/store.rs`](../../../../.references/codex/codex-rs/plugin-materialization/src/store.rs)：版本化缓存目录、暂存后二次校验清单、原子改名替换。
- [`codex/codex-rs/install-context/src/lib.rs`](../../../../.references/codex/codex-rs/install-context/src/lib.rs)：按实际安装形态区分更新策略（直接启发 Sokami `nsis` / `portable` / `zip` 分流）。
- [`codex/codex-rs/plugin-host/src/process.rs`](../../../../.references/codex/codex-rs/plugin-host/src/process.rs)、[`plugin-archive-verification/src/archive_verification.rs`](../../../../.references/codex/codex-rs/plugin-archive-verification/src/archive_verification.rs)：独立 V8 进程 + Win32 `JobObject` 与 `RSA_PKCS1_SHA256` 离线签名校验（留作未来可选官方市场参考）。

### OpenCode（提交 `acce96c3`）

- [`opencode/packages/desktop/electron-builder.config.ts`](../../../../.references/opencode/packages/desktop/electron-builder.config.ts)：`electronFuses` 实战配置与 `enableNodeOptionsEnvironmentVariable` 可能剥离 `NODE_EXTRA_CA_CERTS` 的注释提醒。
- [`opencode/packages/desktop/resources/windows/installer.nsh`](../../../../.references/opencode/packages/desktop/resources/windows/installer.nsh)：`icacls.exe "$INSTDIR" /grant "*S-1-15-2-2:(OI)(CI)(RX)"` 解决 Electron 42+ Chromium 沙箱权限（`electron/electron#49143`）。
- [`opencode/packages/desktop/src/main/plugin/module.ts`](../../../../.references/opencode/packages/desktop/src/main/plugin/module.ts)、[`packages/plugin/README.md`](../../../../.references/opencode/packages/plugin/README.md)：宿主共享单例映射原则（防止双份运行时实例破坏内部状态）。

### PI-Desktop（提交 `eaabecf2`）

- [`pi-desktop/docs/spec/07-plugins/06-plugin-packaging.md`](../../../../.references/pi-desktop/docs/spec/07-plugins/06-plugin-packaging.md)：全局托管 `plugins/installed/<id>`、解包文件数与体积上限、拒绝路径穿越与符号链接、更新时计算权限差异展示。

## 对当前代码库的要求

以下逐条核对自当前仓库源码（2026-12-05）：

1. **`plugins/host/credentials/src/store.ts`（关键发现）**：现行代码**已经**按 `credentials/<owner>/<crd_id>` 隔离所有者（`service.ts` 传入 `this.ctx.fiber.name`），旧提案“凭据无所有者、卸载删不掉”已过时。但 `OWNER` 正则当前为 `/^[a-z][a-z0-9-]*$/`，不允许点号 `.`；Slice 4C 需放宽为 `/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]+)?$/` 以支持 `ext.<id>`（仍严禁 `..` 与路径分隔符），并新增内部 `purgeOwner(owner)`（串行于 `tails` 之后）使卸载勾选「删除数据」时连同加密凭据一并清空。
2. **`plugins/host/storage/src/database.ts` 与 `service.ts`**：Slice 4A 接入 `ctx.platform.appVersion`，在首次迁移前对比上次版本并执行 `VACUUM INTO` 原子备份与 2 份轮转；`storage.backup_failed` 阻断无备份迁移。
3. **`plugins/host/settings/`**：Slice 4C 新增内部 `deleteByPrefix("ext.<id>.")` 供卸载清理。
4. **`plugins/desktop/settings/src/components/settings-view.tsx`**：`SETTINGS_GROUPS` 目前写死 4 组 14 项；Slice 4C 将 `plugins` 加入 `workspace` 组，并为未在表中登记的外部插件设置页增加兜底分组 `extensions`（「扩展」）。
5. **`plugins/desktop/shell/src/components/about-page.tsx` 与 `entries.ts`**：Slice 4A 增加 `about.section` 列表插槽供 `@sokami/desktop-updates` 挂载「更新」分组，避免 `shell` 与 `updates` 产生运行时耦合。
6. **`apps/host/src/messages.ts`、`plugins/host/platform/` 与 `apps/desktop/src/main/platform.ts`**：Slice 4A 扩展平台连接支持 `host/activity` 与 `host/activityChanged`；Slice 4C 扩展 `StartMessage` 增加 `paths.plugins` 与 `disablePlugins: boolean`。
7. **`profiles/desktop/src/profile.ts`**：已核对 `assemble()` 仅检查自身 `fibers` 数组，无需改写即可支持第二阶段装配。
8. **`apps/desktop/src/main/security.ts` 与 `window.ts`**：`sokami://app/` 的 `/plugins/` 与 `/shared/` 路径目前空闲；`window.ts` 已有 `resolveRelaunchOptions()` 正确处理 `PORTABLE_EXECUTABLE_FILE`。

## 曾考虑的替代方案

- **安装包内置单文件 `pnpm`（DSH 路线）**：落选。优点是无 Node 环境也能装含 `dependencies` 的插件；代价是安装包显著膨胀且需随版本长期维护内置包管理器与代理边界。改为「预打包零前置为主 + 含依赖/Git 按需调用本机 `pnpm`/`npm`/`git`」，同时兼顾零门槛与标准生态。
- **彻底禁止运行期包管理器与 Git 仓库（旧 2026-11-16 提案）**：落选。会收窄 2026-11-25 蓝图定下的标准依赖与 Git 安装能力；通过默认禁脚本 + 逐包批准 `allowBuilds` + 独立暂存目录 + 原子切换即可把失败面控制在暂存区。
- **允许项目仓库 `.sokami/plugins/` 自动发现（Pi 路线）**：落选。Sokami 是多项目并发的长驻桌面 Host（含分屏与子 Agent），项目级同进程插件难以按项目切换隔离且放大仓库供应链风险；项目专属扩展已由带 SHA-256 信任门禁的 Skills、`.mcp.json` 与 Hooks 承接。
- **完全禁止或全面承诺原生 `.node` 模块**：两者均落选。完全禁止经 `pnpm` 批准后的 `.node` 会误伤用户明知风险仍想装的生态包；全面承诺又会被 Electron 大版本 ABI 与 Windows C++ 编译链拖垮。采纳贴近 DSH 的务实折中：预打包路径禁止 `.node`/`.dll`/`.exe`，包管理器路径经 `allowBuilds` 显式批准后自担风险、不作 ABI 承诺。
- **用 `node:vm` / `Proxy` 或 `<iframe>` 包装成“插件沙箱”**：落选。DSH 源码已明确标注 `node:vm` 与 `Proxy` 不是安全边界，`<iframe>` 无法把插件组件放进第一方插槽且保护不了 Host 进程。坚持「必填作者自述能力标签 + 醒目声明同进程完全信任」，不制造假安全感。
- **仅 NSIS 启用更新检查、便携版与绿色 `.zip` 完全关闭更新**：落选。便携版与绿色 `.zip` 同样是 `pnpm package:win` 的正式交付产物，用户仍需要知道有安全修复或新版本；采用只读检查 + 一键跳转发布页，既不丢失提醒又绝不触发会失败的 `quitAndInstall`。
- **运行期热加载 / 热卸载外部插件（DSH HMR）**：落选。ESM 模块缓存与运行中轮次引用旧对象复杂度极高；重启生效保证只有一条干净的状态机路径。
- **把更新状态放进 Host 进程**：落选。Host 无法启动时用户仍可能需要从启动失败视图感知或前往更新，且安装更新前必须退出 Host，因此更新必须归属主进程。
- **开发链接用 Windows 符号链接**：落选。Windows 默认非管理员且未开开发者模式时 `symlink` 报 `EPERM`；主进程维护已登记路径白名单表即可安全映射 `sokami://app/plugins/<id>/dev/`。
- **一键安装（`oneClick: true`）与退出时自动静默安装**：落选。用户可能希望自选安装目录，且退出时不该被后台安装器阻塞或打断立刻重开。

## 验收标准

分发、托盘、更新、卸载与许可证：

- 干净 Windows x64 上运行 NSIS 安装包无需管理员权限，可自定义安装目录，装完后可从开始菜单正常启动。
- 有运行中对话 / 后台命令 / 存活终端时点击关闭按钮：窗口隐藏到系统托盘，首次给出一次性原生通知，托盘 Tooltip 显示活跃任务数，左键单击恢复窗口；无活跃任务时默认直接退出；切换 `app.closeBehavior` 为「始终最小化到托盘」与「始终退出」均符合预期；退出后通知区无幽灵图标。
- 在本地静态 HTTP 测试源上完成一次真实 NSIS 升级：启动后侧栏底部出现「有新版本」且无弹窗；下载中可继续使用与取消；校验就绪后有活跃任务时先列出确认；安装后自动重启并弹出「已更新到」Toast，原有会话、设置与加密 API Key 完整保留，`data/backup/` 生成上一版本 SQLite 备份且仅保留最近 2 份。
- 篡改测试源安装包任意字节后下载：报「更新包未通过校验，已放弃安装」，应用停留在旧版本。
- 便携版与绿色 `.zip` 检测到新版本时仅显示「打开下载页」，不触发 `quitAndInstall`；未配置更新源的构建静默跳过自动检查，关于页显示未配置说明。
- 断网自动检查无打扰；关于页手动检查显示原因与重试；关闭 `app.update.autoCheck` 后主进程零自动请求。
- 故意触发迁移失败时启动失败视图展示插件名、迁移版本与备份文件路径；旧版本打开新库时拒绝启动并提示。
- 常规卸载默认不勾选删除数据：重装后 `~/.sokami`（或 `bootstrap.json` 指向的自定义目录）与 API Key 均完好；勾选删除数据并通过二次确认后业务目录与 `%LOCALAPPDATA%\Sokami\` 被清理干净。
- 打包产物上 `ELECTRON_RUN_AS_NODE=1` 不生效；篡改 `app.asar` 拒绝启动。
- 关于页「第三方开源许可证」弹窗可搜索并包含 React、Electron、Cordis、pi-ai 及全部外置原生/WASM 依赖，且保留 `LICENSES.chromium.html`。

外部插件与安全模式：

- 零 Node/Git 环境下从本地 `.tgz` 安装预打包双端插件（注册 Host 工具 + 桌面设置页）：缺少 `sokami.permissions` 时在 `inspect` 拒绝；确认页展示能力标签与 `TrustBanner` 且默认焦点在「取消」；重启后状态为「运行中」，工具进入 `tools.declared`，设置页自动出现在「扩展」分组，共用宿主 React / `@sokami/ui-desktop` 实例，0 CSP 违规。
- 预打包 `.tgz` 包含 `../`、符号链接、超体积或 `.node`/`.dll`/`.exe` 时被拒绝，且 `registry.json` 与 `plugins/` 无残留。
- 安装含标准 `dependencies` 的 npm 插件与 Git 仓库插件（锁定 40 位 commit SHA）：带 `postinstall` / `prepare` 的依赖首次被拦截并返回 `pendingBuilds`，用户逐包勾选批准后安装成功；缺 `pnpm`/`npm`/`git` 时报 `plugin.toolchain_missing` 并附指引。
- 安装中断网、取消或 `dist.integrity` 不符：`registry.json` 未变更，`.staging/` 清理完毕，无残留子进程。
- `engines.sokami` 不匹配时在 `inspect` 阶段即拒绝；经风险确认写入 `compatibility.json` 精确豁免后仅对该精确版本组合放行，应用或插件升级后自动失效。
- 插件更新新增 `permissions` 时确认页高亮增量；更新后支持「回到上一版本」；启停/更新/卸载在重启前均可撤销。
- 勾选「同时删除数据」卸载并重启后：`plugins/<id>`、`ext_<id>_*` 表、`storage_migration` 记录、`ext.<id>.*` 设置键及 `credentials/ext.<id>/` 加密凭据目录均被清除。
- 单个插件 `apply` 抛错不影响应用启动与其他插件；顶层退出导致 Host 崩溃时启动失败视图提供「不加载插件并重试」；连续 2 次启动崩溃后第 3 次自动进入单次安全模式；`--disable-plugins` / `--safe-mode` 启动时不 `import()` 任何外部插件。

## 风险

- **同进程完全信任风险**：外部插件与 Sokami 共享 Host 进程权限，必填 `permissions` 仅是作者自述声明而非操作系统隔离；用户习惯性点「信任并安装」仍是主要风险。
- **未签名 SmartScreen 拦截**：在取得代码签名证书前，Windows SmartScreen 首次运行会拦截提示。
- **本机包管理器与 `.node` 环境差异**：用户机器上的 `pnpm`/`npm`/`git` 版本、企业代理、杀软文件锁与 Electron 45 `.node` ABI 均可能引发失败；通过预打包优先、Job Object、600 s 超时、`.trash/` 延后清理与显式风险提示收敛影响。
- **待 Phase 0 实测的关键假设**：`electronFuses`（尤其 `enableNodeOptionsEnvironmentVariable` 与 `NODE_EXTRA_CA_CERTS`）、`electron-updater` 打包形态与差分更新、`importmap` + CSP 哈希 vs `/shared/*.js` 路径改写、`utilityProcess` 内 `module.registerHooks` 单例拦截、`icacls *S-1-15-2-2` 均尚未在本机打包态实测。
- **共享组件库 API 演化**：1.0 之前 `@sokami/ui-desktop` 的 props 或导出变更会在运行时影响外部桌面插件，依赖次版本 `engines.sokami` 约束与发布说明同步。
- **`VACUUM INTO` 大库开销**：数据库极大时版本升级后的首次启动耗时与临时磁盘空间占用近似于库本身大小。
- **命名约定非硬强制**：不守约定的外部插件可能创建非 `ext_<id>_` 前缀表或读写其他表，卸载「同时删除数据」仅保证清理守约定范围。
- **有意放弃**：项目仓库 `.sokami/plugins/` 自动发现、在线插件商店/评分、外部插件自动静默更新、外部插件离线加密签名（留作未来官方目录阶段）、运行期热重载/热卸载、主进程插件入口、插件 Web Worker / 渲染端 WASM / `<iframe>`、应用多更新渠道与自动二进制回滚、MSIX / Microsoft Store / arm64 分发、随系统自启动、一键安装。
