# Agent Note: 分发与外部插件

Status: proposed

## 问题

v0.4 是第一个可以交给别人用的版本：要有安装包、更新、签名，升级后数据还在。v0.5 让用户安装第三方插件。需要定下来的事：安装包的形式、更新怎样检查与安装、签名与加固、数据在版本之间怎样保持可用；外部插件的包格式与清单、从哪里装、兼容性检查、安装失败后的状态、停用与卸载与更新；外部插件的界面部分怎样进入沙箱里的渲染进程；对插件作者公开哪些接口、承诺什么；安装时怎样说明信任。还要说清第一方的静态装配以后怎样接上可安装的插件。

旧研究稿（`docs/research/2026-11-initial-research.md` 的“插件的公共结构”“插件更新与应用发布”两章）设计的是一个自有的插件 Host：带契约 ID 与主版本的服务表、清单里声明依赖与贡献、插件按种类分别热切换。本记录逐条重评。每个流程都按用户的经过来写：从哪进、每一步看到什么、等什么、失败后停在哪、怎样回来。

## 提案

四个决定：

1. 应用是一个更新单元：Electron 壳、Host、全部第一方插件一起发布、一个版本号。安装包是按用户安装的 NSIS，更新用 electron-updater 读一个静态的更新源。应用自动检查，下载和安装都等用户点，退出时不顺带安装。
2. 外部插件是一个预先打包好的 npm 格式的包：`package.json` 里有 `sokami` 字段，依赖已经打进产物。安装是下载、校验、解包，不运行包管理器，不运行任何脚本。
3. 外部插件的改动（安装、启停、更新、卸载）都在重启后生效。运行中不加载、不卸载、不替换代码。
4. 外部插件在第一方插件全部装配成功之后单独装配，它的失败不让应用启动失败；任何时候都能在不加载外部插件的情况下进入应用。

### 插件与归属

| 单元 | 版本 | 拥有什么 |
|---|---|---|
| `apps/desktop` 主进程 | v0.4 | 更新的状态与操作（electron-updater）、安装包与 fuses 的配置、托盘；v0.5 起 `sokami://app/plugins/` 的文件路由、“不加载外部插件”的启动开关 |
| 桌面 `native` | v0.4 | `ctx.native.update`：主进程更新状态的镜像与四个操作 |
| 桌面 `updates`（新） | v0.4 | 侧栏底部的更新条、更新对话框、关于页的“更新”一节、更新后的提示 |
| Host `storage` | v0.4 | 应用版本变化时的数据库备份 |
| 桌面 `shell` | v0.4 | 关于页的第三方许可证清单 |
| Host `plugin-manager`（新，`@sokami/host-plugin-manager`） | v0.5 | 目录 `<根目录>/plugins/`、登记文件、检查与安装与卸载、`plugin/*` 方法 |
| `apps/host` 入口 | v0.5 | 读登记文件、`import()` 外部插件的 Host 入口、第二阶段装配 |
| `apps/desktop` 渲染入口 | v0.5 | 共享模块的发布、`import()` 外部插件的界面入口、第二阶段装配 |
| 桌面 `plugin-manager`（新） | v0.5 | 设置页“插件”、安装对话框、插件启动失败的提示 |
| `@sokami/plugin-sdk`（新，发布到 npm） | v0.5 | 给插件作者的类型声明与构建预设，没有运行时代码 |

### 安装包（v0.4）

- 形式沿用 v0.1 已经写下的配置：electron-builder 的 NSIS、x64、按用户安装（不需要管理员权限，更新时没有 UAC 提示）、可以改安装目录、不是一键安装。默认装到 `%LOCALAPPDATA%\Programs\Sokami`。
- 用户的经过：下载 `Sokami-Setup-<版本>.exe`，运行，选目录（可以直接下一步），安装，完成页勾着“运行 Sokami”。开始菜单和桌面各一个快捷方式。第一次打开进入 v0.1 的首次使用流程（没有工程、没有模型时的引导）。
- 不做：一键安装、按机器安装、便携版、MSIX 与应用商店、arm64、随系统启动。
- 安装目录与数据目录分开：程序在安装目录，数据在 `%APPDATA%\Sokami`（[数据根目录](../../../../apps/desktop/README.md#数据根目录)）。覆盖安装、升级、卸载都不动数据目录。

### 更新（v0.4）

更新由主进程拥有（electron-updater 的 `NsisUpdater`），界面经 `ctx.native.update` 读状态、发操作。

```ts
// 示意
type UpdateState =
  | { status: "unsupported"; reason: "unpackaged" }                 // 开发运行、未打包
  | { status: "idle"; checkedAt?: number }
  | { status: "checking"; manual: boolean }
  | { status: "available"; version: string; notesUrl: string; bytes?: number }
  | { status: "downloading"; version: string; percent: number }
  | { status: "ready"; version: string }                            // 已下载并通过校验
  | { status: "error"; stage: "check" | "download" | "verify"; version?: string; message: string };

interface NativeUpdate {
  state: Source<UpdateState>;
  check(): Promise<void>;          // 手动检查；已有检查在进行时复用它
  download(): Promise<void>;       // 只在 available 时有效
  cancelDownload(): Promise<void>;
  install(): Promise<void>;        // 只在 ready 时有效：走退出流程，然后运行安装器并重新打开
}
```

用户的经过：

1. 检查。启动 30 秒后检查一次，之后每 6 小时一次；设置键 `app.update.autoCheck`（默认开）关掉后只剩手动。自动检查不显示任何东西：没有新版本、网络不通，都只记日志。关于页的“检查更新”是手动检查，它总有结果：正在检查、已是最新版本（带当前版本号和检查时间）、失败的原因和“重试”。
2. 有新版本。侧栏底部出现一行“有新版本 0.4.1”，不弹窗、不抢焦点、不自动下载。点它打开更新对话框：版本号、“查看更新内容”（用浏览器打开发布页）、大小，按钮“下载”“稍后”。“稍后”只关对话框，那一行还在。v0.5 起，新版本不满足某些已装插件声明的版本范围时，对话框列出“更新后这些插件会暂停，直到它们发布兼容的版本”。
3. 下载。对话框可以关掉，进度留在侧栏那一行（“正在下载更新 42%”），可以取消。下载期间照常使用。
4. 可以安装。下载完并通过校验后，那一行变成“重启以更新”。点它：有运行中的轮次（v0.3 起加上运行中的终端）时列出它们，按钮“停止并更新”“稍后”；没有时直接开始。
5. 安装。窗口关闭，主进程走完[退出流程](../../../../apps/desktop/README.md#退出)（Host 收尾），安装器静默运行，应用自动重新打开。新版本第一次启动时显示一条提示“已更新到 0.4.1”，带“查看更新内容”。
6. 没点“重启以更新”就退出了：这次退出不安装（`autoInstallOnAppQuit` 关闭，DSH 也是这样）。退出应当立刻结束，用户马上再打开时也不该撞上正在运行的安装器。下次打开后那一行仍是“重启以更新”；已下载的安装包能否直接复用取决于 electron-updater 的缓存，未核对，不能复用时回到“有新版本”。

失败时停在哪：

| 失败 | 用户看到什么 | 应用的状态 |
|---|---|---|
| 自动检查失败 | 什么也不显示 | 不变；下个周期再查 |
| 下载失败或被取消 | 那一行变成“更新下载失败”，点开有原因和“重试” | 不变；已下载的部分由 electron-updater 决定是否复用 |
| 校验失败（摘要不符，或签名的发布者不符） | “更新包没有通过校验，没有安装”，带“打开下载页” | 不变；文件被丢弃 |
| 安装器失败 | 应用没有自动重新打开 | 可能需要手动运行安装包；数据目录不受影响 |
| 新版本启动后数据升级失败 | 启动失败视图，写明是哪个插件的哪一步，以及备份文件的位置 | 见[数据与版本](#数据与版本v04) |

- 更新源是一个静态目录：`latest.yml`、安装包、`.blockmap`（差分下载）。放在哪由发布渠道决定（GitHub Releases 或自己的静态站点），打包时写进应用，运行时不能改。
- 只有一个渠道。预发布版本不进入更新源。
- 这是主进程第一次发网络请求，[安全页](../../../../docs/subsystems/security.md)的“渲染进程和主进程不发网络请求”在 v0.4 改成“主进程只向更新源发请求”。请求不带任何用户数据和安装标识。

### 签名与加固（v0.4）

- 没有签名的安装包能用，但 Windows SmartScreen 会拦一次，用户要点“更多信息”再点“仍要运行”；杀毒软件误报的概率也更高。更新的完整性此时只靠 HTTPS 与 `latest.yml` 里的 SHA-512。
- 有签名时，electron-updater 另外核对更新包签名的发布者与当前应用的是否一致（`publisherName`）。
- 用哪种证书、由谁持有，是项目所有者的决定。打包脚本两种都支持：环境里有签名配置就签，没有就跳过并在产物名里标出 `unsigned`。可选的途径（OV 证书、Azure 的托管签名、面向开源项目的 SignPath Foundation）各自的条件与费用未核对，决定前确认。
- fuses 用 electron-builder 的 `electronFuses`（26.18.0 的类型声明里有这个字段）：关 `runAsNode`、`enableNodeOptionsEnvironmentVariable`、`enableNodeCliInspectArguments`，开 `onlyLoadAppFromAsar`、`enableEmbeddedAsarIntegrityValidation`、`enableCookieEncryption`。Host 是 `utilityProcess`，不依赖 `ELECTRON_RUN_AS_NODE`。外部插件的文件在数据目录里，由 Host 进程和页面的协议处理器读取，不受“只从 asar 加载应用”的限制。每个 fuse 打开后应用是否照常工作没有运行过，v0.4 用打包后的应用逐个确认。

### 数据与版本（v0.4）

- 数据格式的升级已经由[迁移](../../../../docs/subsystems/storage.md#迁移)定义：每个插件在启动时执行缺少的迁移，失败则整批回滚、启动失败；库比代码新时拒绝启动。v0.4 起“首个公开版本起”的两条规则开始生效。
- 新增一条：应用版本变化后的第一次启动，`storage` 在任何迁移之前给数据库做一份备份。`storage` 用自己的一张表记下上次运行的应用版本；与这次的不同（或没有记录）时，用 `VACUUM INTO` 写出 `data/backup/sokami-<上次的版本>-<时间>.db`，成功后才更新记录并继续。保留最近 2 份。备份失败（磁盘空间不足）时启动失败并写明原因，不带着没有备份的库去迁移。
- 迁移失败时用户的经过：启动失败视图显示“数据升级失败”，详情里是插件、迁移版本、错误原文、备份文件的路径；按钮“打开数据文件夹”“复制详情”“下载上一版本”（用浏览器打开发布页）。恢复是手动的：装回上一版本，退出，把备份复制成 `sokami.db`。v0.4 不做一键恢复。
- 装回旧版本而数据已经被新版本升级过：启动失败视图显示“数据由更新版本的 Sokami 创建，当前版本无法读取”，按钮“下载最新版本”。
- 数据根目录的位置不随版本变。换位置只有环境变量 `SOKAMI_DATA_DIR`，v0.4 没有搬迁数据的界面。
- 备份只有数据库。凭据的密文、内容文件、改动记录不在其中：迁移不改它们。

### 卸载（v0.4）

- 从系统的“已安装的应用”或开始菜单卸载：删除程序、快捷方式、更新的下载缓存。数据目录 `%APPDATA%\Sokami` 保留，重新安装后会话、设置、密钥都还在。
- `deleteAppDataOnUninstall` 保持默认的 `false`（它也只对一键安装有效）：它删的 `%APPDATA%\<产品名>` 正是数据根目录。
- 想连数据一起删：关于页有“打开数据文件夹”，退出后删除那个目录。卸载器里加一个“同时删除我的数据”的勾选需要自定义 NSIS 脚本，是否要它见 STATUS 的问题。

### 发布（v0.4）

- 版本号是仓库根 `package.json` 的 `version`，标签 `v<版本>`。一次发布的产物：安装包、`latest.yml`、`.blockmap`、第三方许可证清单。
- 许可证清单在构建时从实际打进产物的模块生成（主进程、Host、渲染三个构建各一份，合并去重），关于页的“第三方许可证”读它；Electron 自带的 `LICENSES.chromium.html` 随安装包分发。生成用哪个工具未核对。
- 发布的步骤写成一份 cookbook：在干净的检出上构建、在一台没装过的 Windows 上安装、从上一版本升级（带着上一版本的数据）、卸载，四项都过了才上传。上传与公开由项目所有者执行。

### 外部插件的包（v0.5）

一个外部插件是一个目录或它的 `.tgz`（`npm pack` 的产物），根上有 `package.json`：

```json
{
  "name": "sokami-plugin-weather",
  "version": "1.2.0",
  "description": "查询天气的工具",
  "engines": { "sokami": ">=0.5.0 <0.6.0" },
  "sokami": {
    "id": "weather",
    "displayName": "天气",
    "host": "./dist/host.js",
    "desktop": { "entry": "./dist/desktop.js", "styles": ["./dist/desktop.css"] }
  }
}
```

| 字段 | 必填 | 规则 |
|---|---|---|
| `name`、`version` | 是 | npm 的规则；`version` 是合法的 semver |
| `engines.sokami` | 是 | semver 范围。当前应用版本不在范围内时不能安装，已安装的不加载 |
| `sokami.id` | 是 | `^[a-z][a-z0-9-]{2,31}$`，在已安装的插件里唯一，不与任何第一方插件的名字相同 |
| `sokami.host` | 两者至少一个 | Host 部分的入口：一个 ES 模块文件，导出与第一方 Host 插件相同的 `name`、`apply`，以及可选的 `inject`、`Config` |
| `sokami.desktop` | 两者至少一个 | 界面部分的入口（同样的导出）与要加载的样式表 |
| `sokami.displayName` | 否 | 给界面；缺省用 `name` |

- 入口文件是已经打包好的：除了 Node 的内置模块（Host 部分）和下面列出的共享模块（界面部分），不能有任何裸的 `import`。应用里没有可供它解析的 `node_modules`。`dependencies` 字段被忽略。
- 能力都从 `ctx` 来：外部插件与第一方插件用同一套扩展点（`ctx.tools.register`、`ctx.sessions.registerContextSource`、`ctx.skills.registerRoot`、`ctx.agents.registerRole`、`ctx.rpc`、`ctx.storage`、`ctx.slots`、`ctx.commands`、`ctx.panel.registerKind` 等）。清单里不声明依赖和贡献：依赖是 `inject`，贡献是代码里的注册。
- 外部插件没有主进程入口。主进程是应用的信任根，不加载数据目录里的代码。需要主进程的新能力时，那是应用自己的改动。
- 不支持带原生模块（`.node`）的插件。
- 名字的约定（同一个进程里无法强制，是约定不是隔离）：表名 `ext_<id，短横线换成下划线>_<对象>`，迁移的所有者键 `ext.<id>`；设置键、命令、自己声明的插槽以 `ext.<id>.` 开头；RPC 方法与通知的域是 `ext/<id 的小驼峰>/`，错误码的域是 `ext.<id 的小驼峰>`；工具名要满足[工具名的规则](2026-11-16-mcp.md#工具)且不与已有的重名。
- 包的上限：压缩包 50 MiB，解包后 250 MiB、5 000 个文件。包里不能有符号链接、硬链接、指向包外的路径。

### 安装（v0.5）

来源三种：

| 来源 | 用户给出什么 | 说明 |
|---|---|---|
| npm | 包名，可带 `@版本` 或 `@标签` | 从配置的源（`registry`，默认 `https://registry.npmjs.org/`）读元数据和压缩包，按元数据里的 `dist.integrity` 校验。源的接口细节未核对，实现前确认 |
| 本地文件 | 一个 `.tgz` 或一个文件夹 | 复制进数据目录。记下内容的 SHA-256 只为显示 |
| 开发链接 | 一个文件夹 | 不复制，直接从那个目录加载，给插件作者用。入口在设置页“插件”的“更多”里 |

不做：Git 地址、在线目录、搜索、评分。模型没有安装插件的工具。

用户的经过（设置 → 插件 → “安装插件”）：

1. 给出来源。对话框里两个页签：“从 npm”（一个输入框）与“从本地”（“选择文件”“选择文件夹”）。
2. 检查（`plugin/inspect`）。只读元数据，不下载包体、不执行任何代码。几秒内有结果；超过 1 秒显示“正在读取”，可以取消。问题在这一步就说清楚，并留在对话框里可以改：找不到这个包、网络不通（“重试”）、不是 Sokami 插件（没有 `sokami` 字段）、要求的 Sokami 版本与当前不符（写出它要求的范围和当前版本）、同一版本已经安装、`id` 与另一个已装插件冲突。
3. 确认。显示名称、版本、说明、作者、来源的完整地址、大小、它包含哪几部分（“后台”“界面”）。下面是固定的一段话：“这个插件的代码会在 Sokami 里运行，权限与 Sokami 本身相同：可以读写你的文件、读取已保存的密钥、访问网络。Sokami 不审核插件。只安装你信任的来源。”按钮“取消”“信任并安装”，默认焦点在“取消”。
4. 安装。下载有进度、可以取消；随后校验、解包、检查清单与入口文件。完成后对话框关闭，列表里多出这一项，状态“重启后生效”；页面顶部一条横幅“1 项改动在重启后生效”，带“立即重启”。有运行中的轮次时，“立即重启”先列出它们并确认。
5. 重启之后。这一项的状态是“运行中”。启动失败时见[失败与恢复](#失败与恢复v05)。

安装在磁盘上的步骤：下载或复制到 `<根目录>/plugins/.staging/<随机名>/`，校验、解包、检查都在那里做；通过后把目录改名为 `<根目录>/plugins/<id>/<版本>/`，最后改写登记文件（写临时文件再改名）。任何一步失败或被取消，删掉暂存目录，登记文件没有动过：不存在装了一半的插件。启动时清掉 `.staging/` 下的残留和登记文件里没有引用的版本目录。

```ts
// 示意：<根目录>/plugins/registry.json，写入者只有 Host 的 plugin-manager
interface PluginRegistry { version: 1; plugins: InstalledPlugin[] }
interface InstalledPlugin {
  id: string; name: string;
  version: string;                       // 下次启动时加载的版本
  previousVersion?: string;              // 更新后留着的上一版本，至多一个
  enabled: boolean;
  removal?: { deleteData: boolean };     // 已请求卸载，下次启动时执行
  source:
    | { kind: "npm"; registry: string; integrity: string }
    | { kind: "file"; sha256: string }
    | { kind: "link"; path: string };
  installedAt: number;
}
```

登记文件是期望的状态；这次启动实际加载了什么在 `plugin-manager` 的内存里。两者不同的项就是“重启后生效”。

### 装配与生效（v0.5）

- Host 一侧：入口先装配第一方清单。成功之后读登记文件，对每个启用、兼容、没有请求卸载的插件 `import()` 它的 Host 入口（文件地址），包成条目（`id` 是 `ext.<id>`）再调用一次 `assemble()`。这第二次的结果不影响握手：失败的条目被卸载，原因记进 `plugin-manager` 的状态和日志。`import()` 抛错、导出不对的，同样记为这个插件启动失败。
- 界面一侧：渲染入口装配完第一方清单、连接就绪之后，调用 `plugin/list` 得到要加载的界面入口，逐个 `import()` 并做第二次装配。一个插件的界面部分失败不影响别的插件和第一方界面。
- 一个插件的 Host 部分启动失败时，它的界面部分不加载。
- 启动不等外部插件：第一方装配成功就可以握手、显示界面；外部插件随后加载。一个 `apply` 一直不结束的外部插件只让它自己停在“正在启动”。
- 第一次给模型发请求时还没加载完的外部工具，这一步没有，下一步才有，由 `tools.declared` 记录（与 [MCP 服务连接中的情况](2026-11-16-mcp.md#连接与进程)相同）。
- 所有改动在重启后生效，重启是整个应用重新启动（`app.relaunch()` 加退出流程）。理由：Node 按地址缓存已加载的模块，替换代码必须换进程；只有一条生效路径，状态最少。

### 界面部分的加载（v0.5）

- 地址。主进程的 `sokami://app/` 处理器增加一条路由：`/plugins/<id>/<版本>/<包内路径>` 对应 `<根目录>/plugins/<id>/<版本>/` 下的文件。只按路径映射，拒绝 `..`、`.staging`、不认识的扩展名（允许 `.js`、`.mjs`、`.css`、`.json`、`.svg`、`.png`、`.jpg`、`.webp`、`.woff2`），响应带 `X-Content-Type-Options: nosniff`。开发链接的插件由 `plugin-manager` 在 `<根目录>/plugins/<id>/dev` 建一个目录联接指向源目录，版本一段固定是 `dev`。
- 与内容安全策略的关系。这些文件与页面同源（`sokami://app`），所以 `script-src 'self'`、`style-src 'self'` 不需要放宽：脚本用 `import()` 加载，样式表用 `<link>`。外部插件不能用内联脚本、`eval`、远程脚本，也不能连接 Host 之外的任何地址；它要联网，放在自己的 Host 部分。
- 共享模块。插件与应用必须用同一份 React（两份 React 之间 hooks 与 context 不通）。共享的模块是 `react`、`react/jsx-runtime`、`react-dom`、`@sokami/ui-desktop`，插件构建时把它们设为 external。页面的 HTML 里有一个 import map，把这四个名字指向 `sokami://app/shared/<名字>.js`；这些文件在应用构建时生成，内容只是把渲染入口放在 `globalThis` 上的那份模块原样转出（导出名在构建时枚举）。这样不依赖打包器保留入口的导出签名。
- import map 是内联脚本，`script-src` 为它加一项构建时算出的 `'sha256-…'`。三件事没有运行过，v0.5 开工前用探针确认：带哈希的内联 import map 在 Electron 45 的沙箱页面里生效；它对从自定义协议 `import()` 进来的模块生效；`/shared/` 的转出文件与应用自己用的是同一个模块实例。不成立时的后备：SDK 的构建预设把这四个名字改写成 `/shared/<名字>.js` 这样的地址，不用 import map。
- 样式。插件自带编译好的 CSS。颜色、间距、圆角用 `@sokami/ui-desktop` 的 CSS 变量（[令牌](../../../../packages/ui-desktop/README.md)），类名用 CSS Modules 或自己的前缀。应用自己的 Tailwind 类只包含应用用到的那些，插件不能假设某个工具类存在。
- 文案。插件经 `ctx.i18n` 注册自己的词典。
- 不支持：Web Worker、WebAssembly、`<iframe>` 里的插件页面。

### 管理：启停、更新、卸载（v0.5）

设置页“插件”：一个列表，每项显示名称、版本、说明、来源、包含的部分、状态，以及一个开关和“更多”菜单。状态取值：运行中、已停用、正在启动、启动失败（可展开看错误）、不兼容（写出它要求的范围）、重启后生效（写出是哪种改动）。

| 操作 | 用户的经过 | 重启前能否反悔 |
|---|---|---|
| 停用、启用 | 拨开关。状态变成“重启后生效”，横幅出现 | 再拨回去 |
| 更新 | “检查更新”只对 npm 来源的插件可用，手动触发，没有后台检查。有新版本时显示版本号与它要求的 Sokami 版本；“更新”再走一遍安装的第 3、4 步（信任提示只在来源变了时重新显示）。新版本装进自己的版本目录，上一版本留着 | “撤销更新”：登记文件改回上一版本 |
| 回到上一版本 | 更新后的版本启动失败或不好用时，“更多”里有“回到 1.1.0”。上一版本遇到已经被新版本升级过的数据时，按存储的规则拒绝启动并显示那句“数据由更新版本创建” | — |
| 卸载 | 确认对话框，带勾选“同时删除这个插件保存的数据”（默认不勾）。状态变成“重启后移除” | “撤销” |

- 卸载在下次启动时执行：删掉它的版本目录和登记项。勾了删除数据时，另外删掉 `ext_<id>_` 开头的表、它的迁移记录、`ext.<id>.` 开头的设置键。它存进 `ctx.credentials` 的凭据删不掉（凭据不记所有者），对话框里写明这一点。
- 没勾删除数据时数据留着，重新安装同一个 `id` 的插件会接着用。
- 应用更新之后不再满足 `engines.sokami` 的插件不加载，状态“不兼容”，不自动更新它。

### 失败与恢复（v0.5）

| 情况 | 用户看到什么 | 怎样回来 |
|---|---|---|
| 一个外部插件启动失败 | 应用照常打开。一条提示“插件“天气”没有启动”，点击进入插件页；那一项展开是错误原文 | “停用”“卸载”“回到上一版本”“复制详情” |
| 外部插件让 Host 进程在启动中退出，或握手超时 | 启动失败视图。已装有外部插件时多一个按钮“不加载插件并重试” | 点它：主进程以“不加载外部插件”重新启动 Host 并重新加载页面 |
| 外部插件的界面代码让页面卡死 | 主进程在窗口 `unresponsive` 时弹出系统对话框“界面没有响应”，按钮“等待”“不加载插件并重新加载” | 同上 |
| 连启动失败视图都出不来 | — | 用命令行参数 `--disable-plugins` 启动 |

“不加载外部插件”的状态下，插件页顶部有横幅“插件已全部暂停”，每一项仍可以停用、卸载、回退；“恢复插件并重启”回到正常。这个状态只持续这一次运行，不写进登记文件：用户不处理就重启，问题会再出现一次，但不会悄悄丢掉他装的插件。

### 对插件作者公开什么（v0.5）

- 公开的接口就是 `@sokami/plugin-sdk` 导出的类型：Host 的 `Context` 与上面列出的各服务、会话事件与协议的类型（来自 `@sokami/contracts`）、界面的 `Context` 与服务、`@sokami/ui-desktop` 的组件与令牌。SDK 的版本号与应用相同。
- SDK 另带一个构建预设（Vite 的配置函数）：Host 入口打成单个 ES 模块，界面入口打成 ES 模块并把共享模块设为 external，打开 CSS Modules。不提供脚手架和发布工具。
- 不公开：别的插件的表（只经服务取数据）、`@sokami/rpc` 与 `@sokami/store` 的内部、主进程、preload 接口。外部插件拿不到这些的运行时引用，除了数据库：它与第一方插件共用一个连接，读别人的表在技术上做得到，但不受任何承诺保护。
- 稳定性：1.0 之前，补丁版本（0.5.x）不改公开接口；次版本（0.5 到 0.6）可以改，改了什么写在发布说明的“插件接口的变化”一节。所以 `engines.sokami` 建议写成一个次版本的范围。数据格式的兼容从 v0.4 起就有（迁移），与插件接口的稳定性是两回事。
- 发布这个包要给它加构建产物和类型声明，是[内部包直接使用源码](../../implemented/process/2026-11-16-source-first-packages.md)已经写下的那一个例外。

### 协议（v0.5）

| 方法 | 参数 | 返回 | `data.code` |
|---|---|---|---|
| `plugin/list` | `{}` | `{ plugins: PluginView[]; safeMode: boolean }` | — |
| `plugin/inspect` | `{ source }` | `{ candidate: PluginCandidate }` | `plugin.not_found`、`plugin.network`、`plugin.not_a_plugin`、`plugin.incompatible`、`plugin.already_installed`、`plugin.id_taken`、`plugin.invalid_manifest` |
| `plugin/install` | `{ source, expect: { name, version } }` | `{ plugin: PluginView }`；进度经通知 | 同上，另有 `plugin.changed_since_inspect`、`plugin.integrity`、`plugin.too_large`、`plugin.unsafe_archive`、`plugin.cancelled` |
| `plugin/cancelInstall` | `{ installId }` | `{}` | `plugin.not_running` |
| `plugin/setEnabled` | `{ id, enabled }` | `{ plugin }` | `plugin.not_found` |
| `plugin/checkUpdate` | `{ id }` | `{ latest?: PluginCandidate }` | `plugin.not_found`、`plugin.network`、`plugin.not_updatable` |
| `plugin/revert` | `{ id }` | `{ plugin }` | `plugin.not_found`、`plugin.no_previous` |
| `plugin/uninstall`、`plugin/cancelUninstall` | `{ id, deleteData }`、`{ id }` | `{ plugin }` | `plugin.not_found` |

- `expect` 让安装的就是用户在确认页看到的那一个：检查与安装之间包换了名字或版本时以 `plugin.changed_since_inspect` 失败，不装，对话框回到检查那一步。
- 通知 `plugin/changed`（`{}`，界面重新 `plugin/list`）与 `plugin/installProgress`（`{ installId, stage: "downloading" | "verifying" | "unpacking", percent? }`）。
- `PluginView` 是登记项加 `running: { version: string; host: PartState; desktop: PartState } | null`、`pending: "activate" | "disable" | "enable" | "update" | "remove" | null`、`compatible: boolean`、`error?`。界面部分的启动结果由渲染入口经 `plugin/reportDesktop`（`{ id, state, error? }`）告诉 Host，这样状态只有一个所有者。
- 重启应用是 `ctx.native` 的操作（主进程的能力），不是 Host 的方法。

### 从静态装配到可安装

第一方插件不变：仍然是 `profiles/` 里的静态清单，随应用一起构建和更新，不能卸载。外部插件不进清单，也不进 `profile.patch.json`：它们的启停在登记文件里，由界面管理。两者相接的地方只有 `assemble()`：它接受的条目本来就不要求来自清单，入口对外部条目再调用一次。不引入 Cordis 的 loader 和 YAML 配置。

以后要把某个第一方插件改成可以单独更新的，是把它从清单里拿出来、作为一个预装的外部插件随安装包带上；这一步现在不做，也没有计划。

### 旧研究稿各条结论的去向

| 旧结论 | 去向 | 理由 |
|---|---|---|
| 自有的轻量 TypeScript 插件 Host，装配层管理清单、依赖、服务、界面贡献 | 推翻 | 底座是 Cordis（[已有的决定](../../implemented/architecture/2026-11-16-cordis-plugin-base.md)） |
| 各进程各自维护注册表，跨进程经公共 RPC | 保留 | Host 插件与桌面插件各自装配 |
| `@sokami/plugin-sdk`、`@sokami/contracts`、`@sokami/ui-sdk` 三个公共包 | 修改 | 一个 `@sokami/plugin-sdk`（类型与构建预设）；界面组件来自共享的 `@sokami/ui-desktop` |
| 入口导出 `activate(context)`；`services.provide/resolve`、`events`、`onDispose` | 推翻 | 与第一方插件相同的 `apply(ctx, config)` 与 `ctx.effect()` |
| 契约用字符串 ID 加主版本（`sokami.session@1`），一个契约多个提供方 | 推翻 | 服务是 `ctx.<key>`，一个键一个实现；版本由 `engines.sokami` 整体表达 |
| 停用时先结束依赖方，按注册逆序释放 | 修改 | 这是 Cordis 卸载时的行为；外部插件不在运行中卸载 |
| 清单 `sokami.plugin.json`：`sdkVersion`、`entries`、`dependencies`、`requires`、`platforms`、`contributes` | 修改 | `package.json` 的 `sokami` 字段，只有 `id`、入口、显示名；依赖是 `inject`，贡献是代码里的注册 |
| 装配层按 profile 把契约解析到提供方，按依赖序激活，缺失或成环时指出插件与契约 | 修改 | `inject` 的等待加 `assemble()` 的结果判定，已在 v0.1 |
| `entries.host`、`main`、`desktop`、`android` 四种入口 | 修改 | 只有 `host` 与 `desktop`；主进程不加载外部代码；Android 见 [Android 提案](../architecture/2026-11-16-android.md) |
| 原生 addon 与工具按平台、架构携带制品 | 推迟 | v0.5 不支持带原生模块的插件 |
| 安装管理展示来源、版本、运行位置、生效方式；“已安装”“活动版本”“等待生效”分别记录 | 保留 | 登记文件是期望状态，运行状态在内存，差别显示为“重启后生效” |
| 内置插件在应用包的 `plugins/<id>/<version>`，外装的在数据目录同名结构 | 修改 | 内置的静态打进应用；外装的在 `<根目录>/plugins/<id>/<版本>` |
| SDK 只作为类型引用，能力由 Context 注入；JavaScript 依赖随插件构建 | 保留 | — |
| 更新使用独立的版本目录；Host 重启回收已加载的代码 | 保留 | 重启的是整个应用 |
| 共享的 React 等入口与主应用同一次构建，靠 `emitFile` 与 `preserveEntrySignature` 保留导出 | 修改 | 共享模块是生成的转出文件，不依赖打包器的这项行为 |
| 外装的 React 插件把共享模块设为 external，import map 指向 `sokami://app/runtime/` | 保留 | 路径是 `/shared/`；需要 CSP 哈希；没有运行过 |
| GUI 宿主持有 QueryClient、路由、本地化、共享视图状态，由 `ui-sdk` 的 hooks 访问 | 修改 | 界面栈没有 QueryClient 与路由；插件经 `ctx` 取服务 |
| 页面插件入口 `sokami://app/plugins/<id>/<version>/desktop/index.mjs`，资源用相对路径 | 保留 | — |
| 插件自带的 worker 单独构建 | 推迟 | 不支持 Worker |
| 业务数据独立于 GUI 与插件代码的版本；卸载默认只移除代码，删除数据是单独的操作 | 保留 | 卸载对话框里的勾选 |
| 每个插件一个活动版本；新版先准备，当前工作完成后停旧启新 | 修改 | 先准备、重启时切换 |
| 按更新内容的种类分别安排生效（主题直接替换、工具等任务结束、Host 重启） | 推翻 | 一律重启后生效 |
| 等待更新时任务树继续完成，新的根任务排队 | 推翻 | 重启之前确认，用户选择停止或稍后 |
| 更新操作持久记录目标版本、数据版本、阶段和结果 | 修改 | 登记文件加每次启动的结果；没有多阶段的状态 |
| 插件声明可读写的数据格式范围；新版启动失败时只在旧代码支持当前数据时恢复旧代码 | 修改 | 回退由用户发起；旧代码遇到更高的迁移版本时按存储的规则拒绝启动 |
| 安装包与 APK 各自发布；发行清单锁定引擎、基础插件和平台依赖，外装插件按兼容范围独立更新 | 保留 | 应用是一个更新单元 |
| 第三方升级作为明确的依赖更新，随制品保留许可证与声明 | 保留 | 许可证清单在构建时生成 |

## 参考实现

路径相对 `.references/`。只列实际打开核对过的文件。

### DSH

- `dsh/packages/boot/plugin-manager/README.zh.md`（全文）：插件是 npm 包，由随应用带的 pnpm 装进 profile 目录；来源有注册表、Git、本地路径、压缩包。安装前的 `inspect` 只读元数据；`engines.dsh` 不满足时在 pnpm 运行之前失败，可以按“包版本加运行时版本”逐个豁免。安装失败恢复 `package.json` 与锁文件，已下载的文件可能留下；安装成功后的激活失败不撤销安装。没有 HMR 时改动返回 `restart-required`。更新是先移除再安装，失败时重装原版本。依赖的构建脚本要单独批准。已知限制有十余条，多数来自包管理器（锁文件校验、注册表回退、Git 传输探测、两次操作之间的并发）。
- `dsh/packages/boot/plugin-market/README.zh.md`（全文）：可选的插件索引，默认不配置任何源；索引没有签名，实际装什么以已安装的清单为准。
- `dsh/packages/boot/app-boot/README.zh.md`（检索到的一段）：导入插件前比较它声明的版本要求与运行时版本；声明了 `engines.dsh` 时只由它决定。
- `dsh/docs/subsystems/client-modules.zh.md`（全文）、`dsh/packages/client/modules/README.zh.md`（第 10–129 行）、`dsh/packages/client/AGENTS.md`（“Shared modules and the module graph”）：界面插件在 `package.json` 里声明 `dsh.client` 并导出构建好的 `./client`；宿主扫描已启用的条目，在 `/plugins` 下提供带版本的脚本；浏览器一侧是惰性的 CJS 工厂加一张冻结的共享模块表（React、Cordis、若干库），每个动态包按这张表解析它的 external，不在表里的第三方库各自带一份。
- `dsh/apps/desktop/README.zh.md`（第 90–190、236–375 行）、`dsh/apps/desktop/scripts/electron-builder-config.mjs`（检索到的行）、`dsh/apps/desktop/package.json`：`electron-updater` 6.8.9 的 `NsisUpdater`、`generic` 更新源、差分包；NSIS 按用户安装、不是一键安装；壳与运行时是一个已签名的更新单元，版本始终相同；自动检查从不弹窗或下载，选择可用版本才开始下载，就绪后确认重启，运行中的 Agent 与后台任务在确认里给出警告；卸载保留 Harness 主目录；致命故障的原生恢复对话框可以“禁用第三方插件后重启”；`electronFuses: { runAsNode: true }`（它用 Electron 以 Node 模式运行 Host，Sokami 不需要）；有签名时配置 `publisherName`。

### Codex

- `codex/codex-rs/core-plugins/src/manifest.rs`（前 140 行）：Codex 的插件不带进程内的代码，清单声明的是 Skills、MCP 服务、应用、钩子和界面信息（显示名、说明、图标、截图）。
- `codex/codex-rs/core-plugins/src/marketplace.rs`（第 117–185 行）：来源是本地路径、Git（地址、路径、引用、提交）、npm（包名、版本、源）。
- `codex/codex-rs/core-plugins/src/npm_source.rs`（前 60 行与检索到的行）：npm 来源用 `npm pack --ignore-scripts` 取压缩包，在暂存目录里解包；压缩包上限 50 MiB，解包后 250 MiB。
- `codex/codex-rs/core-plugins/src/store.rs`（前 80 行与检索到的行）、`core-plugin-common/src/installed.rs`（常量）：安装到 `plugins/cache/<…>/<版本>`，先写暂存目录再改名替换，替换失败时用备份改回。

### Pi

- `pi/packages/coding-agent/docs/packages.md`（前 110 行）：包是普通的 npm 包或目录，`package.json` 的 `pi` 字段或约定目录声明扩展、Skills、提示词模板、主题；来源是 npm、Git、本地路径（本地路径不复制）；启动时装不上的包被跳过并警告，应用继续运行；文档直接写明包能执行代码，安装前要审查来源；运行时由宿主提供的几个包不打进插件。

### PI-Desktop

- `pi-desktop/docs/spec/07-plugins/06-plugin-packaging.md`（全文）、`01-plugin-system.md`（前 70 行）、`pi-desktop/docs/plugin-development.md`（第 900–935 行）：分发格式是不压缩的 ZIP，运行时依赖要打进包，`node_modules` 不进包，安装器不替普通的包装依赖、不运行安装脚本；至多 2 000 个文件、50 MiB，拒绝路径穿越与符号链接；先在暂存目录里校验再写入安装目录；签名是计划而未实施；启用后加载失败的插件被自动停用；界面扩展有两种，隔离的面板（iframe）与在应用自己的窗口里求值的渲染模块（入口导出 `onLoad(pi)`）。

## 对当前版本的要求

1. [`docs/subsystems/plugins.md` 的“外部插件与信任”](../../../../docs/subsystems/plugins.md#外部插件与信任) → 第三条“插件依赖里的构建脚本单独确认”改成“外部插件是预先打包好的，安装时不装依赖、不运行脚本”，并补一句“外部插件启动失败不让应用启动失败”。为什么现在：那一节写着信任模型“现在就定下来”，而构建脚本的确认只在用包管理器安装时才存在。
2. [`profiles/README.md` 的“v0.5 起”](../../../../profiles/README.md#v05-起) → “届时评估改用 Cordis 的 loader”改成本提案的结论：外部插件不进清单和补丁，入口对它们再调用一次 `assemble()`。并在“接口”里写明 `assemble()` 只判定它自己挂载的条目，可以对同一个上下文调用多次。为什么现在：`assemble()` 在 v0.1 实现，“看整个上下文里有没有进行中的 fiber”与“只看自己挂载的”在 v0.1 结果相同，到 v0.5 才分出对错。

其余核对过、不需要改的：

- 页面从 `sokami://app/` 加载、`script-src 'self'`：外部插件的界面文件走同一个源，策略不用放宽。v0.1 的协议处理器不要把 `/plugins/` 与 `/shared/` 用作别的用途。
- 数据根目录固定为 `%APPDATA%\Sokami`、不取产品名，安装目录与它分开：升级和卸载不动数据，这在 v0.1 已经成立。
- `appId` 首次分发之后不能改，已经是 STATUS 里等项目所有者确认的一项。
- Host 的启动消息带 `appVersion`，兼容性检查用得上；`paths` 增加 `plugins`、消息增加“不加载外部插件”的开关，都是 v0.5 的新增字段。
- 打进产物的依赖都在 `devDependencies`：electron-updater 能否像别的依赖一样打进主进程的产物没有运行过，v0.4 确认；不能时它进 `dependencies`，由 electron-builder 复制。

## 曾考虑的替代方案

- 用包管理器安装外部插件（DSH 随应用带 pnpm，Pi 用系统的 npm）：插件可以有普通的依赖，作者不用打包。代价是随应用带一个包管理器或者要求用户装 Node，以及一整类失败：注册表、锁文件、构建脚本、代理与认证；DSH 的已知限制多数出在这里。预先打包把这些问题留在作者的机器上，安装变成“下载、校验、解包”，失败时没有残留状态。
- 运行中加载与卸载外部插件（DSH 的 HMR）：不用重启。Cordis 能卸载一个插件，但替换已经加载的模块需要自己的模块系统（DSH 为此在界面一侧实现了一个），Host 一侧要处理正在运行的轮次引用着旧代码的情况。v0.5 先只有一条生效路径。
- 外部插件的界面放进 `<iframe>` 或单独的 `WebContentsView`（PI-Desktop 的面板）：有隔离，插件崩溃不影响应用。但它不能往应用自己的插槽里放组件，只能是一块独立的页面；“万物皆插件”要的是与第一方相同的扩展点。Host 部分反正没有隔离，只隔离界面部分给不出完整的安全保证。
- 给外部插件做权限声明与运行时沙箱（PI-Desktop 的许可矩阵）：能回答“这个插件能做什么”。同一个进程里的代码无法被可靠地限制，声明只是作者的自述；做成单独的进程要把全部服务跨进程化。信任模型已经定为“安装即完全信任”，界面如实说明。
- 插件各自带一份 React：不需要共享模块。两份 React 之间 hooks 与 context 不通，插件的组件放进应用的插槽里会出错。
- 共享模块用 DSH 的方式（惰性 CJS 工厂加模块表）：不依赖 import map，也能做热替换。它需要专用的构建格式和一个模块加载器；import map 是浏览器自带的，插件产物是标准的 ES 模块，而且映射由宿主持有，宿主可以换共享文件的地址而不用插件重新构建。
- 用自定义的包格式（PI-Desktop 的 `.piplug`）：可以带签名和确定性的摘要。npm 的 `.tgz` 现成有打包工具、注册表和完整性摘要，作者不用学新工具。
- 支持从 Git 地址安装：作者不用发布到 npm。Git 仓库里通常是源码，要构建才能用，那就回到了在用户机器上运行构建脚本。
- 在线的插件目录（DSH 的 plugin-market）：便于发现。产品定义里写了不做市场；有了目录就要回答谁审核、谁下架。
- 自动更新外部插件：省事。它等于让第三方在用户不知情时换掉以完全权限运行的代码；v0.5 的更新都由用户点。
- 一键安装与静默更新应用（electron-builder 的默认）：最少的点击。静默更新会打断正在运行的轮次；用户应当能决定什么时候重启。
- 更新失败后自动回滚应用：NSIS 安装器是覆盖安装，没有保留上一版本的程序文件；数据的回滚靠备份和手动步骤。
- 把更新的状态放进 Host：界面只对一个后端。更新要在 Host 起不来的时候也能用（启动失败视图里），而且安装要退出 Host，所以归主进程。

## 验收标准

v0.4：

- 在一台没装过的 Windows 上运行安装包，不需要管理员权限；装完能从开始菜单启动。
- 装上一版本、建几个会话、存一个密钥，再让它发现一个更高的版本：侧栏出现“有新版本”，没有任何弹窗；点“下载”后可以继续对话；下载完变成“重启以更新”；有轮次在运行时点它会先确认；安装后应用自动打开，会话与密钥都在，出现“已更新到”的提示，`data/backup/` 里有一份上一版本的数据库。
- 断网时启动：没有任何关于更新的错误提示；关于页的“检查更新”显示失败的原因和“重试”。
- 把更新源里的安装包换成内容不同的文件：下载后显示“没有通过校验”，应用仍是旧版本。
- 关掉 `app.update.autoCheck` 后，抓包看不到主进程的任何请求。
- 让一条迁移故意失败：启动失败视图显示“数据升级失败”、插件名与备份路径；装回上一版本并换回备份后能正常打开。
- 用旧版本打开新版本的数据：显示“数据由更新版本的 Sokami 创建”和“下载最新版本”。
- 卸载后 `%APPDATA%\Sokami` 还在；重新安装后数据还在。
- 打包后的应用里 `ELECTRON_RUN_AS_NODE=1` 不起作用；改动 `app.asar` 的一个字节后应用拒绝启动。
- 关于页的第三方许可证清单包含 React、Electron、Cordis、pi-ai。

v0.5：

- 从本地的 `.tgz` 安装一个只有 Host 部分、注册一个工具的插件：确认页有那段信任说明；装完显示“重启后生效”；重启后状态是“运行中”，新会话的 `tools.declared` 里有它的工具。
- 安装一个带界面部分的插件（往设置页加一页）：重启后那一页出现，它用的按钮与应用自己的是同一个组件，控制台没有内容安全策略的违规。
- 安装过程中断网、取消、给一个摘要不符的包：三种情况下登记文件都没变，`plugins/` 下没有新的版本目录，`.staging/` 在下次启动后为空。
- `engines.sokami` 不含当前版本的包：检查这一步就报不兼容并写出两个版本，没有下载包体。
- 一个 `apply` 抛错的插件：应用照常打开，出现“没有启动”的提示，插件页能看到错误，别的插件与全部第一方功能正常。
- 一个在模块顶层让进程退出的插件：出现启动失败视图和“不加载插件并重试”；点它之后进入应用，插件页显示“插件已全部暂停”，可以卸载那个插件。
- 用 `--disable-plugins` 启动：没有任何外部插件的代码被 `import()`。
- 停用、更新、卸载都在重启之前可以撤销；重启之后分别是：不加载、加载新版本、目录与登记项消失。勾选删除数据的卸载之后，库里没有 `ext_<id>_` 开头的表。
- 更新一个插件后“回到上一版本”：重启后运行的是旧版本。
- 把应用升级到一个不满足某插件范围的版本：更新对话框事先列出了它；升级后它的状态是“不兼容”，没有被加载。

## 风险

- 外部插件有应用的全部权限。那段信任说明是唯一的防线，而用户通常不读；没有审核、签名、权限提示，也没有事后的检测。
- 没有签名的安装包会被 SmartScreen 拦下，这是多数用户对应用的第一印象；是否签名取决于项目所有者能否取得证书。
- 更新链路没有在真实的更新源上运行过：electron-updater 与 Electron 45、与打进产物的方式、差分下载、退出时安装，都要在 v0.4 用上一版本的真实安装来验证。更新坏了的版本无法靠更新修复，所以 v0.4.0 发布前更新必须验证过一次完整的升级。
- 界面部分的加载依赖三件没有运行过的事（见“界面部分的加载”），还依赖 v0.1 里同样没有运行过的“页面从 `sokami://app/` 加载”。
- 共享模块是公开接口的一部分：`@sokami/ui-desktop` 的任何组件改名或改 props 都会让外部插件的界面出错，而这类错误在安装时检查不出来，只有运行时才暴露。
- 名字的约定不能强制：一个插件可以注册不带前缀的方法、读写别人的表。卸载时“删除数据”只能删掉守约定的那部分。
- 外部插件存的凭据在卸载时删不掉。要解决它，凭据需要记下所有者。
- 改动都要重启才生效，装一个插件就要中断手头的任务；这是有意的取舍，体验上的代价是真实的。
- 数据库备份用 `VACUUM INTO`，库很大时第一次启动会明显变慢，也要求有与库同样大的空余空间；没有度量。
- 启动消息、`ctx.platform.paths()`、协议处理器、内容安全策略在 v0.5 各有一处新增，涉及主进程、Host 入口、渲染入口三处；任何一处漏改，外部插件就是部分可用。
- 有意放弃：运行中加载与热替换、权限声明与沙箱、带原生模块的插件、主进程扩展、Git 来源、在线目录、插件的自动更新、插件签名、模型安装插件的工具、应用的多渠道与自动回滚、便携版与商店分发、搬迁数据目录的界面。
