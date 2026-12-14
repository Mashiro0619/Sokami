# apps/desktop

桌面应用的 Electron 壳：主进程、preload、渲染入口，以及整个应用的构建与打包。它只做启动与装配，不含业务：建窗口，启动并监管 Host 进程，为 Host 和页面建立两类连接，实现平台连接的另一端和 preload 接口，在页面里装配桌面 GUI 插件，并在装配完成之前显示启动视图。

- 包名 `@sokami/app-desktop`，私有，不发布。
- 业务在 [Host 插件](../../plugins/host/README.md)里，界面在[桌面 GUI 插件](../../plugins/desktop/README.md)里，装配哪些插件由[桌面应用的默认组合](../../profiles/desktop/README.md)决定。三个进程的分工见[架构地图](../../docs/architecture.md#三个进程)，从双击图标到可以输入的七步见[启动顺序](../../docs/architecture.md#启动顺序)；本文写每一步在这个包里怎样实现。
- 进程级资源只在入口里接触：主进程碰 Electron 的主进程模块，preload 碰 `ipcRenderer` 与 `contextBridge`，渲染入口碰 `window.sokami`。插件都不碰，它们从入口交来的链接对象得到需要的东西。
- 安全基线（窗口选项、页面来源、内容安全策略、导航、权限）的规则在[安全](../../docs/subsystems/security.md#渲染进程基线)，本文只写它们落在哪个文件、用什么值，不重抄。

## 结构

三段代码运行在两个进程里，与捆绑扩展、独立 Web 端一起由全仓[六份 tsconfig](../../docs/conventions.md#typescript) 检查（`tsconfig.host.json`、`tsconfig.extensions.json`、`tsconfig.desktop.json`、`tsconfig.desktop-test.json`、`tsconfig.web.json`、`tsconfig.preload.json`）；Host 的入口在 [`apps/host`](../host/README.md)，由这个包一起构建。

| 部分 | 运行在 | TypeScript 程序 | 产物 |
|---|---|---|---|
| `src/main` | 主进程 | `tsconfig.host.json` | `out/main/index.js` |
| `src/preload` | 渲染进程里与页面隔离的上下文 | `tsconfig.preload.json` | `out/preload/index.cjs` |
| `src/renderer` | 渲染进程的页面 | `tsconfig.desktop.json`，测试归 `tsconfig.desktop-test.json` | `out/renderer/` |
| `apps/host` 的 `src/main.ts` | Host 进程（`utilityProcess`） | `tsconfig.host.json` | `out/main/host.js` |

```text
apps/desktop/
  package.json               name: @sokami/app-desktop；main: out/main/index.js；electron-builder 的配置在 build 字段
  electron.vite.config.ts    三个构建：main（含 Host 入口）、preload、renderer
  README.md
  build/                     纯代码 SVG 图标源码与生成的 Windows 多分辨率 ICO（`icon.{svg,ico}`、`tray-on-dark.{svg,ico}`、`tray-on-light.{svg,ico}`；由 `node scripts/generate-icons.ts` 生成）
  packaging/
    after-extract.ts         electron-builder 的 afterExtract 钩子：清理默认应用并在 macOS 补齐 Electron/Chromium 许可
    after-pack.ts            生成 Windows 安装文件清单、修复 macOS 解包 `node-pty` `spawn-helper` 可执行权限
    installer.nsh            NSIS 安装与卸载钩子、双语数据清理确认页
    install-files.ps1        安装前检查、旧版备份、登记已安装文件哈希、按登记清理程序
    uninst-helper.ps1        迭代式防重解析点/联接点穿透与 Known Folder 守卫的卸载清理脚本
    package.ts               跨平台统一打包入口（`--target win|mac|linux`）
    package-win.ts           Windows 打包兼容转发入口（委托 `package.ts`）
  src/
    shared/
      ipc.ts                 IPC 通道名与每个通道的参数、返回类型；主进程与 preload 共用，只有类型和常量
      bridge.ts              SokamiBridge 的类型；preload 与渲染入口共用
    main/
      index.ts               启动步骤、多窗口管理与退出
      boot-guard.ts          崩溃循环检测与 `--safe-mode` 守卫
      browser-manager.ts     内置隔离 `WebContentsView` 多标签浏览器管理与遮挡仲裁
      browser-url.ts         内置浏览器 URL/协议/SSRF 校验
      data-root.ts           数据根目录、bootstrap.json 与分离的 Electron 运行时路径
      external-ide.ts        Windows 外部 IDE 探测与拉起
      home-migration.ts      候选目标目录检查、业务数据迁移与切换
      log.ts                 logs/main-<日期>.log
      notifications.ts       统一决定多窗口提醒、任务栏闪烁和系统通知点击直达
      window-state.ts        window-state.json 的读写与校验
      window.ts              建窗口、标题栏、应用菜单
      tray.ts                系统托盘、隐藏窗口计数、主题自适应图标与多语言菜单
      tray-theme.ts          Windows 任务栏主题读取（`koffi` 调用 `advapi32.dll` `RegGetValueW` 读 `SystemUsesLightTheme`）与托盘图标路径解析
      updater.ts             三件套多形态更新器（SHA-512 校验与受控 GitHub Releases 重定向）
      security.ts            页面自己的源、协议的处理函数、导航与权限的处理
      host-process.ts        启动、监管、结束 Host
      platform.ts            平台连接在主进程的一端
      profile-patch.ts       读 profile.patch.json，把读不懂的情况变成启动失败的报告
      ipc.ts                 ipcMain 的处理函数：来源核对、参数校验
      fonts.ts               Windows 字体枚举（经 koffi 调用 gdi32 EnumFontFamiliesExW）
      strings.ts             系统对话框用的中英文文案
    preload/
      index.ts               window.sokami
    renderer/
      index.html             带内容安全策略的页面；id 为 root 与 boot 的两个容器
      main.tsx               渲染入口
      external-plugins.ts    外部插件桌面模块加载与 HMR 事务挂载
      shared-modules.ts      外部插件共享单例模块表（冻结导出）
      zod-csp.ts             严格 CSP 下的 Zod v4 `jitless` 初始化
      startup.ts             启动的流程：Host 的状态、时限、失败原因的判定
      views.tsx              启动视图与启动失败视图
      strings.ts             两个视图的中英文词典
      style.css              引入 @sokami/ui-desktop 的样式
```

各部分的依赖：

| 部分 | 运行时依赖 | 只用类型 |
|---|---|---|
| 主进程 | `electron`、[`@sokami/profile-desktop`](../../profiles/README.md) 的 `"."`（`parseProfilePatch`）、[`@sokami/rpc/node`](../../packages/rpc/README.md)、[`@sokami/contracts`](../../packages/contracts/README.md)（`SokamiError`、`redact`）、Zod | `@sokami/host-platform/protocol`、`@sokami/app-host/messages` |
| preload | `electron`（`contextBridge`、`ipcRenderer`） | `@sokami/desktop-native`（`NativeBridge`）、`@sokami/desktop-connection`（`ConnectionBridge`） |
| 渲染入口 | React、Cordis、`@sokami/profile-desktop` 的 `"."` 与 `"./desktop"`、[`@sokami/desktop-native`](../../plugins/desktop/native/README.md)、[`@sokami/desktop-connection`](../../plugins/desktop/connection/README.md)、[`@sokami/ui-desktop`](../../packages/ui-desktop/README.md)、`@sokami/contracts`（`SokamiError`、`redact`） | `@sokami/desktop-slots`（`RootStatus`） |

- 主进程不 import 任何插件的运行时代码，也不 import 桌面插件的类型：桌面插件的源码用到 DOM，进不了 Host 那个 TypeScript 程序。IPC 上往返的类型因此写在 `src/shared/ipc.ts`：一张通道表，主进程的处理函数和 preload 的调用都按它标注。
- preload 是两边类型相遇的地方：它用 `ipc.ts` 的通道表调用 `ipcRenderer.invoke`，再把结果组装成 `bridge.ts` 的 `SokamiBridge`（其中的 `NativeBridge`、`ConnectionBridge` 由两个桌面插件导出）。通道表里的类型与插件导出的类型不相容时，preload 这一个文件编译不过。`HostStatus` 就是这样在 `ipc.ts` 里按 [`connection` 的定义](../../plugins/desktop/connection/README.md)再写一遍并由编译器保证一致的。
- preload 经包根 `import type` 这两个桌面插件，它们的源码随之进入 preload 的 TypeScript 程序（库只有 `ES2024` 与 `DOM`）。它们在这个程序里通过检查（`tsconfig.preload.json`，`pnpm typecheck` 的第四步）。

```ts
// 示意：src/shared/ipc.ts（节选）
import type { StartFailure } from "@sokami/host-platform/protocol";

export type HostStatus =
  | { state: "starting" }
  | { state: "running" }
  | { state: "exited"; code: number | null; failure?: StartFailure };

export interface IpcInvoke {
  "sokami:profile-patch": { args: []; result: unknown };
  "sokami:host:status": { args: []; result: HostStatus };
  "sokami:shell:open-external": { args: [url: string]; result: void };
  // 每个通道一项，全部通道见“preload 接口”
}

export interface IpcEvents {
  "sokami:host:status-changed": HostStatus;
  "sokami:theme:system-changed": "light" | "dark";
}
```

## 主进程

主进程只做必须由 Electron 主进程做的事：单实例、数据根目录、窗口、Host 进程、两类连接的建立、平台连接的另一端、preload 接口、自己的日志。它只响应两类调用：preload 接口，以及平台连接上 Host 发来的请求与通知。

### 启动步骤

`src/main/index.ts` 依次做下面几步。第 1 到 5 步在 `app` 就绪之前同步完成，其中任何一步失败都用 `dialog.showErrorBox` 报告后以退出码 `1` 结束。

1. 确定[数据根目录](#数据根目录)并创建它；若 `bootstrap.json` 带有迁移后的 `pendingLocalStateFrom`，在初始化 Chromium 前完成一次性的 `Local State` 同步并清掉该标记。
2. `app.setPath("userData", paths.electron)`，`app.setPath("sessionData", paths.electron)`。Electron 自己的数据（含保护凭据的 `Local State` 与单实例锁）放在 `%LOCALAPPDATA%\Sokami\runtime\<rootHash>`，与业务根目录分离。
3. `app.requestSingleInstanceLock()`。拿不到锁说明同一个根目录已经有一个实例：立即 `app.exit(0)`，不建窗口，不启动 Host。拿到锁的实例监听 `second-instance`：窗口最小化时 `restore()`，然后 `show()`、`focus()`；第二个实例带来的命令行参数不解释。
4. `protocol.registerSchemesAsPrivileged`：把 `sokami` 登记为 `standard`、`secure` 的协议（[页面来源](../../docs/subsystems/security.md#页面来源)）。
5. 创建 `<根目录>/logs` 并打开[主进程的日志](#主进程的日志)，记 `main starting`。登记主进程自己的 `uncaughtException` 与 `unhandledRejection` 处理。
6. 等 `app.whenReady()`。
7. 读 `<根目录>/profile.patch.json` 并用 `parseProfilePatch` 检查形状；读 [`window-state.json`](#window-statejson)。
8. 装上安全方面的处理（`src/main/security.ts`）：`protocol.handle("sokami", …)`；`session.defaultSession` 上的两个权限处理函数；`app` 的 `web-contents-created` 里给每个 `webContents` 装导航、新窗口、`<webview>` 的处理。然后设置[应用菜单](#标题栏与菜单)，登记全部 [preload 接口](#preload-接口)的处理函数。
9. [启动 Host](#host-进程)。
10. [建窗口](#窗口)并加载页面，`ready-to-show` 时显示。

- 第 2 步排在第 3 步之前：单实例锁按 `userData` 目录区分，每个业务根目录经归一化路径哈希映射到独立的 `runtime\<rootHash>`，所以用不同的 `SOKAMI_HOME` 可以同时运行两套数据，同一个根目录则只有一个实例（[目录的规则](../../docs/subsystems/storage.md#目录)）。
- 第 9 步排在第 10 步之前，两者不互相等待：窗口出现时 Host 通常还在装配，页面显示启动视图。
- `profile.patch.json` 只在第 7 步读这一次。`host` 一段放进启动 Host 的消息，`desktop` 一段留在内存里等页面经 `profilePatch()` 取走。改了补丁要重新打开应用才生效（[用户补丁](../../profiles/README.md#用户补丁)）。

主进程在启动阶段遇到的失败：

| 情况 | 处理 |
|---|---|
| `SOKAMI_HOME` 不是绝对路径 | 系统错误对话框，写明变量名和它的值；退出码 `1` |
| `bootstrap.json` 损坏或不是绝对路径 | 系统错误对话框，写明文件路径与原因；退出码 `1` |
| 根目录或 `logs/` 建不出来，日志文件打不开 | 系统错误对话框，写明路径和系统给的原因；退出码 `1` |
| 已有一个实例在用同一个根目录 | 不开第二个窗口；已有的窗口恢复并回到前台 |
| `profile.patch.json` 不存在 | 没有补丁：两段都是 `{}` |
| `profile.patch.json` 读不出来（`ENOENT` 之外的错误）或 `parseProfilePatch` 抛 `profile.invalid` | 记 `error`（`profile patch invalid`）。不启动 Host，Host 的状态从一开始就是 `{ state: "exited", code: null, failure: { kind: "profile", message, path } }`；窗口照常出现，页面据此显示[启动失败视图](#启动视图与启动失败视图) |
| `window-state.json` 读不懂 | 当作没有这个文件，记 `warn`（`window state invalid`） |
| 页面加载失败：主框架的 `did-fail-load`、`loadURL` 被拒绝、`preload-error` | 记 `error`，系统错误对话框，确认后按[退出](#退出)的流程结束。错误码 `-3`（这次加载被重新加载或新的导航取代）不算失败 |

### 数据根目录

Windows 的引导文件和 Electron 运行时直接使用绝对路径 `LOCALAPPDATA`。变量缺失或无效时使用用户主目录下的 `AppData\Local`，启动无需访问漫游配置目录。其他平台由 Electron 解析 `appData`。

根目录是应用全部业务持久数据所在的那一个目录，布局与各子目录的所有者见[存储](../../docs/subsystems/storage.md#目录)。`src/main/data-root.ts` 按三层优先级决定它在哪：

| 优先级 | 情况 | 根目录与 `source` |
|---|---|---|
| 1 | 设置了环境变量 `SOKAMI_HOME` | 它的值（必须是绝对路径，否则启动失败），`source: "env"`；忽略 `bootstrap.json` |
| 2 | 存在 `%LOCALAPPDATA%\Sokami\bootstrap.json` | 文件里的 `home`（必须是合法 JSON 且为绝对路径，否则启动失败），`source: "custom"` |
| 3 | 默认 | `path.join(os.homedir(), ".sokami")`，`source: "default"` |

- 打包与否都认 `SOKAMI_HOME`。应用代码不认识任何本机开发约定目录；开发时由脚本设好 `SOKAMI_HOME`（[开发数据](../../docs/development.md#开发数据)）。
- 桌面自动化可显式设置 `SOKAMI_TEST_ROOT`。此时启动拒绝回落到个人目录，检查引导文件、业务根目录、运行时和迁移目标归属。未设置时走上表的常规解析。该检查只约束这些路径，不隔离插件和外部工具。见[测试隔离](../../docs/testing.md#由脚本经调试协议操作应用)。
- Electron 运行时目录放在 `%LOCALAPPDATA%\Sokami\runtime\<sha256(normalizedHome)[0..16]>`，与业务根目录分离。Windows 下计算哈希前先统一分隔符、去末尾斜杠并转小写。
- 主进程创建根目录和 `logs/`。`data/`、`credentials/` 由 Host 的 `storage`、`credentials` 在第一次使用时创建，运行时目录由 Electron 创建。
- 交给 Host 的三个路径是 `<根目录>/data`、`<根目录>/credentials`、`<根目录>/logs`（[进程消息](../host/README.md#进程消息)）。Host 和插件不自己推算根目录。
- 业务根与本机 Electron 运行时各保存一份 `.sokami-owner.json`。新建专属目录会登记独占所有权。已有数据根按保留策略登记，缺少一致记录、路径变更或出现未识别的顶层条目时，禁止迁移和卸载流程自动删除旧根。

### 迁移和清理

1. `native.storage.inspectTarget` 核对路径、实际目录范围和 SQLite 业务表。普通非空目录使用新的专属子目录。确认框显示实际目标，确认后路径发生变化时中止。
2. 窗口完成未保存检查，Host 停止后在同级暂存目录复制。常规文件按 SHA-256 核对，SQLite 执行 `quick_check`，配置经正常解析器检查。内部绝对链接映射到新根，外部链接继续指向原目标。
3. 目标运行时的 `home-transfer.json` 记录迁移进度，原运行时的 `home-transfer-outgoing.json` 记录迁移编号、原目录与副本身份、引导文件版本和已校验副本的指纹。新根就绪后才更新 `bootstrap.json`。若写入指针失败，或在发布前后中断并重新启动到原目录，应用会逐项撤回已验证且未经修改的副本，允许重新选择同一目标。无法核对的副本留在原位，提示中会列出其位置。新根启动时，在 Chromium 初始化前交接 `Local State`。
4. 用户选择清理旧数据时，迁移程序只在离线候选库写入本次[迁移标识](../../plugins/host/storage/README.md#表)。新 Host 稳定启动后，逐个解密凭据，核对两处目录的所有权、源目录指纹、源库与目标库的文件身份、库内迁移标识和 SQLite 完整性。数据库缺失、损坏、被替换或由 Host 重新建成空库时，保留旧数据。旧版迁移记录缺少这些依据时，记录为 `retained`，不再自动清理。
5. 清理前逐项核对复制内容与链接指向。内部链接应映射到新根，外部链接仍应指向原目标。清理每项前再检查源版本和对应副本身份，启动时会改写的日志、窗口状态和活动数据库单独处理。发现变化时停止并提示两处目录。若进程在 `cleaning` 阶段中断，重新启动后提示。记录进入 `retained`，不会自动重复删除。请核对两处文件和迁移记录后再处理残留。
6. Windows 打包版禁止把数据根切换到程序目录或将两者相互嵌套。校验同时覆盖实际路径与联接点路径。已有重叠时仍可启动并迁出，安装版暂停自动更新。旧根包含程序本身时只能保留旧根。

### Windows 安装与卸载

- 新装请选择本机空目录，避开联接点、数据根和运行时目录。安装、升级和卸载前应先退出 Sokami。仍有 Sokami 进程时安装程序停止，不会强制关闭窗口。
- 升级在调用旧版卸载器前检查注册的旧路径、卸载命令和目录内容。额外文件、联接点、核验失败或已登记文件内容发生变化都会中止升级。请先移出个人文件并用应用内迁移功能迁出数据。清理旧版后，新安装位置必须再次通过空目录检查。
- 旧安装没有文件哈希时，仅允许升级文件名符合包内清单、入口齐全的安装。安装器在旧目录旁保留逐文件核验的 `Sokami-legacy-<随机标识>` 副本，交互升级时显示完整路径。请预留一份安装目录大小的空间，核对副本后自行清理。新安装器无法改变已经发出的旧卸载器，单独运行旧版卸载器前务必迁出数据并备份个人文件。
- `afterPack` 生成 `resources/sokami-install-files.json`。安装完成后以实际落盘文件的 SHA-256 生成 `.sokami-installed.json`，在安装注册项记录该收据的摘要。新版卸载时只删除路径和内容均匹配的文件及清空的目录。额外文件、改动文件与联接点留在原处。收据与注册项不符时停止操作。
- NSIS 卸载默认保留数据。用户选中删除后，助手在显示路径和执行删除前分别核实所有权、路径、目录条目与运行时哈希。无法确认时保留目录及其运行时密钥。安装和卸载均拒绝 `--delete-app-data`，避免底层模板递归清除其他目录。

### 退出

主进程在实际关闭窗口、退出、更新安装和数据目录变更前，使用 [native 工作副本协议](../../plugins/desktop/native/README.md) 汇总未保存文件。保存冲突、窗口未确认或用户取消都会阻止关闭，Host 继续运行。

1. 关闭单个窗口只询问该窗口的未保存文件。隐藏到托盘时保留工作副本。实际退出前统一询问所有窗口，用户可选择全部保存、放弃或取消。
2. `before-quit`：`event.preventDefault()`，窗口还在时先 `hide()`，再按[结束 Host](#结束与重新启动)的步骤让它收尾。不是由关窗口引起的退出（页面加载失败、渲染进程崩溃后选“退出”）这时窗口还开着，隐藏之后用户看不到页面对 Host 消失的反应；窗口在随后的退出里关闭并保存状态。
3. Host 退出后记 `main exiting`，再调用一次 `app.quit()`。

- 窗口先消失，主进程最多再停留 `HOST_SHUTDOWN_TIMEOUT_MS`（10000 毫秒）等 Host 收尾。
- 这段时间里收到 `second-instance`（用户又打开了应用）：记下来，第 3 步改为先 `app.relaunch()` 再 `app.quit()`。收到几次都只重新打开一次。Host 没有运行中的轮次时收尾只是做检查点和关文件，用户感觉不到这段等待；10 秒是 Host 卡住时的上限，最坏情况下用户再次打开应用后要等这么久才看到窗口。这段时间没有窗口可以给出提示，v0.1 接受这一点。
- 开始退出之后，`host.restart()` 与 `host.connect()` 不做任何事。

### 运行中出错

| 情况 | 处理 |
|---|---|
| Host 意外退出 | 见 [Host 进程](#host-进程)。主进程不退出，不自动重启 Host |
| 渲染进程崩溃（`render-process-gone`，`reason` 不是 `clean-exit`） | 记 `error`（`renderer process gone`，字段 `{ reason, exitCode }`）。弹出消息框“界面进程已停止。”，按钮“重新加载”“退出”：前者调用 `webContents.reload()`，后者走退出的流程。Host 不受影响，运行中的轮次继续；重新加载后的页面拿到一条新的 GUI 连接 |
| 主进程自己的未捕获异常或未处理的拒绝 | 记 `error`（`main uncaught exception`），系统错误对话框，`app.exit(1)`。不尝试让 Host 收尾：主进程结束时 `utilityProcess` 随之被系统结束，没有结束的轮次由下次启动的[补记](../../docs/subsystems/sessions.md#启动时补记)处理 |

系统对话框里的文字放在 `src/main/strings.ts`，不写在调用处：

| 键 | 文案 |
|---|---|
| `error.title` | Sokami 无法启动 |
| `error.homeNotAbsolute` | 环境变量 SOKAMI_HOME 必须是绝对路径。当前的值：{value} |
| `error.bootstrapInvalid` | 数据目录配置文件 bootstrap.json 无效：{path}（{reason}） |
| `error.dataDirUnusable` | 无法创建或写入数据目录：{path}（{reason}） |
| `error.rendererLoadFailed` | 界面无法加载（{reason}）。 |
| `renderer.gone` | 界面进程已停止。 |
| `renderer.reload`、`renderer.quit` | 重新加载、退出 |
| `error.mainCrashed` | Sokami 遇到错误，需要关闭。详情在日志文件夹的 main 日志里。 |

## 窗口

主进程在 `src/main/window.ts` 创建唯一的窗口。创建时用到的东西（大小、位置、明暗）都来自 `window-state.json`，不依赖 Host。

### 窗口选项

`webPreferences` 的每一项取[安全页的表](../../docs/subsystems/security.md#窗口选项)里的值，逐项显式写出，全部窗口共用这一处代码。它之外的选项：

| 选项 | 取值 | 说明 |
|---|---|---|
| `width`、`height` | 保存的大小；没有保存时 1280 × 800 | 没有保存的位置时在主显示器上居中 |
| `minWidth`、`minHeight` | 720、480 | 界面按这个最小尺寸设计 |
| `show` | `false` | `ready-to-show` 时才显示；保存的状态是最大化时先 `maximize()` 再显示 |
| `backgroundColor` | 按上次的明暗取 `WINDOW_COLORS` 里的底色 | 页面第一次绘制之前窗口就是这个颜色，深色主题下不闪白 |
| `titleBarStyle` | `"hidden"` | 标题栏由界面自己画 |
| `titleBarOverlay` | `{ color, symbolColor, height: 32 }` | 最小化、最大化、关闭三个按钮仍由系统绘制 |
| `title` | `"Sokami"` | 任务栏与切换窗口时显示 |
| `icon` | `build/icon.ico` | 未打包运行时用；打包后图标来自可执行文件。正式图标为无边框无阴影素纸白瓷砖 + 纯黑 `>_<`（7 帧：`16–128px` 32-bit BGRA DIB + `256px` PNG，由 `build/icon.svg` 经 `node scripts/generate-icons.ts` 生成） |
| `webPreferences.preload` | `path.join(import.meta.dirname, "../preload/index.cjs")` | 探针里运行过的写法 |
| `webPreferences.additionalArguments` | `["--sokami-app-version=<版本>", "--sokami-theme=<light 或 dark>"]` | preload 从 `process.argv` 读出，成为 `window.sokami.boot` |

- `WINDOW_COLORS` 是主进程里的常量：`light` 与 `dark` 各有 `background`、`symbol` 两个 `#rrggbb`。它们等于 [`@sokami/ui-desktop`](../../packages/ui-desktop/README.md#颜色) 的令牌 `--sidebar`（`background`）与 `--sidebar-foreground`（`symbol`）在两种主题下的值：浅色 `#fafafa`、`#0a0a0a`，深色 `#171717`、`#fafafa`。主进程读不到 CSS 变量，所以这里有一份副本；一个针对性测试从样式源文件 `packages/ui-desktop/src/styles/theme.css` 里取出这两个令牌，与这组常量比较，改了令牌而没改常量时测试失败。
- 版本号取 `app.getVersion()`。两个启动参数分开传，不传一段 JSON：命令行参数里的引号在 Windows 上会被改写。
- 建窗口前检查保存的位置还在不在屏幕上，规则见 [window-state.json](#window-statejson)。
- 窗口建出来之后立刻核对并校正大小与位置（`applyBounds`）。实测（Electron 45.3.2，显示缩放 125%）：`titleBarStyle: "hidden"` 的窗口按 1000 × 700 创建，得到的是 1006 × 707，`setBounds` 也有 2 像素的偏差；不校正时每次启动窗口都比上一次大几个像素。校正是按上一次的偏差反向调整再设一次，最多四次；最小尺寸或屏幕让窗口到不了要求的大小时停下，用实际得到的。

### 标题栏与菜单

标题栏用 `titleBarStyle: "hidden"` 加 `titleBarOverlay`：内容由桌面插件 [`shell`](../../plugins/desktop/shell/README.md) 画，右上角三个按钮是系统原生的，Windows 11 的贴靠布局因此保留。

- 高度是常量 `TITLE_BAR_HEIGHT`，32 像素，与 `shell` 画的标题栏等高。可拖动区域、给原生按钮留出的宽度归 `shell`。
- 颜色：建窗口时按上次的明暗取 `WINDOW_COLORS`（`color` 用 `background`，`symbolColor` 用 `symbol`）。之后由界面决定：桌面插件 [`theme`](../../plugins/desktop/theme/README.md) 每次解析出新的明暗，经 `ctx.native` 调用 `window.setTitleBarOverlay({ color, symbolColor })`，主进程校验后调用 `BrowserWindow.setTitleBarOverlay({ color, symbolColor, height: 32 })`。
- 启动视图与启动失败视图期间没有 `shell`：渲染入口自己在窗口顶部留一条 32 像素高的可拖动区域（`-webkit-app-region: drag`），原生按钮照常可用，所以启动失败时窗口仍然可以移动和关闭。
- 贴靠布局、三个按钮在两种主题下的颜色、显示缩放 150% 时的高度，要在真机上确认，列在 [v0.1.0 的工作项](../../docs/versions/v0.1.0.md)里。

v0.1 不显示菜单栏。主进程仍然用 `Menu.setApplicationMenu` 设置一个应用菜单，只为它的加速键；窗口创建后调用 `setMenuBarVisibility(false)`，`autoHideMenuBar` 保持 `false`，按 `Alt` 也不出现。

菜单使用 Electron 的 `CommandOrControl` 加速键。下表的 `Ctrl` 在 macOS 对应 Command，与[桌面命令](../../plugins/desktop/commands/README.md#键位)保持一致。

| 菜单项（`role`） | 加速键 | 何时有 |
|---|---|---|
| `undo` | `Ctrl+Z` | 总是 |
| `redo` | `Ctrl+Y`；另有一项的加速键是 `Ctrl+Shift+Z` | 总是 |
| `cut`、`copy`、`paste`、`selectAll` | `Ctrl+X`、`Ctrl+C`、`Ctrl+V`、`Ctrl+A` | 总是 |
| `reload`、`forceReload` | `Ctrl+R`、`Ctrl+Shift+R` | 只在未打包运行时 |
| `toggleDevTools` | `Ctrl+Shift+I`；另有一项的加速键是 `F12` | 只在未打包运行时 |

- 这七个编辑键位在桌面插件 `commands` 那里是[保留的键位](../../plugins/desktop/commands/README.md#保留的键位)，两处要一致。未打包运行时多出的四个键位同样先被菜单拿走，命令注册不到它们。
- 菜单的标签用英文常量：菜单栏不可见，这些标签不是界面文案。
- 菜单栏在 `titleBarStyle: "hidden"` 的窗口上不可见、加速键仍然有效，这是 DSH 在 Windows 上的做法（`.references/dsh/apps/desktop/src/main.ts` 里只留开发者工具的隐藏菜单项）；在 Sokami 的窗口上实现时确认。

### 页面的加载

| 运行方式 | 页面的地址 | 页面自己的源 |
|---|---|---|
| 未打包，并且设置了 `ELECTRON_RENDERER_URL`（`electron-vite dev` 会设置） | 这个变量的值 | 它的 `protocol` 与 `host` |
| 其余情况：打包后的应用，以及 `pnpm start` 运行构建产物 | `sokami://app/index.html` | `sokami:` 与 `app` |

- 打包后的应用不读 `ELECTRON_RENDERER_URL`：窗口只加载随应用打包的页面。
- `sokami` 协议的处理函数只提供 `path.join(import.meta.dirname, "../renderer")` 之内的文件，规则见[页面来源](../../docs/subsystems/security.md#页面来源)。主进程判断“页面自己的源”的函数只有一个，导航的处理、权限的处理、IPC 的来源核对都调用它。
- 从 `sokami://app/` 加载在构建产物和打包后的应用里都运行过：`location.origin` 是 `sokami://app`，内容安全策略的 `'self'` 按它生效（脚本与样式加载，对别的主机名 `sokami://other/` 的请求被拦下），转交端口时的 `targetOrigin` 按它生效（握手完成）。
- `index.html` 里写的是完整的[内容安全策略](../../docs/subsystems/security.md#内容安全策略)。开发服务器给出的页面由 `electron.vite.config.ts` 里的一个只在 `serve` 时生效的插件改写，放宽一项：`script-src` 加 `'unsafe-inline'`（`@vitejs/plugin-react` 的热更新要往页面里插一段内联脚本）。放宽的版本不进入构建产物。

## window-state.json

`<根目录>/window-state.json` 记着窗口的大小、位置、是否最大化，以及上次解析后的明暗。它归主进程，不经 Host：建窗口时 Host 还没有启动（[窗口状态](../../docs/subsystems/storage.md#窗口状态)）。

```json
{
  "bounds": { "x": 320, "y": 140, "width": 1280, "height": 800 },
  "maximized": false,
  "theme": "dark"
}
```

| 字段 | 类型 | 含义 |
|---|---|---|
| `bounds` | `{ x, y, width, height }`，四个整数；`width` ≥ 720，`height` ≥ 480 | 窗口没有最大化时的位置与大小，取自 `getNormalBounds()`，单位是与设备无关的像素 |
| `maximized` | 布尔值 | 上次关闭时是否最大化 |
| `theme` | `"light"` 或 `"dark"` | 上次解析后的明暗。只用来决定窗口的底色、标题栏按钮区的颜色和启动视图的明暗 |

- 用户选的主题模式以设置键 `view.theme.mode` 为准，这里的 `theme` 只是上一次解析结果的缓存。两者不一致时（例如跟随系统而系统换了主题），界面在装配完成后按设置切换，并经 `theme.remember()` 更新这里。
- 文件用 `z.strictObject` 校验。不存在、不是合法的 JSON、通不过校验，都当作没有保存过：窗口 1280 × 800 居中、不最大化，`theme` 取系统当前的明暗（`nativeTheme.shouldUseDarkColors`）。通不过校验时记一条 `warn`，不改文件，下一次保存时整体覆盖。它是应用自己写的缓存，读不懂不应当让应用启动不了。
- 保存的位置不在任何显示器上时不用它：`bounds` 与每块显示器工作区的交叠都不足 100 × 100 像素时，保留大小，在主显示器上居中。`width` 或 `height` 超过所在显示器的工作区时收到工作区的大小。

读写的时机：

| 时机 | 做什么 |
|---|---|
| 启动步骤的第 7 步 | 读一次。之后内存里的那一份为准 |
| 窗口的 `resize`、`move`、`maximize`、`unmaximize` 事件 | 更新内存里的 `bounds` 与 `maximized`，500 毫秒（`WINDOW_STATE_SAVE_DELAY_MS`）内没有新的事件时写盘 |
| 窗口的 `close` 事件 | 立即同步写盘 |
| 页面调用 `theme.remember(resolved)` | 值变了才更新 `theme` 并立即写盘；写完之后调用才兑现 |

- 写入是整体替换：写 `window-state.json.tmp`，再改名覆盖。
- 写盘失败时记 `warn`（`window state write failed`），不重试，不影响应用；`theme.remember()` 在这种情况下被拒绝。

## Host 进程

主进程用 `utilityProcess.fork` 运行 Host 的入口，监管它的状态并报告给窗口。代码在 `src/main/host-process.ts`。Host 一侧怎样处理这些消息见 [`apps/host`](../host/README.md)。

### 启动

每次启动 Host（应用启动时，以及每次重新启动）依次：

1. `utilityProcess.fork(path.join(import.meta.dirname, "host.js"), [], { serviceName: "sokami-host", stdio })`。未打包运行时 `stdio` 是 `["ignore", "inherit", "pipe"]`，打包后是 `["ignore", "ignore", "pipe"]`。
2. 建一条 `MessageChannelMain` 作平台连接。一端随第一条进程消息交给 Host：`child.postMessage({ type: "start", appVersion, paths, patch, consoleLog }, [port1])`；另一端留在主进程，交给[平台连接](#平台连接)。
3. 状态变为 `starting` 并报告。

| `start` 的字段 | 主进程给的值 |
|---|---|
| `appVersion` | `app.getVersion()` |
| `paths` | `{ data, credentials, logs }`，见[数据根目录](#数据根目录) |
| `patch` | 补丁里 `host` 一段；没有文件或没有这一段时是 `{}` |
| `consoleLog` | `!app.isPackaged` |

- 消息的类型取自 `@sokami/app-host/messages`（[进程消息](../host/README.md#进程消息)）。
- `fork` 抛出异常时（例如找不到 `host.js`）：记 `error`（`host fork failed`），状态直接是 `{ state: "exited", code: null }`，页面显示“后台进程没有启动”。
- `fork` 之后立刻 `postMessage`，不等 `spawn`：消息会排队到子进程起来。探针里就是这样交付端口的。
- 未打包运行时 Host 的标准输出直接接到主进程的标准输出（`inherit`），Host 入口把日志以可读文本写到那里（[开发时的标准输出](../host/README.md#开发时的标准输出)）。打包后 Host 不写标准输出。
- Host 的标准错误总是 `pipe`：主进程每收到一块数据，记一条 `warn`（`host stderr`，字段 `{ text }`，超过 8192 个字符时截断）。Host 入口因未捕获的异常退出之前写的错误就在这里（[未捕获的异常](../host/README.md#未捕获的异常)）。
- `stdio` 的数组形式在应用里运行过：未打包时 Host 的日志出现在启动应用的终端里，打包后标准输出没有内容。标准错误的内容先于 `exit` 事件到达这一点没有运行过：W01 里没有让 Host 入口因未捕获的异常退出的场景。

### 状态

主进程为 Host 进程记着一个状态，取值就是 [`connection`](../../plugins/desktop/connection/README.md) 的 `HostStatus`。

| 状态 | 何时进入 | 说明 |
|---|---|---|
| `{ state: "starting" }` | `fork` 返回之后 | 这时的 `host.connect()` 不做任何事 |
| `{ state: "running" }` | 子进程的 `spawn` 事件 | 进程在运行，不表示装配或握手已经完成。从这一刻起 `host.connect()` 会交付端口 |
| `{ state: "exited", code, failure? }` | 子进程的 `exit` 事件；或者主进程读不懂补丁、没有启动 Host | `code` 是 `exit` 事件给的退出码，没有启动过时是 `null`。这个进程发来过 `host/startFailed` 时 `failure` 是它的载荷 |

- 每次变化都记日志，并用 `webContents.send("sokami:host:status-changed", status)` 发给窗口；只报告变化，按发生的先后。页面要当前值时调用 `host.status()`。
- `exited` 在 `exit` 事件之后才报告，不在主进程决定结束它的时候报告。
- 进入 `exited` 时主进程关闭平台连接在自己这一端的连接。交给页面的 GUI 连接的端口不由主进程关闭：页面靠状态得知 Host 已经不在（[连接](../../docs/subsystems/protocol.md#连接)）。
- Host 的退出码：`1` 是 Host 入口接到了未捕获的异常，错误在它之前的 `host stderr` 记录里；其余的值是主进程结束它时系统给的，或者进程崩溃时的值。
- 状态里只有退出码和 Host 报告的 `failure`，没有标准错误的内容。标准错误只在主进程的日志里。

Host 意外退出（不是主进程结束它的）时：记 `error`（`host exited`，字段 `{ code, expected: false }`），报告 `exited`。主进程不自动重启它：界面显示“后台进程已退出”的提示条，用户点“重新启动”时才启动（提示条归桌面插件 `shell`）。

### 结束与重新启动

结束 Host 的步骤只有一套，用在两处：应用退出，以及收到 `host/startFailed` 之后。

1. 在平台连接上发请求 `host/shutdown`，参数 `{}`。
2. 等回应，上限是常量 `HOST_SHUTDOWN_TIMEOUT_MS`，10000 毫秒。到时记 `warn`（`host shutdown timed out`）并继续下一步；平台连接在等待期间结束也算等待结束。
3. `child.kill()`，等 `exit` 事件。进程在这之前已经自己退出时跳过。
4. 记 `info`（`host exited`，字段 `{ code, expected: true }`），报告 `exited`。

- 回应之前不结束进程：Host 收到 `host/shutdown` 后逆序卸载插件，运行中的轮次结束并落库、数据库做检查点后关闭，全部完成才回应（[Host 的退出](../host/README.md#退出)）。
- 10 秒由 Host `models` 中止之后收尾的上限（5 秒）加上落库与检查点的余量得出。到时直接结束进程，没有结束的轮次由下次启动的[补记](../../docs/subsystems/sessions.md#启动时补记)处理。
- 收到 `host/startFailed`：记 `error`（`host start failed`，字段是整个失败报告），把它留作这个进程的 `failure`，然后执行上面四步。启动失败因此和正常退出是同一条路径；页面在 `exited` 到达时才看到失败，中间通常只有几十毫秒。

重新启动由页面调用 `host.restart()` 触发：

| 调用时的情况 | 主进程做什么 | 调用的结果 |
|---|---|---|
| 状态是 `exited`，并且这次运行里补丁读懂了 | 按[启动](#启动)的三步启动一个新的 Host 进程，用的是应用启动时读到的那份补丁 | `starting` 报告之后兑现。之后的 `running` 或 `exited` 经状态报告 |
| 状态是 `starting` 或 `running` | 不做任何事 | 立即兑现：Host 已经在运行或正在启动 |
| 应用正在退出；或者主进程读不懂补丁而没有启动过 Host | 不做任何事 | 立即兑现 |
| `fork` 抛出异常 | 记 `error`（`host fork failed`），状态保持 `exited` | 以这个错误拒绝 |

- 重新启动之后页面不重新加载：`connection` 看到 `running` 再调用一次 `host.connect()`，在新端口上重新握手。
- 重新启动不重新读 `profile.patch.json`。

强制重新启动由启动失败视图调用 `forceRestartHost()` 触发，只用在一种情况：Host 进程在运行但不回应（装配卡住，握手等不到结果）。这时 `host.restart()` 什么也不做，只重新加载页面等到的还是同一个进程。

| 调用时的情况 | 主进程做什么 | 调用的结果 |
|---|---|---|
| 状态是 `starting` 或 `running` | 记 `warn`（`host restart forced`，字段 `{ state }`），按上面结束 Host 的四步结束它（最长等 `HOST_SHUTDOWN_TIMEOUT_MS`），再按[启动](#启动)的三步启动新的 | 新进程的 `starting` 报告之后兑现 |
| 状态是 `exited` | 直接启动新的 | 同上 |
| 应用正在退出；或者主进程读不懂补丁而没有启动过 Host | 不做任何事 | 立即兑现 |
| `fork` 抛出异常 | 记 `error`（`host fork failed`） | 以这个错误拒绝 |

- 进行中的强制重新启动只有一次：这期间再次调用得到同一个 Promise。
- 它不在 `ConnectionBridge` 里：工作台里重新启动的只有已经退出的 Host，运行中的 Host 上可能有没结束的轮次，界面没有理由结束它。

## 平台连接

主进程是[平台连接](../../docs/subsystems/protocol.md#平台连接)的平台一端，代码在 `src/main/platform.ts`。它用 `@sokami/rpc/node` 的 `createConnection(portTransport(port2), { onRequest, onNotification })` 在留下的那个端口上建立连接，消息的类型 `import type` 自 [`@sokami/host-platform/protocol`](../../plugins/host/platform/README.md#协议)。平台连接没有握手。

| 消息 | 参数的校验 | 主进程做什么 | 失败 |
|---|---|---|---|
| 请求 `platform/credential/encrypt` | `z.strictObject`：`plaintext` 是 1–65536 个字符的字符串 | `safeStorage.encryptStringAsync(plaintext)`，结果转成 base64，返回 `{ ciphertext }` | 加密不可用或调用抛错：`-32000`，`data.code` 是 `platform.encryption_unavailable` |
| 请求 `platform/credential/decrypt` | `z.strictObject`：`ciphertext` 是 1–1048576 个字符的 base64 字符串 | 解出字节，`safeStorage.decryptStringAsync(buffer)`，返回 `{ plaintext: result, reencrypt: shouldReEncrypt }` | 加密不可用：`platform.encryption_unavailable`；解不开：`platform.decrypt_failed` |
| 通知 `host/startFailed` | 按 `StartFailure` 的形状校验 | 见[结束与重新启动](#结束与重新启动) | 通不过校验时记 `error`，按没有 `failure` 的启动失败处理：照样结束这个 Host |
| 请求 `host/shutdown`（主进程发出） | — | 见[结束与重新启动](#结束与重新启动) | — |

- 每个请求先校验参数，再调用 `safeStorage.isAsyncEncryptionAvailable()`，为假（或它自己抛错）时返回 `platform.encryption_unavailable`。`safeStorage` 经 `createHostSupervisor` 的 `crypto` 选项传入，类型是 `CredentialCrypto`（用到的三个方法），测试传假的。
- 返回给 Host 的错误只有固定的一句英文和 `data.code`，不带 `safeStorage` 抛出的原文。
- 参数通不过校验返回 `-32602`；不认识的方法返回 `-32601`。
- 主进程是无状态的：不缓存明文，不保存密文，不落盘。明文和密文都不进日志；失败时记一条 `warn`（`platform request failed`，字段 `{ method, code }`）。
- 平台连接的端口只交给 Host 进程，页面拿不到；主进程不经它调用 Host 的业务方法（[主进程与 Host](../../docs/subsystems/security.md#主进程与-host)）。
- `safeStorage` 的异步加解密往返在构建出的应用里运行过（v0.1.0 W03：经 Host 的 `credentials` 存入、重启后读出）。`shouldReEncrypt` 为真的情况没有遇到过，Host 一侧的处理见 [`credentials`](../../plugins/host/credentials/README.md)。

## preload 接口

preload 用 `contextBridge.exposeInMainWorld("sokami", bridge)` 暴露一个对象，它是页面通向主进程的唯一通道。页面里只有渲染入口读 `window.sokami`，它把其中两组交给 `connection` 与 `native`，别的界面代码经 `ctx.host`、`ctx.native` 使用。

```ts
// src/shared/bridge.ts
import type { ConnectionBridge } from "@sokami/desktop-connection";
import type { NativeBridge } from "@sokami/desktop-native";

export interface SokamiBridge {
  readonly boot: { readonly appVersion: string; readonly theme: "light" | "dark" };
  profilePatch(): Promise<unknown>;
  reportStartupFailure(report: { reason: string; details: string }): Promise<void>;
  forceRestartHost(): Promise<void>;
  readonly host: ConnectionBridge;
  readonly native: NativeBridge;
}
```

六个成员：

| 成员 | 内容 | 谁用 |
|---|---|---|
| `boot` | 同步可读的启动数据：应用版本、上次的明暗 | 渲染入口 |
| `profilePatch()` | 用户补丁里 `desktop` 一段 | 渲染入口 |
| `reportStartupFailure(report)` | 把启动失败视图显示的原因与详情交给主进程写进它的日志 | 渲染入口 |
| `forceRestartHost()` | 结束不回应的 Host 并启动新的 | 渲染入口（启动失败视图的“重试”） |
| `host` | GUI 连接的端口、Host 进程的状态、重新启动。类型是 [`ConnectionBridge`](../../plugins/desktop/connection/README.md) | 桌面插件 `connection` |
| `native` | 需要窗口的系统能力。类型是 [`NativeBridge`](../../plugins/desktop/native/README.md) | 桌面插件 `native` |

preload 一侧的规则（总的规则在[安全页](../../docs/subsystems/security.md#preload-接口)）：

- `boot` 在 preload 加载时从 `process.argv` 里读出 `--sokami-app-version=` 与 `--sokami-theme=` 两个参数。缺少任何一个，或 `--sokami-theme` 的值不是 `light`、`dark`，preload 抛错：主进程收到 `preload-error`，按页面加载失败处理。沙箱里的 preload 读得到 `process.argv`，在应用里确认过。
- 每个返回 Promise 的函数都是 `(...args) => ipcRenderer.invoke(<通道>, ...args)`，不校验、不转换、不含判断。
- 每个事件通道在 preload 加载时登记一个 `ipcRenderer.on`，页面的监听放在一个集合里。`onXxx(listener)` 把监听加入集合，返回的函数把它移出；监听只收到载荷，收不到 `IpcRendererEvent`。
- 不暴露 `ipcRenderer`，不暴露按通道名发消息的入口，不用同步 IPC。

### 来源核对与参数校验

主进程的每个处理函数经 `src/main/ipc.ts` 的同一个包装登记：`handle(channel, schema, handler)`。包装在调用 `handler` 之前依次核对来源、校验参数（[三步的规则](../../docs/subsystems/security.md#preload-接口)）：

- 来源：`event.senderFrame` 不为空，等于窗口的 `webContents.mainFrame`，并且它的地址属于页面自己的源。
- 参数：`schema` 是一个 Zod 的元组，描述这个通道的全部参数；多出的参数、类型不对、取值不合规则都算不通过。通过之后原样交给 `handler`，不做转换。
- 作用对象：窗口取自 `BrowserWindow.fromWebContents(event.sender)`，页面不能指定。
- 任何一步不通过：`handler` 不被调用，调用以 `Error` 拒绝，记一条 `warn`（`ipc rejected`，字段 `{ channel, reason }`，`reason` 是 `sender` 或 `params`；后者另带 `issues`，只有出错的位置和规则，不带参数的值）。

每个接口的通道、参数规则和主进程做的事：

| 成员 | 通道 | 参数的规则 | 主进程做什么 | 兑现为 |
|---|---|---|---|---|
| `profilePatch()` | `sokami:profile-patch` | 无参数 | 返回启动时读到的补丁里 `desktop` 一段 | 对象；没有文件或没有这一段时是 `{}`。主进程读不懂补丁的那次运行里被拒绝 |
| `reportStartupFailure(report)` | `sokami:startup-failure` | 一个对象，恰好两个字段：`reason` 是 1 到 500 个字符的字符串，`details` 是不超过 65536 个字符的字符串 | 记一条 `error`（`renderer startup failed`，字段 `{ reason, details }`）到[主进程的日志](#主进程的日志) | 无 |
| `forceRestartHost()` | `sokami:host:force-restart` | 无参数 | 见[结束与重新启动](#结束与重新启动) | 无 |
| `host.connect()` | `sokami:host:connect` | 无参数 | 见[端口的交付](#端口的交付) | preload 不等待结果，函数返回 `undefined`；preload 给这次 `invoke` 接一个空的拒绝处理，被拒绝的原因主进程已经记了 `ipc rejected` |
| `host.status()` | `sokami:host:status` | 无参数 | 返回此刻记着的[状态](#状态) | `HostStatus` |
| `host.restart()` | `sokami:host:restart` | 无参数 | 见[结束与重新启动](#结束与重新启动) | 无 |
| `native.window.setTitleBarOverlay(colors)` | `sokami:window:set-title-bar-overlay` | 一个对象，只有 `color`、`symbolColor` 两个键，值都匹配 `^#[0-9a-fA-F]{6}$` | `window.setTitleBarOverlay({ color, symbolColor, height: 32 })` | 无 |
| `native.theme.system()` | `sokami:theme:system` | 无参数 | `nativeTheme.shouldUseDarkColors` 为真是 `"dark"`，否则 `"light"` | `"light"` 或 `"dark"` |
| `native.theme.remember(resolved)` | `sokami:theme:remember` | `"light"` 或 `"dark"` | 写进 `window-state.json` 的 `theme` | 无 |
| `native.fonts.list()` | `sokami:fonts:list` | 无参数 | 调用 `listSystemFonts` 枚举本机已安装字体族并标注 `cjk`/`monospace` | `readonly SystemFont[]` |
| `native.dialog.pickFolder(options)` | `sokami:dialog:pick-folder` | 一个对象，只有 `title` 一个键：1–200 个字符的字符串 | `dialog.showOpenDialog(window, { title, properties: ["openDirectory"] })`，对话框挂在发起调用的窗口上 | 选定的那个绝对路径；取消时是 `null` |
| `native.shell.openExternal(url)` | `sokami:shell:open-external` | 字符串，不超过 2048 个字符；`new URL(url)` 能解析；`protocol` 是 `https:` 或 `http:`；`username` 与 `password` 都为空 | `shell.openExternal(parsed.href)`，交出去的是解析之后的地址 | 无 |
| `native.shell.showItemInFolder(path)` | `sokami:shell:show-item-in-folder` | 字符串，1–32767 个字符；不含 NUL；`path.isAbsolute(path)` 为真 | `shell.showItemInFolder(path)`。主进程不检查目标是否存在 | 无 |
| `native.shell.openFolder(which)` | `sokami:shell:open-folder` | `"root"`、`"data"` 或 `"logs"` | `shell.openPath(<对应的目录>)`；它返回的错误文字不为空时拒绝 | 无 |
| `native.storage.inspectTarget(target)` | `sokami:storage:inspect-target` | 字符串，1–32767 个字符，不含 NUL | 检查候选目标目录是否合法（排除相对、相同、嵌套与非目录）并返回实际目标、`empty` 或 `has_sokami_data`、是否使用专属子目录和旧目录能否清理 | `HomeTargetInspection` |
| `native.storage.changeHome(options)` | `sokami:storage:change-home` | `{ target, mode: "migrate" \| "switch", removeOld?: boolean }` | 拒绝由 `SOKAMI_HOME` 接管的实例并校验目标合法性；在主进程挂在调用窗口上弹系统原生确认框（展示源/目标绝对路径，`removeOld` 为真时以警告样式提示永久删除原目录且默认选中取消），用户取消时返回 `false`；确认后正常停止 Host、停止窗口状态写入与日志，执行同级临时目录原子迁移（复制、校验、同步 `Local State`）或切换，原子写入 `bootstrap.json`，随后 `app.relaunch()` 并退出，返回 `true`；写入指针前失败时恢复启动 Host 并拒绝 | `boolean` |
| `native.paths()` | `sokami:paths` | 无参数 | 返回根目录、数据目录、日志目录及根目录来源 | `{ root, data, logs, source }` |

- `root` 是当前 `<根目录>`，`data` 是 `<根目录>/data`，`logs` 是 `<根目录>/logs`，`source` 是 `"env" | "custom" | "default"`。三个路径由主进程自己掌握，页面传不进路径；`openFolder` 用 `shell.openPath` 打开的只有这三个目录。页面给的路径只能交给 `showItemInFolder` 或 `storage.*`。
- 选择文件夹的对话框同一个窗口同时只开一个：对话框还开着时再次调用，得到同一个 Promise，不开第二个。做法取自 DSH 的 `.references/dsh/apps/desktop/src/directory-picker.ts`。
- 返回 Promise 的每个函数在主进程做完这件事之后才兑现。

主进程发给页面的事件：

| 成员 | 通道 | 载荷 | 何时发 |
|---|---|---|---|
| `host.onStatus(listener)` | `sokami:host:status-changed` | `HostStatus` | Host 进程的状态每次变化 |
| `native.window.onFocusChange(listener)` | `sokami:window:focus-changed` | `boolean` | 本窗口 `BrowserWindow` 激活或失活时，仅通知该窗口的渲染进程 |
| `native.theme.onSystemChange(listener)` | `sokami:theme:system-changed` | `"light"` 或 `"dark"` | `nativeTheme` 的 `updated` 事件里，系统的明暗与上次发出的不同 |

- 主进程不改 `nativeTheme.themeSource`：应用自己的明暗由页面根元素的 `.dark` 类表达，系统的明暗只作为“跟随系统”时的输入。

### 端口的交付

GUI 连接的端口由页面请求，主进程建立通道，经 preload 转交。

1. 页面（`connection`）先在 `window` 上挂好 `message` 监听，再调用 `host.connect()`。
2. 主进程核对来源。Host 的状态是 `running` 时建一条 `MessageChannelMain`：一端用 `child.postMessage({ type: "client" }, [port1])` 交给 Host，另一端用 `event.sender.postMessage("sokami:host-port", null, [port2])` 发给发起调用的那个 `webContents`。状态不是 `running` 时什么也不做。
3. preload 的 `ipcRenderer.on("sokami:host-port")` 收到后，用 `window.postMessage("sokami:host-port", window.location.origin, event.ports)` 转交给页面。

- 每次调用只交付一个端口。主进程和 preload 都不在这个端口上挂监听，也不 `start()` 它。
- `targetOrigin` 写页面自己的源，不写 `*`。由页面请求、按源转交在应用里运行过：`connection` 的四项核对全部通过，握手完成。
- 页面重新加载之后、Host 重新启动之后，页面各再请求一次。Host 一侧每条 `client` 是一条新的连接，要重新握手（[握手](../../docs/subsystems/protocol.md#握手)）。

## 渲染入口

渲染入口是 `src/renderer/main.tsx`：它显示启动视图，取得补丁，把固定挂载的两个桌面插件和清单里的桌面插件交给 `assemble`，按结果撤下启动视图或显示启动失败视图。它是页面里唯一读 `window.sokami` 的地方。

页面 `index.html` 提供两个容器：`id="root"` 的交给桌面插件 [`slots`](../../plugins/desktop/slots/README.md)，它在上面创建 React 根并渲染 `root` 插槽；`id="boot"` 的归入口自己，固定定位、铺满窗口、盖在 `root` 之上，启动视图与启动失败视图渲染在这里。

入口依次：

1. 按 `window.sokami.boot.theme` 给 `document.documentElement` 加上或去掉 `.dark` 类。这是模块的第一条语句，先于任何渲染。
2. 在 `boot` 容器上创建自己的 React 根，渲染[启动视图](#启动视图与启动失败视图)。启动 `STARTUP_TIMEOUT_MS`（30000 毫秒）的计时。
3. 用 `host.onStatus()` 订阅 Host 进程的状态，再取一次 `host.status()`。
4. `patch = await window.sokami.profilePatch()`，`resolveProfile(desktopEntries, patch, "desktop")` 得到清单里要装配的条目。
5. 建立 Cordis 的根上下文，把 `native` 与 `connection` 写成条目排在前面，一起交给 `assemble`。
6. 按结果处理，见下。

```ts
// 示意：第 4、5 步
import desktopEntries from "@sokami/profile-desktop/desktop";
import { assemble, resolveProfile, type ResolvedEntry } from "@sokami/profile-desktop";
import * as connection from "@sokami/desktop-connection";
import * as native from "@sokami/desktop-native";

const bridge = window.sokami;
const fixed: ResolvedEntry[] = [
  { id: "native", plugin: native, config: { appVersion: bridge.boot.appVersion, bridge: bridge.native } },
  { id: "connection", plugin: connection, config: { appVersion: bridge.boot.appVersion, bridge: bridge.host } },
];
const patch = await bridge.profilePatch();
const { result } = await assemble(ctx, [...fixed, ...resolveProfile(desktopEntries, patch, "desktop")]);
```

- `native` 与 `connection` 不在清单里，不导出 `Config`，`apply` 收到的就是这里给的对象（[组合](../../docs/subsystems/plugins.md#组合)）。两个链接对象的类型归它们自己：`NativeLink`、`ConnectionLink`。默认组合清单是其余 34 个桌面插件。
- 入口不调用 `host.connect()`，也不碰端口：取得端口并握手是 `connection` 的 `apply` 做的事，握手成功后 `ctx.host` 才出现，依赖它的插件随之启动。
- 入口不经 `i18n` 插件取文案，不经 `ctx.native` 调用系统能力：两个视图在插件体系起不来时也要能显示，所以它们直接用入口自己的词典和 `window.sokami`。

`assemble` 返回之后，按它的 `result`：

| 结果 | 入口做什么 |
|---|---|
| `{ ok: true }` | 用 `ctx.get("slots")` 取插槽服务：没有它时（`slots` 被补丁停用且没有别的插件在等它，或清单里还没有它）显示启动失败视图的“没有界面可显示”。有它时调用 `reportUndeclared()`，再读 `rootStatus`：`mounted` 时撤下启动视图；`pending` 时订阅并等它变化；`empty` 或 `failed` 时显示启动失败视图。计时在 `rootStatus` 离开 `pending` 或显示了启动失败视图时才停：`pending` 正常只持续到根组件第一次提交，根组件迟迟不提交时由时限兜住 |
| `{ ok: false, failed, waiting }` | 显示启动失败视图 |

- 撤下启动视图是卸载 `boot` 容器上的 React 根并隐藏这个容器，没有过渡动画。`rootStatus` 在 layout effect 里变成 `mounted`，早于这一帧的绘制，所以工作台和启动视图不会同时出现，也不会有空白的一帧。
- 撤下之后入口继续订阅 `rootStatus`：变成 `failed` 时重新显示 `boot` 容器并渲染启动失败视图。除此之外，装配成功之后的界面都归插件，Host 意外退出时的提示条归 `shell`。
- 装配有结果之前出现下面任何一种情况，入口立即显示启动失败视图，之后到达的结果不再改变它：Host 的状态是 `exited`；`profilePatch()` 被拒绝或 `resolveProfile` 抛 `profile.invalid`；计时到了。
- 启动失败视图一旦显示就不自动撤下，即使装配后来成功了。用户点“重试”才重新来过。
- 第 3 步到这里的整段流程包在一个 `try` 里：其中抛出了下表各行之外的异常（`resolveProfile` 抛出不是 `profile.invalid` 的错误、`assemble` 或判定函数自己出错）时，显示启动失败视图的“界面启动时出错”一行。窗口不会停在只有底色的启动视图上。
- 每次显示启动失败视图，入口做两件事：在控制台用 `console.error` 输出它；调用一次 `window.sokami.reportStartupFailure({ reason, details })`，`reason` 是视图上的那句原因，`details` 是详情的全文（已经过 `redact`，超过 65536 个字符时截掉开头、留下结尾）。主进程把它写进 `logs/main-<日期>.log`，所以“打开日志文件夹”里找得到这次失败。这次调用被拒绝时只在控制台输出，视图不变。

## 启动视图与启动失败视图

两个视图是渲染入口自己的 React 组件（`src/renderer/views.tsx`），用 `@sokami/ui-desktop` 的令牌和基础组件，外面包一层它的 [`UiProvider`](../../packages/ui-desktop/README.md#uiprovider)（`labels` 取 `failure.details`、`failure.copy`、`failure.copied`、`failure.actionFailed`），文案在 `src/renderer/strings.ts`。全应用唯一的全局样式是 `src/renderer/style.css`，只有三行：引入 `tailwindcss`、引入 `@sokami/ui-desktop/theme.css`、用 `@source` 指出 `plugins/desktop` 目录（[样式入口](../../packages/ui-desktop/README.md#样式入口)）。它们不是插件，不占插槽，在工作台出现之前显示。

### 启动视图

铺满窗口，底色是应用的底色，明暗取自 `boot.theme`。窗口中央是应用名“Sokami”和一行状态“正在启动…”。

- 这两行在入口开始运行 300 毫秒（`STARTUP_TEXT_DELAY_MS`）之后才出现：启动通常不到一秒，更快完成时用户只看到底色，不看到一闪而过的文字。
- 顶部 40 像素是可拖动区域，右上角是系统的三个按钮。
- 没有进度条，没有取消按钮。关闭窗口即退出应用。

### 启动失败视图

标题“Sokami 无法启动”，一句原因，一块可展开、可复制的详情，以及一到两个按钮。原因来自词典；详情是给开发者和报告问题用的原文，不翻译。

| 情况 | 怎样判定 | 原因 | 详情 | 按钮 |
|---|---|---|---|---|
| 补丁写错 | Host 的状态是 `exited` 且 `failure.kind` 是 `profile`；或 `profilePatch()` 被拒绝；或入口的 `resolveProfile` 抛 `profile.invalid` | “配置文件 profile.patch.json 有错误。改好之后重新打开 Sokami。” | 错误的原文，以 `profile.patch.json:` 开头，带出错的位置（[各种写错的例子](../../profiles/README.md#用户补丁)） | 打开日志文件夹 |
| Host 的装配失败 | Host 的状态是 `exited` 且 `failure.kind` 是 `assembly` | 按第一个失败插件的 `code` 取文案，见下表；没有对应的文案时是“后台的 {id} 没有启动：{message}”；只有等待、没有失败时是“后台有插件缺少它依赖的服务，没有启动。” | `failure.message`；每个失败的插件一行 `failed: <id> [<code>] <message>`；每个等待的插件一行 `waiting: <id> (missing: <服务>, …)`；`exit code: <退出码>` | 重试、打开日志文件夹 |
| 后台进程没有启动 | 装配有结果之前 Host 的状态是 `exited`，没有 `failure` | “后台进程没有启动。” | `host exited before handshake`；`exit code: <退出码>`，没有退出码时是 `none` | 重试、打开日志文件夹 |
| 版本不一致 | 装配失败，`failed` 里 `connection` 的错误的 `code` 是 `protocol.version_mismatch` | “界面与后台进程的版本不一致。重新安装 Sokami 可以解决。” | 错误的 `message` 与 `details` 里两端的协议版本 | 重试、打开日志文件夹 |
| 桌面插件装配失败 | 装配失败，不属于上一行 | 按第一个失败插件的 `code` 取文案；没有对应的文案时是“界面的 {id} 没有启动：{message}”；只有等待、没有失败时是“界面有插件缺少它依赖的服务，没有启动。” | 每个失败的插件一行，带错误的 `stack`；每个等待的插件一行 | 重试、打开日志文件夹 |
| 后台进程没有响应 | 入口开始运行 30000 毫秒后装配仍然没有结果，并且握手还没有完成（`ctx.get("host")` 是 `undefined`） | “后台进程没有响应。可以再等一次，或者退出后重新打开 Sokami。” | `no assembly result after 30000 ms`；`handshake: pending`；`host status: <状态>` | 重试（先强制重新启动 Host）、打开日志文件夹 |
| 界面没有完成启动 | 同样到了时限，但握手已经完成（`ctx.get("host")` 存在）：某个桌面插件的 `apply` 一直没有结束，或装配成功之后 `rootStatus` 一直是 `pending`（详情的第一行这时是 `root slot still pending after 30000 ms`） | “界面没有完成启动。可以再试一次。” | `no assembly result after 30000 ms`；`handshake: done`；`host status: <状态>` | 重试、打开日志文件夹 |
| 没有界面可显示 | 装配成功，但上下文里没有 `slots` 服务，或 `rootStatus` 是 `empty` | “没有可以显示的界面。请检查 profile.patch.json 里停用的插件。” | 没有 `slots` 时是 `slots plugin is not loaded`；否则是 `root slot has no entry` 加 `reportUndeclared()` 返回的每个条目一行。两种情况都再加一行 `mounted: <已装配的条目 id，逗号分隔>` | 打开日志文件夹 |
| 界面出错 | `rootStatus` 是 `failed`，启动时或运行中 | “界面出错，无法继续显示。” | `rootStatus` 里错误的 `stack` | 重试、打开日志文件夹 |
| 界面启动时出错 | 入口自己的流程抛出了上面各行之外的异常 | “界面启动时出错。” | 异常的 `stack` | 重试、打开日志文件夹 |

- 同时符合几行时取最靠上的一行：先看 Host 的状态，再看入口自己遇到的补丁错误，再看装配的结果，然后是时限，最后是入口自己的异常。`connection` 在 Host 已经退出时会让装配失败，这时显示的是 Host 退出的原因，不是“`connection` 没有启动”。
- 按 `code` 取的文案：

| `code` | 原因 |
|---|---|
| `storage.newer_schema` | 数据由更新版本的 Sokami 创建，当前版本无法读取。 |
| `storage.open_failed` | 无法打开数据库。 |
| `storage.migration_failed` | 数据升级失败，数据保持原样。 |
| `storage.backup_failed` | 升级前自动备份数据库失败，未修改原数据。 |
| `protocol.forbidden` | 当前连接无权调用该 RPC 方法。 |
| `logger.open_failed` | 无法写入日志文件。 |

- 这张表的键是字符串字面量，对应 Host 的 [`storage`](../../plugins/host/storage/README.md) 与 [`logger`](../../plugins/host/logger/README.md) 在启动时抛出的 `SokamiError`。入口在桌面那个 TypeScript 程序里，引用不到 Host 插件包根的类型，所以键不受类型约束；新增一种启动时的错误码而没有加文案时，界面显示的是那句带 `{message}` 的通用原因。
- 详情默认收起，展开后是等宽的多行文本，带“复制”按钮（`navigator.clipboard.writeText`）。显示之前整段经 [`redact`](../../packages/contracts/README.md#redact)。Cordis 的根上下文已经建立时，详情的末尾附上界面这一侧缓冲的日志：`ctx.logger.buffer` 里 `warn` 与 `error` 的最近 50 条，每条一行 `<级别> <name>: <msg>`，前面一行 `--- renderer log ---`；握手没有成功时桌面的 `logger` 不会激活，这些记录只有这里看得到。最后一行总是 `Sokami <应用版本>`。
- “重试”：Host 的状态是 `exited` 时先 `await window.sokami.host.restart()`，然后 `window.location.reload()`。页面重新加载之后入口从头再来，Cordis 上下文是新的。
- “后台进程没有响应”一行的“重试”先 `await window.sokami.forceRestartHost()` 再重新加载：Host 在运行却不回应，只重新加载页面等到的还是同一个进程。结束它最长要 10 秒，这期间两个按钮不可用，按钮下方显示“正在重新启动后台进程，最多需要 10 秒…”。判定函数的结果里用 `restartHost` 标出这一行；别的行（包括握手已经完成的“界面没有完成启动”）不结束 Host。
- “打开日志文件夹”：`window.sokami.native.shell.openFolder("logs")`。
- 补丁写错、没有界面可显示这两种情况没有“重试”：补丁在应用启动时只读一次，重试用的还是同一份，结果不会变。用户改好文件后关闭窗口，重新打开应用。
- 按钮的调用被拒绝时，在按钮下方显示一行“操作没有完成。”，视图不变。“复制”失败时也是这一行：入口的根里没有 `Toaster`，所以给 `Details` 传 `onCopyFailed`，不走它默认的 toast。

词典 `src/renderer/strings.ts` 只有 `zh-CN` 一种语言，键与文案初稿：

| 键 | 文案 |
|---|---|
| `boot.name` | Sokami |
| `boot.starting` | 正在启动… |
| `failure.title` | Sokami 无法启动 |
| `failure.profile` | 配置文件 profile.patch.json 有错误。改好之后重新打开 Sokami。 |
| `failure.hostPlugin` | 后台的 {id} 没有启动：{message} |
| `failure.hostWaiting` | 后台有插件缺少它依赖的服务，没有启动。 |
| `failure.hostNotStarted` | 后台进程没有启动。 |
| `failure.versionMismatch` | 界面与后台进程的版本不一致。重新安装 Sokami 可以解决。 |
| `failure.desktopPlugin` | 界面的 {id} 没有启动：{message} |
| `failure.desktopWaiting` | 界面有插件缺少它依赖的服务，没有启动。 |
| `failure.hostNoResponse` | 后台进程没有响应。可以再等一次，或者退出后重新打开 Sokami。 |
| `failure.desktopNoResult` | 界面没有完成启动。可以再试一次。 |
| `failure.entryError` | 界面启动时出错。 |
| `failure.rootEmpty` | 没有可以显示的界面。请检查 profile.patch.json 里停用的插件。 |
| `failure.rootFailed` | 界面出错，无法继续显示。 |
| `failure.code.<code>` | 上面按 `code` 取的四句 |
| `failure.details` | 详情 |
| `failure.copy` | 复制 |
| `failure.copied` | 已复制 |
| `failure.retry` | 重试 |
| `failure.restartingHost` | 正在重新启动后台进程，最多需要 10 秒… |
| `failure.openLogs` | 打开日志文件夹 |
| `failure.actionFailed` | 操作没有完成。 |

判定用哪一行的逻辑是 `src/renderer/startup.ts` 里的一个纯函数：输入是 Host 的状态、入口遇到的补丁错误、装配的结果、`rootStatus`、是否到时，输出是原因的键与参数、详情的文本、按钮的集合、“重试”是否要先强制重新启动 Host。组件只负责显示。

## 主进程的日志

主进程自己写 `<根目录>/logs/main-<日期>.log`，由 `src/main/log.ts` 负责。它不等 Host：Host 起不来时的原因正是记在这里。一个文件一个写入者，Host 的 `logger` 写的是同一个目录里的 `host-<日期>.log`，两者互不读写。

格式与 [Host 的日志](../../plugins/host/logger/README.md#文件)相同：UTF-8 的 JSON Lines，字段 `time`（本机时区的 ISO 8601，带毫秒与时区偏移）、`level`、`src`、`name`、`msg`、`fields`。`src` 固定是 `main`。

```json
{"time":"2026-11-18T14:03:20.412+08:00","level":"info","src":"main","name":"host","msg":"host running","fields":{"pid":18244}}
{"time":"2026-11-18T14:05:02.118+08:00","level":"warn","src":"main","name":"ipc","msg":"ipc rejected","fields":{"channel":"sokami:shell:open-external","reason":"params","issues":[{"path":"0","message":"protocol must be http: or https:"}]}}
```

主进程记的全部记录：

| `name` | 级别 | `msg` | 字段 | 何时 |
|---|---|---|---|---|
| `main` | `info` | `main starting` | `{ appVersion, dataRoot, packaged }` | 日志打开之后 |
| `main` | `error` | `profile patch invalid` | `{ path, message }` | 补丁读不出来或 `parseProfilePatch` 抛错 |
| `main` | `error` | `main uncaught exception` | `{ error }` | 主进程的未捕获异常或未处理的拒绝 |
| `main` | `info` | `main exiting` | 无 | Host 退出之后，应用结束之前 |
| `window` | `warn` | `window state invalid` | `{ issues }` | `window-state.json` 读不懂 |
| `window` | `warn` | `window state write failed` | `{ error }` | 写盘失败 |
| `window` | `error` | `renderer load failed` | `{ reason }` | 页面加载失败或 preload 抛错 |
| `window` | `error` | `renderer process gone` | `{ reason, exitCode }` | 渲染进程崩溃 |
| `window` | `error` | `renderer startup failed` | `{ reason, details }` | 页面经 `reportStartupFailure` 报告它显示了启动失败视图 |
| `host` | `info` | `host starting` | 无 | `fork` 之后 |
| `host` | `error` | `host fork failed` | `{ error }` | `fork` 抛出异常 |
| `host` | `info` | `host running` | `{ pid }` | `spawn` 事件 |
| `host` | `warn` | `host stderr` | `{ text }` | Host 的标准错误每来一块数据 |
| `host` | `error` | `host start failed` | 失败报告 | 收到 `host/startFailed` |
| `host` | `error` | `host start failure report invalid` | `{ issues }` | `host/startFailed` 的载荷通不过校验 |
| `host` | `error` | `host shutdown failed` | `{ error }` | Host 拒绝收尾请求，主进程记录错误并继续退出 |
| `host` | `warn` | `host connection closed before shutdown acknowledgement` | 无 | 收尾完成前连接已断开 |
| `host` | `warn` | `host shutdown timed out` | `{ timeoutMs }` | 等 `host/shutdown` 的回应到时 |
| `host` | `warn` | `host restart forced` | `{ state }` | 启动失败视图要求结束不回应的 Host |
| `host` | `info` 或 `error` | `host exited` | `{ code, expected }` | `exit` 事件；主进程结束它时是 `info`，否则是 `error` |
| `platform` | `warn` | `platform request failed` | `{ method, code }` | 加解密失败 |
| `ipc` | `warn` | `ipc rejected` | `{ channel, reason, issues? }` | preload 接口的调用被拒绝 |

- 写入用同步的追加（`fs.writeSync`），写到哪个文件由写入时的本机日期决定。`msg` 是固定的英文，变化的部分都在 `fields` 里；`fields` 与 `host stderr` 的 `text` 在序列化之前经 [`redact`](../../packages/contracts/README.md#redact)。
- 单个文件的上限是 32 MiB，与 Host 的日志相同：到达后写最后一条 `warn`（`log file size limit reached`），当天其余的记录丢弃。它防的是出错的页面反复触发 `ipc rejected` 把磁盘写满。
- 保留 14 天（常量 `MAIN_LOG_RETENTION_DAYS`）：启动时和换日期时删除更早的文件，只删文件名匹配 `main-YYYY-MM-DD.log` 的。Host 的 `logger` 同样只删自己的文件。
- 日志打开之后写入失败不抛错：丢弃这条记录，下一条到来时再试。启动时打不开日志文件则是启动失败（[启动步骤](#启动步骤)）；当天的文件名被一个文件夹占着也算打不开：Windows 上以追加方式打开文件夹不报错，所以打开之后核对它是普通文件。
- 没有级别的配置，没有 `debug` 记录。主进程不是插件，用户补丁改不到它。
- 未打包运行时，每条记录另以一行可读文本写到标准输出，形式与 Host 入口的[标准输出](../host/README.md#开发时的标准输出)相同，`name` 之前多一个 `main:`。

## 构建与打包

构建用 electron-vite，打包用 electron-builder。配置照工具链探针（`electron` 45.3.2、`electron-vite` 6.0.0、`electron-builder` 26.18.0）里跑通的那一份写，探针的检查结果见本节末尾；命令和环境见[开发流程](../../docs/development.md)。

`electron.vite.config.ts` 有三个构建：

| 构建 | 输入 | 产物 | 说明 |
|---|---|---|---|
| `main` | `index`：`src/main/index.ts`；`host`：`../host/src/main.ts` | `out/main/index.js`、`out/main/host.js`，ES 模块 | Host 的入口是这个构建的第二个输入，所以 `host.js` 与主进程的产物在同一个目录，主进程用 `path.join(import.meta.dirname, "host.js")` 找到它 |
| `preload` | `src/preload/index.ts` | `out/preload/index.cjs`，CommonJS，单个文件 | 沙箱里的 preload 不能是 ES 模块，也不能 `require` 别的文件 |
| `renderer` | `src/renderer/index.html` | `out/renderer/` | 插件 `@vitejs/plugin-react` 与 `@tailwindcss/vite` |

```ts
// 节选：electron.vite.config.ts 的 main 一段
main: {
  build: {
    rollupOptions: {
      input: {
        index: resolve(import.meta.dirname, "src/main/index.ts"),
        host: resolve(import.meta.dirname, "../host/src/main.ts"),
      },
    },
  },
},
```

- 内部包以源码进产物：各包的 `exports` 指向 `./src/*.ts`，不先构建 `dist`。electron-vite 6.0.0 只把 `package.json` 的 `dependencies` 里的包留在产物之外（读它的源码确认），这个包的 `dependencies` 是空的，所以不用写 `externalizeDeps`：`electron` 与 Node 的内置模块之外，内部包和第三方包全部打进产物。构建之后 `out/main` 与 `out/preload` 里的裸导入只有 `electron` 和 Node 的内置模块。
- 主进程与 Host 是两个入口、两个进程。主进程的入口不 import Host 插件，Host 的入口不值导入 `electron`（`main.ts` 只 `import type`，[代码规范](../../docs/conventions.md#typescript)）；两者共用的包（`@sokami/contracts`、`@sokami/rpc`、Zod）由打包器放进共用的文件。
- 打进产物的依赖全部声明在 `devDependencies`，`dependencies` 是空的：electron-builder 会把 `dependencies` 连同它们的 `node_modules` 复制进安装包，而这些代码已经在 `out/` 里了。v0.1 没有原生模块，所以没有需要留在 `dependencies` 里的包。

electron-builder 的配置在 `package.json` 的 `build` 字段：

```json
{
  "build": {
    "appId": "com.mashiro.sokami",
    "productName": "Sokami",
    "directories": { "output": "release" },
    "files": ["out/**"],
    "electronDist": "../../node_modules/electron/dist",
    "afterExtract": "./packaging/after-extract.ts",
    "win": {
      "target": [
        { "target": "nsis", "arch": ["x64"] },
        { "target": "portable", "arch": ["x64"] },
        { "target": "zip", "arch": ["x64"] }
      ]
    },
    "nsis": {
      "artifactName": "${productName}-Setup-${version}.${ext}",
      "oneClick": false,
      "perMachine": false,
      "allowElevation": false,
      "allowToChangeInstallationDirectory": true
    },
    "portable": { "artifactName": "${productName}-${version}-Portable.${ext}" },
    "npmRebuild": false
  }
}
```

- `files` 只有 `out/**`：安装包里是构建产物，没有源码和 `node_modules`。
- `electronDist` 指向已经装好的 Electron，打包时直接复制它，不联网下载（[原因与实测](../../docs/development.md#打包时卡在校验-electron-的压缩包)）。路径相对 `apps/desktop`；打包时的输出里有 `using custom unpacked Electron distribution`，没有下载。
- `afterExtract` 补上 electron-builder 在这种用法下跳过的清理。它自己下载 Electron 时会删掉 `resources\default_app.asar`（Electron 的默认应用：找不到 `app.asar` 时启动的就是它）和 `version` 文件；给了 `electronDist` 就原样保留（读 `app-builder-lib` 的 `ElectronFramework.js`）。钩子在 Electron 复制过来之后、应用文件放进去之前删掉这两个。钩子是 TypeScript 文件，由 Node 直接加载；只处理 Windows 的目录布局，别的平台直接报错。打包后实测（2026-11-24）：`resources\` 里只有 `app.asar` 与 `elevate.exe`；写进 `Sokami.exe` 的 asar 完整性清单从两条（`app.asar`、`default_app.asar`）变成只有 `app.asar` 一条；产物的复制品照常走完下表“打包后的产物走完整流程”那一行。
- 产物在 `apps/desktop/release/`，包含 Windows x64 全套无空格命名产物：NSIS 安装包（按用户安装、可改安装目录，`Sokami-Setup-<版本>.exe`）、单文件便携版（`Sokami-<版本>-Portable.exe`）、绿色压缩包（`Sokami-<版本>-win.zip`）、更新清单 `latest.yml` 与解包目录 `win-unpacked/`。`nsis` 与 `npmRebuild` 两项照探针。
- `appId` 是 `com.mashiro.sokami`，与 Android 的应用 ID 相同：一个产品在各平台用同一个标识，两个平台的标识各在各的命名空间里，不会相撞。它决定安装后的标识（卸载项、开始菜单与任务栏对窗口的归并），首次分发之后不能改；项目所有者在 2026-11-25 确认了这个取值。
- 应用主图标是 `build/icon.ico`（素纸白瓷砖 + 纯黑 `>_<`，零边框零阴影，`16/24/32/48/64/128/256px`）；Windows 系统托盘经 `extraResources` 随包携带无底纯符号 `tray-on-dark.ico` 与 `tray-on-light.ico`（`16/20/24/32/40/48/64px`），启动及收到 `WM_SETTINGCHANGE` / `nativeTheme.on("updated")` 时读取 `SystemUsesLightTheme` 自动切换黑白（兼容“暗任务栏 + 亮应用”混搭）。没有证书时跳过签名。正式代码签名证书见[首次公开分发前](#首次公开分发前)。

哪些在探针里实际运行过，哪些没有：

| 做法 | 来源 |
|---|---|
| `main` 构建带 `index` 与 `host` 两个输入；preload 输出 `index.cjs`；内部包以源码打进产物 | 探针里构建、未打包运行、打包后从 `win-unpacked` 运行都通过 |
| `utilityProcess.fork(path.join(import.meta.dirname, "host.js"))`；`fork` 之后立刻 `postMessage` 交付端口；`sandbox: true`、`contextIsolation: true`、`nodeIntegration: false` 的窗口；端口经 preload 转交；`safeStorage` 的异步加解密；`app.setPath` 改 `userData` 与 `sessionData` | 同上 |
| `electronDist`；NSIS 安装包 | 探针里打出了安装包，没有执行安装器 |
| `utilityProcess` 的 `spawn`、`exit` 事件、`kill()`、`stdio` 的数组形式；从 `sokami://app/` 加载；`additionalArguments`；单实例锁；`webContents.postMessage` 按页面的请求交付端口；preload 接口里除 `dialog.pickFolder`、`theme.onSystemChange`、参数合法的 `shell.openExternal` 与 `shell.showItemInFolder` 之外的每一个（含 `setTitleBarOverlay` 与对一个正常运行的 Host 的 `forceRestartHost`）；`electron-vite dev` 下的热更新；`electronDist` 打包后从仓库之外的目录运行 | 在这个包的构建产物上运行过（W01），经调试协议读页面的状态与主进程的日志确认 |
| 打包后的产物走完整流程：`pnpm package:win` 之后把 `release\win-unpacked` 复制到 F 盘的独立目录，从那里启动（进程的可执行文件是复制出来的 `Sokami.exe`，页面在 `sokami://app/index.html`），添加模型服务与模型、添加项目、在项目里开会话、流式回复与思考内容、`Esc` 停止、失败后重试、写一段草稿并改主题；正常关窗（退出码 0，`data\` 里只剩 `sokami.db`）后重开，会话、三个轮次、草稿、主题、选定的模型与思考强度都在，草稿可以接着发出。标准输出里没有数据目录与日志目录的那两行 | W09，经调试协议；模型服务是本机的替身，不是真实服务。安装包（118 MB）打了出来，没有执行安装器 |
| `utilityProcess` 的 `stderr` 的内容与先后；`safeStorage.isAsyncEncryptionAvailable()` 与 `decryptStringAsync` 返回的 `shouldReEncrypt`；`webContents` 的 `preload-error`、`render-process-gone`；`MessagePortMain` 在 `start()` 之前把消息留在队列里 | 对照 Electron 45.3.2 的类型声明与其中的文档确认接口存在；行为没有运行过 |
| `titleBarOverlay` 的观感与贴靠布局；按 `Alt` 不出现菜单栏；菜单的加速键；深色主题下启动不闪白 | 要人看着窗口确认，没有做 |

## 开发时怎样运行

命令都在仓库根运行，定义和环境见[开发流程](../../docs/development.md)；这里写它们在这个包里做什么。

| 根命令 | 这个包里的脚本 | 做什么 |
|---|---|---|
| `pnpm dev` | `electron-vite dev --watch` | 页面由 Vite 的开发服务器提供，带热更新；主进程、Host、preload 构建到 `out/` |
| `pnpm build` | `electron-vite build` | 构建三个产物到 `out/` |
| `pnpm start` | `electron .` | 运行 `out/` 里上一次构建的产物，页面从 `sokami://app/` 加载 |
| `pnpm package:win` | `node ./packaging/package-win.ts`（`electron-vite build` + `electron-builder --win nsis portable zip --x64 --publish never`） | 构建并同时打出 NSIS 安装包、单文件便携版与绿色压缩包 |

- 数据放在哪由环境变量 `SOKAMI_HOME`（最高优先级）、`bootstrap.json` 或默认 `~/.sokami` 决定。根命令 `pnpm dev` 与 `pnpm start` 都经仓库根的包装脚本 `scripts/run-app.ts` 启动这个包的脚本，它负责设好 `SOKAMI_HOME` 并清掉 `ELECTRON_RUN_AS_NODE`（[开发数据](../../docs/development.md#开发数据)）。这个包的脚本和代码不解析 `--data`。
- 未打包运行（`pnpm dev` 与 `pnpm start`，`app.isPackaged` 为 `false`）与安装版的差别只有这几项：

| 项 | 未打包 | 打包后 |
|---|---|---|
| 启动时向标准输出打印数据根目录与日志目录 | 是 | 否 |
| `start` 消息的 `consoleLog`，以及 Host 的标准输出接到终端 | `true` | `false` |
| 主进程的记录同时写到标准输出 | 是 | 否 |
| 开发者工具、`reload` 等菜单项 | 有 | 没有 |
| 读 `ELECTRON_RENDERER_URL` | 是 | 否 |

- `main` 构建里的任何源码变化（主进程，或 Host 的入口与任何 Host 插件）都让 electron-vite 重新构建并重启整个应用：Host 是这个构建的一个输入，没有只重启 Host 的做法。preload 变化时页面重新加载，页面的源码变化走热更新。其中运行过的是页面的热更新：改一个组件的源码，页面不重新加载就换成新的内容。`main` 构建与 preload 变化后的重启没有专门看过。
- 检查完整的内容安全策略、`sokami://app/` 的加载、启动时有没有闪白，用 `pnpm start`，不用 `pnpm dev`：开发服务器给出的页面与构建产物不同。

## 测试

主进程的逻辑拆成不依赖 Electron 的纯函数，各有针对性测试，归 `tsconfig.host.json`（[测试](../../docs/testing.md)）：

- 数据根目录与迁移：三层优先级（`SOKAMI_HOME` > `bootstrap.json` > `~/.sokami`）、相对路径与损坏引导文件被拒绝、Windows 路径归一化与 `runtimeHash`、候选目标检查、业务目录迁移与校验、`Local State` 一次性交接、直接切换。
- `window-state.json`：合法的文件原样读出；缺字段、多余的键、不是 JSON 时当作没有；保存的位置不在任何显示器上时居中；超过工作区时收小。
- 窗口大小的校正：创建时偏大的窗口校正到要求的大小；已经符合时不调用 `setBounds`；到不了时在四次之后停下。
- preload 接口的每个参数规则各有通过与不通过的样例：`openExternal` 的协议、带用户名密码的地址、超长的地址；`showItemInFolder` 的相对路径与带 NUL 的路径；`setTitleBarOverlay` 的颜色格式与多余的键；`openFolder` 的枚举；`reportStartupFailure` 的两个长度上限与多余的键；多出的参数。
- 页面自己的源：`sokami://app/…` 通过；`sokami://other/…`、`https://…`、别的自定义协议不通过；开发服务器的地址只在给定时通过。
- 协议的处理函数的路径解析：越出产物目录的路径得到 403，不存在的文件得到 404。
- 平台连接：用内存里的一对传输和假的 `safeStorage`，覆盖加解密的往返、两种错误码、参数不合法时的 `-32602`。
- Host 的监管：用假的子进程覆盖 `starting`、`running`、`exited` 的先后；`host/startFailed` 之后带 `failure` 的 `exited`；等回应到时后结束进程；`restart()` 在各状态下的结果。
- 日志：一条记录变成的那一行、换日期、上限、保留。
- `WINDOW_COLORS` 与 `packages/ui-desktop/src/styles/theme.css` 里 `--sidebar`、`--sidebar-foreground` 的两组取值相等。
- 打包钩子 `packaging/after-extract.ts`：删掉默认应用与 `version`、别的文件不动、再运行一次不报错；不是 `win32` 时报错并且什么也不删。测试文件开头设了 `process.noAsar`，原因见[测试](../../docs/testing.md#怎么跑)。

渲染入口的判定函数（`src/renderer/startup.ts`）归 `tsconfig.desktop-test.json`：启动失败视图那张表的每一行各一条样例，以及同时符合几行时的先后。

人工操作确认的（编译通过不算）：

- 安全基线里要运行才知道的几项，结果记在[安全页](../../docs/subsystems/security.md#哪些实际运行过)。
- 深色主题下启动没有闪白；启动视图到工作台之间没有空白的一帧。
- 贴靠布局可用；按 `Alt` 不出现菜单栏；七个编辑键位在文本区里有效。
- 两个不同的根目录可以同时运行；同一个根目录的第二次启动唤起已有的窗口。
- 把 `profile.patch.json` 写错、把数据库换成更新版本的、在启动中结束 Host 进程，各看到对应的启动失败视图；“重试”与“打开日志文件夹”可用。
- 运行中结束 Host 进程：出现提示条，“重新启动”之后会话可以继续使用。
- 关闭窗口后 Host 进程在收尾完成时结束，主进程随后退出；`logs/main-<日期>.log` 里有 `host exited` 与 `main exiting`。

## 限制与后续

- 已支持多窗口共享同一 Host 进程、系统托盘（含后台运行保护与按窗口跟踪隐藏状态）、`electronFuses` 7 项加固、[分发与更新器](../../docs/releases.md)（安装版要求可信清单，支持发布者指纹核对）、自定义 NSIS 安全卸载页（含 DPAPI 保护）与 `zh-CN` / `en-US` 双语界面及主进程对话框。
- Host 退出后不自动重启；重新启动不重新读补丁。补丁写错时要重新打开应用，启动失败视图没有“重试”。
- 结束不回应的 Host 只有启动失败视图的“重试”这一条路；工作台出现之后 Host 不回应时，界面只有等待，要结束它只能退出应用，主进程等 10 秒后结束进程。
- 启动失败视图与 Host 意外退出的提示条都拿不到 Host 标准错误的内容，只有退出码。原文在 `logs/main-<日期>.log` 里。
- 渲染入口显示的每一次启动失败都经 `reportStartupFailure` 写进主进程的日志。装配成功之后界面一侧的记录走桌面的 `logger`，不走这个接口。
- 系统关机或注销时 Windows 不保证等应用收尾，Host 可能在轮次结束之前被结束。没有专门的处理，没有结束的轮次由下次启动的补记处理。

### 首次公开分发前

正式构建的证书配置和干净系统安装、升级、卸载验收见[发布与更新](../../docs/releases.md)。

### Android

Android 应用是独立的纯原生 Kotlin + Compose 工程（`apps/android`），不使用本包与 Node Host 代码，仅在远程操控场景下经加密 JSON-RPC 连接桌面端 Host（[Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md)）。
