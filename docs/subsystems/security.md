# 安全

Sokami 将桌面页面、Agent 工具、命令子进程和远程连接分开约束。判断一次操作的实际能力时，先查[执行入口](#执行入口与隔离)，再看[权限决策](../../plugins/host/permissions/README.md)与[平台沙箱](../../plugins/host/sandbox/README.md)。模型提示、用户授权和操作系统写隔离分别作用于不同环节。

## 信任边界

| 对象 | 信任程度 | 对应的做法 |
|---|---|---|
| 主进程、Host、随应用发布的插件 | 完全信任 | 应用自己的代码，随同一个安装包构建。主进程和 Host 都有完整的 Node 能力 |
| 渲染进程里的界面代码 | 受限 | 它是应用自己的代码，但负责显示不可信的内容，所以没有 Node 和系统能力：能做的事只有 [preload 接口](#preload-接口)和 GUI 连接上的方法 |
| 模型的输出 | 不信任 | 正文按数据渲染。交互式 HTML 使用独立 Artifact 预览环境。工具调用经过参数校验和执行策略 |
| 模型服务 | 用户自己选择的 | 对话内容和 API Key 会发给它。它返回的正文和错误文本同样只当数据显示 |
| GUI 发给 Host 的参数 | 在入口校验 | 每个方法按 schema 校验一次；路径、接口地址这类值由拥有它的 Host 插件再做业务校验 |
| 用户补丁 `profile.patch.json` | 本机配置 | 桌面主进程或无界面 Host 入口读取，按[组合](plugins.md#组合)校验。停用插件会改变实际提供的能力 |
| 外部插件 | 仅限作者本人和可信来源 | Host 插件直接在 Host 进程中运行。`package.json` 的 `sokami.permissions` 是作者自述，不构成隔离。安装、启用或热重载都可能执行代码，见[外部插件与信任](plugins.md#外部插件与信任) |
| 同一系统用户下的其他程序 | 不在本机账户隔离范围内 | 能读取该用户可访问的文件。凭据的保护取决于[平台密钥后端](#凭据)及密钥文件管理 |

## 执行入口与隔离

项目内的说明和模型输出不能更改授权上限。Agent 的内置工具先经过 [`tools`](../../plugins/host/tools/README.md) 和 [`permissions`](../../plugins/host/permissions/README.md)。`plan`、`ask`、`workspace_auto`、`auto_review`、`full_access` 决定哪些操作允许、拒绝或需要审查。子会话还受祖先上限约束。自动审查在需要时由 Guardian 评估，结果无法确认时转人工。审批界面应采用 Host 为本次请求返回的实际选项。

默认组合挂载 [`sandbox`](../../plugins/host/sandbox/README.md)。`sandbox.mode` 独立于会话权限，默认 `workspace-write`。查询 `sandbox/status` 可核对模式、平台后端、可用性、不可用原因和代理开关。后端探测通过只表示可以尝试启动，仍需检查具体执行结果。

| 入口 | 实际边界 |
|---|---|
| [Agent 文件工具](../../plugins/host/tool-files/README.md) | Host 直接读写。校验目标路径、工作区和工具权限，受保护路径另有规则。子进程写隔离不覆盖 Host 自身 |
| [Agent Shell 与后台命令](../../plugins/host/tool-shell/src/jobs.ts) | 先进行命令分析与权限决策，再按当前沙箱模式准备子进程。启用隔离时准备失败会阻止执行。Windows 下 WSL 命令和 UNC 工作区另有限制。进程树回收单独处理 |
| [MCP](../../plugins/host/mcp/src/client-manager.ts) | 本机 stdio 进程在启用沙箱时按启动目录准备，未指定目录时使用空的只读根。远程 HTTP 服务由对端执行 |
| [命令 Hook](../../plugins/host/hooks/src/runner.ts) | 按配置和项目授权运行。启用沙箱时准备失败会阻止该命令。传给 Hook 的上下文同样属于用户数据 |
| [交互终端](../../plugins/host/terminals/README.md)、外部 IDE、[ACP 执行器](../../extensions/acp/README.md) | 由各入口启动，不自动继承 Agent Shell 的写隔离。启动前核对命令来源、执行位置和执行器自己的安全设置 |
| [浏览器工具](../../plugins/host/browser/README.md)、[桌面操控](../../plugins/host/computer-use/README.md) | 浏览器使用独立页面分区。桌面操控可影响其他应用，需同时核对目标、用户授权和系统权限 |
| [远程客户端](../../plugins/host/remote/README.md) | 只开放明确允许远程访问的方法。远程请求不能启用完全访问或建立永久授权。已生效的模式以当前会话返回值为准，执行发生在 Host 所在设备 |

启用沙箱与停用沙箱插件是两个配置维度。Shell、MCP 和 Hooks 可选注入该服务，定制组合缺少服务时不能宣称具备系统级隔离。写隔离也不承诺屏蔽所有文件读取、凭据环境变量或网络通信。

## 渲染进程基线

以下规则适用于桌面工作台窗口。内置浏览器、Artifact 和远程 Web 页面有各自的来源与执行环境。

### 窗口选项

工作台的 `webPreferences` 需要与[窗口创建参数](../../apps/desktop/README.md)同步核对。升级 Electron 时按[官方安全清单](https://www.electronjs.org/docs/latest/tutorial/security)复查。

| 选项 | 取值 | 作用 |
|---|---|---|
| `sandbox` | `true` | 渲染进程运行在 Chromium 的系统级沙箱里，没有 Node |
| `contextIsolation` | `true` | preload 与页面在不同的 JavaScript 上下文里，页面改不了 preload 和 Electron 的接口 |
| `nodeIntegration`、`nodeIntegrationInWorker`、`nodeIntegrationInSubFrames` | `false` | 页面、Worker、子框架里都没有 Node |
| `webSecurity` | `true` | 保留同源策略 |
| `allowRunningInsecureContent` | `false` | 不加载混合内容 |
| `experimentalFeatures` | `false` | 不开启 Chromium 的实验特性；也不设置 `enableBlinkFeatures` |
| `webviewTag` | `false` | 没有 `<webview>` |
| `navigateOnDragDrop` | `false` | 把文件或链接拖进窗口不会让页面跳走 |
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
| `default-src 'self'` | 未单独列出的资源只能从工作台自身源加载。内置浏览器与 Artifact 使用独立策略 |
| `script-src 'self'` | 允许同源脚本，包括主进程提供的可信插件编译入口。禁止内联脚本和 `eval` |
| `style-src 'self' 'unsafe-inline'` | 样式表来自应用自己。允许内联样式，因为 Sonner、KaTeX 与组件库在运行时写入 `style` 属性或内联样式 |
| `img-src 'self' data:` | 图片只能是打包的资源或 `data:` 地址。不放开 `http:` 和 `https:`：模型输出里的远程图片即使绕过了界面的规则也不会被加载 |
| `font-src 'self'` | 字体仅允许随包分发的离线字体（Geist / KaTeX 字体等），不访问远程 CDN |
| `object-src 'none'` | 禁止插件内容 |
| `frame-src 'self' sokami-artifact:` | 仅允许同源及主进程托管的隔离 Artifact 协议 `sokami-artifact://sandbox/`（绝不放行 `allow-same-origin` 或任意外站 iframe） |
| `base-uri 'none'`、`form-action 'none'` | 被注入的 `<base>` 和表单提交不起作用 |

[开发服务器配置](../../apps/desktop/electron.vite.config.ts)为 React 热更新允许内联脚本，并允许从 `sokami://app` 加载扩展脚本、样式、图片、字体及连接。生产入口使用[渲染页内的策略](../../apps/desktop/src/renderer/index.html)。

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

工作台页面的导航受[主进程安全处理](../../apps/desktop/src/main/security.ts)限制。内置浏览器由浏览器管理器单独处理。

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

- 主进程的[浏览器管理器](../../apps/desktop/src/main/browser/manager.ts)在独立 Electron 会话分区中创建 `WebContentsView`。临时分区和持久分区都不向网站暴露工作台的 `window.sokami` 桥接。
- `onBeforeRequest` 执行协议与 SSRF/元数据地址检查（含带 TTL 的异步 DNS 缓存、超时与在途去重，并向 `resolveProxy` 传入真实目标 URL），同时放行 `chrome-error://`、`devtools://` 与 `chrome-devtools://` 内部视图；同样结算登录、客户端证书、HID/USB/串口与蓝牙选择器回调。
- 允许脚本求值时，`browser_eval` 在目标页面中执行 JavaScript。使用持久分区时，还需考虑现有登录状态及对网站数据的影响。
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
| 检查与更改数据根目录 | 主进程校验目录归属与目标，协调窗口关闭与重启。迁移阶段、失败恢复和旧目录清理见[迁移和清理](../../apps/desktop/README.md#迁移和清理) |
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
- 默认组合的 GUI 通过 MessagePort 连接 Host，远程服务默认关闭。桌面与无界面 Host 都可以按配置开启 HTTP / WebSocket 服务。一次性配对码、设备令牌、吊销和 TLS 要求见[远程访问](../../plugins/host/remote/README.md)。
- 无界面 Host 使用 `AES-256-GCM`（`SOKAMI_MASTER_KEY` 或 `--key-file`）保护凭据；未配置主密钥时 fail-closed 禁用加密凭据写入，不退化为明文。
- 子进程环境经 `@sokami/process-tree` 的 `scrubbedChildEnv` 脱敏：剥离 `NODE_OPTIONS`、`LD_*`、`DYLD_*`、`PYTHONSTARTUP`、`PYTHONPATH`、`BASH_ENV`、`ENV`、`RUBYOPT`、`PERL5OPT`、`DOTNET_STARTUP_HOOKS`、`JAVA_TOOL_OPTIONS`、`_JAVA_OPTIONS` 等运行时注入变量、常见密钥环境变量及代理 URL 中的凭据；Git 调用解析绝对可执行路径、设置 `NoDefaultCurrentDirectoryInExePath=1`、附加 `-c core.fsmonitor=false` 并校验 ref。
- `sokami:ide:open` 对自定义命令模板执行单趟占位符替换（禁止 `tokens[0]` 含占位符及控制字符），并在首次执行前弹出系统原生确认对话框；Windows `data-root` 路径校验仅接受本地盘符路径，拒绝 UNC、设备路径与 DOS 保留设备名；保存对话框限制 `defaultPath` 为纯文件名。
- Host 在握手成功之前拒绝一切其他请求。每个请求的参数用严格的 schema 校验，出现没有声明的字段即失败（[通信协议](protocol.md#请求与通知)）。
- Host 发给 GUI 的错误不带内部细节：未预期的异常只返回固定的消息，异常内容只进日志（[通信协议](protocol.md#错误)）。
- 在 Windows 且出站代理模式为 `system`、同时未设置代理环境变量时，经 `%SystemRoot%\System32\reg.exe` 只读查询当前用户的 `Internet Settings` 注册表项。

## 凭据

模型服务的本地 API Key 由[凭据服务](../../plugins/host/credentials/README.md)保存。每个服务最多引用一份本地密文。仅在没有本地引用时，才读取该服务配置的环境变量。密文无法解密时请求失败。读写顺序与回收见[模型配置](../../plugins/host/models/README.md)和[存储](storage.md#凭据)。

- **进入与按需查看。** 明文只随拥有它的对象的方法进入 Host：`modelProvider/create`、`modelProvider/update`、`modelProvider/check`、`modelProvider/listRemoteModels` 的 `apiKey` 字段。常规列表（`modelProvider/list`）、通知、导出 JSON 和日志从不返回明文；仅在用户于设置页主动点击查看或复制本机已保存 Key 时，经 `modelProvider/revealApiKey({ providerId })` 单次解密返回给当前渲染界面，切换条目、切换模式或离开界面时立即从组件状态清空。
- **路径。** 明文从界面的表单经 GUI 连接到 Host，Host 经平台连接请主进程加密，密文回到 Host 落盘；发请求或按需查看时反向解密。两条连接都是进程之间的内存消息，不经过网络。主进程不保存明文，也不记录它。
- **内存与落盘。** 表单输入、连接检查、发起请求和用户主动查看或复制时会接触明文。不得将 API Key 明文写入数据库、会话事件、导出配置或日志。环境变量和用户自行写入消息、文件或普通配置的秘密需要单独保护。
- **界面。** 填写 Key 的输入框默认遮蔽（可切换显隐）。保存后界面默认遮蔽显示并附带末四位（Key 不足 16 个字符时不显示末四位），提供按需查看、复制、整体替换和清除操作。界面不把 Key 写进 `localStorage`、`sessionStorage`、`IndexedDB`，也不写进转给 Host 的界面日志。
- **脱敏。** 日志、发给 GUI 的错误（`message` 与 `data.details`）、写进会话事件的模型错误文本，输出前都经过脱敏。脱敏至少覆盖四类：认证类请求头的值（`Authorization`、`x-api-key`、`api-key`、`Cookie`，以及用户自定义请求头的全部值）；URL 里 `key`、`token`、`api_key` 等查询参数的值与代理/请求 URL 中的 `user:pass@` 认证段；常见密钥形态（`Bearer ...`、`sk-...`、`AIza...`）；这次请求用到的 API Key、自定义请求头值及代理密码本身，按值替换，不论它出现在哪。前三类由日志的输出端和发给 GUI 的错误出口按形状处理；第四类由持有明文的请求路径（Host 的 `models`）在错误文本离开它之前处理。脱敏函数与完整的规则在 [`@sokami/contracts`](../../packages/contracts/README.md#redact)。
- **自定义请求头。** 模型服务的自定义请求头按普通配置保存在数据库里，不加密，并随 `modelProvider/list` 返回给界面。需要保密的值放进 API Key（[Host 的 `models`](../../plugins/host/models/README.md)）。
- **平台范围。** 桌面调用 Electron [safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage) 异步接口。Windows 使用 DPAPI，无法阻止同一登录用户权限下的其他应用访问。macOS 和 Linux 的实际保障取决于系统提供的密钥后端，不能由 Windows 测试推断。
- **不退化。** 平台的加密不可用时保存失败并说明原因，不改成明文保存；密文解不开时用到它的请求失败，不当作没有设置 Key（[存储](storage.md#凭据)）。

## 本机数据

- 会话内容、设置、项目路径保存在数据库里，不加密；只有凭据加密。保护它们依靠系统账户和磁盘加密。
- 日志不记录对话正文、凭据和文件内容，只记录它们的 ID 和长度（[代码规范](../conventions.md#日志)）。界面经 `log/write` 转来的日志当作数据写入，有大小和频率的上限，写入前同样脱敏。
- 应用数据根目录的布局、备份与恢复见[存储](storage.md)。

## 依赖

依赖的引入、锁版本和许可证规则在[代码规范](../conventions.md#依赖)。与安全直接相关的几条：

- 锁文件的变化当作代码来读，带安装脚本的依赖在 `allowBuilds` 里逐个表态。这两条是供应链的防线：新进来的代码和新获得执行机会的安装脚本都有人看过。
- 工作台页面按[内容安全策略](#内容安全策略)加载脚本。安装外部插件、依赖或执行器可从指定来源获取并运行代码，需要信任作者、来源及安装过程。
- Electron 是渲染进程安全修复的来源。保持在仍受支持的大版本上；升级后按[检查](../development.md#检查)表里“工具链升级”一行重跑，并核对本页[窗口选项](#窗口选项)里标“默认”的各项是否仍是默认值。
- 第三方声明（`licenses.json`）在 `pnpm package:win` 中以 `--strict` 严格全文校验模式自动生成（要求每个依赖都有明确 SPDX 标识与完整许可证正文，0 `UNKNOWN`）。
- 打包产物通过 `apps/desktop/package.json` 的 `electronFuses` 启用 7 项可执行文件加固：`runAsNode: false`、`enableCookieEncryption: true`、`enableNodeOptionsEnvironmentVariable: false`、`enableNodeCliInspectArguments: false`、`enableEmbeddedAsarIntegrityValidation: true`、`onlyLoadAppFromAsar: true`、`grantFileProtocolExtraPrivileges: false`。

## 网络

按实际启用的功能确认数据接收方。下表覆盖第一方网络入口与常用扩展。获得执行权限的进程和受信任插件还可自行访问网络。

| 请求 | 发起者 | 什么时候 |
|---|---|---|
| 模型请求 | Host | 用户发送消息、重试、多步工具循环 |
| 辅助模型请求（自动标题、上下文压缩、Guardian 自动审查） | Host | 首个完成轮次后的自动标题、自动或手动上下文压缩、`auto_review` 模式下工具风险审查（默认走当前模型，可在设置中指定独立辅助模型） |
| 连接检查、获取模型列表 | Host | 用户在模型设置里点对应的按钮 |
| `tool-web` 网页抓取 | Host（[`tool-web`](../../plugins/host/tool-web/README.md)） | Agent 经策略或审批调用 `web_fetch` 时发起；直连时执行 DNS SSRF 校验并阻断私网/元数据地址。**代理模式说明**：当用户配置本机规则代理时，先做本地 DNS SSRF 预检，随后在 `CONNECT` 中保留原始域名以便规则代理按域名路由（见 `tool-web.test.ts`） |
| 远程 MCP（Streamable HTTP） | Host（[`mcp`](../../plugins/host/mcp/README.md)） | 仅用户配置的远程 MCP 服务；拒绝非 `http(s)`、URL 凭据、SSRF/元数据地址、30x 重定向与 HTTPS→HTTP 降级，响应体积上限 32 MiB |
| 更新检查与下载 | 主进程（`updater.ts`） | 配置更新源后可定期检查，网络请求不带凭据。仅 Windows 安装版支持应用内安装，须验证清单 Ed25519 签名、安装包 SHA-512 和构建配置要求的 Authenticode。详见[发布与更新](../releases.md)。 |
| 内置隔离浏览器 | 主进程（`WebContentsView`） | 仅用户在浏览器面板输入地址或 Agent 经审批调用浏览器工具时，在独立会话分区发起（经 `onBeforeRequest` 与 DNS 元数据检查守卫） |
| 外部插件依赖 / Git 安装 | Host（[`plugin-manager`](../../plugins/host/plugin-manager/README.md)） | 仅在用户显式点击安装/更新/批准构建脚本或确认 Agent 自写工具 `plugin_*` 时，按需调用本机 `pnpm` / `npm` / `git`（默认关闭生命周期脚本，`GIT_*` 环境加固） |
| 外部执行器 | [ACP](../../extensions/acp/README.md) 及其子进程 | 安装依赖和运行外部 CLI 时，实际服务端、认证和数据发送由相应执行器决定 |
| 记忆与检索 | [记忆](../../plugins/host/memory/README.md)和[搜索](../../plugins/host/search/README.md) | 蒸馏及启用远程向量服务时，要核对所选模型、发送范围和目标地址 |
| 自动化 | [频道](../../extensions/channels/README.md)和[定时任务](../../extensions/schedules/README.md) | 启用后可在后台接收或回复消息，按配置将任务结果投递到 Webhook |

- 主窗口渲染进程由 CSP 与 `defaultSession.webRequest` 限制；主进程不调用 `crashReporter.start()`，不使用 Electron 内置 `autoUpdater`（自研 `updater.ts` 默认未配置/禁用）。
- 用户点击外部链接时，地址交给系统浏览器，请求由浏览器发出。
- 没有遥测、崩溃上报和使用统计。加入其中任何一种都是产品取舍，先问项目所有者；加入时默认关闭，并在设置里写明发送什么。
- Chromium 自带的会联网的功能关掉：拼写检查在窗口选项里关闭，否则 Chromium 会从它的 CDN 下载词典。
- 接口地址允许 `http:`，因为本机和内网的模型服务常用它；这时 API Key 和对话内容以明文传输。地址不是本机时，模型设置在填写处给出提示（[桌面 `models`](../../plugins/desktop/models/README.md)）。
- `https:` 的证书校验用 Node 的默认行为，不提供关闭校验的选项。
- Host 发出的模型与模型列表请求支持配置出站代理（HTTP、HTTPS、SOCKS5/SOCKS5h）与不经代理列表（`NO_PROXY`），默认跟随 Windows 系统代理与环境变量，也可在全局或单个模型服务上设为直连或自定义代理地址。代理 URL 允许携带认证凭据，但不进日志与错误原文，导出无密钥配置时也会自动剥离代理 URL 中的用户名与密码。

## 分发与更新

Windows 安装版缺少可信通道或签名验证失败时，使用构建配置指定的手动下载页。清单签名、安装包签名与平台实机验收分别记录。卸载时须确认目录归属并保护其他实例的运行时密钥。详见[发布与更新](../releases.md)和[迁移与清理](../../apps/desktop/README.md#迁移和清理)。

## 哪些实际运行过

本页描述代码契约。已验证的平台、场景、未达预算的指标与尚未实测的安装流程分别见[当前状态](../STATUS.md)和[验收记录](../remediation-validation.md)。复查时分别记录应用版本、运行平台和安装方式、启用的插件、权限模式、沙箱后端、实际执行结果及失败原因。
