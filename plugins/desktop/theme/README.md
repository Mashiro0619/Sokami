# @sokami/desktop-theme

桌面 GUI 插件 `theme` 决定应用此刻是深色还是浅色：它按设置键 `view.theme.mode` 和系统的明暗算出结果，在根元素上加减 `.dark` 类，并把结果同步给窗口的原生部分。它不提供服务，往设置视图注册“外观”页。

- 依赖的服务：`settings`、`native`、`host`、`slots`、`i18n`。
- 消费的 Host 协议：自己不发 RPC 请求，也不订阅通知。设置键 `view.theme.mode` 经桌面的 [`ctx.settings`](../settings/README.md#ctxsettings) 读写，连接状态读 `ctx.host.connection`。
- 依赖的库：[`@sokami/store`](../../../packages/store/README.md)（`Source`、`createStore`）、`@sokami/contracts`（`SettingValues` 的登记，只用类型）、`zod`（设置键的 schema）、[`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)（组件）。
- 使用者：没有别的插件调用它。界面的颜色都来自 `@sokami/ui-desktop` 的语义令牌，令牌随根元素的 `.dark` 类取两套值，所以别的插件不需要知道此刻是深色还是浅色。
- 别处的内容：两套令牌的取值与 `dark:` 变体在[桌面视觉系统](../../../packages/ui-desktop/README.md)；建窗口时的底色、`window-state.json` 与 `boot.theme` 在 [`apps/desktop`](../../../apps/desktop/README.md#window-statejson)；标题栏在 [`shell`](../shell/README.md)；三种模式在各平台的对应在[设计](../../../docs/design/README.md#概念在各平台的对应)。

## 界面

本插件的界面只有设置视图里的外观页。它的其余工作没有自己的组件：明暗的变化体现在整个应用的颜色上。

### 明暗的解析

应用的明暗由主题模式和系统的明暗算出，结果只有 `"light"` 和 `"dark"` 两种。

| `view.theme.mode` 的值 | 应用的明暗 |
|---|---|
| `"system"`（默认） | 与系统相同：`ctx.native.systemTheme` 的快照 |
| `"light"` | 浅色 |
| `"dark"` | 深色 |
| 还读不到：`ctx.settings.get("view.theme.mode")` 是 `undefined` | 保持现状，不计算 |

重新计算发生在三个时刻：本插件启动时；`ctx.settings.source("view.theme.mode")` 通知时；`ctx.native.systemTheme` 通知时。算出的结果与现状相同时什么也不做。不同时，在同一个同步步骤里按顺序做四件事：

1. `document.documentElement.classList.toggle("dark", resolved === "dark")`。
2. 记下新结果（`apply` 闭包里的一个变量，下一次变化时用来比较）。
3. 调用 `ctx.native.theme.remember(resolved)`。
4. 读出标题栏的两个颜色，调用 `ctx.native.window.setTitleBarOverlay({ color, symbolColor })`，见[窗口的原生部分](#窗口的原生部分)。

规则：

- 切换只改根元素上的一个类。React 树不重建，输入区里的文字、滚动位置、打开着的页面都不受影响。
- 随这个类变化的东西全部在样式表里，属于 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)：`:root` 是浅色的一组令牌，`.dark` 是深色的一组；`dark:` 变体编译成 `:is(.dark *)`；原生滚动条和表单控件的明暗由同一份样式表里的 `color-scheme` 决定（`:root` 是 `light`，`.dark` 是 `dark`）。本插件除了这个类不改任何样式。
- 样式表不使用 `prefers-color-scheme`：明暗只由这个类决定，系统的明暗只经 `ctx.native.systemTheme` 进入计算。
- 切换是立即的，本插件不为它加过渡动画。
- 用户在外观页选了一个模式之后，应用的明暗在 `settings/changed` 到达、镜像里的值变了之后才切换，不在点击时抢先切换（[写入](../settings/README.md#写入)）。
- 本插件卸载时撤销两个订阅，根元素上的类保持原样。

### 启动

应用启动时，根元素的类先由渲染入口设好，本插件随后按设置校正。

| 时刻 | 根元素的类 | 谁做的 |
|---|---|---|
| 页面加载，插件装配之前 | 按 `boot.theme`：主进程缓存的上次解析结果，没有缓存时是系统当时的明暗 | [`apps/desktop`](../../../apps/desktop/README.md) 的渲染入口 |
| 本插件启动 | 不变。记下的结果的初值取自根元素此刻有没有 `dark` 类 | 本插件 |
| 设置取回，`view.theme.mode` 有了值 | 按[上表](#明暗的解析)计算；与现状不同才改 | 本插件 |

- 本插件启动时设置通常还没有取回，这一次计算因为读不到模式而不做任何事。
- 设置取回之前系统的明暗变了，本插件不跟随：这时还不知道模式是不是跟随系统。
- 设置读取失败（`ctx.settings.status` 是 `"failed"`）时保持启动时的明暗；重新读取成功后照常计算。
- 启动时会切换一次的情形：模式是跟随系统，而应用关着的时候系统换了明暗；或者 `window-state.json` 不存在、读不懂，而模式不是跟随系统。这时启动视图是 `boot.theme` 的明暗，设置取回后换成正确的。

### 窗口的原生部分

窗口有两样东西不在页面里，要由本插件在明暗变化后告诉主进程：下次启动用的明暗缓存，以及标题栏右侧系统按钮区的颜色。

| 调用 | 作用 |
|---|---|
| `ctx.native.theme.remember(resolved)` | 主进程把它记进 [`window-state.json`](../../../apps/desktop/README.md#window-statejson)。下次建窗口时用它决定窗口底色、系统按钮区的颜色和启动视图的明暗，所以启动时不闪出另一种主题的颜色 |
| `ctx.native.window.setTitleBarOverlay({ color, symbolColor })` | 主进程更新系统按钮区（最小化、最大化、关闭）的底色与符号色 |

系统按钮区的两个颜色取自当前主题的令牌：

| 参数 | 令牌 | 含义 |
|---|---|---|
| `color` | `--sidebar` | 标题栏的背景，与 [`shell`](../shell/README.md) 画的标题栏同色 |
| `symbolColor` | `--sidebar-foreground` | 标题栏背景上的文字色 |

- 两个参数都必须是 `#rrggbb`，主进程按这个格式校验。令牌的写法不固定（`oklch(…)` 或十六进制），所以读出后要换算。
- 读取在加减类之后进行，读到的是新主题的取值。
- 换算由 `src/token-color.ts` 的一个函数完成：取根元素上这个自定义属性的值，在一个 1 × 1 的画布上用它填充，再读回这个像素的 sRGB 值。这种换算没有运行过，要在实现时确认的几点列在[验证过的行为](#验证过的行为)。

```ts
// 示意：plugins/desktop/theme/src/token-color.ts
export function readTokenColor(name: `--${string}`): string {
  const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  if (!CSS.supports("color", value)) throw new Error(`token "${name}" is not a color: "${value}"`);
  const context = new OffscreenCanvas(1, 1).getContext("2d");
  if (context === null) throw new Error("2d context is unavailable");
  context.fillStyle = value;
  context.fillRect(0, 0, 1, 1);
  const [r, g, b, a] = context.getImageData(0, 0, 1, 1).data;
  if (a !== 255) throw new Error(`token "${name}" is not opaque: "${value}"`);
  return `#${[r, g, b].map((channel) => channel.toString(16).padStart(2, "0")).join("")}`;
}
```

- 两个令牌都必须是不透明的颜色：主进程只接受 `#rrggbb`，带透明度的取值表示不成这个格式，所以读回的 alpha 不是 255 时函数抛错。
- `readTokenColor` 抛错时（令牌没有定义、不是颜色，或带透明度）记一条 `error`（`title bar color unavailable`，带令牌名和异常），这一次不调用 `setTitleBarOverlay`；类和 `remember` 不受影响。
- `remember` 或 `setTitleBarOverlay` 返回的 Promise 被拒绝说明代码有缺陷：各记一条 `error`（`theme remember failed`、`title bar overlay failed`，带异常），不回退已经加减的类，也不提示用户（[`native` 的约定](../native/README.md#方法)）。
- 启动时算出的结果与 `boot.theme` 相同，就不调用这两个方法：主进程建窗口时已经按同一份缓存设好了系统按钮区的颜色。主进程那份颜色与这两个令牌相等，由 [`apps/desktop`](../../../apps/desktop/README.md) 的测试保证。

### 外观页

外观页是设置视图的第一页，只有一项设置：主题模式。页面标题“外观”和内容列由 [`settings` 的框架](../settings/README.md#页面区)渲染，本页只渲染标题以下的一张卡片，卡片里只有一行。

| 部分 | 内容 |
|---|---|
| 名称 | “主题” |
| 说明 | 模式是跟随系统时显示系统当前的明暗：“系统现在是深色。”或“系统现在是浅色。”；其余两种模式没有说明 |
| 控件 | 分段控件，单选，三个选项依次是“跟随系统”“浅色”“深色”。选中的是镜像里 `view.theme.mode` 的值 |

各种情况下显示什么：

| 情况 | 显示 |
|---|---|
| 设置还没有取回 | 框架不渲染页面，显示它自己的加载或失败提示（[加载、失败与空](../settings/README.md#加载失败与空)） |
| 平常 | 上表 |
| 写入进行中，不到 300ms | 没有变化；控件不响应第二次选择 |
| 写入进行中，300ms 以上 | 控件左侧出现转圈，控件的位置和尺寸不变 |
| 写入失败 | 行的下方显示“无法保存主题设置。”（`RowError`），它的下方是可以展开的“详情”（`Details`）。选中的仍是失败之前的模式 |
| 与后台进程的连接不可用（`ctx.host.connection` 的状态不是 `connected`） | 控件禁用，仍显示当前的模式；说明换成“与后台进程的连接已断开，暂时不能修改。” |

操作与结果：

| 操作 | 结果 |
|---|---|
| 选一个没有选中的选项 | 调用注入的回调 `onSelectMode(mode)`，它调用 `ctx.settings.set("view.theme.mode", mode)`。`settings/changed` 到达后镜像里的值改变：选中项移到新选项，应用的明暗按[明暗的解析](#明暗的解析)切换 |
| 选已经选中的选项 | 什么也不做，不发请求 |
| 点击“详情” | 展开或收起这次失败的原始错误文本，可以选中和复制 |

- 写入进行中和写入失败是这个组件自己的状态，不进 store：组件等待 `onSelectMode` 返回的 Promise，被拒绝时记下错误文本。下一次写入成功或离开这一页时错误消失。
- 模式改了立即生效，没有“保存”按钮。
- 分段控件是一个停靠点，内部用方向键移动；它的可访问名称是“主题”。选中的键盘操作以 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md) 的分段控件为准。
- 卡片、设置行和行下方的错误用 `@sokami/ui-desktop` 的组件，尺寸见[设置页的规则](../settings/README.md#设置页的规则)。

### 文案

词典在 `src/locales/zh-CN.ts`，在 `apply` 的开头注册。

| 键 | 文案 | 用在哪 |
|---|---|---|
| `theme.appearance.title` | 外观 | 设置目录的一项与页面标题 |
| `theme.appearance.mode` | 主题 | 设置行的名称，分段控件的可访问名称 |
| `theme.appearance.modeSystem` | 跟随系统 | 选项 |
| `theme.appearance.modeLight` | 浅色 | 选项 |
| `theme.appearance.modeDark` | 深色 | 选项 |
| `theme.appearance.systemLight` | 系统现在是浅色。 | 模式是跟随系统时的说明 |
| `theme.appearance.systemDark` | 系统现在是深色。 | 模式是跟随系统时的说明 |
| `theme.appearance.disconnected` | 与后台进程的连接已断开，暂时不能修改。 | 连接不可用时的说明 |
| `theme.appearance.saveFailed` | 无法保存主题设置。 | 写入失败 |

## 插槽

本插件不声明插槽，只往一个插槽注册。

| 插槽 | 声明者 | 注册项 | 用到的父给的 props |
|---|---|---|---|
| `settings.page` | [`settings`](../settings/README.md#settingspage) | `key: "appearance"`，`order: 10`，`meta: { title: "theme.appearance.title", icon: "Palette" }` | 框架不给页面数据 |

```ts
// 示意：plugins/desktop/theme/src/index.ts
ctx.slots.register(
  {
    name: "settings.page",
    key: "appearance",
    order: 10,
    meta: { title: "theme.appearance.title", icon: "Palette" },
    inject: () => ({
      onSelectMode: (mode: ThemeMode) => ctx.settings.set("view.theme.mode", mode),
      sources: {
        mode: ctx.settings.source("view.theme.mode"),   // useMode()
        systemTheme: ctx.native.systemTheme,            // useSystemTheme()
        connection: ctx.host.connection,                // useConnection()
      },
    }),
  },
  AppearancePage,
);
```

- `order: 10` 使外观页排在目录的第一位，所以不指定页就打开设置时显示的是它。
- `useMode()` 的类型含 `undefined`（设置没有取回时）。框架只在设置取回之后渲染页面，所以页面里它总有值；组件遇到 `undefined` 时返回 `null`。

## 命令与快捷键

本插件不注册命令，也没有快捷键。主题模式只在外观页里修改。

## 状态

本插件不提供服务，拥有一个设置键，没有视图 store，也没有客户端模型。

| 数据 | 存在哪 | 谁写 |
|---|---|---|
| 主题模式 | Host 的设置，键 `view.theme.mode` | 外观页，经 `ctx.settings.set()` |
| 解析后的明暗 | 只在界面：根元素的类 | 本插件 |
| 上次的解析结果 | 主进程的 `window-state.json` | 主进程，在本插件调用 `remember` 时 |

### 类型

```ts
// src/index.ts 导出的类型
export type ThemeMode = "system" | "light" | "dark";
export type ResolvedTheme = "light" | "dark";
```

- 本插件不提供 `ctx.theme`：v0.1 里没有插件需要在脚本里知道此刻的明暗。toast 也不需要：`@sokami/ui-desktop` 的 `Toaster` 不接收主题参数，它的颜色取语义令牌（[toast](../../../packages/ui-desktop/README.md)）。
- 改主题模式就写设置键 `view.theme.mode`；模式本身经 `ctx.settings.source("view.theme.mode")` 读。
- 出现第一个必须把明暗作为参数交给第三方组件的使用者时，再加一个给出解析结果的源，并在同一次改动里改本页。

### 设置键

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `view.theme.mode` | `"system" \| "light" \| "dark"` | `"system"` | 用户选的主题模式：跟随系统、浅色、深色 |

```ts
// 示意：plugins/desktop/theme/src/settings.ts
import { z } from "zod";
import type { ThemeMode } from "./index.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.theme.mode": ThemeMode;
  }
}

export const themeModeSchema = z.enum(["system", "light", "dark"]);

// 示意：plugins/desktop/theme/src/index.ts 的 apply 里，在读这个键之前
ctx.settings.define("view.theme.mode", { schema: themeModeSchema, default: "system" });
```

- 声明、读出时的校验与默认值的规则在 [`settings`](../settings/README.md#声明-view-键)：没有保存过，或保存的值不是这三个字符串之一时，读到的是 `"system"`。
- 这个键是用户选择的唯一来源。`window-state.json` 里的 `theme` 只是上一次解析结果的缓存，本插件不读它，只经 `remember` 更新它。
- 解析后的明暗不是设置，不写进 Host。

## 配置

没有配置，`Config` 是 `z.strictObject({})`。两个令牌的名字（`--sidebar`、`--sidebar-foreground`）是常量。

## 验证过的行为

界面栈探针在 Electron 45.3.2（Chromium 156）里运行确认过：

- 给 `<html>` 加上 `dark` 类之后计算样式随之变化，组件源码不用改。
- 构建产物里 `:root` 与 `.dark` 各有一组令牌，`dark:` 变体是 `:is(.dark *)` 选择器，`prefers-color-scheme` 出现 0 次。

模型有测试（见[测试](#测试)）。在构建后的应用里经调试协议操作过的（v0.1.0 W04，系统是深色主题）：

- 外观页排在设置目录的第一项，`Ctrl+,` 打开设置后显示的就是它；目录里上下方向键在“外观”“关于”之间移动，到头不回绕，`Home` 回到第一项。
- 依次选深色、浅色、深色、跟随系统、深色：根元素的 `dark` 类、`--sidebar` 的取值、页面底色每次都跟着变；被选中的那一段是 Host 的通知到达之后的值；“系统现在是深色。”只在跟随系统时出现。
- `window-state.json` 的 `theme` 每次切换后就是新的明暗。选深色后退出再启动：三次启动的首次绘制在 368 到 476 毫秒，都晚于入口脚本设置 `dark` 类的时刻（`DOMContentLoaded` 在 168 到 181 毫秒），外观页仍选着深色。
- 整个过程渲染进程的控制台和日志里没有 `title bar color unavailable`、`theme remember failed`、`title bar overlay failed`。
- `readTokenColor` 的换算步骤（同样的语句在页面里执行）：`OffscreenCanvas` 的 2D 上下文可用；两种主题下 `--sidebar`、`--sidebar-foreground` 换算出的值与 [`apps/desktop`](../../../apps/desktop/README.md) 的 `WINDOW_COLORS` 相同（浅色 `#f3f3f3`、`#1a1a1a`，深色 `#111111`、`#ededed`）；加减 `dark` 类之后在同一个同步步骤里读到的是新主题的取值；经 `var()` 引用另一个令牌的令牌读到的是被引用的颜色；`oklch(…)` 写法被接受；没有定义的令牌、不是颜色的值、带透明度的颜色（`--border`）都走到抛错的分支。

没有检查的：

- 系统按钮区实际画出来的颜色、三个按钮的符号是否看得清：要人看着窗口确认。
- 系统是浅色时的跟随，以及应用运行中在 Windows 的设置里切换明暗。
- 写入超过 300ms 时的转圈、写入失败的那一行、连接断开时的禁用：应用里没有制造出这些情况。

## 测试

解析与同步的逻辑放在 `src/model.ts`，不导入 React，也不直接碰 DOM：加减类、读令牌颜色这两个动作作为函数参数传入，所以能在 `node --test` 里用假的 `settings`、`native` 测。

- 解析：三种模式与两种系统明暗的全部组合；模式是 `undefined` 时不计算。
- 变化时的四件事按顺序各发生一次；结果没变时一件也不发生。
- 启动：初值取自传入的当前明暗；设置取回后结果相同则不调用 `remember` 与 `setTitleBarOverlay`，不同则各调用一次。
- 模式是跟随系统时系统明暗变化引起切换；模式是浅色或深色时不引起。
- 读令牌颜色的函数抛错时不调用 `setTitleBarOverlay`，其余照常；`remember`、`setTitleBarOverlay` 被拒绝时记 `error`，类不回退。

`readTokenColor` 依赖浏览器环境，不在 Node 里测。界面靠实际操作检查（[界面的人工检查](../../../docs/testing.md#界面的人工检查)）：

- 三种模式各选一次，整个应用（工作台、设置视图、浮层、toast、代码块）都换成对应的明暗。
- 模式是跟随系统时，在 Windows 的设置里切换明暗，应用随之切换。
- 系统按钮区的底色与标题栏一致，三个按钮的符号在两种主题下都看得清。
- 选深色后退出再启动，从窗口出现到界面就绪没有闪出浅色；反过来也一样。
- 切换时没有闪烁，输入区里的文字和滚动位置不变。
- 连接断开时控件禁用并有说明。

## 限制与后续

- 外观页只有主题模式一项。没有强调色、字号、界面密度的设置。
- 没有切换主题的命令和快捷键。
- 不专门适配 Windows 的高对比度模式；界面不用背景图传达信息，所以不妨碍它。
- 由系统绘制的界面（选择文件夹的对话框）跟随系统的明暗，不跟随 `view.theme.mode`。
- 停用本插件时，应用保持启动时的明暗，不随设置和系统变化。
- 多个窗口时每个窗口各自解析，`settings/changed` 发给所有窗口，所以它们的明暗一致；v0.1 只有一个窗口。
