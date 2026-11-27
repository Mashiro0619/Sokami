# @sokami/desktop-native

桌面插件 `native` 提供 `ctx.native`：需要窗口的系统能力，即窗口控制、标题栏按钮区的颜色、系统主题、选择文件夹、打开链接、在文件管理器中显示、数据与日志目录的位置。它把渲染入口交来的 preload 桥转给其他桌面插件，并把“窗口是否最大化”“系统主题”这两个会变的值做成源。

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
    minimize(): Promise<void>;
    toggleMaximize(): Promise<void>;
    close(): Promise<void>;
    isMaximized(): Promise<boolean>;
    onMaximizedChange(listener: (maximized: boolean) => void): () => void;
    setTitleBarOverlay(colors: { color: string; symbolColor: string }): Promise<void>;   // 两个值都是 #rrggbb
  };
  theme: {
    system(): Promise<"light" | "dark">;
    onSystemChange(listener: (theme: "light" | "dark") => void): () => void;
    remember(resolved: "light" | "dark"): Promise<void>;   // 记进 window-state.json，下次启动时用作底色
  };
  fonts?: {
    list(): Promise<readonly SystemFont[]>;   // 枚举本机已安装字体族（Windows 经 GDI EnumFontFamiliesExW）
  };
  ide?: {
    detect(options?: { readonly refresh?: boolean }): Promise<readonly ExternalIde[]>;   // 检测本机已安装外部编辑器与终端
    open(request: OpenInIdeRequest): Promise<void>;                                       // 拉起外部编辑器打开工程或文件定位
  };
  dialog: {
    pickFolder(options: { title: string }): Promise<string | null>;   // 取消时是 null
    pickFiles?(options: { title: string; multiple?: boolean }): Promise<string[]>;
  };
  files?: {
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

`apply` 是异步的，两个源有了初值之后才提供服务：

1. 向桥登记两个监听：`bridge.window.onMaximizedChange` 与 `bridge.theme.onSystemChange`。本插件对每个事件只向桥登记这一个监听，撤销写在清理函数里。
2. 并行调用 `bridge.window.isMaximized()` 与 `bridge.theme.system()`，等两者都兑现。
3. 用查询的结果作两个源的初值。某个值在查询兑现之前已经收到过变化时，用最近一次变化的值，丢弃查询的结果。
4. 构造 `Service` 子类 `NativeService`（`new NativeService(ctx, …)`，构造函数里 `super(ctx, "native")`）。`apply` 返回，服务 `native` 在这一刻出现（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。

任何一个查询被拒绝时，`apply` 抛出那个错误，装配的结果是失败，渲染入口显示启动失败视图。

本插件要求 `apps/desktop`（preload 与主进程）做到下面几条，实现在 [`apps/desktop`](../../../apps/desktop/README.md)：

| 接口 | 要求 |
|---|---|
| 返回 Promise 的每个函数 | 主进程做完这件事之后兑现。主进程拒绝调用（来源或参数没有通过校验）时以 `Error` 拒绝 |
| `window.onMaximizedChange`、`theme.onSystemChange` | 每次变化按发生的先后调用一次监听，只传数据；返回的函数撤销这个监听，撤销之后不再调用它 |
| `window.isMaximized()`、`theme.system()` | 返回主进程此刻的值 |
| `dialog.pickFolder` | 用户选定时兑现为一个绝对路径，取消时兑现为 `null` |
| `paths()` | 应用的一次运行期间，返回的两个路径不变 |

## 服务

`ctx.native` 的方法与 `NativeBridge` 的函数一一对应，名字和分组都相同；另有三个只读的数据成员。

```ts
import type { Source } from "@sokami/store";

export interface NativeService {
  readonly appVersion: string;
  readonly maximized: Source<boolean>;
  readonly systemTheme: Source<"light" | "dark">;
  readonly window: NativeBridge["window"];
  readonly theme: NativeBridge["theme"];
  readonly dialog: NativeBridge["dialog"];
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
| `window.minimize()` | 最小化本窗口 | 无 |
| `window.toggleMaximize()` | 在最大化与还原之间切换 | 无 |
| `window.close()` | 关闭本窗口 | 无 |
| `window.isMaximized()` | 问主进程窗口此刻是否最大化 | `boolean` |
| `window.onMaximizedChange(listener)` | 最大化状态变化时调用 `listener` | 不是 Promise：返回撤销函数 |
| `window.setTitleBarOverlay({ color, symbolColor })` | 设置标题栏按钮区的底色与符号色，两个值都是 `#rrggbb` | 无 |
| `theme.system()` | 问主进程系统此刻是深色还是浅色 | `"light"` 或 `"dark"` |
| `theme.onSystemChange(listener)` | 系统主题变化时调用 `listener` | 不是 Promise：返回撤销函数 |
| `theme.remember(resolved)` | 请主进程把解析后的明暗记进 `window-state.json`，下次启动时用作窗口底色 | 无 |
| `fonts.list()` | 枚举本机已安装字体族，返回 `{ name, monospace, cjk }[]`（过滤 `@` 竖排变体并去重排序） | `readonly SystemFont[]` |
| `ide.detect(options?)` | 探测本机已安装外部 IDE 与 Windows Terminal（内存缓存，`refresh: true` 强制刷新） | `readonly ExternalIde[]` |
| `ide.open(request)` | 拉起选定编辑器或自定义命令打开目录或 `file[:line[:column]]`（Windows 自动剥离 `ELECTRON_RUN_AS_NODE`） | 无 |
| `dialog.pickFolder({ title })` | 打开系统的选择文件夹对话框，`title` 是对话框标题 | 选定的绝对路径；用户取消时是 `null` |
| `dialog.pickFiles({ title, multiple? })` | 打开系统的选择文件对话框（供输入区添加附件） | 选定的绝对路径数组；取消时为空数组 |
| `files.getPathForFile(file)` | 经 Electron `webUtils.getPathForFile` 解析拖放 `File` 对象的本机绝对路径 | 绝对路径字符串；无法解析时为空串 |
| `shell.openExternal(url)` | 用系统浏览器打开一个 `http:` 或 `https:` 地址 | 无 |
| `shell.showItemInFolder(path)` | 在系统的文件管理器里显示一个绝对路径 | 无 |
| `shell.openFolder(which)` | 打开根目录（`"root"`）、数据文件夹（`"data"`）或日志文件夹（`"logs"`） | 无 |
| `storage.inspectTarget(target)` | 检查候选数据根目录是否合法并给出目录内容状态与推荐模式 | `HomeTargetInspection` |
| `storage.changeHome(options)` | 由主进程弹系统原生确认框后，按迁移或切换模式更改数据根目录并重启应用 | `boolean`（用户取消时为 `false`） |
| `paths()` | 取根目录、数据目录、日志目录及来源，关于页显示用 | `{ root, data, logs, source }` |

除两个 `on…Change` 以外，每个方法都是原样转交：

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

`window.onMaximizedChange(listener)` 与 `theme.onSystemChange(listener)` 登记一个监听，返回撤销函数。

- 登记挂在调用方身上：调用方插件卸载时自动撤销，也可以提前调用返回的函数。撤销函数重复调用没有效果。
- 它们不各自向桥登记。收到桥的一次变化时，本插件先更新对应的源，再按登记的先后同步调用各插件的监听。所以监听运行时，`maximized` 或 `systemTheme` 的快照已经是新值。
- 监听只在变化时调用，登记时不补发当前值。要当前值就读源的快照。
- 一个监听抛错时记一条 `error`（`native listener failed`，带事件名 `maximized` 或 `systemTheme`、登记它的插件的 `name`、异常），其余监听照常调用。
- 新值与源的快照相同时，不更新源，也不调用监听。

要拿到调用方的上下文，`window` 与 `theme` 这两个分组在服务类上写成 getter：

```ts
// 示意：src/service.ts
export class NativeService extends Service {
  get window(): NativeBridge["window"] {
    const ctx = this.ctx;                                // 调用方的上下文
    const { bridge, maximizedListeners } = this.state;
    return {
      minimize: () => bridge.window.minimize(),
      // … 其余的函数同样转交
      onMaximizedChange: (listener) =>
        ctx.effect(() => {
          const entry = { listener, owner: ctx.fiber.name };
          maximizedListeners.add(entry);
          return () => maximizedListeners.delete(entry);
        }),
    };
  }
}
```

- 分组对象每次读取都是新建的，登记归读取它的那个插件。不把它保存起来留到下一次 `apply`，也不交给别的插件。
- `dialog` 与 `shell` 没有监听，是服务实例上的普通属性。

### 源

`ctx.native.maximized` 与 `ctx.native.systemTheme` 是两个源（[`Source`](../../../packages/store/README.md#source)）。

| 源 | 快照 | 何时变化 |
|---|---|---|
| `maximized` | `boolean`：本窗口此刻是否最大化 | 桥报告最大化状态变化时 |
| `systemTheme` | `"light"` 或 `"dark"`：系统此刻的明暗 | 桥报告系统主题变化时 |

- 服务出现时两个源已经有初值，读快照不需要等待。
- 源对象在本插件存活期间不变，可以直接交给渲染器。组件经注册项的 `inject` 返回的 `sources` 读它：`sources: { maximized: ctx.native.maximized }`，组件得到 `useMaximized()`（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。
- 通知方式是 `"sync"`，比较用 `Object.is`。
- 界面读源，不轮询 `window.isMaximized()` 与 `theme.system()`。这两个方法是直接问主进程的一次性查询，本插件用它们取初值。
- `systemTheme` 是系统的明暗，不是应用当前的明暗。应用用哪一种由桌面 [`theme`](../theme/README.md) 根据用户的设置和它决定。

### appVersion

`ctx.native.appVersion` 是应用的版本号，取自 `link.appVersion`，运行期间不变。关于页显示它；桌面 [`connection`](../connection/README.md) 握手时发给 Host 的 `client.version` 是同一个值。

## 界面

无。本插件不渲染任何东西，不往插槽注册，不注册命令。它的调用在界面上的结果由别处呈现：

| 看得见的结果 | 谁呈现 |
|---|---|
| 窗口最小化、最大化、还原、关闭；标题栏按钮区的颜色 | 操作系统与主进程 |
| 选择文件夹对话框、系统浏览器、文件管理器 | 操作系统 |
| 标题栏、关于页上的版本号与两个路径 | 桌面 [`shell`](../shell/README.md)，读 `appVersion`、`paths()`。最大化与还原的图标是系统画的，`shell` 不读 `maximized` |
| 跟随系统的明暗 | 桌面 [`theme`](../theme/README.md)，读 `systemTheme` |
| 链接没有打开、文件夹没有显示时的提示 | 发起调用的桌面插件 |

## 状态

本插件拥有的状态都在内存里，挂在 `apply` 的闭包和服务实例上，页面重新加载后从头建立。它不写设置键，不落盘。

| 状态 | 形式 | 说明 |
|---|---|---|
| 窗口是否最大化 | `Source<boolean>`，用 [`createStore`](../../../packages/store/README.md#createstore) 建 | 主进程的值的镜像 |
| 系统主题 | `Source<"light" \| "dark">`，同上 | 主进程的值的镜像 |
| 两张监听表 | 每个事件一个集合，每项是监听和登记它的插件的 `name` | 各项随登记它的插件卸载而移除 |
| `appVersion` | 字符串 | 来自链接 |

- 这两个值以主进程为准，本插件只在桥报告变化时更新，不根据“刚调用了 `toggleMaximize()`”预先修改。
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
- `apply` 等两个查询都兑现才提供服务；两个源的初值是查询的结果；查询兑现之前到达的变化优先。
- 任何一个查询被拒绝时 `apply` 抛出那个错误。
- 桥报告变化后源的快照更新、订阅者被通知；新值与旧值相同时不通知。
- `on…Change`：监听按登记的先后被调用，调用时源已经是新值；撤销之后不再被调用；调用方插件卸载时自动撤销；一个监听抛错不影响其余，并记下登记它的插件的 `name`。
- 本插件卸载后，桥上的两个监听已撤销。

preload 与主进程一侧（来源的核对、参数的校验、对话框与窗口的实际行为）不在这里测试，靠人工操作确认，清单在 [`apps/desktop`](../../../apps/desktop/README.md)。

## 限制与后续

- v0.1 只有 `NativeBridge` 列出的这些能力。没有打开或保存文件的对话框、系统通知、剪贴板的封装、托盘。
- 新增一项系统能力时，在同一次改动里改 preload、主进程的校验、`NativeBridge`、`NativeService` 与本页（[新行为放在哪](../../../docs/architecture.md#新行为放在哪)）。
- 每个窗口有自己的页面和自己的 `ctx.native`，它只能操作本窗口。
- 本插件是桌面专用的。Android 上需要系统界面的能力由 Android 界面一侧自己实现，不经这个包。
