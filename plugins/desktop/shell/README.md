# @sokami/desktop-shell

桌面 GUI 插件 `shell` 是窗口框架。它往 `root` 插槽注册整个窗口的界面：标题栏、侧栏容器、主区容器与全局浮层出口；决定显示哪个顶层视图；执行窄窗规则；声明其他插件往里放内容的八个插槽（含全局模态浮层 `shell.overlay`）。全窗口只有一份的三样东西也归它：与后台进程断开时的提示条、全应用唯一的 Toaster、设置里的关于页。

- 包 `@sokami/desktop-shell`，目录 `plugins/desktop/shell`，导出的 `name` 是 `"shell"`。
- 依赖的服务：`slots`、`i18n`、`commands`、`host`、`native`。保存侧栏状态的那一部分另外依赖 `settings`，它是一个子插件，见[状态](#状态)。
- 提供的服务：`ctx.shell`，当前的顶层视图与切换。
- 消费的 Host 协议：无。它自己不发 RPC 请求，也不订阅通知：两个设置键经桌面的 `ctx.settings` 读写，连接状态读 `ctx.host.connection`。
- 插槽、组件拿数据的通道、命令的模型见[桌面 GUI](../../../docs/subsystems/desktop-gui.md)；颜色、间距、基础组件见[桌面视觉系统](../../../packages/ui-desktop/README.md)；这一组插件共同的规则见[桌面插件规则](../AGENTS.md)。
- 窗口本身属于 [`apps/desktop`](../../../apps/desktop/README.md)：窗口的大小与位置及其记忆、`titleBarOverlay`、应用菜单、启动视图与启动失败视图。本页只写窗口里面的框架。

## 服务

`ctx.shell` 让别的桌面插件读到当前的顶层视图、切换它，并读到侧栏此刻是否显示着。除此之外 `shell` 不向别的插件提供运行时接口：往它的区域放界面经[插槽](#插槽)，开关侧栏经命令 `shell.toggleSidebar`。

```ts
// 示意：@sokami/desktop-shell 的导出
import type { Source } from "@sokami/store";

export type ShellView = "workbench" | (string & {});

export interface ShellService {
  readonly view: Source<ShellView>;
  readonly sidebarVisible: Source<boolean>;
  showView(view: ShellView): void;
}

declare module "@deepseek-ai/cordis" {
  interface Context {
    shell: ShellService;
  }
}
```

| 成员 | 行为 |
|---|---|
| `view` | 当前顶层视图的源（[`Source`](../../../packages/store/README.md#source)），快照是 `"workbench"` 或 `"settings"`。`apply` 结束时是 `"workbench"`：应用每次启动都从工作台开始，这个值不保存 |
| `sidebarVisible` | 侧栏此刻是否显示着的源：停靠着或浮层打开着时是 `true`，隐藏时是 `false`（三种显示方式见[窄窗](#窄窗)）。它不随顶层视图变化：设置视图盖住工作台时保持原值 |
| `showView(view)` | 同步切换顶层视图。与当前视图相同时什么也不做，也不通知订阅者。离开工作台时先收回侧栏浮层 |

- 两个源都由 `@sokami/store` 的 `createStore` 建立，通知方式是 `"sync"`，值没有变化时不通知。源对象在本插件存活期间不变，可以直接放进命令的 `watch` 或注册项的 `sources`。
- 谁调用 `showView`：桌面 [`settings`](../settings/README.md) 的命令 `settings.open` 调用 `showView("settings")`，`settings.close` 调用 `showView("workbench")`；桌面 [`sessions`](../sessions/README.md) 的 `sessions.new`、`sessions.open` 在设置视图里执行时先调用 `showView("workbench")`。
- 谁读 `view`：可用条件与视图有关的命令把它放进自己的 `watch`。各 README 里的“工作台视图里”指快照是 `"workbench"`（`composer.stop`、`composer.focus`、`conversation.copyLastReply`、`shell.toggleSidebar`），“当前是设置视图”指快照是 `"settings"`（`settings.close`）。
- 谁读 `sidebarVisible`：可用条件要求侧栏显示着的命令（`sessions.rename`）。别的插件不靠设置键 `view.shell.sidebarCollapsed` 判断侧栏是否显示着：窄窗时侧栏的显示与这个键无关。
- `showView` 不检查这个键在 `shell.view` 里有没有注册者。没有注册者时视图区显示[后备内容](#声明)，状态不回退。
- `ShellView` 的两个值就是 `shell.view` 的两个键。新增一个顶层视图时，在同一次改动里给这个类型加一个值、给 `shell.view` 加一个注册者、改本页。
- 使用者把 `shell` 写进 `inject`。桌面 `settings` 也在其中，所以 `shell` 自己的 `inject` 里没有 `settings`：用到 `ctx.settings` 的只有保存侧栏状态的子插件（见[状态](#状态)）。
- 服务怎样挂载见[插件体系](../../../docs/subsystems/plugins.md#服务)。

## 界面

### 分区与尺寸

窗口从上到下是标题栏、断开提示条（只在与后台进程断开时出现）、视图区。视图区里是当前的顶层视图；工作台视图分成左边的侧栏和右边的主区。窗口本身不滚动：框架占满视口，溢出隐藏，滚动只发生在各区域内部。

```text
┌──────────────────────────────────────────────────────────────────┐
│ [start]            可拖动区域            [end] │ 系统按钮区 - □ x │  标题栏 32px
├──────────────────────────────────────────────────────────────────┤
│ 断开提示条（与后台进程断开时才有）                               │
├─────────────────┬────────────────────────────────────────────────┤
│ sidebar.top     │                                                │
├─────────────────┤                                                │
│ sidebar.section │                 workbench.main                 │  视图区
│ （滚动）        │                                                │
├─────────────────┤                                                │
│ sidebar.bottom  │                                                │
└─────────────────┴────────────────────────────────────────────────┘
  侧栏 260px（200–420px）                主区
```

尺寸都是 CSS 像素，显示缩放之后的结果。颜色只用 `@sokami/ui-desktop` 的语义令牌，本页提到三个：`--sidebar`（标题栏与侧栏的底色）、`--background`（主区的底色）、`--border`（分隔线），取值在[桌面视觉系统](../../../packages/ui-desktop/README.md)。

| 项 | 取值 | 说明 |
|---|---|---|
| 窗口最小尺寸 | 720 × 480 | 由 `apps/desktop` 建窗口时设置；本页的布局在这个尺寸下不破裂 |
| 标题栏高度 | 32px | 与 `titleBarOverlay` 的高度相同，两处一起改 |
| 主区最小宽度 | 380px | `MAIN_MIN_WIDTH`；右侧工作台在可用宽度不足时自动转入窄窗抽屉（`asideOverlay` / `asideOverlayOpen`） |
| 系统按钮区 | 位置与宽度取 CSS 环境变量 `titlebar-area-*`；取不到时按右侧 138px | 见[标题栏](#标题栏) |
| 侧栏宽度 | 默认 260px，可调范围 200–420px，整数 | 存成设置键 `view.shell.sidebarWidth` |
| 调整手柄 | 可操作的宽度 8px，中线压在侧栏的右边线上 | 键盘每次 16px |
| 窄窗阈值 | 视口宽度小于 900px | `matchMedia("(min-width: 900px)")` 不成立 |
| 侧栏三个区的内边距 | 8px | 分组区域的上内边距是 0 |
| 断开提示条 | 最小高度 40px，占满窗口宽度 | 内容换行时变高，把视图区往下推 |
| 主区最小宽度 | 480px | 窗口 900px、侧栏 420px 时；窗口更窄时侧栏不再占位，主区等于窗口宽度，最小 720px |

各区域归谁：

| 区域 | 容器归谁 | 里面的内容归谁 |
|---|---|---|
| 标题栏 | `shell` | `shell.titlebar.start`、`shell.titlebar.end` 的注册者 |
| 系统按钮区 | 操作系统与 `apps/desktop`；颜色由桌面 [`theme`](../theme/README.md) 同步 | 最小化、最大化或还原、关闭三个原生按钮 |
| 断开提示条 | `shell` | `shell` |
| 侧栏 | `shell` | `workbench.sidebar.top`、`workbench.sidebar.section`、`workbench.sidebar.bottom` 的注册者 |
| 主区 | `shell` | `workbench.main` 的注册者 |
| 设置视图 | `shell` 只给出视图区 | 桌面 `settings` 的框架与目录；各页归注册它的插件 |
| toast | `shell` 挂载 Toaster | 发消息的插件 |

### 标题栏

标题栏高 32px，占满窗口宽度，背景 `--sidebar`，不显示文字。它与侧栏同色、之间没有分隔线；它们与主区之间各有一条 1px 的 `--border`。

- 从左到右：`shell.titlebar.start` 的条目、空白、`shell.titlebar.end` 的条目、给系统按钮留出的区域。左内边距 12px（`pl-3`，与侧栏行图标对齐），条目之间相隔 4px，垂直居中。
- 整条标题栏是可拖动区域（`-webkit-app-region: drag`），并且不能选中文字。两个插槽的出口容器整体是 `no-drag`，注册进来的控件不用自己处理拖动区域。
- 系统按钮区不放任何内容。标题栏的内容限制在 `env(titlebar-area-x)`、`env(titlebar-area-width)` 给出的范围里：右内边距是 `calc(100vw - env(titlebar-area-x, 0px) - env(titlebar-area-width, calc(100vw - 138px)))`。这组环境变量来自 Electron 文档对 `titleBarOverlay` 的说明（设置它之后页面可以使用 Window Controls Overlay 的环境变量），本项目的探针没有运行过这一项：变量是否存在、数值与三个按钮的实际宽度是否一致，实现时在真机上确认。
- 双击可拖动区域最大化或还原、右键出现系统菜单、拖到屏幕边缘贴靠，都是系统对可拖动区域的行为，`shell` 不处理。
- `shell` 不画最小化、最大化、关闭按钮：三个按钮由系统 `titleBarOverlay` 原生绘制，最大化与还原的图标由系统切换；框架在最大化与还原两种状态下的布局相同。
- 菜单栏不显示。应用菜单只为保留编辑类快捷键而存在，见 [`apps/desktop`](../../../apps/desktop/README.md)。
- 系统按钮区的底色与符号色不归 `shell`：桌面 `theme` 在主题变化时调用 `ctx.native.window.setTitleBarOverlay()`，底色取与标题栏背景相同的令牌。

v0.1 的标题栏里只有一个控件：`shell` 自己注册到 `shell.titlebar.start` 的侧栏开关。

| 项 | 规则 |
|---|---|
| 外观 | 28 × 28px 的图标按钮，图标是 Lucide 的 `PanelLeft` |
| 何时可用 | 按钮始终显示。命令 `shell.toggleSidebar` 不可用时（非工作台顶层视图）它禁用并留在原位，提示换成“当前视图没有侧栏”。可用与否取自 `ctx.commands.state("shell.toggleSidebar")` 的 `enabled` |
| 点击 | 调用注入的回调，回调执行命令 `shell.toggleSidebar` |
| 可访问的名称 | 侧栏显示着时是“收起侧栏”，没有显示时是“展开侧栏”；带 `aria-expanded` 与 `aria-controls`（指向侧栏容器） |
| 提示 | 悬停或聚焦时显示名称与键位。键位取自 `ctx.commands.state("shell.toggleSidebar")` 的 `keys`，不写死 |

### 侧栏

侧栏在工作台视图的左边，背景 `--sidebar`，容器是带名称“侧栏”的 `nav`。它从上到下分三个区，每个区是一个有序列表插槽：

| 区 | 插槽 | 布局 |
|---|---|---|
| 顶部 | `workbench.sidebar.top` | 固定在上方，不滚动。条目纵向排列，相隔 4px。没有条目时这个区不占高度 |
| 分组区域 | `workbench.sidebar.section` | 占满剩余高度，纵向滚动。条目纵向排列，相隔 16px。滚动条用 `@sokami/ui-desktop` 的细覆盖式样式，不占布局宽度 |
| 底部 | `workbench.sidebar.bottom` | 固定在下方，不滚动。条目纵向排列，相隔 4px。没有条目时这个区不占高度 |

- 分组区域的内容被顶部遮住时（滚动位置大于 0），顶部与分组区域之间出现一条 1px 的 `--border`；内容被底部遮住时，底部上方同样出现一条。内容没有被遮住时不画线。
- 每个条目占满侧栏的内容宽度（侧栏宽度减去左右各 8px）。条目内部的行高、截断、选中样式归注册者。
- 侧栏有三种显示方式：停靠（占据布局宽度）、隐藏、浮层（见[窄窗](#窄窗)）。在三者之间切换时，三个插槽里的组件不重新挂载：分组区域的滚动位置和各组件的局部状态保留。做法是侧栏容器始终在文档里，隐藏时带 `inert`，不用 `display: none`。
- 停靠与隐藏之间的过渡用 `@sokami/ui-desktop` 的标准过渡（150ms、`ease-out`）；系统设置了“减少动效”时没有过渡。

调整宽度：

| 操作 | 结果 |
|---|---|
| 按住手柄拖动 | 侧栏宽度跟随指针，限制在 200–420px，取整。拖动期间宽度只是组件自己的局部状态，不写设置；全窗口的光标是 `col-resize`，不能选中文字，过渡关闭 |
| 松开 | 宽度与拖动前不同时，调用注入的回调一次：更新视图 store，写一次 `view.shell.sidebarWidth` |
| 拖动中按 `Esc`，或指针被系统取消（`pointercancel`） | 回到拖动前的宽度，不写设置 |
| 双击手柄 | 回到 260px，写一次设置 |
| 焦点在手柄上按 `←`、`→` | 每次减少、增加 16px，限制在范围内；每次按键写一次设置 |
| 焦点在手柄上按 `Home`、`End` | 变为 200px、420px，写一次设置 |

- 手柄是 `role="separator"` 的可聚焦元素，带 `aria-orientation="vertical"`、`aria-valuemin="200"`、`aria-valuemax="420"`、`aria-valuenow`，名称是“调整侧栏宽度”。它处理了的按键调用 `preventDefault()`，不会再分发成命令（[按键先归控件](../../../docs/subsystems/desktop-gui.md#命令与快捷键)）。
- 平时手柄只显示侧栏与主区之间那条 1px 的线；悬停、拖动、有键盘焦点时显示 2px 的强调线。
- 手柄只在侧栏停靠时存在。侧栏隐藏或以浮层显示时不能调整宽度。

### 主区

主区是工作台视图里侧栏右边的全部空间，背景 `--background`，由统一工作区容器承接上边 1px `--border`；侧栏停靠时补左边 1px `--border` 与左上角 `rounded-tl-xl` 圆角（透出外框 `--sidebar` 底色，调整手柄从圆角下方起算），侧栏收起或窄窗浮层时不加左边线与圆角。容器里主区是 `main`。

- 里面只有 `workbench.main` 一个单个基数的插槽，注册者的组件占满主区。主区容器自己不滚动、没有内边距：滚动、内容列的宽度和留白都归注册者（v0.1 是 [`conversation`](../conversation/README.md)）。
- 侧栏停靠时主区最窄 480px（窗口 900px、侧栏 420px）。注册者按这个宽度设计自己最窄的布局。
- 侧栏以浮层显示并且打开着时，主区带 `inert`，上面盖着遮罩。

### 顶层视图

视图区显示 `shell.view` 这个按键选一的插槽，显示哪个键取决于 `ctx.shell.view` 的快照。每个视图渲染在视图区里它自己的容器中，容器占满视图区。

- 工作台视图始终挂载。显示别的视图时，工作台的容器带 `inert` 并且 `opacity: 0`，仍然参与布局、尺寸不变。所以从设置回来时，对话的滚动位置、输入区里的文字、侧栏的滚动位置都与离开时相同，运行中的轮次照常更新。
- 隐藏用 `opacity` 不用 `visibility`：`visibility` 会被后代逐个继承，带 `transition-all` 的元素（Button、Streamdown 的代码复制按钮）在容器恢复可见的那一刻自己还是 `hidden`，`focus()` 落空。在构建出的应用里看过（v0.1.0 W07）：用 `visibility: hidden` 时，焦点在发送按钮上打开设置再按 `Esc`，焦点落在 `body` 上；改成 `opacity: 0` 后回到发送按钮。`opacity` 小于 1 的容器自成一个层叠上下文，里面带 `z-index` 的元素不会盖到别的视图上面。
- 别的视图只在显示时挂载，盖满视图区；切走时卸载。它要在下次打开时保留的东西放进自己的视图 store。
- 切到别的视图时，`shell` 记下工作台里当时有焦点的元素；回到工作台时把焦点还给它；它已经不在，或者当时没有元素有焦点（焦点在 `body` 上）时，把焦点放到侧栏开关上。别的视图出现时焦点放在哪里归那个视图。
- 视图区把 `narrow`（窗口此刻是否窄于 900px）作为 props 交给每个视图，视图要按窄窗调整布局时用它，不各自再定一个阈值。工作台用它切换侧栏的显示方式；v0.1 的设置视图不用它，目录宽度固定。

### 窄窗

窗口宽度不足 900px 时侧栏不再占据布局宽度，改成盖在主区上面的浮层；默认不显示。是否窄窗由 `shell` 在数据层判断一次（`matchMedia("(min-width: 900px)")` 的变化做成一个源），组件里不各自测量。

| 窗口宽度 | `view.shell.sidebarCollapsed` | 浮层的开关 | 侧栏 |
|---|---|---|---|
| ≥ 900px | `false` | — | 停靠 |
| ≥ 900px | `true` | — | 隐藏 |
| < 900px | 任意 | 关 | 隐藏 |
| < 900px | 任意 | 开 | 浮层 |

- 窗口从宽变窄：浮层的开关置为关，侧栏隐藏。窗口从窄变宽：浮层的开关置为关，侧栏按 `view.shell.sidebarCollapsed` 停靠或隐藏。窄窗期间的开合不改变这个设置键，所以用户在宽窗时的选择在宽度回到 900px 以上后原样恢复。
- 浮层的位置：标题栏和断开提示条的下方，贴窗口左边，高度到窗口底部，宽度是保存的侧栏宽度。它带 `@sokami/ui-desktop` 的浮层阴影；层级是 `z-40`：在主区之上，在弹出层、对话框和 toast（`z-50`）之下。
- 浮层打开时主区上盖一层遮罩，主区带 `inert`。标题栏不被遮住，仍可拖动窗口、可点侧栏开关。
- 打开浮层：侧栏开关或 `Ctrl+B`。打开后焦点移到侧栏里第一个可聚焦的元素。
- 收回浮层：点遮罩；按 `Esc`（`shell` 在 `document` 上处理还没有被别的控件处理的 `Esc`，并调用 `preventDefault()`；监听在 `document` 而不在框架的根元素上，焦点在 `body` 上时同样有效，并且先于 `window` 上的命令分发）；再按侧栏开关或 `Ctrl+B`；注册者调用 `dismissSidebar()`；切到别的顶层视图；窗口变宽到 900px 以上。
- 收回时焦点还在侧栏里的，移到侧栏开关上。焦点已经被别处拿走（例如打开会话后输入区取得焦点）时不动它。宽窗时收起停靠的侧栏同样处理：侧栏带上 `inert` 之后里面的元素不能再持有焦点。
- 浮层不是模态对话框，不带 `data-sokami-modal`：它打开着时命令照常分发，`Ctrl+N` 这类键位仍然可用。
- `dismissSidebar` 是 `shell` 给侧栏三个插槽的注册者的 props。注册者在“打开会话”“新会话”这类应当让出主区的操作之后调用它；侧栏不是打开着的浮层时它什么也不做。它在本插件存活期间是同一个函数引用。

### 断开提示条

`ctx.host.connection` 的快照不是 `connected` 时，标题栏下方出现一条占满窗口宽度的提示条，把视图区往下推；回到 `connected` 时它消失，不另外提示成功。提示条用 `@sokami/ui-desktop` 的 Alert：断开的各种情况用错误变体，`role="alert"`；正在重新连接时用中性样式加转圈，`role="status"`。出现时不抢焦点，按钮排在标题栏之后的第一个 Tab 位置。“重新启动”在重启期间不可按但保留焦点；它随提示条换成“正在重新连接”那一行而消失时，焦点留在提示条上（提示条可以由程序聚焦，不在 Tab 顺序里）。提示条消失时焦点还在它里面的，回到进入提示条之前有焦点的元素，那个元素已经不在时放到侧栏开关上。

显示什么由连接的快照和 `shell` 自己的“重启状态”（`idle`、`pending`、`failed`，见[状态](#状态)）共同决定：

| 连接的快照 | 重启状态 | 标题 | 说明 | 详情 | 按钮 |
|---|---|---|---|---|---|
| `disconnected`，`reason.kind` 是 `host_exited`，没有 `failure` | `idle` | 后台进程已退出 | 会话、项目和设置暂时不能读取和修改。重新启动后台进程后可以继续使用。 | 退出码（`code` 不是 `null` 时） | 重新启动 |
| `disconnected`，`host_exited`，带 `failure` | `idle` | 后台进程没能启动 | 原因见详情。可以再试一次。 | `failure.message`；退出码 | 重新启动 |
| 上面两行之一 | `pending` | 不变 | 不变 | 不变 | 按钮立即禁用；300ms 后按钮里出现转圈，文字换成“正在重新启动…” |
| 上面两行之一 | `failed` | 没能重新启动后台进程 | 可以再试一次。 | `restart()` 拒绝时的错误信息 | 重新启动 |
| `reconnecting` | 任意 | 正在重新连接后台进程… | 无 | 无 | 无 |
| `disconnected`，`connection_closed` | — | 与后台进程的连接断开了 | 后台进程仍在运行。重新加载这个窗口后会重新连接。 | 无 | 重新加载 |
| `disconnected`，`handshake_failed` | — | 没能连接后台进程 | 后台进程拒绝了这次连接，原因见详情。重新加载这个窗口后会再试一次。 | `code`（有的话）与 `message` | 重新加载 |

- “重新启动”调用 `ctx.host.restart()`，只在快照是 `host_exited` 的 `disconnected`、重启状态不是 `pending` 时可按。`shell` 不自动重启，也不自动重试。
- 重启期间连接的快照先保持 `host_exited` 不变（主进程报告 `starting`），所以“正在重新启动…”靠重启状态 `pending` 表达；主进程报告 `running` 后快照变成 `reconnecting`，提示条换成“正在重新连接后台进程…”；握手完成后快照变成 `connected`，提示条消失。顺序见 [`connection` 的重连](../connection/README.md#重连)。
- 重启失败有两种表现。`restart()` 的 Promise 被拒绝：重启状态变成 `failed`，显示第四行，并记一条 `error`（`host restart failed`，带异常）。新的 Host 进程没能起来或起来后又退出：`connection` 换一个新的 `disconnected` 快照，提示条按新快照显示第一、二或第七行。
- 连接的快照每换一次，重启状态回到 `idle`。`restart()` 的 Promise 兑现时什么也不做；它在重启状态已经不是 `pending` 之后才被拒绝的，忽略。
- “重新加载”调用 `location.reload()`，重新加载这个窗口的页面：渲染进程里的全部状态丢弃，渲染入口重新走一遍启动与握手。这两种情况只在出现缺陷时发生，这个按钮给用户一条不必退出应用的出路。重新加载后仍然连不上时，显示的是 `apps/desktop` 的启动失败视图。
- “详情”用 `@sokami/ui-desktop` 的详情组件：默认收起，可以展开、可以复制。没有详情内容的行不显示它。
- 提示条显示期间，其余界面保持可见、可滚动、可复制，`shell` 不加遮罩。需要 Host 的操作会立即以 `protocol.connection_closed` 失败，由发起操作的界面按自己的规则显示。
- 第一次握手之前 `ctx.host` 还不存在，`shell` 也还没有启动：启动期间的等待与失败由 [`apps/desktop`](../../../apps/desktop/README.md) 的启动视图与启动失败视图显示，不经过这条提示条。

### Toaster

`shell` 的根组件最外层是 `@sokami/ui-desktop` 的 [`UiProvider`](../../../packages/ui-desktop/README.md#uiprovider)（图标线宽、提示的延迟，以及“详情”组件的四个词：`labels` 取词典的 `shell.ui.details`、`shell.ui.copy`、`shell.ui.copied`、`shell.ui.copyFailed`），末尾挂载一次 `Toaster`，全应用只有这一个。别的插件不挂载 Toaster，发消息用 `@sokami/ui-desktop` 导出的 `toast`。toast 出现在窗口右下角（`bottomOffset: 16`、`inset: 16`、`300px` 等宽、带关闭按钮），具体配置与样式在[桌面视觉系统](../../../packages/ui-desktop/README.md#toast)；什么情况用 toast 在[交互](../../../docs/design/interaction.md#反馈)。`shell` 自己不发任何 toast。

### 关于页

`shell` 往 `settings.page` 注册键 `about` 的页面，目录里排在最后（`order: 30`）。页面标题和内容列由桌面 `settings` 的框架渲染，本页只渲染标题以下的三张卡片。

| 卡片 | 行 | 内容 | 操作 |
|---|---|---|---|
| 应用 | 应用名与版本 | 标题“Sokami”；说明“版本 {version}”，`version` 是 `ctx.native.appVersion` | 无 |
| 数据与日志 | 数据目录 | 说明是根目录绝对路径（`paths.root`），按 `paths.source` 显示 `SOKAMI_HOME` 或 `自定义` 徽章 | 按钮“打开文件夹”：`ctx.native.shell.openFolder("root")`；按钮“更改位置…”（`source === "env"` 时禁用）：选定文件夹后弹出确认对话框，提供“迁移现有数据并重启”与“直接切换到目标目录并重启”（及默认不勾选的“迁移完成后移除旧目录”开关） |
| 数据与日志 | 日志文件夹 | 说明是日志目录的绝对路径（`paths.logs`） | 按钮“打开文件夹”：`ctx.native.shell.openFolder("logs")` |
| 许可与源码 | 许可证 | “MIT” | 无 |
| 许可与源码 | 项目地址 | 项目的网址，显示为链接。项目还没有公开的地址（[当前状态](../../../docs/STATUS.md)的待定事项），`src/about.ts` 里的 `PROJECT_URL` 是 `null`，这一行不显示；地址定下来之后填入常量 | 点击：`ctx.native.shell.openExternal(url)` |

- 版本只显示应用的版本。Host 随应用一起分发，握手时发给 Host 的 `client.version` 就是这个值，关于页不另外显示 Host 的版本与协议版本。
- 两个路径来自 `ctx.native.paths()`。`shell` 在 `apply` 里调用它一次，结果放进视图 store；结果到达之前、或调用被拒绝时，这两行没有说明文字，按钮照常可用。路径用等宽字体，可以选中复制，放不下时在任意字符处换行，不截断（[文案](../../../docs/design/copy.md)里路径截断规则的例外：这里的路径是给用户核对和复制的）。
- `openFolder` 与 `paths()` 被拒绝说明代码有缺陷：记一条 `error`（`open folder failed`、`native paths failed`），不为它准备界面文案（[`native` 的约定](../native/README.md#方法)）。
- `openExternal` 被拒绝时，注入的回调 `onOpenProject()` 返回的 Promise 被拒绝，关于页在“项目地址”这一行下方用 `@sokami/ui-desktop` 的行下方错误显示“没能打开链接。可以复制上面的地址，在浏览器里打开。”；下一次点击成功或离开这一页时清除。
- 许可证名称与项目地址是 `src/about.ts` 里的两个常量，不进词典、不进配置。
- 卡片与行用 `@sokami/ui-desktop` 的 `SettingGroup`、`SettingRow`。
- 这一页没有加载状态和空状态。

### 各状态显示什么

| 情况 | 显示 |
|---|---|
| 首次使用 | 与平时相同的框架：侧栏停靠、宽 260px、工作台视图。侧栏与主区里的空状态归各插槽的注册者 |
| 加载 | 没有加载状态。保存的侧栏宽度与收起状态到达之前按默认值显示（停靠、260px），到达时换成保存的值，过渡与平时开合侧栏相同（150ms） |
| 一个插槽没有注册者 | 这个位置为空，见[声明](#声明)的后备内容一列 |
| 插槽里的一个组件渲染出错 | 只有它的位置换成 `slots` 的错误占位，框架其余部分照常（[出错时的隔离](../../../docs/subsystems/desktop-gui.md#出错时的隔离)） |
| `shell` 的根组件渲染出错 | 没有可以保留的界面，由 `apps/desktop` 的渲染入口显示出错视图 |
| 与后台进程断开 | [断开提示条](#断开提示条) |
| 写设置键失败 | 界面上的侧栏状态照常改变，不提示；这次的宽度或收起状态下次启动时不会恢复 |

### 文案初稿

词典在 `src/locales/zh-CN.ts`，键的第一段都是 `shell`。写法按[文案](../../../docs/design/copy.md)。

| 键 | 文案 |
|---|---|
| `shell.command.toggleSidebar` | 切换侧栏 |
| `shell.titlebar.collapseSidebar` | 收起侧栏 |
| `shell.titlebar.expandSidebar` | 展开侧栏 |
| `shell.titlebar.sidebarUnavailable` | 当前视图没有侧栏 |
| `shell.sidebar.label` | 侧栏 |
| `shell.sidebar.resize` | 调整侧栏宽度 |
| `shell.connection.hostExitedTitle` | 后台进程已退出 |
| `shell.connection.hostExitedBody` | 会话、项目和设置暂时不能读取和修改。重新启动后台进程后可以继续使用。 |
| `shell.connection.startFailedTitle` | 后台进程没能启动 |
| `shell.connection.startFailedBody` | 原因见详情。可以再试一次。 |
| `shell.connection.restartFailedTitle` | 没能重新启动后台进程 |
| `shell.connection.restartFailedBody` | 可以再试一次。 |
| `shell.connection.reconnecting` | 正在重新连接后台进程… |
| `shell.connection.closedTitle` | 与后台进程的连接断开了 |
| `shell.connection.closedBody` | 后台进程仍在运行。重新加载这个窗口后会重新连接。 |
| `shell.connection.handshakeFailedTitle` | 没能连接后台进程 |
| `shell.connection.handshakeFailedBody` | 后台进程拒绝了这次连接，原因见详情。重新加载这个窗口后会再试一次。 |
| `shell.connection.exitCode` | 退出码：{code} |
| `shell.connection.restart` | 重新启动 |
| `shell.connection.restarting` | 正在重新启动… |
| `shell.connection.reload` | 重新加载 |
| `shell.ui.details` | 详情 |
| `shell.ui.copy` | 复制 |
| `shell.ui.copied` | 已复制 |
| `shell.ui.copyFailed` | 无法写入剪贴板。 |
| `shell.about.title` | 关于 |
| `shell.about.appName` | Sokami |
| `shell.about.version` | 版本 {version} |
| `shell.about.storageTitle` | 数据与日志 |
| `shell.about.dataFolder` | 数据文件夹 |
| `shell.about.logsFolder` | 日志文件夹 |
| `shell.about.openFolder` | 打开文件夹 |
| `shell.about.legalTitle` | 许可与源码 |
| `shell.about.license` | 许可证 |
| `shell.about.project` | 项目地址 |
| `shell.about.openLinkFailed` | 没能打开链接。可以复制上面的地址，在浏览器里打开。 |

## 插槽

### 声明

`shell` 声明十一个插槽。`shell.view`、`shell.overlay`、`shell.titlebar.start`、`shell.titlebar.end` 写在根组件注册项的 `children` 里；七个 `workbench.*` 写在工作台视图注册项的 `children` 里。

| 插槽 | 基数 | 给注册者的 props | 后备内容 |
|---|---|---|---|
| `shell.view` | 按键选一，键是 `workbench`、`settings` | `{ narrow: boolean }` | 键没有注册者时视图区为空，只有背景 `--background` |
| `shell.overlay` | 有序列表 | `{ narrow: boolean }` | 无，全局模态浮层按顺序挂载在工作台之上 |
| `shell.titlebar.start` | 有序列表 | `{ view: ShellView; narrow: boolean }` | 无，不占宽度 |
| `shell.titlebar.end` | 有序列表 | `{ view: ShellView; narrow: boolean }` | 无，不占宽度 |
| `workbench.sidebar.top` | 有序列表 | `{ dismissSidebar: () => void }` | 无，不占高度 |
| `workbench.sidebar.section` | 有序列表 | `{ dismissSidebar: () => void }` | 无，分组区域为空 |
| `workbench.sidebar.bottom` | 有序列表 | `{ dismissSidebar: () => void }` | 无，不占高度 |
| `workbench.main` | 单个 | `{}` | 无，主区只有背景 |
| `workbench.main.actions` | 有序列表 | `{ group?: "session" \| "window" }` | 无，不占宽度（由主区顶部右侧渲染；分屏下 `window` 固定锚定右上窗格，`session` 跟随当前激活窗格） |
| `workbench.aside` | 单个 | `{ narrow: boolean; closeAside: () => void }` | 无，右侧可调宽工作台抽屉 |
| `workbench.bottom` | 单个 | `{ closeBottom: () => void }` | 无，主区底部可调高终端抽屉 |

- `narrow`：窗口此刻是否窄于 900px。`view`：当前的顶层视图。两者都是渲染时的值，变化时注册者随父组件重新渲染。
- `dismissSidebar`：收回侧栏浮层，规则见[窄窗](#窄窗)。
- 这十一个插槽都没有 `meta`。
- v0.1 往这些插槽注册的插件见[插槽表](../../../docs/subsystems/desktop-gui.md#v01-的插槽)；各自的 `id` 与 `order` 写在注册者的 README。`workbench.sidebar.section` 里项目分组是 `order: 10`，“会话”分组是 `order: 20`。

类型登记在 `SlotMap`：

```ts
// 示意：plugins/desktop/shell/src/slots.ts
import type { ShellView } from "./index.ts";

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "shell.view": { kind: "keyed"; props: { narrow: boolean } };
    "shell.titlebar.start": { kind: "list"; props: { view: ShellView; narrow: boolean } };
    "shell.titlebar.end": { kind: "list"; props: { view: ShellView; narrow: boolean } };
    "workbench.sidebar.top": { kind: "list"; props: { dismissSidebar: () => void } };
    "workbench.sidebar.section": { kind: "list"; props: { dismissSidebar: () => void } };
    "workbench.sidebar.bottom": { kind: "list"; props: { dismissSidebar: () => void } };
    "workbench.main": { kind: "single"; props: {} };
    "workbench.main.actions": { kind: "list"; props: { group?: "session" | "window" } };
  }
}
```

### 注册

| 插槽 | 注册项 | 组件 | 注入的内容 |
|---|---|---|---|
| `root` | 单个，不带 `id` | 根组件：标题栏、断开提示条、视图区、Toaster | 源 `view`、`narrow`、`connection`（即 `ctx.host.connection`），组件得到 `useView`、`useNarrow`、`useConnection`；回调 `onRestart`、`onReload` |
| `shell.view` | `key: "workbench"` | 工作台视图：侧栏与主区 | 回调 `onSidebarResize(width)`、`dismissSidebar` |
| `shell.titlebar.start` | `id: "sidebar-toggle"`，`order: 10` | 侧栏开关 | 源 `toggle`（即 `ctx.commands.state("shell.toggleSidebar")`），组件得到 `useToggle`；回调 `onToggle` |
| `settings.page` | `key: "about"`，`order: 30`，`meta: { title: "shell.about.title", icon: "Info" }` | 关于页 | 普通数据 `appVersion`、`license`、`projectUrl`；回调 `onOpenFolder(which)`、`onOpenProject()` |

- 四次注册都带同一个视图 store，组件得到 `useStore` 与 `actions`（[状态](#状态)）。
- 组件都是纯 props 的，不接触 `ctx`：`location.reload()`、`ctx.host.restart()`、`ctx.native` 的调用都在注入的回调里。
- 根组件渲染 `shell.view` 的方式：`renderSlot("shell.view", { narrow }, { key: "workbench" })` 始终渲染；`useView()` 的结果不是工作台时，再用当前的键渲染一次，盖在上面。
- `settings.page` 的 `meta` 是标题的词典键和 Lucide 图标名，目录由桌面 `settings` 生成。
- 四次注册都是可撤销的；`shell` 卸载时它声明的七个插槽连同里面的内容一起从界面上消失。

## 命令与快捷键

| 命令 | 标题 | 默认键位 | 参数 | 可用条件 | 做什么 |
|---|---|---|---|---|---|
| `shell.toggleSidebar` | 切换侧栏（`shell.command.toggleSidebar`） | `Ctrl+B` | 无 | `ctx.shell.view` 的快照是 `"workbench"`；`watch` 里是这个源 | 窗口不窄于 900px 时：把收起状态取反，写 `view.shell.sidebarCollapsed`。窗口窄于 900px 时：把浮层的开关取反，不写设置 |

- 标题栏的侧栏开关、`Ctrl+B` 执行的是这同一个命令。
- 处理函数没有预期之内的失败：写设置键失败不提示用户，界面状态已经改变（[状态](#状态)）。
- `shell` 没有别的命令。`Esc` 收回浮层、手柄上的方向键是控件自己处理的按键，不是命令。
- 全部命令与键位的总表在 [`commands`](../commands/README.md)。

参数类型登记在 `CommandMap`，这个命令没有参数：

```ts
// 示意：plugins/desktop/shell/src/commands.ts
declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "shell.toggleSidebar": undefined;
  }
}
```

## 状态

`shell` 没有客户端模型：它不镜像 Host 的业务数据。它的状态是三个源、一个视图 store 和两个设置键，都在 `apply` 里创建，不在模块顶层。

三个源由 `@sokami/store` 的 `createStore` 建立：

| 源 | 快照 | 何时变化 | 谁读 |
|---|---|---|---|
| 顶层视图 | `ShellView`，初值 `"workbench"` | `ctx.shell.showView()` | `ctx.shell.view`；根组件 |
| 窄窗 | 布尔：视口宽度是否小于 900px | `window.matchMedia("(min-width: 900px)")` 的 `change` 事件，监听写在 `ctx.effect()` 里 | 根组件。它不经 `ctx.shell` 给出：各视图从 `shell.view` 的 props 拿到 `narrow` |
| 侧栏是否显示着 | 布尔 | 窄窗源或视图 store 变化后重新计算：宽窗时是 `!sidebarCollapsed`，窄窗时是 `overlayOpen` | `ctx.shell.sidebarVisible` |

视图 store 由 `src/view-store.ts` 的 `createShellViewStore()` 用 `defineStore` 建立，交给四次注册共用：

| 字段 | 类型 | 初值 | 写它的操作 | 谁调用 |
|---|---|---|---|---|
| `sidebarWidth` | 200–420 的整数 | `260` | `setSidebarWidth(width)` | 调整宽度结束时的回调；取到保存的初值时 |
| `sidebarCollapsed` | 布尔 | `false` | `setSidebarCollapsed(collapsed)` | `shell.toggleSidebar`（宽窗时）；取到保存的初值时 |
| `overlayOpen` | 布尔 | `false` | `setOverlayOpen(open)` | `shell.toggleSidebar`（窄窗时）、`dismissSidebar`、`showView`、窄窗源变化、`document` 上的 `Esc` |
| `restart` | `"idle"`、`"pending"` 或 `"failed"` | `"idle"` | `setRestart(restart, error)` | “重新启动”的回调；连接的快照变化时 |
| `restartError` | 字符串或 `null` | `null` | 同上 | 同上 |
| `paths` | `NativePaths`（`{ root, data, logs, source }`）或 `null` | `null` | `setPaths(paths)` | `ctx.native.paths()` 兑现时 |

- 组件不直接调用任何操作：点遮罩调用注入的 `dismissSidebar`，其余操作伴随界面以外的后果（写设置、调用 `ctx.host`），同样经注入的回调。
- 每个操作在值没有变化时返回原来的状态，不通知：`dismissSidebar` 在浮层没有打开时因此没有任何效果。
- 拖动手柄期间的宽度、提示条按钮那 300ms 的延迟、关于页里“没能打开链接”的显示，是组件自己的局部状态，不进 store。

两个设置键经桌面的 [`ctx.settings`](../settings/README.md#ctxsettings) 声明与读写，值的类型登记在 `@sokami/contracts` 的 `SettingValues`：

```ts
// 示意：plugins/desktop/shell/src/settings.ts
declare module "@sokami/contracts" {
  interface SettingValues {
    "view.shell.sidebarWidth": number;
    "view.shell.sidebarCollapsed": boolean;
  }
}
```

| 键 | schema | 默认 | 何时写 |
|---|---|---|---|
| `view.shell.sidebarWidth` | `z.number().int().min(200).max(420)` | `260` | 调整宽度结束时写一次：松开指针、双击手柄、手柄上的一次按键。拖动过程中不写 |
| `view.shell.sidebarCollapsed` | `z.boolean()` | `false` | 宽窗时每次执行 `shell.toggleSidebar` |

保存侧栏状态的部分是 `apply` 里用 `ctx.plugin()` 挂载的一个子插件，`name` 同样是 `"shell"`，`inject` 是 `["settings"]`。桌面 `settings` 依赖 `shell`，在 `shell` 之后启动；子插件在 `settings` 出现之后才运行。`settings` 不在组合里时框架照常工作，只是不保存。子插件的失败不计入装配的结果（[生命周期](../../../docs/subsystems/plugins.md#生命周期)），所以它的 `apply` 把下面三步包在一起接住错误：出错时记一条 `error`（`sidebar state persistence disabled`，带错误），侧栏照常工作，只是这次运行不保存。子插件做三件事：

1. 声明两个键（`ctx.settings.define()`）。`define` 按调用方的 `name` 核对键的中间一段，所以子插件与 `shell` 同名。这种写法实际运行过（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）：子插件在 `settings` 出现之前停在等待，出现之后才运行；它调用服务时 `fiber.name` 是 `"shell"`；`settings` 卸载时它登记的声明被撤销，`shell` 本身不受影响。
2. 取初值。每个键的源第一次给出不是 `undefined` 的值时：视图 store 里这一项还是默认值，就换成它；用户已经改过，就保留用户的值并把它写回去。此后这个键再变化（重新连上后的重读、自己写入引起的通知）不再应用到界面。
3. 保存。视图 store 的 `sidebarWidth` 或 `sidebarCollapsed` 变化后，对那个键调用一次 `ctx.settings.set()`；第 2 步自己引起的变化不写。

- 运行期间以视图 store 为准，设置键只是给下次启动用的保存：界面先变，再写设置。
- 初值到达之前 `ctx.settings` 给出的是 `undefined`（[读取](../settings/README.md#读取)），这段时间侧栏按默认值显示。保存的状态与默认值不同的用户（收起了侧栏，或改过宽度）因此在每次启动时看到侧栏先按默认值出现、随即换成保存的样子；这段时间是一次 `settings/get` 的往返。v0.1 接受这一点：主题为了不闪有主进程里的一份缓存（[`native.theme.remember`](../native/README.md)），侧栏没有，要消除它就得给侧栏状态也加一条同样的通道。
- `set()` 被拒绝时界面不回退，也不提示：原因是 `protocol.connection_closed` 的忽略，其余记一条 `warn`（`sidebar state not saved`，带键名与错误码）。被拒绝的那次写入不重试，下一次改动同一项时再写（[写入](../settings/README.md#写入)）。
- 保存的值通不过 schema 时 `ctx.settings` 给出默认值，`shell` 不另外校验。
- 不保存的：当前的顶层视图、浮层的开关、重启状态。重新启动应用或重新加载页面后它们回到初值。

`apply` 做的事，顺序固定：注册词典；创建三个源与视图 store；构造 `ShellService`（`ctx.shell` 在 `apply` 返回后出现）；注册命令；注册四个插槽条目；订阅 `ctx.host.connection`；调用一次 `ctx.native.paths()`；挂载保存侧栏状态的子插件。每一项注册和订阅都是可撤销的，没有另外的收尾步骤；`paths()` 的结果在插件卸载之后才到的，丢弃。

## 配置

无。`Config` 是 `z.strictObject({})`，组合里给 `shell` 写任何字段都会在加载时失败。

## 测试

数据层的纯逻辑用 `node --test`，不需要 DOM；`matchMedia`、`ctx.settings`、`ctx.host`、`ctx.native` 用测试替身。

| 测什么 | 断言 |
|---|---|
| 侧栏的显示方式 | [窄窗](#窄窗)那张表的四行；宽变窄、窄变宽时 `overlayOpen` 复位，`sidebarCollapsed` 不变 |
| `shell.toggleSidebar` | 宽窗时改 `sidebarCollapsed` 并写一次设置；窄窗时只改 `overlayOpen`、不写设置；视图是 `settings` 时不可用 |
| 宽度 | 限制在 200–420 并取整；结束时只写一次；与原值相同时不写 |
| 初值 | 保存的值到达时应用一次；到达之前用户已经改过的那一项不被覆盖，并被写回；之后键的变化不再应用 |
| 写设置失败 | store 的值保留；`protocol.connection_closed` 不记日志，其余记一条 `warn` |
| `showView` | 同一个视图不通知；离开工作台时 `overlayOpen` 变为 `false` |
| `dismissSidebar` | 浮层没有打开时不改 store、不通知 |
| `ctx.shell.sidebarVisible` | 宽窗时等于 `!sidebarCollapsed`，窄窗时等于 `overlayOpen`；值不变时不通知 |
| 提示条的映射 | 快照与重启状态的每种组合得到[断开提示条](#断开提示条)那张表里的一行 |
| 重启状态 | 点击后是 `pending`；`pending` 时再点不再调用 `restart()`；拒绝后是 `failed`；快照变化后是 `idle`；回到 `idle` 之后才到的拒绝被忽略 |

界面靠人工操作，记录方式见[测试](../../../docs/testing.md)。清单：

- 标题栏空白处能拖动窗口；双击最大化与还原；拖到屏幕边缘出现贴靠布局；悬停最大化按钮出现贴靠布局的选择；窗口四边与四角都能拖动调整大小，包括顶边。
- 标题栏里的控件不与系统按钮重叠，显示缩放 100%、150%、200% 各看一次；深色与浅色下系统按钮区与标题栏同色。
- 窗口缩到 720 × 480：标题栏、侧栏浮层、主区、设置视图、关于页都不破裂。
- 宽度跨过 900px：侧栏在停靠与浮层之间切换，滚动位置保留；回到宽窗后收起状态与之前相同。
- 只用键盘：`Ctrl+B` 开合侧栏；手柄上用方向键调宽度；浮层里 `Esc` 收回，焦点回到侧栏开关；正在重命名时 `Esc` 只取消重命名（侧栏里有了可重命名的行之后看，v0.1.0 W05）。
- 在任务管理器里结束 Host 进程：出现“后台进程已退出”；点“重新启动”后依次看到“正在重新启动…”“正在重新连接后台进程…”，然后提示条消失，侧栏与对话的数据重新读出（W04 时能看到的是提示条消失、设置页恢复可写；侧栏与对话在 W05、W07 再看）。
- 同时发出 4 条 toast（临时让一个按钮连发 4 条，不提交）：最多显示 3 条，位置在顶部居中、标题栏下方。

## 限制与后续

- 一个窗口。`ctx.shell`、视图 store、两个设置键都按一个窗口设计；多窗口时每个窗口的侧栏状态如何保存要重新决定。
- 顶层视图只有工作台与设置两个，`ShellView` 是封闭的联合类型。
- `shell.titlebar.end` 在 v0.1 没有注册者；标题栏不显示标题文字。
- 侧栏只在左侧，以浮层显示时不能调整宽度。
- 关于页不列第三方依赖及其许可证，也没有检查更新。对外分发安装包之前要补上第三方许可证的清单。
- 与后台进程断开时不自动重启、不自动重新加载。
- 重新启动没有时限。新的 Host 进程在运行却迟迟不回应握手时，提示条一直显示“正在重新连接后台进程…”，没有按钮；`shell` 不自己计时。
- 最小化、最大化、关闭按钮在 Windows 上由系统原生 `titleBarOverlay` 提供。后续其他平台若需自绘按钮，再按需扩展 `ctx.native.window` 与 `shell.titlebar.end`。
