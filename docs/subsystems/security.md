# 安全

Sokami 在用户的设备上保存 API Key 和对话，并把模型输出的内容显示在窗口里。本页是安全基线：各部分信任谁，渲染进程、preload、主进程、Host 各自必须满足的硬性规则，凭据的明文怎样流动，依赖怎样引入，应用会发出哪些网络请求。这些规则不做成配置项；改动其中任何一条，在同一次改动里改本页。

当前版本包含编程 Agent 工具、Windows 路径守卫、5 档权限与 Guardian 审查。工具与命令在当前用户权限下执行，无操作系统级沙箱；核心不变量是项目目录内任何内容都不能放宽权限，也不会在未经策略放行或用户确认时执行高风险写入与命令。

## 信任边界

| 对象 | 信任程度 | 对应的做法 |
|---|---|---|
| 主进程、Host、随应用发布的插件 | 完全信任 | 应用自己的代码，随同一个安装包构建。主进程和 Host 都有完整的 Node 能力 |
| 渲染进程里的界面代码 | 受限 | 它是应用自己的代码，但负责显示不可信的内容，所以没有 Node 和系统能力：能做的事只有 [preload 接口](#preload-接口)和 GUI 连接上的方法 |
| 模型的输出 | 不信任 | 可能被提示词注入操纵。只当数据显示：不执行其中的 HTML 和脚本，不自动加载其中的地址，链接要用户点击才打开 |
| 模型服务 | 用户自己选择的 | 对话内容和 API Key 会发给它。它返回的正文和错误文本同样只当数据显示 |
| GUI 发给 Host 的参数 | 在入口校验 | 每个方法按 schema 校验一次；路径、接口地址这类值由拥有它的 Host 插件再做业务校验 |
| 用户补丁 `profile.patch.json` | 在加载时校验 | 用户自己写的配置，只由主进程读取。写错时应用启动失败并指出文件和字段，不跳过（[组合](plugins.md#组合)） |
| 同一系统用户下的其他程序 | 不在防护范围内 | 它们能读应用数据根目录，也能请系统解密凭据（见[凭据](#凭据)）。防护的对象是其他系统用户和被拷走的数据目录 |

由此得到三条贯穿全页的规则：模型输出和模型服务返回的内容只当数据；渲染进程拿不到 preload 接口和 RPC 方法之外的能力；密钥的明文只在 Host 发请求的那一刻存在。

## 渲染进程基线

渲染进程显示模型输出的 Markdown 和代码，是最容易被注入的地方。主进程创建的每个窗口都满足本节的全部规则；它们写在 [`apps/desktop`](../../apps/desktop/README.md) 建窗口的同一处代码里，所有窗口共用。

### 窗口选项

`webPreferences` 的取值如下。标“默认”的是 Electron 45 的默认值，仍然显式写出：升级 Electron 或有人改动时看得见。

| 选项 | 取值 | 作用 |
|---|---|---|
| `sandbox` | `true`（默认） | 渲染进程运行在 Chromium 的系统级沙箱里，没有 Node |
| `contextIsolation` | `true`（默认） | preload 与页面在不同的 JavaScript 上下文里，页面改不了 preload 和 Electron 的接口 |
| `nodeIntegration`、`nodeIntegrationInWorker`、`nodeIntegrationInSubFrames` | `false`（默认） | 页面、Worker、子框架里都没有 Node |
| `webSecurity` | `true`（默认） | 保留同源策略 |
| `allowRunningInsecureContent` | `false`（默认） | 不加载混合内容 |
| `experimentalFeatures` | `false`（默认） | 不开启 Chromium 的实验特性；也不设置 `enableBlinkFeatures` |
| `webviewTag` | `false`（默认） | 没有 `<webview>` |
| `navigateOnDragDrop` | `false`（默认） | 把文件或链接拖进窗口不会让页面跳走 |
| `spellcheck` | `false` | 不让 Chromium 为拼写检查下载词典（见[网络](#网络)） |
| `devTools` | `!app.isPackaged` | 打包后的应用打不开开发者工具；开发模式和直接运行构建产物时可以 |
| `preload` | 应用自带的一个脚本 | 见 [preload 接口](#preload-接口) |

### 页面来源

窗口只加载随应用打包的渲染入口，不加载任何远程页面。

- 打包后的应用从自定义协议 `sokami://app/` 加载渲染入口，不用 `file://`。主进程在 `app` 就绪之前用 `protocol.registerSchemesAsPrivileged` 把 `sokami` 登记为 `standard`、`secure` 的协议，就绪后用 `protocol.handle` 提供文件。
- 协议的处理函数只接受 `GET` 和 `HEAD`，只提供渲染产物目录里的文件，以及只读映射外部插件产物 `sokami://app/plugins/<id>/rev-<N>/<file>`（位于 `<根目录>/plugins/.compiled/<id>/rev-<N>/`）和静态资源 `sokami://app/plugins/<id>/assets/<path>`（由 `.compiled/routes.json` 登记根目录，禁止 JS/HTML）；严格校验 `<id>`、`rev-<N>` 与扩展名白名单，`realpathSync.native` 校验防符号链接与路径穿越（开发模式仅对 Vite 开发源放行 `/plugins/...` CORS）。请求的路径解码并解析成绝对路径后必须仍在对应根目录之内，否则返回 403；文件不存在返回 404。
- 开发模式从 electron-vite 的开发服务器（`http://localhost:<端口>`）加载，以便热更新。
- 下文的“页面自己的源”指：打包后是 `sokami://app`，开发时是开发服务器的地址。
- 主进程判断一个地址是不是页面自己的源时，用 `URL` 解析后比较 `protocol` 和 `host` 两个字段，不比较 `origin`：Node 的 `URL` 对 `sokami:` 这样的自定义协议给出的 `origin` 是字符串 `"null"`，拿它比较会把所有自定义协议的地址当成同一个源。

不用 `file://` 的理由：`file://` 页面的“同源”范围是整个本机文件系统，注入的内容可以引用磁盘上任意文件；自定义协议让页面的源是确定的一个，CSP 的 `'self'` 和 IPC 的来源检查都以它为准。

### 内容安全策略

渲染入口的 `index.html` 用 `<meta http-equiv="Content-Security-Policy">` 带上下面的策略，它排在 `<head>` 里所有脚本和样式之前。

```text
default-src 'self';
script-src 'self';
style-src 'self' 'unsafe-inline';
img-src 'self' data:;
font-src 'self';
object-src 'none';
frame-src 'self' sokami-artifact:;
base-uri 'none';
form-action 'none'
```

| 指令 | 结果 |
|---|---|
| `default-src 'self'` | 没有单独列出的资源类型（连接、媒体、Worker）只能来自页面自己的源。渲染进程因此发不出任何到外部地址的 `fetch`、`XMLHttpRequest` 和 WebSocket 请求 |
| `script-src 'self'` | 只运行随应用打包的脚本：没有内联脚本，没有 `eval`，没有远程脚本。不需要 `'wasm-unsafe-eval'`：代码高亮用 Shiki 的 JavaScript 正则引擎，不用 WebAssembly |
| `style-src 'self' 'unsafe-inline'` | 样式表来自应用自己。允许内联样式，因为 Sonner、KaTeX 与组件库在运行时写入 `style` 属性或内联样式 |
| `img-src 'self' data:` | 图片只能是打包的资源或 `data:` 地址。不放开 `http:` 和 `https:`：模型输出里的远程图片即使绕过了界面的规则也不会被加载 |
| `font-src 'self'` | 字体仅允许随包分发的离线字体（Geist / KaTeX 字体等），不访问远程 CDN |
| `object-src 'none'` | 禁止插件内容 |
| `frame-src 'self' sokami-artifact:` | 仅允许同源及主进程托管的隔离 Artifact 协议 `sokami-artifact://sandbox/`（绝不放行 `allow-same-origin` 或任意外站 iframe） |
| `base-uri 'none'`、`form-action 'none'` | 被注入的 `<base>` 和表单提交不起作用 |

开发模式为热更新放宽一项：`script-src` 加 `'unsafe-inline'`，因为 `@vitejs/plugin-react` 往页面里插一段内联脚本。热更新的 WebSocket 连的是开发服务器自己，`'self'` 已经允许。放宽的版本只出现在开发服务器给出的页面里，由构建配置改写，不进入打包产物。

### 模型输出的显示

这些是界面一侧的规则，细节在 [conversation](../../plugins/desktop/conversation/README.md#助手消息)。

- 不执行原始 HTML。Markdown 渲染器关掉原始 HTML 的解析，模型输出里的标签按文字显示。
- 模型输出、模型服务的错误文本、用户输入都不直接交给未净化的 `innerHTML` 或 `eval`。
- 只有 `http:` 和 `https:` 的链接可以点开，其他协议的链接显示成普通文字。悬停或聚焦时显示完整的真实地址。点击后经 `ctx.native` 交给系统浏览器，页面本身不跳转。
- 远程图片不自动加载，显示成链接“图片：{alt}”；仅本地暂存/随包资源与受控 `data:` 图片可预览，避免向任意服务器发起隐式请求。
- 离线 **KaTeX** 数学公式与 **Mermaid** 图表在客户端渲染：Mermaid 启用严格模式并在 `secure` 中锁定 `themeCSS` 与 `fontFamily`，生成的 SVG 经 `SVG_NAMESPACE` + 元素/属性/URL 引用白名单严格净化，剥离 `<style>` 危险属性与外链 `<a>`（`href`/`target`/`download`/`ping`）。
- HTML / SVG 交互式 **Artifact** 预览通过主进程托管的内存 LRU 自定义协议 `sokami-artifact://sandbox/<32hex>.html` 承载，并附带独立 HTTP `Content-Security-Policy` 响应头（统一禁止 `worker-src 'none'; child-src 'none'` 并强制 `sandbox` / HTML 模式 `sandbox allow-scripts`，绝不开启 `allow-same-origin`）；默认离线（`connect-src 'none'`），仅在用户显式放行外链时放宽至 `https:` 并受 `defaultSession.webRequest` 守卫（见下节）。

CSP、导航限制和主进程对链接的校验是第二道防线：界面的规则被绕过时，脚本仍然不能执行，页面仍然不能跳走，远程图片仍然不能加载。

### 导航与新窗口

主进程在 `app` 的 `web-contents-created` 事件里给每个 `webContents` 装上这些处理，不只是主窗口。

| 事件或接口 | 处理 |
|---|---|
| `will-navigate` | 目标地址不是页面自己的源（判断方法见[页面来源](#页面来源)）就 `preventDefault()` |
| `setWindowOpenHandler` | 一律返回 `{ action: "deny" }`。`window.open` 和 `target="_blank"` 的链接都开不出新窗口 |
| `will-attach-webview` | 一律 `preventDefault()` |

被拦下的地址不会被转交给系统浏览器。打开外部链接只有一条路：界面调用 `ctx.native` 的打开链接接口，主进程校验后交给系统浏览器。这样不存在绕过界面“先显示真实地址、再由用户点击”的第二条路。

### 权限请求

- 主进程在 `session.defaultSession` 上同时设置 `setPermissionRequestHandler` 和 `setPermissionCheckHandler`，默认全部拒绝：摄像头、麦克风、定位、通知、屏幕捕获、读剪贴板、USB、HID、串口、`openExternal` 等；同时显式拦截并结算 `select-hid-device`、`select-usb-device`、`select-serial-port`、`select-client-certificate` 与 `select-bluetooth-device` 回调，防止选择器悬挂。
- 主进程在 `session.defaultSession.webRequest` 上对全部源自渲染进程（`webContentsId !== undefined`）的外联请求执行 fail-closed 拦截：仅允许 `https:`，拒绝 `localhost`/私网/链路本地/云元数据 IP 与直连异步 DNS 解析命中的受限地址，并剥离 `Cookie` / `Set-Cookie`。
- 唯一放行的权限是 `clipboard-sanitized-write`，并且只给页面自己的源的主框架：“复制”按钮用 `navigator.clipboard.writeText` 写剪贴板。
- 读剪贴板（`clipboard-read`）不放行。粘贴走系统的粘贴操作，不需要这个权限。
- 这两个处理函数是必需的：不设置时 Electron 批准所有权限请求。

### 内置隔离浏览器（`WebContentsView`）

- 内置浏览器不使用 `<webview>`，而是由主进程 `browser-manager.ts` 在独立 Electron 会话分区（临时槽位或持久分区，均无 `window.sokami` preload 桥接）中创建 `WebContentsView`。
- `onBeforeRequest` 执行协议与 SSRF/元数据地址检查（含带 TTL 的异步 DNS 缓存、超时与在途去重，并向 `resolveProxy` 传入真实目标 URL），同时放行 `chrome-error://`、`devtools://` 与 `chrome-devtools://` 内部视图；同样结算登录、客户端证书、HID/USB/串口与蓝牙选择器回调。
- `browser_eval` 通过主进程 CDP `Runtime.evaluate` 执行并在 Node 侧格式化返回值（免疫页面原型链篡改），超时后调用 `Runtime.terminateExecution` 终止卡死脚本（必要时 `forcefullyCrashRenderer`）；`browser_act` 在串行队列 `runTabSerial` 内复核 `expectedOrigin` 与 `approvedPersistent`，未知标签页 fail-closed 要求确认。
- Windows 非 NSIS 安装态（解包目录或便携目录）若缺少 AppContainer 沙箱账号 `S-1-15-2-2` 的只读执行（RX）ACL，Chromium 渲染器可能以 `-2147483645` 崩溃；主进程在启动时异步检测并记录告警，在崩溃提示中给出 ACL 修复指引。

## preload 接口

preload 是渲染进程通向主进程的唯一通道。接口的清单和每个接口的参数规则在 [`apps/desktop`](../../apps/desktop/README.md)。页面里只有三处接触它：渲染入口（启动数据、用户补丁），桌面插件 [`native`](../../plugins/desktop/native/README.md)（需要窗口的系统能力）和 [`connection`](../../plugins/desktop/connection/README.md)（GUI 连接的端口、Host 的状态）。其他界面代码经 `ctx.native`、`ctx.host` 使用它们。

preload 一侧：

- 只用 `contextBridge.exposeInMainWorld` 暴露一个对象 `window.sokami`，里面是一组固定的函数和少量启动时就确定的只读数据（应用版本、上次的明暗主题）。不暴露 `ipcRenderer`，不暴露“按通道名发消息”“按名字调用”这类通用入口。
- 每个函数对应主进程里的一个 `ipcMain.handle` 处理函数，用 `ipcRenderer.invoke` 调用。不用同步 IPC。
- 主进程发给页面的事件（窗口状态、系统主题、Host 状态的变化）在 preload 里包一层再交给页面的回调：回调只收到数据，收不到 `IpcRendererEvent`。
- GUI 连接的端口由页面请求：页面挂好接收的监听之后调用连接接口，主进程才建立通道，把页面一端经 `webContents.postMessage` 发给 preload，preload 用 `window.postMessage` 转交给页面，`targetOrigin` 写 `window.location.origin`，不写 `*`。
- preload 不含业务判断，只做转发。

主进程一侧，每个处理函数在做任何事之前依次：

1. 核对来源。`event.senderFrame` 必须是应用窗口的主框架，并且它的地址属于页面自己的源。`senderFrame` 为空（框架已销毁）或不符合时拒绝调用，记一条 `warn`。
2. 校验参数。按这个接口的 schema 校验每个参数的类型、长度和取值，多出的参数算错误。校验失败就拒绝，不做转换后继续。
3. 从调用方确定作用对象。窗口控制作用于 `event.sender` 所在的窗口，对话框挂在这个窗口上。页面不能传窗口标识来操作别的窗口。

各类接口的规则：

| 接口 | 规则 |
|---|---|
| 窗口焦点与提醒 | `window.isFocused()`（无参只读）与 `window.flashFrame(flash: boolean)`，仅作用于发起调用的窗口；最小化、最大化与关闭由系统原生标题栏按钮处理 |
| 选择文件夹 | 对话框挂在发起调用的窗口上，同一个窗口同时只开一个。返回用户选定的一个绝对路径，或表示取消的空值。界面把路径交给 Host 的 `project/add`，Host 再校验一次 |
| 选择文件 | 对话框挂在发起调用的窗口上（支持多选与可选扩展名过滤）。返回绝对路径数组，界面交由对应 Host 插件（如 `resource/stageFile`、`skills/importLocal`）完成路径、格式与体积校验后复制入库 |
| 拖拽文件真实路径 | preload 通过 Electron `webUtils.getPathForFile(file)` 把拖放进窗口的 `File` 对象解析为本机绝对路径（沙箱下 `File.path` 不可读），随后经 `resource/stageFile` 交由 Host 读取 |
| 用系统浏览器打开链接 | 参数是一个字符串：能被 `URL` 解析，协议是 `http:` 或 `https:`，不带用户名和密码，长度不超过上限。全部符合才调用 `shell.openExternal`，否则拒绝 |
| 在文件管理器中显示 | 参数是一个绝对路径字符串，不含 NUL。调用 `shell.showItemInFolder`。不使用 `shell.openPath`：它按系统的关联方式打开目标，对可执行文件等于运行 |
| 打开根目录、数据文件夹、日志文件夹 | 参数是枚举值 `root`、`data` 或 `logs`。路径由主进程自己掌握，不接受页面传来的路径 |
| 读取目录路径与来源 | 没有参数，只读，返回 `{ root, data, logs, source }`，供关于页显示 |
| 检查与更改数据根目录 | `storage.inspectTarget(target)` 校验候选目录合法性与状态；`storage.changeHome({ target, mode, removeOld? })` 先由主进程挂在调用窗口上弹系统原生确认框展示源/目标绝对路径（`removeOld` 为真时以警告样式提示不可逆删除且默认选中取消），用户确认后才执行原子迁移或切换、写入 `bootstrap.json` 并重启应用（取消返回 `false`，`SOKAMI_HOME` 接管时拒绝） |
| 系统主题 | 只读：返回系统当前是深色还是浅色，变化时通知 |
| 记住解析后的明暗主题 | 参数是枚举值 `light` 或 `dark`，写进 `window-state.json`，下次启动时用作窗口底色 |
| 同步窗口外观（标题栏按钮区的颜色） | 参数是两个 `#rrggbb` 形式的颜色（底色、符号色），按模式校验 |
| 请求一条 GUI 连接 | 没有参数。每次调用交付一个新端口：页面加载时，以及 Host 重新启动之后。Host 不在运行时不做任何事 |
| Host 的状态 | 只读：启动中、运行中、已退出（带退出码和 Host 报告的启动失败原因），变化时通知 |
| 重新启动 Host | 没有参数。只在 Host 已退出时有效，由用户点“重新启动”触发 |
| 强制重新启动 Host | 没有参数。结束还在运行的 Host 再启动新的；只有启动失败视图在“后台进程没有响应”时调用，由用户点“重试”触发 |
| 取得用户补丁里给桌面的一段 | 没有参数，只读。渲染进程在沙箱里，不自己读文件 |
| 报告启动失败 | 参数是两个有长度上限的字符串（原因、详情），主进程只把它们写进自己的日志，不解释其中的内容。内容来自启动失败视图，写入之前已经脱敏 |

## 主进程与 Host

- 主进程不含业务逻辑。它只响应两类调用：preload 接口，以及平台连接上 Host 发来的 `platform/*` 请求。
- 平台连接的端口只交给 Host 进程，页面拿不到。
- 应用不向系统登记自己的 URL 协议。`sokami://` 只在应用内部用来加载页面；第二个实例带来的命令行参数不被解释成命令或地址。
- 桌面默认配置下 Host 不监听网络端口、命名管道或本地套接字，连接仅来自主进程交付的 MessagePort（[通信协议](protocol.md#连接)）。
- 仅当用户在桌面设置中显式启用远程访问，或以 `--enable-remote` 启动无界面 Host（`apps/host/src/headless.ts`）时，[`remote`](../../plugins/host/remote/README.md) 才会开启 HTTP/WS 监听（默认仅绑定 `127.0.0.1:7420`，支持一次性 8 位配对码、Bearer 设备令牌与 WS `4001` 吊销）。远程连接与本地连接通过 RPC `origin` 严格区分：12 个本地专属 Host 插件经 `notifyOrigin("local", ...)` 仅向本地推送通知；远程 `permission/setMode` 禁止修改全局模式或切入 `full_access`；远程 `plan/respond` 禁止 `full_access`；远程 `approval/respond` 禁止 `allow_always`、`global`、`customPrefix` 与外部 `allow_always`；远程 `turn/start` 与 `turn/enqueue` 拒绝外部执行器（如 ACP）会话。
- 无界面 Host 使用 `AES-256-GCM`（`SOKAMI_MASTER_KEY` 或 `--key-file`）保护凭据；未配置主密钥时 fail-closed 禁用加密凭据写入，不退化为明文。
- 子进程环境经 `@sokami/process-tree` 的 `scrubbedChildEnv` 脱敏：剥离 `NODE_OPTIONS`、`LD_*`、`DYLD_*`、`PYTHONSTARTUP`、`PYTHONPATH`、`BASH_ENV`、`ENV`、`RUBYOPT`、`PERL5OPT`、`DOTNET_STARTUP_HOOKS`、`JAVA_TOOL_OPTIONS`、`_JAVA_OPTIONS` 等运行时注入变量、常见密钥环境变量及代理 URL 中的凭据；Git 调用解析绝对可执行路径、设置 `NoDefaultCurrentDirectoryInExePath=1`、附加 `-c core.fsmonitor=false` 并校验 ref。
- `sokami:ide:open` 对自定义命令模板执行单趟占位符替换（禁止 `tokens[0]` 含占位符及控制字符），并在首次执行前弹出系统原生确认对话框；Windows `data-root` 路径校验仅接受本地盘符路径，拒绝 UNC、设备路径与 DOS 保留设备名；保存对话框限制 `defaultPath` 为纯文件名。
- Host 在握手成功之前拒绝一切其他请求。每个请求的参数用严格的 schema 校验，出现没有声明的字段即失败（[通信协议](protocol.md#请求与通知)）。
- Host 发给 GUI 的错误不带内部细节：未预期的异常只返回固定的消息，异常内容只进日志（[通信协议](protocol.md#错误)）。
- Host 对用户文件系统的访问与命令执行由 [`tools`](../../plugins/host/tools/README.md) 与 [`permissions`](../../plugins/host/permissions/README.md) 统一收口：Windows 路径守卫（`path-guard.ts`）拒绝驱动器相对路径、设备路径、NTFS ADS、保留设备名、默认 UNC，并默认保护 `.git`、`.sokami`、Sokami 数据目录、`.agents`/`.claude`/`.codex`、`.env*` 与常见私钥目录；Shell 命令经 `web-tree-sitter`（PowerShell / Bash）fail-closed 解析，按 5 档模式（`plan` / `ask` / `workspace_auto` / `auto_review` / `full_access`）结合持久化规则、用户审批或 Guardian 审查放行，并全部挂载至 `koffi` Win32 Job Object（`KILL_ON_JOB_CLOSE`）保证取消或退出时整棵进程树被内核回收。无操作系统级沙箱，被放行的命令以当前用户身份运行，项目内任何文件（如 `AGENTS.md`）都不能放宽权限。
- 在 Windows 且出站代理模式为 `system`、同时未设置代理环境变量时，经 `%SystemRoot%\System32\reg.exe` 只读查询当前用户的 `Internet Settings` 注册表项。

## 凭据

API Key 等凭据加密保存。保存的位置、密文文件的读写顺序和失败情况见[存储](storage.md#凭据)；本节是明文的规则。

- **进入与按需查看。** 明文只随拥有它的对象的方法进入 Host：`modelProvider/create`、`modelProvider/update`、`modelProvider/check`、`modelProvider/listRemoteModels` 的 `apiKey` 字段。常规列表（`modelProvider/list`）、通知、导出 JSON 和日志从不返回明文；仅在用户于设置页主动点击查看或复制本机已保存 Key 时，经 `modelProvider/revealApiKey({ providerId })` 单次解密返回给当前渲染界面，切换条目、切换模式或离开界面时立即从组件状态清空。
- **路径。** 明文从界面的表单经 GUI 连接到 Host，Host 经平台连接请主进程加密，密文回到 Host 落盘；发请求或按需查看时反向解密。两条连接都是进程之间的内存消息，不经过网络。主进程不保存明文，也不记录它。
- **内存。** Host 在每次模型请求前解密，明文只在这次请求的局部变量里，请求结束就丢弃。不缓存在服务对象里。
- **落盘。** 明文不进数据库、会话事件、设置、`profile.patch.json`、导出文件和日志。磁盘上只有平台加密后的密文文件。
- **界面。** 填写 Key 的输入框默认遮蔽（可切换显隐）。保存后界面默认遮蔽显示并附带末四位（Key 不足 16 个字符时不显示末四位），提供按需查看、复制、整体替换和清除操作。界面不把 Key 写进 `localStorage`、`sessionStorage`、`IndexedDB`，也不写进转给 Host 的界面日志。
- **脱敏。** 日志、发给 GUI 的错误（`message` 与 `data.details`）、写进会话事件的模型错误文本，输出前都经过脱敏。脱敏至少覆盖四类：认证类请求头的值（`Authorization`、`x-api-key`、`api-key`、`Cookie`，以及用户自定义请求头的全部值）；URL 里 `key`、`token`、`api_key` 等查询参数的值与代理/请求 URL 中的 `user:pass@` 认证段；常见密钥形态（`Bearer ...`、`sk-...`、`AIza...`）；这次请求用到的 API Key、自定义请求头值及代理密码本身，按值替换，不论它出现在哪。前三类由日志的输出端和发给 GUI 的错误出口按形状处理；第四类由持有明文的请求路径（Host 的 `models`）在错误文本离开它之前处理。脱敏函数与完整的规则在 [`@sokami/contracts`](../../packages/contracts/README.md#redact)。
- **自定义请求头。** 模型服务的自定义请求头按普通配置保存在数据库里，不加密，并随 `modelProvider/list` 返回给界面。需要保密的值放进 API Key（[Host 的 `models`](../../plugins/host/models/README.md)）。
- **加密保护什么。** Windows 上平台用 Electron 的 `safeStorage`，密钥由 DPAPI 保护。按 Electron 文档的说明，它防的是同一台机器上的其他系统用户，防不了同一系统用户下运行的其他程序。
- **不退化。** 平台的加密不可用时保存失败并说明原因，不改成明文保存；密文解不开时用到它的请求失败，不当作没有设置 Key（[存储](storage.md#凭据)）。

## 本机数据

- 会话内容、设置、项目路径保存在数据库里，不加密；只有凭据加密。保护它们依靠系统账户和磁盘加密。
- 日志不记录对话正文、凭据和文件内容，只记录它们的 ID 和长度（[代码规范](../conventions.md#日志)）。界面经 `log/write` 转来的日志当作数据写入，有大小和频率的上限，写入前同样脱敏。
- 应用数据根目录的布局、备份与恢复见[存储](storage.md)。

## 依赖

依赖的引入、锁版本和许可证规则在[代码规范](../conventions.md#依赖)。与安全直接相关的几条：

- 锁文件的变化当作代码来读，带安装脚本的依赖在 `allowBuilds` 里逐个表态。这两条是供应链的防线：新进来的代码和新获得执行机会的安装脚本都有人看过。
- 应用运行时不从网络加载代码。页面的脚本全部来自安装包（CSP 保证），Host 不下载并执行代码。
- Electron 是渲染进程安全修复的来源。保持在仍受支持的大版本上；升级后按[检查](../development.md#检查)表里“工具链升级”一行重跑，并核对本页[窗口选项](#窗口选项)里标“默认”的各项是否仍是默认值。
- 第三方声明（`licenses.json`）在 `pnpm package:win` 中以 `--strict` 严格全文校验模式自动生成（要求每个依赖都有明确 SPDX 标识与完整许可证正文，0 `UNKNOWN`）。
- 打包产物通过 `apps/desktop/package.json` 的 `electronFuses` 启用 7 项可执行文件加固：`runAsNode: false`、`enableCookieEncryption: true`、`enableNodeOptionsEnvironmentVariable: false`、`enableNodeCliInspectArguments: false`、`enableEmbeddedAsarIntegrityValidation: true`、`onlyLoadAppFromAsar: true`、`grantFileProtocolExtraPrivileges: false`。

## 网络

应用发出的网络请求只有下面这些，目的地都是用户填写的模型服务接口地址。

| 请求 | 发起者 | 什么时候 |
|---|---|---|
| 模型请求 | Host | 用户发送消息、重试、多步工具循环 |
| 辅助模型请求（自动标题、上下文压缩、Guardian 自动审查） | Host | 首个完成轮次后的自动标题、自动或手动上下文压缩、`auto_review` 模式下工具风险审查（默认走当前模型，可在设置中指定独立辅助模型） |
| 连接检查、获取模型列表 | Host | 用户在模型设置里点对应的按钮 |
| `tool-web` 网页抓取 | Host（[`tool-web`](../../plugins/host/tool-web/README.md)） | Agent 经策略或审批调用 `web_fetch` 时发起；直连时执行 DNS SSRF 校验并阻断私网/元数据地址。**代理模式说明**：当用户配置本机规则代理时，先做本地 DNS SSRF 预检，随后在 `CONNECT` 中保留原始域名以便规则代理按域名路由（见 `tool-web.test.ts`） |
| 远程 MCP（Streamable HTTP） | Host（[`mcp`](../../plugins/host/mcp/README.md)） | 仅用户配置的远程 MCP 服务；拒绝非 `http(s)`、URL 凭据、SSRF/元数据地址、30x 重定向与 HTTPS→HTTP 降级，响应体积上限 32 MiB |
| 更新检查与下载（默认未配置） | 主进程（`updater.ts`） | 默认处于 `unconfigured` 禁用态；仅在构建期注入更新源且用户触发时发起（`credentials: "omit"`，校验 `latest.yml` SHA-512；见 [v0.4 起](#v04-起)） |
| 内置隔离浏览器 | 主进程（`WebContentsView`） | 仅用户在浏览器面板输入地址或 Agent 经审批调用浏览器工具时，在独立会话分区发起（经 `onBeforeRequest` 与 DNS 元数据检查守卫） |
| 外部插件依赖 / Git 安装 | Host（[`plugin-manager`](../../plugins/host/plugin-manager/README.md)） | 仅在用户显式点击安装/更新/批准构建脚本或确认 Agent 自写工具 `plugin_*` 时，按需调用本机 `pnpm` / `npm` / `git`（默认关闭生命周期脚本，`GIT_*` 环境加固） |
| 外部 Agent 子进程（如 ACP） | 外部插件子进程（[`acp`](../../extensions/acp/README.md)） | 仅在用户主动安装、配置并选用对应外部 Agent 执行会话轮次时，由该本机 CLI 进程自行通信。**说明**：外部插件清单不含 `credentials` 权限，`acp` 无法调用 `ctx.credentials`，其自定义 `env_json` 仅作为本机配置保存；`agentsChanged` 通知经 `notifyOrigin("local", ...)` 严格隔离在本地 |

- 主窗口渲染进程由 CSP 与 `defaultSession.webRequest` 限制；主进程不调用 `crashReporter.start()`，不使用 Electron 内置 `autoUpdater`（自研 `updater.ts` 默认未配置/禁用）。
- 用户点击外部链接时，地址交给系统浏览器，请求由浏览器发出。
- 没有遥测、崩溃上报和使用统计。加入其中任何一种都是产品取舍，先问项目所有者；加入时默认关闭，并在设置里写明发送什么。
- Chromium 自带的会联网的功能关掉：拼写检查在窗口选项里关闭，否则 Chromium 会从它的 CDN 下载词典。
- 接口地址允许 `http:`，因为本机和内网的模型服务常用它；这时 API Key 和对话内容以明文传输。地址不是本机时，模型设置在填写处给出提示（[桌面 `models`](../../plugins/desktop/models/README.md)）。
- `https:` 的证书校验用 Node 的默认行为，不提供关闭校验的选项。
- Host 发出的模型与模型列表请求支持配置出站代理（HTTP、HTTPS、SOCKS5/SOCKS5h）与不经代理列表（`NO_PROXY`），默认跟随 Windows 系统代理与环境变量，也可在全局或单个模型服务上设为直连或自定义代理地址。代理 URL 允许携带认证凭据，但不进日志与错误原文，导出无密钥配置时也会自动剥离代理 URL 中的用户名与密码。

## v0.2 起

已落地：工具循环、Windows 路径守卫、`web-tree-sitter` fail-closed 命令分析（含版本化解释器、高危 20 类静态检测与 `auto_review` 极高危跳过 Guardian 自动放行）、5 档权限与高危二次确认。无操作系统级沙箱，被允许的命令以当前用户身份运行，确认不是隔离；不设“信任这个项目”的提示，代之以不变量：项目文件夹里的任何内容都不能放宽权限，也不会在用户没有逐项同意时被执行。背景提案见[工具与 Agent 循环](../../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)与[确认与权限](../../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md)。

## v0.4 起

已落地：7 项 `electronFuses` 加固（含 `runAsNode: false` 与 ASAR 完整性校验）、严格全文 `licenses.json`、NSIS/Portable/Zip 三形态打包、自定义卸载器 DPAPI 保护，以及默认未配置的自研更新器骨架（`credentials: "omit"` 与 `latest.yml` SHA-512 校验）。**仍待首次启用在线自动更新前补齐（延后项）**：Windows 正式代码签名证书、`WinVerifyTrust` Authenticode 验签与 `latest.yml` Ed25519 离线签名校验。设计见[分发与外部插件](../../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)。

## v0.5 起

已落地：零构建外部插件由 `rolldown` 编译并按 `manifest.json` 声明的权限收口 Host 能力（无 `credentials` 权限），但仍运行在 Host 进程内、无 OS 级运行时隔离，界面在安装与启用时如实提示信任模型。见[插件体系](plugins.md#外部插件与信任)与[分发与外部插件](../../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)。

## 与 Electron 安全清单的对照

Electron 官方的[安全清单](https://www.electronjs.org/docs/latest/tutorial/security)有 20 条，逐条对应如下。

| 清单条目 | 做法 |
|---|---|
| 1 只加载安全的内容 | 窗口只加载随应用打包的页面（[页面来源](#页面来源)） |
| 2 不给远程内容开启 Node 集成 | `nodeIntegration` 等三项为 `false`，并且不加载远程内容 |
| 3 所有渲染进程开启上下文隔离 | `contextIsolation: true` |
| 4 开启进程沙箱 | `sandbox: true` |
| 5 处理权限请求 | 默认全部拒绝，只放行写剪贴板（[权限请求](#权限请求)） |
| 6 不关闭 `webSecurity` | `webSecurity: true` |
| 7 定义严格的内容安全策略 | [内容安全策略](#内容安全策略) |
| 8 不开启 `allowRunningInsecureContent` | `false` |
| 9 不开启实验特性 | `experimentalFeatures: false` |
| 10 不使用 `enableBlinkFeatures` | 不设置 |
| 11、12 `<webview>` 的弹窗与参数 | 没有 `<webview>`：`webviewTag: false`，`will-attach-webview` 一律阻止 |
| 13 禁止或限制导航 | `will-navigate` 只放行页面自己的源（[导航与新窗口](#导航与新窗口)） |
| 14 禁止或限制新窗口 | `setWindowOpenHandler` 一律拒绝 |
| 15 不把不可信的内容交给 `shell.openExternal` | 只接受校验过的 `http:`、`https:` 地址，并且由用户点击触发（[preload 接口](#preload-接口)） |
| 16 使用仍受支持的 Electron 版本 | [依赖](#依赖) |
| 17 校验每条 IPC 消息的来源 | 每个处理函数先核对 `senderFrame`（[preload 接口](#preload-接口)） |
| 18 不用 `file://`，改用自定义协议 | 页面从 `sokami://app/` 加载（[页面来源](#页面来源)） |
| 19 检查可以调整的 fuses | 已在打包配置启用 7 项 `electronFuses`（[依赖](#依赖)、[v0.4 起](#v04-起)） |
| 20 不把 Electron 的接口暴露给不可信的内容 | preload 只暴露固定的函数，事件回调不带 `IpcRendererEvent`（[preload 接口](#preload-接口)） |

DSH 的桌面壳是同一组做法的现成实现，对照的文件位于本地参考目录 `.references/dsh/apps/desktop/src/`（已被 `.gitignore` 排除，不随仓库分发）：

- `.references/dsh/apps/desktop/src/main.ts`：主窗口同样是 `nodeIntegration: false`、`contextIsolation: true`、`sandbox: true`、`webSecurity: true`；页面从自定义协议 `dsh-app://` 加载；`setWindowOpenHandler` 一律拒绝；`will-navigate` 只放行自己的协议和同源的开发地址，判断时比较的是 `protocol`。
- `.references/dsh/apps/desktop/src/ipc.ts`、`.references/dsh/apps/desktop/src/directory-picker.ts`：每个 IPC 处理函数核对调用来自自己的窗口的主框架、地址属于自己的协议；选择文件夹的对话框挂在这个窗口上，同一个窗口只开一个。
- `.references/dsh/apps/desktop/src/web-document.ts`：协议的处理函数拒绝越出产物目录的路径。

与 DSH 不同的地方：

- DSH 的页面经本机 HTTP 与它的 Host 通信，由主进程转发并带上认证信息。Sokami 用 MessagePort，没有本机端口，也就不存在端口被其他程序访问的问题。
- DSH 在 `will-navigate` 和 `setWindowOpenHandler` 里把 `http:`、`https:` 的地址代为交给系统浏览器。Sokami 只拒绝，打开链接只走 preload 接口。
- DSH 的权限处理只管麦克风，其余保持 Electron 的默认行为。Sokami 默认拒绝。
- DSH 的主窗口保留开发者工具，并为内置浏览器开启 `<webview>`。Sokami 两者都不需要。

## 哪些实际运行过

在应用的构建产物上运行过的（W01，用 `pnpm start` 的方式启动，经调试协议读页面的状态，并对照主进程的日志）：

- 渲染入口从 `sokami://app/` 加载，`location.origin` 是 `sokami://app`；打包后的应用设了 `ELECTRON_RENDERER_URL` 也只加载它。协议的处理函数对越出产物目录的路径回 403，对不存在的文件回 404。
- 完整的内容安全策略下，启动视图与启动失败视图在控制台没有拦截报告；对外部地址的 `fetch` 被 `default-src 'self'` 拦下。
- 其余界面（W09，同样的启动方式，模型服务是本机的替身）：依次打开 10 个会话（Markdown 的标题、列表、引用、表格、图片链接、带高亮的代码块，展开的思考块，失败与被截断的轮次）和设置的“模型”“外观”“关于”三页，页面没有收到 `securitypolicyviolation` 事件，控制台里没有拦截报告。同一次运行末尾的对照：对外部地址的 `fetch` 和插入页面的行内脚本各被拦下，各留下一条报告（`connect-src`、`script-src-elem`），说明这个方法看得到报告。
- 页面里没有 `require`、`process`、`module`、`Buffer`；`window.open` 返回 `null`；把 `location.href` 设成外部地址后页面仍在自己的源上。
- 权限：`geolocation`、`notifications`、`clipboard-read` 是 `denied`，`clipboard-write` 是 `granted`；启动失败视图详情里的“复制”把详情写进了系统剪贴板。
- preload 接口的参数校验：`openExternal("file:///…")`、`showItemInFolder` 的相对路径、`openFolder` 的任意路径都被拒绝，并各留一条 `ipc rejected`，只带出错的位置与规则。
- GUI 连接的端口由页面请求、经 preload 按页面自己的源转交，握手完成。
- 开发模式的热更新可用，为它只放宽了一项：开发服务器给出的页面里 `script-src` 多一个 `'unsafe-inline'`。

探针工程里运行过、应用里还没有用到的：`safeStorage` 的异步加解密往返（W03）。

其余各项是设计上的决定，没有运行过。
