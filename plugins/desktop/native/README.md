# @sokami/desktop-native

桌面插件 `native` 提供 `ctx.native`：需要窗口的系统能力，即窗口焦点与闪烁、标题栏按钮区的颜色、系统主题、系统通知、字体与 IDE 探测、对话框、打开链接、在文件管理器中显示、数据与日志目录的位置。它把渲染入口交来的 preload 桥转给其他桌面插件，并把“系统主题”做成源（窗口最小化/最大化/关闭由 Windows 原生 `titleBarOverlay` 处理）。

- 包名 `@sokami/desktop-native`，导出的 `name` 是 `native`，提供的服务是 `native`。
- 挂载：不在 `profiles/desktop/desktop.ts` 的清单里，由渲染入口（`apps/desktop` 的 `src/renderer`）固定挂载，排在最前。不导出 `Config`。
- 依赖的服务：无，`inject` 为空。不消费任何 Host 协议。
- 依赖的库：[`@sokami/store`](../../../packages/store/README.md)（`Source`、`createStore`）。不导入 React，不接触 DOM。
- 使用者：桌面 [`shell`](../shell/README.md) 与 [`theme`](../theme/README.md)（窗口控制、标题栏按钮区、系统主题、关于页），桌面 [`projects`](../projects/README.md)（选择文件夹、在文件管理器中显示），桌面 [`conversation`](../conversation/README.md)（打开链接）。
- 主进程怎样核对来源、校验每个接口的参数，在[安全](../../../docs/subsystems/security.md#preload-接口)与 [`apps/desktop`](../../../apps/desktop/README.md)；本页写 `ctx.native` 的接口和它保证的行为。

## 挂载

渲染入口把一个链接对象作为 `apply` 的第二个参数交进来。本插件只经它使用 preload 桥，自己不读 `window.sokami`；别的桌面插件只经 `ctx.native` 使用这些能力。

```ts
// @sokami/desktop-native 导出；NativeBridge 由 apps/desktop 的 preload 实现
export interface NativeLink {
  readonly appVersion: string;                           // 入口传入 window.sokami.boot.appVersion
  readonly bridge: NativeBridge;                         // 入口传入 window.sokami.native
}

export interface NativeBridge {
  window: {
    isFocused(): Promise<boolean>;
    onFocusChange(listener: (focused: boolean) => void): () => void;
    flashFrame(flash: boolean): Promise<void>;
    setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;   // 两个值都是 #rrggbb
  };
  theme: {
    system(): Promise<"light" | "dark">;
    onSystemChange(listener: (theme: "light" | "dark") => void): () => void;
    remember(resolved: "light" | "dark"): Promise<void>;   // 记进 window-state.json，下次启动时用作底色
  };
  fonts: {
    list(): Promise<readonly SystemFont[]>;   // 枚举本机已安装字体族（Windows 经 GDI EnumFontFamiliesExW）
  };
  ide: {
    detect(options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]>;   // 检测本机已安装外部编辑器与终端
    open(request: OpenInIdeRequest): Promise<void>;                                       // 拉起外部编辑器打开工程或文件定位
  };
  dialog: {
    pickFolder(options: { title: string }): Promise<string | null>;   // 取消时是 null
    pickFiles(options: PickFilesOptions): Promise<string[]>;
    saveTextFile(options: SaveTextFileOptions): Promise<string | null>;
  };
  notifications: {
    claim(eventKey: string, visible: boolean, flash: boolean): Promise<boolean>;
    show(payload: NativeNotificationPayload): Promise<boolean>;
    onClicked(listener: (event: NativeNotificationClickEvent) => void): () => void;
  };
  files: {
    getPathForFile(file: File): string;   // Electron 45 webUtils.getPathForFile
  };
  shell: {
    openExternal(url: string): Promise<void>;
    showItemInFolder(path: string): Promise<void>;
    openFolder(which: "root" | "data" | "logs"): Promise<void>;
  };
  storage: {
    inspectTarget(target: string): Promise<HomeTargetInspection>;
    changeHome(options: ChangeHomeOptions): Promise<boolean>;   // 取消原生确认框时是 false
  };
  paths(): Promise<NativePaths>;
}

export const name = "native";
export function apply(ctx: Context, link: NativeLink): Promise<void>;
```

`apply` 是异步的，`systemTheme` 源有了初值之后才提供服务：

1. 向桥登记 `bridge.theme.onSystemChange` 与 `bridge.notifications.onClicked`。本插件对每个事件只向桥登记这一个监听，撤销写在清理函数里。
2. 调用 `bridge.theme.system()` 等待兑现。
3. 用查询结果作 `systemTheme` 源初值；若查询期间已收到变化事件，则以最新变化为准。
4. 构造 `Service` 子类 `NativeService` 并提供 `native` 服务（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。

任何一个查询被拒绝时，`apply` 抛出那个错误，装配的结果是失败，渲染入口显示启动失败视图。

本插件要求 `apps/desktop`（preload 与主进程）做到下面几条，实现在 [`apps/desktop`](../../../apps/desktop/README.md)：

| 接口 | 要求 |
|---|---|
| 返回 Promise 的每个函数 | 主进程做完这件事之后兑现。主进程拒绝调用（来源或参数没有通过校验）时以 `Error` 拒绝 |
| `theme.onSystemChange`、`notifications.onClicked` | 每次变化或点击按发生的先后调用一次监听，只传数据；返回的函数撤销这个监听，撤销之后不再调用它 |
| `theme.system()` | 返回主进程此刻的系统明暗值 |
| `dialog.pickFolder` | 用户选定时兑现为一个绝对路径，取消时兑现为 `null` |
| `paths()` | 应用的一次运行期间，返回的两个路径不变 |

## 服务

`ctx.native` 的方法与 `NativeBridge` 的函数一一对应，名字和分组都相同（`theme` 不再对外转发 `onSystemChange`，改经 `systemTheme` 源订阅）；另有 `appVersion` 与 `systemTheme` 两个只读数据成员。

```ts
import type { Source } from "@sokami/store";

export interface NativeService {
  readonly appVersion: string;
  readonly systemTheme: Source<"light" | "dark">;
  readonly window: NativeBridge["window"];
  readonly theme: Pick<NativeBridge["theme"], "system" | "remember">;
  readonly fonts: NativeBridge["fonts"];
  readonly ide: NativeBridge["ide"];
  readonly dialog: NativeBridge["dialog"];
  readonly notifications: NativeBridge["notifications"];
  readonly files: NativeBridge["files"];
  readonly shell: NativeBridge["shell"];
  readonly storage: NativeBridge["storage"];
  paths(): Promise<NativePaths>;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    native: NativeService;
  }
}
```

### 方法

| `ctx.native` 的方法 | 做什么 | 兑现为 |
|---|---|---|
| `browser.setViewport(request)` | 同步本窗口内置浏览器的位置与遮挡状态，遮挡时可请求静态帧 | 有可用帧时一并返回 `snapshotTabId`、`snapshotNavigationRevision` 和 `snapshotDataUrl` |
| `browser.focusView(tabId)` | 将焦点移到本窗口挂载的浏览器视图 | 无 |
| `window.onFocusChange(listener)` | 接收当前系统窗口的激活与失活通知，参数为 `boolean` | 取消订阅函数 |
| `window.isFocused()` | 查询主进程本窗口此刻是否有焦点 | `boolean` |
| `window.flashFrame(flash)` | 闪烁或停止闪烁任务栏图标 | 无 |
| `window.setTitleBarOverlay({ color, symbolColor })` | 设置标题栏按钮区的底色与符号色，两个值都是 `#rrggbb` | 无 |
| `theme.system()` | 问主进程系统此刻是深色还是浅色 | `"light"` 或 `"dark"` |
| `theme.remember(resolved)` | 请主进程把解析后的明暗记进 `window-state.json`，下次启动时用作窗口底色 | 无 |
| `fonts.list()` | 枚举本机已安装字体族，返回 `{ name, monospace, cjk }[]`（过滤 `@` 竖排变体并去重排序） | `readonly SystemFont[]` |
| `ide.detect(options?)` | 探测本机已安装外部 IDE 与 Windows Terminal（内存缓存，`refresh: true` 强制刷新） | `readonly ExternalIde[]` |
| `ide.open(request)` | 拉起选定编辑器或自定义命令打开目录或 `file[:line[:column]]`（Windows 自动剥离 `ELECTRON_RUN_AS_NODE`） | 无 |
| `dialog.pickFolder({ title })` | 打开系统的选择文件夹对话框，`title` 是对话框标题 | 选定的绝对路径；用户取消时是 `null` |
| `dialog.pickFiles({ title, multiple?, filters? })` | 打开系统的选择文件对话框（供输入区添加附件、本地技能文件导入等） | 选定的绝对路径数组；取消时为空数组 |
| `dialog.saveTextFile(options)` | 打开系统保存文本文件对话框并写出内容 | 选定的绝对路径；取消时为 `null` |
| `notifications.claim(eventKey, visible, flash)` | 窗口上报某次事件的目标会话能否看到、是否请求任务栏闪烁。主进程从发送者确认窗口身份，统一决定是否闪烁与由哪个窗口提醒 | `boolean`，只有收到 `true` 的窗口可以播放提示音并调用 `show` |
| `notifications.show(payload)` | 发送系统原生通知。用户主动测试通知可直接调用 | `boolean`（是否已展示） |
| `notifications.onClicked(listener)` | 订阅系统通知点击事件（随调用方插件卸载自动撤销） | 撤销函数 `() => void` |
| `files.getPathForFile(file)` | 经 Electron `webUtils.getPathForFile` 解析拖放 `File` 对象的本机绝对路径 | 绝对路径字符串；无法解析时为空串 |
| `shell.openExternal(url)` | 用系统浏览器打开一个 `http:` 或 `https:` 地址 | 无 |
| `shell.showItemInFolder(path)` | 在系统的文件管理器里显示一个绝对路径 | 无 |
| `shell.openFolder(which)` | 打开根目录（`"root"`）、数据文件夹（`"data"`）或日志文件夹（`"logs"`） | 无 |
| `storage.inspectTarget(target)` | 检查候选数据根目录是否合法并给出目录内容状态与推荐模式 | `HomeTargetInspection` |
| `storage.changeHome(options)` | 由主进程弹系统原生确认框后，按迁移或切换模式更改数据根目录并重启应用 | `boolean`（用户取消时为 `false`） |
| `paths()` | 取根目录、数据目录、日志目录及来源，关于页显示用 | `{ root, data, logs, source }` |

除 `notifications.onClicked` 以外，每个方法都是原样转交：

- 参数不校验、不转换，直接交给桥上同名的函数；校验在主进程，每个接口的规则见 [preload 接口](../../../docs/subsystems/security.md#preload-接口)。
- 返回的就是桥给的 Promise。主进程拒绝调用时它被拒绝，本插件不包装、不重试、不记日志。
- 结果不缓存，每次调用都到主进程。
- 调用不随调用方插件的卸载而取消：已经打开的对话框照常等用户操作，结果没有人接收。
- 窗口控制与对话框的作用对象是本窗口，由主进程从调用的来源确定，方法没有窗口参数。

调用方怎样对待拒绝：

- `shell.openExternal` 与 `shell.showItemInFolder` 的参数可以来自模型的输出或磁盘上的数据，不符合规则是预期之内的失败。调用方接住拒绝，在自己的界面上说明没有打开。
- 其余方法的参数由界面代码自己给出，被拒绝说明代码有缺陷。调用方记一条 `error`，不为它准备专门的文案。
- `dialog.pickFolder` 返回的路径本插件不检查。界面把它交给 Host 的 `project/add`，由 Host 校验。

### 监听

`notifications.onClicked(listener)` 登记一个通知点击监听，返回撤销函数（系统主题变化统一经 `ctx.native.systemTheme` 源订阅，不对外暴露 `theme.onSystemChange`）。

- 登记挂在调用方身上：调用方插件卸载时自动撤销，也可以提前调用返回的函数。撤销函数重复调用没有效果。
- 插件不各自向桥登记。`native` 只向桥登记一次 `notifications.onClicked`，收到事件后按登记先后同步调用各插件监听。
- 一个监听抛错时记一条 `error`（`native listener failed`，带事件名 `notificationClicked`、登记它的插件的 `name`、异常），其余监听照常调用。

要拿到调用方的上下文，`notifications` 分组在服务类上写成 getter：

```ts
// 示意：src/service.ts
export class NativeService extends Service {
  get notifications(): NativeBridge["notifications"] {
    const ctx = this.ctx;                                // 调用方的上下文
    const { bridge, notificationClickListeners } = this.state;
    return {
      claim: (eventKey, visible, flash) => bridge.notifications.claim(eventKey, visible, flash),
      show: (payload) => bridge.notifications.show(payload),
      onClicked: (listener) =>
        ctx.effect(() => {
          const entry = { listener, owner: ctx.fiber.name };
          notificationClickListeners.add(entry);
          return () => notificationClickListeners.delete(entry);
        }),
    };
  }
}
```

- `notifications` 分组对象每次读取都是新建的，登记归读取它的那个插件。不把它保存起来留到下一次 `apply`，也不交给别的插件。
- `window`、`theme`、`fonts`、`ide`、`dialog`、`files`、`shell`、`storage` 没有监听，是服务实例上的普通属性。

### 源

`ctx.native.systemTheme` 是一个只读源（[`Source`](../../../packages/store/README.md#source)）。

| 源 | 快照 | 何时变化 |
|---|---|---|
| `systemTheme` | `"light"` 或 `"dark"`：系统此刻的明暗 | 桥报告系统主题变化时 |

- 服务出现时 `systemTheme` 已经有初值，读快照不需要等待。
- 源对象在本插件存活期间不变，可以直接交给渲染器。组件经注册项的 `inject` 返回的 `sources` 读它（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。
- 通知方式是 `"sync"`，比较用 `Object.is`。
- 界面读源，不轮询 `theme.system()`；该方法是直接问主进程的一次性查询，本插件用它取初值。
- `systemTheme` 是系统的明暗，不是应用当前的明暗。应用用哪一种由桌面 [`theme`](../theme/README.md) 根据用户的设置和它决定。

### appVersion

`ctx.native.appVersion` 是应用的版本号，取自 `link.appVersion`，运行期间不变。关于页显示它；桌面 [`connection`](../connection/README.md) 握手时发给 Host 的 `client.version` 是同一个值。

## 界面

无。本插件不渲染任何东西，不往插槽注册，不注册命令。它的调用在界面上的结果由别处呈现：

| 看得见的结果 | 谁呈现 |
|---|---|
| 窗口最小化、最大化、还原、关闭；标题栏按钮区的颜色 | 操作系统与主进程 |
| 选择文件夹对话框、系统浏览器、文件管理器 | 操作系统 |
| 标题栏、关于页上的版本号与目录路径 | 桌面 [`shell`](../shell/README.md)，读 `appVersion`、`paths()`；窗口最小化/最大化/关闭按钮由系统原生绘制 |
| 跟随系统的明暗 | 桌面 [`theme`](../theme/README.md)，读 `systemTheme` |
| 链接没有打开、文件夹没有显示时的提示 | 发起调用的桌面插件 |

## 状态

本插件拥有的状态都在内存里，挂在 `apply` 的闭包和服务实例上，页面重新加载后从头建立。它不写设置键，不落盘。

| 状态 | 形式 | 说明 |
|---|---|---|
| 系统主题 | `Source<"light" \| "dark">`，用 [`createStore`](../../../packages/store/README.md#createstore) 建 | 主进程的值的镜像 |
| 通知点击监听表 | 一个集合，每项是监听和登记它的插件的 `name` | 各项随登记它的插件卸载而移除 |
| `appVersion` | 字符串 | 来自链接 |

- `systemTheme` 以主进程为准，本插件只在桥报告变化时更新。
- `window-state.json`（窗口的位置、大小、上次的明暗）归主进程，本插件只经 `theme.remember()` 请它记下明暗（[`apps/desktop`](../../../apps/desktop/README.md)）。
- 本插件拥有的资源是向桥登记的两个监听，卸载时在清理函数里撤销。

## 配置

无。本插件不导出 `Config`，`apply` 的第二个参数是[挂载](#挂载)一节的 `NativeLink`；没有设置键。

## 验证过的行为

监听的归属依赖 Cordis 的下面几条行为，它们在 `@deepseek-ai/cordis` 4.1.0、Node 26.13.1 上实际运行过：

- 分组是服务实例上的普通属性时，分组的方法里拿不到调用方的上下文（`this.ctx` 是 `undefined`）；改用提供者自己的上下文登记，调用方卸载之后这项登记还在。
- 分组是服务类上的 getter 时，getter 里的 `this.ctx.fiber.name` 是调用方插件的 `name`；用这个上下文的 `effect` 登记的监听，在调用方卸载时被撤销。
- getter 每次读取返回新的对象；服务实例上的数据属性每次读到的是同一个对象，所以两个源是稳定的。

## 测试

本插件不接触 DOM，也不读全局对象，整个包在 Node 里用一个假的桥测试（[测试](../../../docs/testing.md)）。假的桥记录每次调用的参数，由测试决定各个 Promise 何时兑现或拒绝，并能触发两种变化。覆盖：

- 每个转交的方法调用桥上同名的函数一次，参数相同，返回同一个 Promise；桥拒绝时调用方得到同一个错误。
- `apply` 等 `theme.system()` 兑现才提供服务；`systemTheme` 的初值是查询的结果；查询兑现之前到达的变化优先。
- 查询被拒绝时 `apply` 抛出那个错误。
- 桥报告主题变化后 `systemTheme` 快照更新、订阅者被通知；新值与旧值相同时不通知。
- `notifications.onClicked`：监听按登记先后被调用；撤销之后不再被调用；调用方插件卸载时自动撤销；一个监听抛错不影响其余，并记下登记它的插件的 `name`。
- 本插件卸载后，桥上的两个监听（`theme.onSystemChange` 与 `notifications.onClicked`）已撤销。

preload 与主进程一侧（来源的核对、参数的校验、对话框与窗口的实际行为）不在这里测试，靠人工操作确认，清单在 [`apps/desktop`](../../../apps/desktop/README.md)。

## 限制与后续

- `NativeBridge` 仅暴露上表列出的系统能力，不包含托盘与剪贴板封装（剪贴板在渲染进程使用 `navigator.clipboard`）。
- 新增一项系统能力时，在同一次改动里改 preload、主进程的校验、`NativeBridge`、`NativeService` 与本页（[新行为放在哪](../../../docs/architecture.md#新行为放在哪)）。
- 每个窗口有自己的页面和自己的 `ctx.native`，它只能操作本窗口。
- 本插件是桌面专用的。Android 上需要系统界面的能力由 Android 界面一侧自己实现，不经这个包。

`dialog.saveTextFile` 支持 `createOnly: true`。工作副本另存时采用独占创建，目标已经存在会返回错误，原文件保持不变。

`window.updateDirtyDocuments` 通知主进程本窗口是否有未保存代码。`onDocumentClose` 与 `replyDocumentClose` 处理按窗口、项目或会话限定范围的关闭检查。主进程只接收文件路径及处理结果。每次询问和确认分别使用请求 ID，并按检查批次复核文档修订。`prepareDocumentRemoval` 返回 `false` 时禁止继续移除。

已在[会话删除窗口](../sessions/README.md#删除会话)选择保存时，`prepareDocumentRemoval({ sessionId, saveOnly: true })` 仅保存该会话的工作副本，不再询问是否放弃。返回成功只表示保存检查通过，删除权限仍由 Host 单独核对。

`storage.inspectTarget` 的成功结果使用 `empty` 或 `has_sokami_data` 分类。`dedicatedSubdirectory` 表示目标是为所选普通目录准备的新子目录，确认与提交都应使用返回的 `target`。`canRemoveOld` 为真且用户明确选择时，迁移请求才能设置 `removeOld`。详见[迁移和清理](../../../apps/desktop/README.md#迁移和清理)。

更新状态区分 NSIS、便携版、绿色版、macOS、Linux 和开发环境。`unsupported` 或 `error` 带 `downloadPageUrl` 时可打开配置的发布页，只有 `available.canAutoInstall` 为真时展示应用内下载。详见[发布与更新](../../../docs/releases.md)。
