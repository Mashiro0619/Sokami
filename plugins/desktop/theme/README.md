# @sokami/desktop-theme

桌面 GUI 插件 `theme` 负责应用的明暗主题、基础色盘与自定义字体：它按设置键 `view.theme.mode` 和系统的明暗在根元素上加减 `.dark` 类，按 `view.theme.baseColor`（7 套官方 OKLCH 色盘：`neutral`、`stone`、`zinc`、`mauve`、`olive`、`mist`、`taupe`）设置 `data-base-color` 属性并经 `OffscreenCanvas` 换算后同步窗口原生 `titleBarOverlay` 颜色，同时按 `view.theme.fontCjk`（中文字体）、`view.theme.fontLatin`（其他语言单个字体）与 `view.theme.fontMono`（代码字体）动态更新 `--sokami-font-sans`、`--sokami-font-mono` 与必要的 CJK `@font-face` 隔离规则。它不提供服务，往设置视图注册“外观”页。

- 依赖的服务：`settings`、`native`、`host`、`slots`、`i18n`。
- 消费的 Host 协议：自己不发 RPC 请求，也不订阅通知。设置键经桌面的 [`ctx.settings`](../settings/README.md#ctxsettings) 读写，连接状态读 `ctx.host.connection`，系统字体列表经 `ctx.native.fonts.list()` 读取。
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

外观页是设置视图的第一页，分为“主题”与“字体”两组卡片：

1. **主题**：主题模式（`view.theme.mode`），分段控件单选“跟随系统 / 浅色 / 深色”（模式是跟随系统时显示“系统现在是深色。”或“系统现在是浅色。”）；**基础色盘**（`view.theme.baseColor`），7 枚胶囊色点单选按钮（`Neutral`、`Stone`、`Zinc`、`Mauve`、`Olive`、`Mist`、`Taupe`，色点样式来自 `@sokami/ui-desktop` `palettes.css` 的 `[data-palette-swatch]`，插件零硬编码颜色），实时切换 `html[data-base-color]` 并刷新 Windows 原生标题栏按钮区底色。
2. **字体**：支持分别自定义以下三个槽位，并提供底部“实时预览”区与“恢复默认字体”按钮：
   - **中文字体**（`view.theme.fontCjk`）：控制中文字符与中文标点；默认“默认（微软雅黑）”。列表优先展示本机已安装中文字体，下方展示其余已安装字体，支持实时搜索。
   - **其他语言字体**（`view.theme.fontLatin`）：单个字体，控制英文、数字、符号及其他非中文字符；默认“默认（Geist）”。列表优先展示西文与通用字体。
   - **代码字体**（`view.theme.fontMono`）：控制代码块、行内代码与命令输出；默认“默认（Geist Mono）”，其中的中文回退到所选中文字体。列表优先展示等宽字体。

自定义字体的生效机制（`src/fonts.ts`）：

- 全部为空字符串时清除 `--sokami-font-sans`、`--sokami-font-mono` 与 `<style id="sokami-custom-fonts">`，使用 `@sokami/ui-desktop/theme.css` 内置的 `Geist Variable` / `Geist Mono Variable` + Windows 系统中文回退栈。
- 当“其他语言字体”为默认（`Geist Variable`）或非 CJK 字体时，直接按 `"<latin>", "<cjk>", ...` 组装原生 `font-family` 栈，走 DirectWrite 原生字重与可变字体匹配，零额外 `@font-face` 开销。
- 当用户为“其他语言字体”选用了本身自带 CJK 字形的字体（通过 `ctx.native.fonts.list()` 的 `cjk` 标记按需判定）且与中文字体不同时，自动注入 `<style id="sokami-custom-fonts">`，以 `unicode-range` 将 CJK 汉字与标点区间隔离到指定中文字体（`100–599` 常规与 `600–900` 粗体各一条规则），确保中文与非中文互不串字。
- 所有字体名先经 `sanitizeFontName` 严格校验，拒绝控制字符与引号、分号、花括号、括号等 CSS 注入字符。
- 切换主题模式与自定义字体都立即生效，不重建 React 树；写入超 300ms 显示转圈，失败显示 `RowError` 与 `Details`，断开连接时控件禁用。

### 设置键

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `view.theme.mode` | `"system" \| "light" \| "dark"` | `"system"` | 用户选的主题模式：跟随系统、浅色、深色 |
| `view.theme.baseColor` | `"neutral" \| "stone" \| "zinc" \| "mauve" \| "olive" \| "mist" \| "taupe"` | `"neutral"` | 官方 OKLCH 基础色盘，切换 `html[data-base-color]` 并同步原生标题栏 |
| `view.theme.fontCjk` | `string`（≤ 128 字符） | `""` | 自定义中文字体族名，空串表示默认系统中文 |
| `view.theme.fontLatin` | `string`（≤ 128 字符） | `""` | 自定义其他语言（单个）字体族名，空串表示默认 Geist |
| `view.theme.fontMono` | `string`（≤ 128 字符） | `""` | 自定义代码/等宽字体族名，空串表示默认 Geist Mono |

## 验证过的行为

在 Electron 45.3.2（Chromium 156）实机经 CDP 确认：

- 默认离线加载 `Geist Variable` 与 `Geist Mono Variable`（0 条 CSP 违规）；官方 Neutral 令牌与组件 `dark:` 样式在深浅两套主题下正常渲染。
- `ctx.native.fonts.list()` 在本机枚举 311 个已安装字体族（55 个中文字体、30 个等宽字体，已过滤 `@` 竖排变体）。
- 选择 `楷体` + `Georgia` + `Consolas` 后实时预览与全应用立即切换，重启后保持生效，点“恢复默认字体”后清空覆写回到内置 Geist。
- 当“其他语言字体”选自带中文的 `MiSans` 且“中文字体”选 `楷体` 或默认 `Microsoft YaHei UI` 时，像素哈希探针实测 `__sokami_cjk__` 规则与直接渲染常规/粗体中文字形完全一致。
