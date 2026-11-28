# @sokami/ui-desktop

`@sokami/ui-desktop` 是桌面的视觉系统：主题样式表（明暗两套语义令牌）、`cn()`、基础组件、几个组合组件和 `toast`。它是库，不是插件：没有 `apply`，不进组合，不接触 `ctx`。

- 使用者：`apps/desktop` 的渲染入口（引入样式表、画启动视图）和全部桌面 GUI 插件。插件怎样使用它见[桌面插件规则](../../plugins/desktop/AGENTS.md)与[代码规范的样式一节](../../docs/conventions.md#样式)。
- 依赖：`react`、`@base-ui/react`、`@shadcn/react`（对话滚动容器与澄清问卷）、`@fontsource-variable/geist`、`@fontsource-variable/geist-mono`、`class-variance-authority`、`cn`、`lucide-react`、`sonner`；构建时需要 `tailwindcss`、`tw-animate-css`、`shadcn`（命令行工具，同时提供 `shadcn/tailwind.css`）。不依赖任何 `@sokami/*` 包。
- 本文写什么：令牌的名字与取值、什么场合用哪个组件、Sokami 对组件库的源码改了什么。组件库自己的默认 props 不重抄（[组件库与规范的分工](../../docs/design/README.md#组件库与规范的分工)）；各平台一致的交互规则在[交互](../../docs/design/interaction.md)；一块界面的规格在拥有它的桌面插件的 README。

本文的事实有三种来源，行文里分开写。“探针实测”是界面栈探针实际运行得到的结果，记录在[桌面界面技术栈](../../.agents/notes/implemented/architecture/2026-11-16-desktop-ui-stack.md)的“验证”一节。“读源码”是只读了生成代码或依赖的源码、没有运行。其余是设计上的决定。颜色、字号、圆角、阴影的取值是设计初值：令牌的名字和角色固定，取值在真实界面上看过才算定下来，规则见[规范怎么用](../../docs/design/README.md#规范怎么用)。

## 结构与导出

包是源码优先的：`exports` 直接指向 `src/` 下的 `.ts`、`.tsx`、`.css`，没有构建步骤，由应用的 Vite 与 TypeScript 直接处理。

```text
packages/ui-desktop/
  package.json
  components.json            shadcn 命令行工具的配置，手写
  src/
    styles/theme.css         主题样式表：令牌、Tailwind 的主题映射、扫描范围
    components/              shadcn add 生成的基础组件，一个组件一个文件
    composed/                Sokami 自己写的组合组件
      details.tsx
      diff-view.tsx
      row-error.tsx
      setting-row.tsx
      subagent-orb.tsx
      ui-provider.tsx
    hooks/use-lasting.ts     一件事持续够久了没有：等待超过 300ms 才显示进度
    hooks/use-root-dark.ts   读根元素有没有 .dark 类
    lib/utils.ts             cn()
```

`exports` 有五条（示意；`./composed/*` 之外的四条取自探针，实测能通过类型检查与构建）：

```json
{
  "exports": {
    "./theme.css": "./src/styles/theme.css",
    "./components/*": "./src/components/*.tsx",
    "./composed/*": "./src/composed/*.tsx",
    "./lib/*": "./src/lib/*.ts",
    "./hooks/*": "./src/hooks/*.ts"
  }
}
```

| 引入路径 | 得到什么 |
|---|---|
| `@sokami/ui-desktop/theme.css` | 主题样式表，只由应用入口的 CSS 引入一次（[样式入口](#样式入口)） |
| `@sokami/ui-desktop/components/<文件名>` | 一个基础组件文件的全部具名导出，例如 `import { Button } from "@sokami/ui-desktop/components/button"`（[基础组件](#基础组件)） |
| `@sokami/ui-desktop/components/sonner` | `Toaster` 与 `toast`（[toast](#toast)） |
| `@sokami/ui-desktop/composed/details` | `Details` |
| `@sokami/ui-desktop/composed/diff-view` | `DiffView` |
| `@sokami/ui-desktop/composed/row-error` | `RowError` |
| `@sokami/ui-desktop/composed/setting-row` | `SettingGroup`、`SettingRow` |
| `@sokami/ui-desktop/composed/subagent-orb` | `SubagentOrb`、`subagentToneIndex` |
| `@sokami/ui-desktop/composed/ui-provider` | `UiProvider` |
| `@sokami/ui-desktop/lib/utils` | `cn()`：合并条件类名，Tailwind 的冲突类后者胜出 |
| `@sokami/ui-desktop/hooks/use-lasting` | `useLasting(active, delayMs?)`：`active` 持续满 `delayMs`（默认 `PROGRESS_DELAY_MS`，300）之后为 `true`，一结束就回到 `false`。各处“超过 300ms 才出现转圈”都用它 |
| `@sokami/ui-desktop/hooks/use-root-dark` | `useRootDark(): boolean` |

规则：

- 没有 `"."` 入口。按文件引入，应用只打包用到的组件。
- 插件不直接引入 `@base-ui/react`、`sonner`、`cn`、`class-variance-authority`，只从本包引入。图标直接从 `lucide-react` 按名字引入（[图标](#图标)）。
- `src/components/` 只放 `shadcn add` 生成的文件，包内互相引用写包名路径（`@sokami/ui-desktop/components/button`），这是生成代码的原样（探针实测：没有相对导入，没有 `@/`）。Sokami 自己写的组件放 `src/composed/`，这样 Biome 对生成代码的局部放宽不会落到自己写的代码上，文件名也不会与 registry 撞上。
- `exports` 的通配只匹配一种扩展名。`src/lib/`、`src/hooks/` 下出现 `.tsx` 文件时要为它加一条精确条目，并且排在通配之前。不能写成数组回退：探针实测 `"./lib/*": ["./src/lib/*.ts", "./src/lib/*.tsx"]` 时 `tsc` 通过而 `vite build` 失败，`exports` 写得对不对以构建为准。

## 主题与令牌

全部颜色、圆角、字体都是 `src/styles/theme.css` 里的 CSS 变量，经 `@theme inline` 映射成 Tailwind 的工具类。插件只用工具类（`bg-background`、`text-muted-foreground`、`border-border`），不写颜色值。

### 明暗切换

明暗由根元素上的 `.dark` 类决定，不跟系统的 `prefers-color-scheme`。

- `:root` 是浅色的一组取值，`.dark` 是深色的一组，两组的变量名完全相同。`theme.css` 里 `.dark` 排在 `:root` 之后。
- 加减这个类的是桌面插件 [`theme`](../../plugins/desktop/theme/README.md)，本包不决定用哪一套，也不保存主题设置。
- `@custom-variant dark (&:is(.dark *));` 把 `dark:` 变体编译成 `:is(.dark *)` 选择器。探针实测：产物里 `prefers-color-scheme` 出现 0 次；用真实点击切换后，`body`、Card、toast 的计算样式立即变成深色的取值，组件源码没有改动。
- 换取值不用改组件：`@theme inline` 让工具类直接引用变量（`.bg-card{background-color:var(--card)}`），变量在哪个作用域改，组件就跟着变（探针实测）。
- 明暗的差异由令牌层与基础组件自身的官方 `dark:` 类共同表达。插件的组件不写 `dark:` 变体；`src/components/` 下的基础组件完整保留 shadcn 官方 `base-nova` 默认的 `dark:` 类（如输入框与描边按钮的 `dark:bg-input/30`、开关滑块的 `dark:data-checked:bg-primary-foreground` / `dark:data-unchecked:bg-foreground`、危险态的 `dark:bg-destructive/20`），确保深浅两套主题与 `ui.shadcn.com` 官方视觉质感一致。

### 颜色

下表是 `theme.css` 里全部的颜色变量，没有别的。配色直接对齐 `ui.shadcn.com` 官方 Neutral 默认值，另保留 Sokami 的 `--success`、`--warning`、`--link` 三个语义令牌。`shadcn init` 生成的 `--chart-1` 到 `--chart-5`、`--sidebar-primary`、`--sidebar-primary-foreground`、`--sidebar-ring` 没有使用者，从样式表和 `@theme inline` 里删掉。

| 令牌 | 浅色 | 深色 | 用途 |
|---|---|---|---|
| `--background` | `#ffffff` | `#0a0a0a` | 主区的底色 |
| `--foreground` | `#0a0a0a` | `#fafafa` | 主要文字：正文、标题、当前项 |
| `--card` | `#ffffff` | `#171717` | 卡片、设置组、对话框内容卡 |
| `--card-foreground` | `#0a0a0a` | `#fafafa` | 卡片上的文字 |
| `--popover` | `#ffffff` | `#171717` | 菜单、弹出层、对话框、toast |
| `--popover-foreground` | `#0a0a0a` | `#fafafa` | 浮层上的文字 |
| `--primary` | `#171717` | `#e5e5e5` | 主操作按钮的填充，是反色表面，不是彩色 |
| `--primary-foreground` | `#fafafa` | `#171717` | 主操作按钮上的文字 |
| `--secondary` | `#f5f5f5` | `#262626` | 次要按钮与用户消息气泡的填充 |
| `--secondary-foreground` | `#171717` | `#fafafa` | 次要表面上的文字 |
| `--muted` | `#f5f5f5` | `#262626` | 悬停的填充；弱底色（代码块、行内代码、头像、分段控件底槽） |
| `--muted-foreground` | `#737373` | `#a1a1a1` | 说明、时间、占位文字 |
| `--accent` | `#e5e5e5` | `#404040` | 持续的选中、菜单与列表的高亮项 |
| `--accent-foreground` | `#171717` | `#fafafa` | 选中项、高亮项上的文字 |
| `--destructive` | `#e40014` | `#ff6568` | 错误、失败、删除 |
| `--border` | `#e5e5e5` | `rgb(255 255 255 / 10%)` | 分隔线、卡片与浮层的描边 |
| `--input` | `#e5e5e5` | `rgb(255 255 255 / 15%)` | 控件描边，及深色下输入框/描边按钮的 `dark:bg-input/30` 填充基底 |
| `--ring` | `#a1a1a1` | `#737373` | 中性键盘焦点环 |
| `--sidebar` | `#fafafa` | `#171717` | 标题栏与侧栏的底色，也是窗口底色与标题栏按钮区的底色 |
| `--sidebar-foreground` | `#0a0a0a` | `#fafafa` | 标题栏与侧栏上的文字，也是标题栏按钮区的符号色 |
| `--sidebar-accent` | `#ebebeb` | `#262626` | 侧栏里选中的行 |
| `--sidebar-accent-foreground` | `#171717` | `#fafafa` | 侧栏里选中行的文字 |
| `--sidebar-border` | `#e5e5e5` | `rgb(255 255 255 / 10%)` | 侧栏与主区之间的分隔线 |
| `--success` | `#1a7f3c` | `#73bd8b` | 成功、已连接、代码新增 |
| `--warning` | `#8a5a00` | `#d7b07a` | 警告、需要注意 |
| `--link` | `#0b62d6` | `#7ab7ff` | 链接 |
| `--agent-1` ~ `--agent-6` | 绿/蓝/玫红/紫/琥珀/青 6 色语义令牌 | 深色高亮 6 色语义令牌 | 子代理标识几何徽标（`SubagentOrb`）的确定性配色 |

规则：

- `:root` 声明 `color-scheme: light`，`.dark` 声明 `color-scheme: dark`，页面 `<head>` 声明 `<meta name="color-scheme" content="light dark">`；`@layer base` 给 `body` 设 `bg-background text-foreground antialiased`，并统一设置细滚动条（`scrollbar-width: thin` 与 `scrollbar-color`）。
- 标题栏按钮区（系统画的最小化、最大化、关闭）用两个令牌：`--sidebar` 是底色，`--sidebar-foreground` 是符号色。浅色下是 `#fafafa` 与 `#0a0a0a`，深色下是 `#171717` 与 `#fafafa`。
- 这两个令牌必须是不透明的颜色，在 `theme.css` 里写成六位小写的 `#rrggbb`，不写 `oklch()`，不带透明度：主进程读不到 CSS 变量，只接受 `#rrggbb`。桌面 [`theme`](../../plugins/desktop/theme/README.md) 读这两个令牌、换算成 `#rrggbb` 交给主进程；[`apps/desktop`](../../apps/desktop/README.md) 的 `WINDOW_COLORS` 是同两个令牌在明暗下的副本，`light` 是 `{ background: "#fafafa", symbol: "#0a0a0a" }`，`dark` 是 `{ background: "#171717", symbol: "#fafafa" }`。
- 核对副本时读源文件 `src/styles/theme.css`，不读构建产物：压缩器会把 `#111111` 缩成 `#111`（探针实测）。
- 表面层级遵循官方 Neutral 阶梯：深色下画布 `#0a0a0a`、侧栏/卡片/浮层 `#171717`、代码块与消息气泡 `#262626`、激活高亮 `#404040`；浅色下画布与卡片同为 `#ffffff`、侧栏 `#fafafa`、次级填充 `#f5f5f5`，靠 `ring-1 ring-foreground/10` 或 1px `--border` 区分层次。
- `theme.css` 的 `@layer base` 给所有元素默认的描边色 `--border`，给 `body` 设 `bg-background text-foreground antialiased`，给 `html` 设 `font-sans`。标题栏与侧栏的底色 `bg-sidebar` 由桌面 `shell` 自己写。
- 自有令牌的加法（探针实测可用）：在 `:root` 与 `.dark` 各定义变量，在 `@theme inline` 里加 `--color-success: var(--success);` 这样的映射，之后 `bg-success`、`text-warning`、`text-link`、`bg-success/10`、`border-warning/40` 都能生成。带透明度的写法编译成 `color-mix(in oklab, var(--success) 10%, transparent)`。
- 彩色只用于状态与链接；键盘焦点环使用中性 `--ring`。状态同时用图标或文字表达，不只靠颜色。
- 没有“禁用文字”的令牌：禁用由组件自己的 `disabled:opacity-50` 表达。没有“主操作悬停”的令牌：Button 的悬停是 `bg-primary/80`。

### 对比度

下表是按 WCAG 2 的对比度公式对上面的取值算出来的，带透明度的颜色先叠到所在表面上再算。它是计算，不是在界面上的观察。“基础表面”指 `--sidebar`、`--background`、`--card`、`--popover` 四层里最低的一个；“带填充”指侧栏或浮层叠了 `--accent`、卡片叠了 `--muted` 之后最低的一个。

| 前景 | 浅色：基础表面 | 浅色：带填充 | 深色：基础表面 | 深色：带填充 |
|---|---|---|---|---|
| `--foreground` | 15.68 | 13.13 | 12.59 | 9.52 |
| `--muted-foreground` | 5.17 | 4.90 | 5.67 | 4.74 |
| `--sidebar-foreground`（在 `--sidebar` 上；带填充指选中的行） | 15.68 | 13.13 | 16.13 | 12.86 |
| `--sidebar-foreground` 的 80%（侧栏里未选中的行；带填充指悬停的行） | 8.59 | 7.99 | 10.49 | 9.41 |
| `--destructive` | 5.58 | 4.67 | 5.92 | 4.47 |
| `--destructive` 在自己的 10% 底色上（Button 的 `destructive` 变体） | 4.80 | — | 5.00 | — |
| `--success` | 4.57 | 3.82 | 6.59 | 4.98 |
| `--warning` | 5.34 | 4.47 | 7.29 | 5.51 |
| `--link`、`--ring` | 5.07 | 4.24 | 7.05 | 5.33 |
| `--primary-foreground` 在 `--primary` 上 | 17.40 | — | 15.17 | — |

- 文字用的三个令牌（`--foreground`、`--muted-foreground`、`--sidebar-foreground`，包括它 80% 的用法）在所有组合下不低于 4.5:1。
- 状态色与链接色在四层基础表面上不低于 4.5:1。叠了选中或悬停的填充之后有四处低于 4.5:1（浅色的 `--success` 3.82、`--link` 4.24、`--warning` 4.47，深色的 `--destructive` 4.47），都不低于图标要求的 3:1：选中的行里这几个颜色只用在图标上，不用来写字。
- 浅色的 `--destructive` 取 `#b13428`，比旧设计稿的 `#c0392b` 深：后者在 Button 的 `destructive` 变体上（文字叠在自己 10% 的底色上，再叠在 `--card` 或 `--sidebar` 上）只有 4.25 至 4.32。
- `--border` 对所在表面是 1.29 至 1.37，`--input` 是 1.67 至 1.79，都低于 3:1。控件的状态靠填充、图形或文字表达，不靠描边。
- 底线的出处是[交互的可访问性一节](../../docs/design/interaction.md#可访问性)。

### 字体与字号

默认内置离线打包的官方可变字体 `@fontsource-variable/geist`（`Geist Variable`）与 `@fontsource-variable/geist-mono`（`Geist Mono Variable`）覆盖西文、数字与代码，中文字符与中文标点默认回退到 Windows 系统字体（`Microsoft YaHei UI` / `Microsoft YaHei`）。`theme.css` 在 `@theme inline` 中将 `--font-sans` 与 `--font-mono` 映射到可运行时覆写的自定义属性 `--sokami-font-sans` 与 `--sokami-font-mono`（由桌面 [`theme`](../../plugins/desktop/theme/README.md) 按用户的自定义字体设置覆写）：

| 令牌 | 默认取值 |
|---|---|
| `--font-sans` | `var(--sokami-font-sans, "Geist Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif)` |
| `--font-mono` | `var(--sokami-font-mono, "Geist Mono Variable", "Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", "Microsoft YaHei", monospace)` |

- `Geist Variable` 与 `Geist Mono Variable` 的 `@font-face` 仅覆盖 Latin / Cyrillic / Vietnamese 的 `unicode-range` 且支持连续字重 `100–900`，不会拦截中文字符或中文标点。
- 默认中文字体微软雅黑仍只有 Light / Regular / Bold 三个离散字重，中文层级依然优先靠字号与颜色区分。
- 等宽字体的中文默认回退到微软雅黑（或用户指定的中文字体），不追求中英文严格 2:1 等宽。

字号沿用 Tailwind 的默认阶梯，另加两个 Sokami 的字号。字号和行高成对使用，写一个工具类同时得到两者。

| 工具类 | 字号／行高 | 用途 |
|---|---|---|
| `text-xs` | 12px／16px | 徽标、键位提示、说明、时间、分组标题、行下方的错误 |
| `text-code` | 13px／20px | 代码块、行内代码、等宽的原文 |
| `text-sm` | 14px／20px | 界面的默认字号：按钮、菜单项、侧栏行、输入框、表单标签、设置行 |
| `text-prose` | 15px／26px | 对话正文：用户消息、助手回复、输入区 |
| `text-base` | 16px／24px | 卡片标题、小节标题 |
| `text-xl` | 20px／28px | 页面标题 |
| `text-2xl` | 24px／32px | 空状态的大标题 |

- `text-code` 与 `text-prose` 在 `@theme` 里定义：`--text-code: 0.8125rem; --text-code--line-height: 1.25rem; --text-prose: 0.9375rem; --text-prose--line-height: 1.625rem;`。这个写法没有经过探针，实现时确认生成了对应的工具类。
- 界面文字不小于 12px，承载主要内容的文字不小于 13px。对话正文用 15px：中文长文在 14px 下偏吃力。
- 生成的基础组件用 `text-sm` 与 `text-xs`，不改。

### 间距与尺寸

间距用 Tailwind 的间距阶梯，1 个单位是 4px（`gap-2` 是 8px）。插件不写任意值。

| 间距 | 典型用途 |
|---|---|
| 2px（`0.5`） | 图标与紧邻文字的微调 |
| 4px（`1`） | 图标与文字之间、菜单的内边距 |
| 6px（`1.5`） | 小控件的内边距、标签到控件 |
| 8px（`2`） | 控件的内边距、列表项之间、标题到它的内容 |
| 12px（`3`） | 卡片的内边距、相关元素之间 |
| 16px（`4`） | 区域的内边距、组与组之间 |
| 24px（`6`） | 分区之间 |
| 32px（`8`） | 大分区之间、页面留白 |

- 组内近，组间远：标题到它的内容小于上一个分区到这个标题。空间变窄时保持这个关系，不把所有间距减去同一个数。
- 控件的高度有三档，等于 Button 的三个尺寸：28px（`h-7`，紧凑）、32px（`h-8`，标准）、36px（`h-9`，主要操作）。侧栏行与设置目录的行高 32px，菜单项的高度以生成的组件为准。
- 图标的尺寸三档：14px（`size-3.5`，行内小图标）、16px（`size-4`，默认）、20px（`size-5`，标题栏、空状态）。
- 可点击区域不小于 24px 见方。

### 圆角

圆角由一个基准变量推出，取值是 `shadcn init` 生成的那一组：`--radius: 0.625rem`。

| 工具类 | 取值 | 用途 |
|---|---|---|
| `rounded-sm` | 6px（基准的 0.6 倍） | 行内代码、键位提示、小徽标 |
| `rounded-md` | 8px（0.8 倍） | 紧凑控件、菜单项、侧栏行、列表行 |
| `rounded-lg` | 10px（1 倍） | 标准控件、菜单与弹出层的外框 |
| `rounded-xl` | 14px（1.4 倍） | 卡片、代码块、对话框、用户消息气泡 |
| `rounded-2xl` | 18px（1.8 倍） | 输入区 |
| `rounded-full` | 9999px | 胶囊、圆形按钮、状态点 |

- 生成的基础组件已经各自选好了圆角，不改。上表给插件自己的元素用。
- 嵌套时内层圆角不大于外层圆角减去两者的间距。
- 悬停、按下、选中、焦点不改变圆角。
- 贴着窗口边缘的结构性区域（标题栏、侧栏）是直角。

### 层次

层次用表面的明度差表达，阴影只给浮层。

| 层 | 表达 |
|---|---|
| 贴在页面上的卡片、输入框 | 没有阴影，1px 的 `--border` 或 `--input` 描边 |
| 菜单、弹出层 | `shadow-md` 加 `ring-1 ring-foreground/10`，这是生成代码的原样 |
| 对话框 | 没有阴影：遮罩加 `ring-1 ring-foreground/10`，这是生成代码的原样 |
| 停靠在窗口边上的浮层（桌面 `shell` 的侧栏浮层） | `shadow-lg` 加 `ring-1 ring-foreground/10`，这一组类就是“浮层阴影” |

- 阴影用 Tailwind 的默认取值。深色下它几乎看不见，浮层靠 `--popover` 比下层更亮和那一圈描边区分。

叠放顺序只有下面四层，插件只用表里的工具类，不写别的 `z-index`。

| 层 | 工具类 | 谁用 |
|---|---|---|
| 页面内容 | 不写 | 默认 |
| 吸顶 | `z-10` | 吸顶的标题、输入区 |
| 停靠的浮层 | `z-40` | 桌面 `shell` 的侧栏浮层 |
| 弹出层与对话框 | `z-50` | 只有本包的基础组件写；它们渲染到 `body` 末尾的 Portal 里，后打开的在上 |

toast 在所有层之上：Sonner 自带的样式给容器 `z-index: 999999999`（读 `sonner/dist/styles.css`）。

### 动效

动效只用来说明状态变化。

| 名称 | 取值 | 用途 |
|---|---|---|
| 快 | 100ms（`duration-100`） | 悬停、按下、颜色变化；浮层的出现与消失（生成代码的原样） |
| 标准过渡 | 150ms（`duration-150`）、`ease-out` | 展开与折叠、停靠与隐藏之间的过渡 |
| 慢 | 200ms（`duration-200`）、`ease-out` | 面板的宽度变化 |

- 浮层的进出动画来自 `tw-animate-css`（`animate-in`、`fade-in-0` 这类工具类），由 `theme.css` 引入。
- 系统开启“减少动效”时，除了转圈之外没有动画和过渡。`theme.css` 里有一段全局规则（示意，实现时确认它对 `tw-animate-css` 的动画生效）：

```css
@media (prefers-reduced-motion: reduce) {
  *, ::before, ::after {
    animation-duration: 0.01ms !important;
    animation-iteration-count: 1 !important;
    transition-duration: 0.01ms !important;
  }
  .animate-spin {
    animation-duration: 1s !important;
    animation-iteration-count: infinite !important;
  }
}
```

- 流式输出的文字直接出现，不逐字淡入。没有循环的装饰动画；转圈只在真的有操作在进行时出现。

### 焦点环

键盘焦点用 `--ring` 这个颜色表达，只在键盘操作时显示（`:focus-visible`）。

- 基础组件的焦点样式是生成代码的原样（读源码）：`focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50`，即 1px 的描边变成 `--ring`，外面再加一圈 3px、50% 透明的 `--ring`。输入框也是这一组，不另有一套。
- 插件自己组合的可聚焦元素写 `outline-none` 加同样的三个类，并且要有 1px 的描边供它变色；没有可见描边的元素写 `border border-transparent`。
- `--ring` 对四层基础表面的对比度见[对比度](#对比度)一节（浅色不低于 5.07，深色不低于 7.05），这是那一圈 1px 描边的对比度。外面 50% 的那一圈叠到表面上之后，浅色是 2.15 至 2.22，深色是 2.86 至 3.09（计算值），单看它达不到 3:1。焦点在两套主题下是否足够明显，在真实界面上确认；不够时把基础组件里的 `ring-ring/50` 改成 `ring-ring`。
- 焦点与悬停、选中叠加时的要求见[控件状态](../../docs/design/interaction.md#控件状态)。

### 图标

图标统一用 Lucide（`lucide-react`），在用到的文件里按名字引入。

- 写 `import { PanelLeft } from "lucide-react"`。侧栏开关的 `PanelLeft`、设置页目录的 `Palette`、`Box`、`Info` 都是这样引入的。插件里用不带 `Icon` 后缀的名字；生成的基础组件用带后缀的别名（`XIcon`、`Loader2Icon`），保持原样。
- 不写 `import * as icons` 再按字符串取，也不用 `DynamicIcon`。探针实测：按名字引入时每个图标约 230 B，`import *` 会让整个图标集进包，多 840 035 B。需要“按名字选图标”时写一张显式的映射表。
- 尺寸由类决定，不传 `size`。基础组件用 CSS 给内部的 `svg` 定默认 16px（`size-4`）；要改某个图标的大小，给它加 `size-*` 类。
- 线宽全应用统一为 1.5，由 [`UiProvider`](#uiprovider) 里的 `LucideProvider` 给出，单个图标不传 `strokeWidth`。探针实测：`<LucideProvider strokeWidth={1.5}>` 下的图标渲染出 `stroke-width="1.5"`，复制进来的组件里的图标也跟着变。1.5 是设计初值，16px 下 1.5 与 2 哪个合适没有在界面上看过。
- 颜色跟随文字（`stroke="currentColor"`）。图标单独出现时用 `text-muted-foreground`，悬停变 `text-foreground`。
- 同一个动作在所有地方用同一个图标。只有图标的按钮必须有可访问名称和悬停提示。
- v0.1 不使用各家模型服务的品牌标志。

### 控件状态的样式

悬停、选中这些状态各用哪个令牌是固定的，插件自己画的行与基础组件保持一致。状态的含义和叠加时的要求在[控件状态](../../docs/design/interaction.md#控件状态)。

| 状态 | 主区、卡片、浮层里 | 侧栏里 |
|---|---|---|
| 默认 | 文字 `text-foreground` | 文字 `text-sidebar-foreground/80` |
| 悬停 | `hover:bg-muted` | `hover:bg-muted` |
| 选中 | `bg-accent text-accent-foreground` | `bg-sidebar-accent text-sidebar-accent-foreground` |
| 选中并悬停 | 选中的填充不变 | 选中的填充不变 |
| 键盘焦点 | 焦点环，叠在以上任何一种之上 | 同左 |
| 禁用 | `opacity-50`，不响应指针 | 同左 |

禁用的 Button 要用提示说明原因时（[禁用](../../docs/design/interaction.md#控件状态)），同时给它 `disabled` 和 `focusableWhenDisabled`：键盘仍能聚焦到它并触发 Tooltip；Tooltip 的触发器是包住按钮的一个 `span`，指针悬停由它接住。

这一对 prop 由本包的 Button 自己处理，不交给 Base UI：

- 按钮带 `aria-disabled="true"` 和 `data-disabled`，不带 `disabled` 属性，留在 Tab 顺序里；样式与禁用相同（`opacity-50`，不响应指针）。
- 点击、`Enter`、`Space` 不触发 `onClick`。`Enter` 与 `Space` 的 keydown 被 `preventDefault()`，其余按键原样冒泡，应用的快捷键照常生效。
- 这个状态下调用方传的 `onClick` 与 `onKeyDown` 不会被调用。

原因：`@base-ui/react` 1.9.0 的 `useFocusableWhenDisabled` 对 Tab 以外的每个 keydown 调用 `preventDefault()`，而[命令分发](../../plugins/desktop/commands/README.md)把已被 `preventDefault()` 的按键当作控件处理过的按键，于是焦点停在这种按钮上时所有快捷键失效。在构建出的应用里看过（v0.1.0 W07，输入区的发送按钮，没有模型时不可用）：改之前焦点在它上面按 `Ctrl+,` 打不开设置；改之后能打开，`Enter` 与 `Space` 不触发点击，聚焦时提示“先添加一个模型”照常出现。

列表行（侧栏的会话行、设置视图的目录行）用这张表：高 32px（`h-8`），`rounded-md`，水平内边距 8px（`px-2`），`text-sm`，标题单行截断。选中比悬停明显，因为 `--accent` 的透明度高于 `--muted`。

## 样式入口

全应用只有一份全局样式：应用入口的 CSS 引入 Tailwind 和本包的 `theme.css`，再指出插件的源码目录。插件不带全局 CSS。

应用入口（`apps/desktop/src/renderer/style.css`）的全部内容：

```css
@import "tailwindcss";
@import "@sokami/ui-desktop/theme.css";
@source "../../../../plugins/desktop";
```

`theme.css` 的开头（示意）：

```css
@import "tw-animate-css";
@import "shadcn/tailwind.css";

@source "../";
@source "../../../../node_modules/streamdown/dist/*.js";

@custom-variant dark (&:is(.dark *));
```

下面各条除了注明的以外都是探针实测：

- Tailwind 4 的 Vite 插件不按模块依赖图扫描，只扫入口 CSS 所在项目的目录加上 `@source` 指到的路径。workspace 里的其他包必须用 `@source` 指出，否则它们用到的类不会生成。
- `@source` 的路径相对写这条指令的那个 CSS 文件。所以本包在 `theme.css` 里用 `@source "../"` 声明自己的 `src/`，应用入口不需要知道本包的内部目录。入口到 `plugins/desktop` 是四级 `../`（探针的入口在 `apps/desktop/src/` 下，是三级；这里多一级 `renderer/`，没有另测）。
- `@source` 写普通目录，或者把通配一直写到文件。写成以目录结尾的通配（`plugins/desktop/*/src`）不报错、不警告、什么也扫不到。
- 不写 `@import "tailwindcss" source("<仓库根>")`：它会把 `docs/`、`.agents/` 里的词也当成类名来源。
- 新增一个桌面插件不用改 CSS。反过来，放在 `plugins/desktop/` 下但没有装配进应用的插件，它的类名同样进产物。
- 扫描按目录，不按引用：本包里没有被任何插件引入的组件，它的类也进 CSS。探针里 34 个组件全扫是 116 291 B，只扫用到的 5 个是 36 047 B。不为此维护一份按组件的 `@source` 清单。
- `shadcn/tailwind.css` 来自 `shadcn` 这个 npm 包，它定义了 `data-open`、`data-closed`、`data-checked` 等 9 个自定义变体和 `scroll-fade-*`、`shimmer-*`、`no-scrollbar` 工具类。去掉这行 import 构建不报错，但这些类从产物里消失。所以 `shadcn` 必须留在本包的依赖里。
- 相对 `shadcn init` 生成的样式表，`theme.css` 的改动：去掉 `@import "tailwindcss"`（挪到应用入口）；引入 `@fontsource-variable/geist` 与 `@fontsource-variable/geist-mono` 并通过 `--sokami-font-sans`/`--sokami-font-mono` 支持桌面 `theme` 动态覆写字体栈；加两条 `@source`；保留官方 Neutral 颜色并追加 `--success`/`--warning`/`--link`、删掉没有使用者的图表与侧栏主色变量；加两个字号和“减少动效”的规则。
- Streamdown 的样式靠 Tailwind 扫描它的构建产物。不加那条 `@source` 时它的标题、链接用的类不生成，等于没有样式；加上之后 CSS 增加 12 311 B。Streamdown 由桌面 [`conversation`](../../plugins/desktop/conversation/README.md) 使用，本包不依赖它，只负责这条 `@source`。探针把这条写在应用入口；写在 `theme.css` 里用的是同一条“相对所在文件”的规则，路径是四级 `../`，实现时确认。`streamdown/styles.css` 只有 `animated` 属性用的动画，不引入。
- 两条指向 `node_modules` 的路径（Streamdown 的 `@source`、`shadcn/tailwind.css` 的解析）只在 pnpm 的 `nodeLinker: hoisted` 下验证过。
- Biome 要开 `css.parser.tailwindDirectives`，否则 `theme.css` 与入口 CSS 里的 `@source`、`@custom-variant`、`@theme`、`@apply` 报解析错误。
- 开发态热更新成立：改插件或本包的文件加一个新类，页面无刷新地得到新样式，React 状态保留。开发服务器里的类只增不减，删掉的类留在开发态的 CSS 里；生产构建每次从头扫描，不受影响。
- 推论，没有实测：Tailwind 的类是构建时生成的，运行时才装进来的第三方插件用到的、构建时没出现过的工具类没有样式。

### 内容安全策略

页面的内容安全策略由 [`apps/desktop`](../../apps/desktop/README.md) 设置，取值与理由在[安全](../../docs/subsystems/security.md)。本包对它的要求只有 `style-src` 里的 `'unsafe-inline'`，原因只有 Sonner 一个。

- 探针实测（`style-src 'self' 'unsafe-inline'`、`script-src 'self'`）：Card、Button、Switch、Tabs、Alert、Dialog、Popover、DropdownMenu、对话滚动容器、toast、Streamdown 加代码高亮，违规 0 条。
- 探针实测（把 `style-src` 收紧成 `'self'`）：违规只有 2 条，都来自 Sonner。Sonner 在被引入时往页面插一个 `<style>` 元素，不管有没有挂载 `Toaster`；它被拦下后 toast 失去定位和背景。其余组件、Streamdown 与 Shiki 照常：它们的行内样式经 React 设置，不受 `style-src-elem` 限制。
- 以后要去掉 `'unsafe-inline'` 时的做法（探针实测可行）：在样式入口加 `@import "sonner/dist/styles.css";`，Sonner 的样式随主 CSS 加载，toast 恢复正常；CSS 增加 14 046 B，那 2 条违规仍会出现在控制台里，因为运行时的插入照旧发生、照旧被拦。当前的策略允许内联样式，所以不加这行。
- 探针用的是自拟的完整策略，不是应用最终的策略；应用的策略定下来之后，这两组结果要在应用里重新确认。没有放进探针页面的组件（Tooltip、ContextMenu、Select、Combobox 等）在收紧的策略下是否有违规，实现时确认。

## 基础组件

基础组件是 shadcn/ui 的 Base UI 版本（style `base-nova`）的源码，由 `shadcn add` 写进 `src/components/`。下表一行一个文件：什么场合用、Sokami 改了什么。组件的部件名和 props 以源码为准，这里不抄。

所有文件共同的改动：经 Biome 格式化；保留官方 `base-nova` 的 `dark:` 样式类；写死的英文文字改成由调用方传入（下表各行写明是哪个 prop）。组件自身不含界面文字，文字来自调用方的词典。

| 文件 | 场合 | Sokami 改了什么 |
|---|---|---|
| `button` | 一切按钮。变体：`default`（一个视图里最主要的操作，最多一个）、`outline`、`secondary`（普通操作）、`ghost`（工具栏、与内容并排的操作）、`destructive`（删除等不可恢复的操作）、`link`。尺寸：`default` 32px、`sm` 28px、`xs` 24px、`lg` 36px；只有图标的正方形 `icon` 32px、`icon-sm` 28px、`icon-xs` 24px、`icon-lg` 36px | `disabled` 加 `focusableWhenDisabled` 由本包处理，不交给 Base UI（[控件状态的样式](#控件状态的样式)）。只有图标的按钮由调用方给 `aria-label` 并包一层 Tooltip |
| `input` | 单行文本 | 无 |
| `textarea` | 多行文本；设置里的等宽原文加 `font-mono text-code` | 无 |
| `input-group` | 带前置图标、后置操作或上下扩展栏的输入组合（对话输入区卡片、设置搜索栏、API Key 显隐） | 禁用样式只在输入控件本身被禁用时出现；点 addon 空白处同时兼容聚焦 `input` 与 `textarea`；位于 `combobox-content` 内部时抑制重复的焦点环与外描边 |
| `field` | 表单字段的外壳：标签在上、说明在下、错误替换说明的位置（`FieldError`）。必填不用星号，选填在标签后标明 | 无 |
| `label` | 不在 `field` 里的单个标签 | 无 |
| `select` | 选项不超过 20 个的下拉选择。字段的标签只给触发器命名；列表的名称由调用方传给 `SelectContent`：`aria-labelledby` 指向那个标签，没有可见标签时传 `aria-label` | `SelectContent` 的 `aria-label` 与 `aria-labelledby` 交给里面的列表（`role="listbox"`）。生成的写法把它们留在弹出层上，弹出层在有列表时是 `role="presentation"`，列表就没有可访问名称 |
| `combobox` | 带搜索的选择（模型选择器、字体选择器）。另有多选并直接排在页面里的形态：`<Combobox multiple inline open>`，列表不经浮层（模型页的“从服务获取”） | `ComboboxInput` 新增可选 `showSearch` 前置搜索图标，仅在需要尾随按钮时渲染后置 addon；置于 `ComboboxContent` 内部时以全宽无外框底部分隔线的搜索头呈现 |
| `switch` | 即时生效的二元设置 | 无 |
| `toggle`、`toggle-group` | 分段控件：2 到 4 个互斥的选项（主题模式），写 `<ToggleGroup variant="outline" spacing={0}>`，各段连在一起、共用描边。另有多选形态 `<ToggleGroup multiple …>`：一组可以各自开关、也可以一个都不选的选项（模型的思考档位，六段） | 选中的段由 `bg-muted` 改成 `bg-accent text-accent-foreground`：`--muted` 在 Sokami 是悬停的填充，选中要比悬停明显。键盘与空值见表后 |
| `dropdown-menu` | 按钮打开的操作菜单。危险项用 `variant="destructive"`，快捷键提示放在项的右侧 | 无 |
| `context-menu` | 右键菜单。里面的每一项在别处也有入口 | 无 |
| `popover` | 不挡住其余界面的小浮层 | 透传 `anchor` prop 给 Positioner |
| `tooltip` | 悬停或键盘聚焦时的简短说明，只放文字和键位提示，不承载必要信息 | 延迟由 `UiProvider` 统一给 500ms；默认加 `collisionPadding.top = 36` 避开 Windows 标题栏按钮区 |
| `hover-card` | 悬停或键盘聚焦时展示多行结构化元数据的卡片（模型与 Token 用量明细等） | 默认加 `collisionPadding.top = 36` 避开 Windows 标题栏按钮区 |
| `dialog` | 模态对话框（含设置弹窗、添加/编辑模型、远端模型获取） | 弹出层带 `data-sokami-modal` 与 `overscroll-contain`；遮罩保留官方 `bg-black/10` 并加 `no-drag` 与 `overscroll-contain`；`DialogContent` 的 `showCloseButton` 默认改为 `false`，为 `true` 时必须传 `closeLabel`；`DialogFooter` 的 `showCloseButton` 删掉（[模态与键盘](#模态与键盘)） |
| `alert-dialog` | 破坏性操作的确认。确认按钮写具体的动作，默认焦点在取消上 | 弹出层带 `data-sokami-modal`；遮罩同 `dialog` |
| `alert` | 内容区里的提示条。变体：`default`（中性的说明、进行中）、`destructive`（错误）、`warning`（警告）。左侧图标、正文，可以放操作和 [`Details`](#details) | 新增 `warning` 变体。根元素自带 `role="alert"`；不是错误的提示由调用方传 `role="status"` 覆盖 |
| `card` | 贴在页面上的内容容器，没有阴影 | 无 |
| `badge` | 小标签 | 新增 `warning` 与 `success` 语义变体（镜像官方 `destructive` 变体写法） |
| `avatar` | 实体/模型服务头像或首字母标识（`Avatar`、`AvatarImage`、`AvatarFallback`、`AvatarBadge`、`AvatarGroup`、`AvatarGroupCount`） | 无 |
| `button-group` | 相邻按钮与分裂按钮组合（`ButtonGroup`、`ButtonGroupSeparator`、`ButtonGroupText`） | 无 |
| `tabs` | 水平或垂直标签页（工作台面板栏、设置目录、终端多标签、Git/Hooks/Memory/Skills 视图切换） | `TabsList` 与 `TabsTrigger` 改为匹配自身 `data-horizontal:` / `data-vertical:`，防止垂直 `Tabs` 内嵌套水平 `Tabs` 时被外层 `group/tabs` 方向穿透 |
| `table` | 结构化可横向滚动表格（对话 Markdown 表格等） | 无 |
| `radio-group` | 互斥单选组（数据目录迁移模式选择卡等） | 无 |
| `accordion` | 纵向堆叠的手风琴折叠区（设置页提示词/记忆/技能展开区） | 无 |
| `skeleton` | 脉冲加载占位骨架 | 无 |
| `command` | 命令面板与可搜索列表（`Command`、`CommandDialog`、`CommandInput`、`CommandList`、`CommandEmpty`、`CommandGroup`、`CommandItem`、`CommandSeparator`、`CommandShortcut`） | 对齐官方 `base-nova`；`CommandDialog` 的 `title`/`description`/`closeLabel` 改为必填本地化 prop，且将 `DialogHeader` 置于 `DialogContent` 内保证读屏可达 |
| `spinner` | 转圈，颜色跟随文字，只在真的有操作在进行时出现 | `aria-label="Loading"` 改成 prop `label?: string`：传了就是 `role="status"` 加这个名称；不传就是 `aria-hidden="true"`，用在已经有文字说明的按钮里 |
| `kbd` | 键位提示与键位组（`Kbd`、`KbdGroup`） | 无 |
| `separator` | 分隔线 | 无 |
| `empty` | 空状态：图标、标题、一句说明、可选的操作 | 无 |
| `item` | 设置行与列表行（`SettingRow` 底层复用） | 无 |
| `scroll-area` | 自己画滚动条的滚动区域：滚动条盖在内容上，不占布局宽度 | 无 |
| `collapsible` | 展开与折叠 | 无 |
| `breadcrumb` | 路径面包屑（设置弹窗顶栏、会话标题栏） | 移除写死的英文 `aria-label="breadcrumb"` 与 `"More"`，由调用方传本地化文本；`BreadcrumbPage` 去掉无焦点的 `role="link"` |
| `checkbox` | 二元勾选框（高危风险确认等） | 无 |
| `slider` | 数值滑块（自动压缩阈值等） | 无 |
| `progress` | 进度条（`Progress`、`ProgressTrack`、`ProgressIndicator`） | 无 |
| `message` | 对话流中的消息容器（`Message`、`MessageContent`） | 无 |
| `bubble` | 对话气泡（用户消息气泡） | 保留官方 `dark:` 状态，新增使用 `--card` 的 `card` 变体，对话流胶囊圆角对齐 `ui.shadcn.com` 官网对话页（`rounded-3xl`） |
| `marker` | 对话时间线分隔标记（分叉边界、压缩分隔） | 收敛为 `text-xs` 与 `size-3.5` 图标，并在分隔线两侧保底 `before:min-w-4`/`after:min-w-4` |
| `trace` | 对话中 Agent 思考、只读探索分组与工具调用的折叠时间线（`Trace`、`TraceLine`、`TraceIcon`、`TraceTitle`、`TraceDescription`、`TraceCollapsible`、`TraceCollapsibleTrigger`、`TraceCollapsibleContent`） | `TraceLine` 的 `status` 兼容 `exactOptionalPropertyTypes`；`TraceCollapsibleContent` 仅按自身直系触发器是否含 `TraceIcon` 自适应纵线缩进，避免嵌套串扰 |
| `attachment` | 输入区与用户消息里的图片、文件和大段粘贴附件卡（`Attachment`、`AttachmentGroup`、`AttachmentMedia`、`AttachmentContent`、`AttachmentTitle`、`AttachmentDescription`、`AttachmentActions`、`AttachmentAction`、`AttachmentTrigger`） | 无 |
| `code-block` | 对话 Markdown 围栏代码块、工具输出、统一 diff 与只读提示词预览等结构化代码/原文块（`CodeBlock`、`CodeBlockHeader`、`CodeBlockTitle`、`CodeBlockActions`、`CodeBlockCopyButton`、`CodeBlockContent`、`CodeBlockLine`、`CodeBlockFooter`） | 对齐 `ui.shadcn.com` 官网对话页的无硬框线柔和底色（`bg-muted`、`rounded-2xl`/`rounded-xl`）与圆形无框悬停操作按钮（`rounded-full`，无顶栏悬浮态按变体用同色磨砂胶囊替代黑底描边）；`CodeBlockCopyButton` 写死的英文改为必填 prop `copyLabel`、`copiedLabel`（另支持可选 `disabledLabel`）并内置 Tooltip；`CodeBlockLine` 的 `added` 变体用 `--success` 语义令牌；Markdown 围栏高亮由 `conversation` 结合 `@streamdown/code` 逐行喂入 `CodeBlockLine` |
| `questionnaire` | 模型提问澄清栏（`Questionnaire`、`QuestionnaireProgress`、`QuestionnaireItem`、`QuestionnaireTitle`、`QuestionnaireDescription`、`QuestionnaireChoices`、`QuestionnaireChoice`、`QuestionnaireChoiceDescription`、`QuestionnaireInput`、`QuestionnaireError`、`QuestionnaireActions`、`QuestionnairePrevious`、`QuestionnaireSkip`、`QuestionnaireNext`、`QuestionnaireSubmit`） | 移除四个导航按钮写死的英文回退文字，由调用方传入本地化标签 |
| `message-scroller` | 对话记录的滚动容器，由桌面 `conversation` 使用 | `MessageScrollerViewport` 的 `aria-label` 改为必填；`MessageScrollerButton` 里写死的 `Scroll to end`、`Scroll to start` 改成必填的 prop `label` |
| `sonner` | 全应用唯一的 toast 容器 | 见 [toast](#toast) |

Alert 的 `warning` 变体是在 `alert.tsx` 的 `cva` 里加一个键，照 `destructive` 的写法换成 `warning` 令牌（取自探针，实测通过类型检查并生成了对应的规则）：

```ts
variant: {
  default: "bg-card text-card-foreground",
  destructive: "bg-card text-destructive *:data-[slot=alert-description]:text-destructive/90 *:[svg]:text-current",
  warning: "bg-card text-warning *:data-[slot=alert-description]:text-warning/90 *:[svg]:text-current",
},
```

组件的 props 类型由 `VariantProps<typeof alertVariants>` 推出，不用另改类型。给别的组件加变体是同样的做法。需要一种新的外观时给基础组件加变体，不在插件里覆盖样式。

各组件要注意的：

- 分段控件用 `ToggleGroup` 的单选形态。方向键在段之间移动焦点，`Space` 或 `Enter` 选中；选中的段再按一次会得到空值，调用方忽略空值，保证总有一段选中。这是按 Base UI 的行为写的，没有经过探针，实现时确认。
- `ToggleGroup` 的多选形态（`multiple`）与 `Combobox` 的多选内嵌形态（`multiple`、`inline`）：第一次用到它们的是 v0.1.0 W06 的模型页，在构建后的应用里经调试协议操作过。多选的 `ToggleGroup`：点一段或在它上面按 `Space`、`Enter` 切换这一段的 `aria-pressed`，方向键在段之间移动焦点，整个组是一个 Tab 停靠点；空值是合法的取值，不忽略。多选内嵌的 `Combobox`（另传 `open`）：列表直接排在容器里，焦点留在输入框，`↑` `↓` 移动高亮并把高亮项滚入视野，`Enter` 或点击切换一项的 `aria-selected`；勾选一项后组件会清空输入框（`onInputValueChange` 的 `reason` 是 `"input-clear"`），要保留搜索词的调用方忽略这一次；`filteredItems` 可以由调用方给出，被过滤掉的项保持选中。列表自己的滚动条是隐藏的，要可见的滚动条时在外面包一个滚动容器并让列表不限高。选中的样式和读屏报出的状态没有人看过、听过。
- 对话滚动容器必须显式传 `autoScroll`，它默认是 `false`（读源码）。探针实测：传了之后内容增长时一直贴底；用户向上滚 240px 后停止跟随并显示“回到底部”按钮，继续增长时位置不动；点按钮回到底部并恢复跟随；不传时内容增长而视口不动。离底部 8px 以内算在底部（`scrollEdgeThreshold` 的默认值，读源码）。消息项带 `content-visibility: auto`，没进过视口的消息用估计高度。行为在 `@shadcn/react` 的 `./message-scroller` 入口里，这个包还在 0.x，版本精确锁定。
- 探针页面里放过、在引擎里读过 DOM 与计算样式的组件是 Button、Card、Switch、Tabs、Alert、Dialog、Popover、DropdownMenu、对话滚动容器、toast。Tooltip、ContextMenu、Select、Combobox、ScrollArea、ToggleGroup 等只确认了类型检查、lint 与构建通过，表里关于它们的行为是按组件库的文档写的。
- 探针里装过、目前尚未使用的 `sheet` 不放进本包。

## 组合组件

组合组件是 Sokami 用基础组件拼出来、多个插件共用的组件，在 `src/composed/`：`Details`、`DiffView`、`RowError`、`SettingGroup` 与 `SettingRow`、`UiProvider`。它们同样不含界面文字：`Details` 的四个固定用词由 `UiProvider` 的 `labels` 给，其余文字由调用方传入。

### Details

`Details` 显示一段可展开、可复制的多行等宽原文，用于错误的“详情”：原始错误文本、退出码、响应体。

```ts
interface DetailsProps {
  /** 原文。按原样显示，不解析 Markdown，不截断。 */
  text: string;
  /** 初始是否展开。默认 false。 */
  defaultOpen?: boolean;
  /** 用户展开或收起时调用。给要记住这个状态的调用方用。 */
  onOpenChange?: (open: boolean) => void;
  /** 给出后，复制失败时调用它，不发 toast。 */
  onCopyFailed?: () => void;
  className?: string;
}
```

- 收起时只有一个按钮：Button 的 `ghost` 变体、`xs` 尺寸，文字是界面上下文里的 `labels.details`（见 [UiProvider](#uiprovider)），前面一个随展开旋转的箭头图标。它用 `collapsible` 实现，按钮带 `aria-expanded`。
- 展开后按钮下方出现原文区：`bg-muted`、`rounded-md`、内边距 8px、`font-mono text-code`，保留换行并在任意位置折行，文字可以选中。最高 240px（`max-h-60`），超过后在区内纵向滚动。
- 原文区右上角是复制按钮（`ghost`、`icon-xs`）。点击后调用 `navigator.clipboard.writeText(text)`，写入的是完整的 `text`。它的可访问名称与悬停提示是 `labels.copy`。成功后图标变成对勾、可访问名称变成 `labels.copied`，2 秒后恢复，不另外弹提示。失败时按钮不变，调用 `toast(labels.copyFailed)`；调用方给了 `onCopyFailed` 时改为调用它，不发 toast。后者给没有 `Toaster` 的地方用：渲染入口的启动失败视图在插件体系之外，`shell` 挂载的那个 `Toaster` 这时可能不存在（[启动失败视图](../../apps/desktop/README.md#启动失败视图)）。
- 展开与收起的过渡用标准过渡（150ms）。
- 展开状态由组件自己保存。调用方要在重新挂载后恢复它时，在 `onOpenChange` 里记下来，下一次经 `defaultOpen` 传回（对话里错误的“详情”这样做）。
- `text` 为空时调用方不渲染它。`Details` 不做脱敏，调用方传入之前处理。
- 规则的出处：有原始错误文本时放在“详情”里，可以展开、可以复制（[失败时的反馈](../../docs/design/interaction.md#失败)）。

### RowError

`RowError` 是显示在一行下方的错误文字，用于不在表单字段里的操作：设置行的保存失败、一个按钮的操作失败。表单字段的错误用 `field` 的 `FieldError`。

```ts
interface RowErrorProps {
  /** 错误文字，写法见文案规范的错误提示。 */
  children: React.ReactNode;
  /** 给出后，出错的控件用 aria-describedby 指向它。 */
  id?: string;
  /** 给出后，行尾出现一个关闭按钮（ghost、icon-xs），点击时调用它。 */
  onDismiss?: () => void;
  /** 关闭按钮的可访问名称与悬停提示。给了 onDismiss 就必须给。 */
  dismissLabel?: string;
  className?: string;
}
```

- 外观：`text-xs`、`text-destructive`，前面一个 14px 的 `CircleAlert` 图标，图标与文字相隔 4px，与上方那一行相隔 6px（`mt-1.5`），左边与那一行的内容对齐。文字可以折行。
- 根元素带 `role="alert"`，出现时读屏软件播报一次。
- 它没有自己的状态，也不会自己消失：调用方在错误存在期间渲染它，操作成功或用户改了输入之后不再渲染。
- 它只显示一行错误文字，加上可选的关闭按钮。错误带原始文本时，调用方把 [`Details`](#details) 放在它的下方（相隔 4px，左边对齐文字）：侧栏的行、设置行这些窄的位置都这样做。要放“重试”这类操作按钮，或要标题加正文两段时，用 `alert` 的 `destructive` 变体。
- 它自己不会消失：没有 `onDismiss` 时由调用方在错误不再成立时停止渲染；有 `onDismiss` 时用户也可以点关闭按钮，调用方在回调里清掉这条错误。
- 文字的写法见[文案的错误提示](../../docs/design/copy.md#错误提示)。

### SettingGroup 与 SettingRow

设置页的卡片和设置行，各设置页共用，规则在[设置页的规则](../../plugins/desktop/settings/README.md#设置页的规则)。

```ts
interface SettingGroupProps {
  /** 分组的标题，在卡片上方。 */
  title?: string;
  /** 若干 SettingRow，或直接排在卡片里的表单。 */
  children: React.ReactNode;
  className?: string;
}

interface SettingRowProps {
  /** 设置的名称。 */
  title: React.ReactNode;
  /** 名称下方的一句说明。 */
  description?: React.ReactNode;
  /** 行尾的控件。 */
  children?: React.ReactNode;
  /** 行下方的内容：RowError，有原始错误文本时下面再放 Details。 */
  below?: React.ReactNode;
  className?: string;
}
```

- `SettingGroup` 是一个 `section`：有标题时标题在卡片上方 8px 处（`text-xs`、`text-muted-foreground`），下面是一张 `card`，卡片自身没有内边距。页面把几个分组纵向排列，相隔 24px，间距由页面给。
- `SettingRow` 的内边距是左右 16px、上下 12px，内容区最小高 32px，合计最小高 56px。左边是名称（`text-sm`）和说明（`text-xs`、`text-muted-foreground`，可以折行），右边是控件，垂直居中、靠右，不被挤压。
- 同一张卡片里第二行起，行的上边有一条 1px 的 `--border`，左右各缩进 16px。
- `below` 渲染在行的内边距之内、内容区的下方，所以 `RowError` 的左边与名称对齐。
- 它们没有状态，不读设置：值、禁用、错误都由页面传入。

### UiProvider

`UiProvider` 是界面上下文，每个 React 根的最外层各有一个。它有两个 prop：`children`，和必填的 `labels`（`{ details: string; copy: string; copied: string; copyFailed: string }`）。`labels` 是 [`Details`](#details) 的四个固定用词：“详情”“复制”“已复制”和写入剪贴板失败时的那句 toast。它们由挂载 `UiProvider` 的一方从自己的词典取一次，用到 `Details` 的插件不再各写一份。页面里有两个根（[渲染入口](../../apps/desktop/README.md#渲染入口)）：入口自己的根用它包住启动视图与启动失败视图；桌面插件 [`slots`](../../plugins/desktop/slots/README.md) 创建的根里，桌面 [`shell`](../../plugins/desktop/shell/README.md) 的根组件把它放在最外层。别的插件不挂载它。

- 它包了 `lucide-react` 的 `LucideProvider`，`strokeWidth` 是 1.5（[图标](#图标)）。
- `labels` 经 React context 给到 `Details`。`Details` 渲染在没有 `UiProvider` 的树里时抛错，`message` 是 `Details must be rendered inside UiProvider`。
- 它包了 `tooltip` 的 `TooltipProvider`，`delay` 是 500ms：悬停 500ms 后出现提示。从一个提示移到相邻的另一个时是否立即出现取决于 Base UI 的 Provider，实现时确认。

## toast

toast 用 Sonner。`Toaster` 与 `toast` 都从 `@sokami/ui-desktop/components/sonner` 引入，插件不直接依赖 `sonner`。

- `Toaster` 只有一个 prop：`top`，第一条 toast 距窗口顶边的像素数。桌面 [`shell`](../../plugins/desktop/shell/README.md#toaster) 在根组件的末尾挂载一次，全应用只有这一个；`top` 由它给，因为顶上有什么（标题栏）归它。
- 它内部的配置固定为 `position="top-center" offset={{ top }} visibleToasts={3} duration={4000}`：窗口顶部居中，同时最多显示 3 条，4 秒后自动消失。
- 不放在底部：底部是视图放常驻控件的地方。在构建出的应用里看过（v0.1.0 W07，窗口内容区 1279×800）：放在右下角、距边 16px 时，toast 占 (907, 731)–(1263, 784)，输入区的发送按钮在 (1105, 739)–(1137, 771)，被整个盖住；toast 停留的 4 秒里点发送或停止，点到的是 toast。
- 探针实测的是放在右下角时的情况（窗口内容区 1282×802，连发 5 条）：5 条都在 DOM 里，其中 3 条 `data-visible="true"`；一条 toast 宽 356px、高 54px。窗口宽度小于 600px 时 Sonner 切到窄屏布局，toast 宽度撑满，两侧各留 16px；Sokami 的窗口最窄 720px，到不了这个布局。
- 明暗跟根元素的 `.dark` 类。`Toaster` 没有 `theme` 参数，不依赖 `next-themes`，也不需要任何插件把主题传进来。
- toast 的底色、文字、描边取语义令牌：`sonner.tsx` 把 Sonner 的 `--normal-bg`、`--normal-text`、`--normal-border` 接到 `--popover`、`--popover-foreground`、`--border`，圆角接到 `--radius`；操作按钮的颜色由 Sonner 从前两个变量推出。所以它们随 `.dark` 类变化（探针实测：加上 `dark` 类后 toast 的背景从 `oklch(1 0 0)` 变成 `#282828`，与 Sonner 的主题属性无关）。
- Sonner 自带的样式里另有几处不经这些变量、只随它的 `data-sonner-theme` 属性变化的颜色（读 `sonner/dist/styles.css`）：说明文字（`description`）、取消按钮（`cancel`）的底色、`richColors` 的各类型配色、`invert`。`shadcn add` 生成的 `sonner.tsx` 用 `next-themes` 的 `useTheme()` 给这个属性取值，没有它的 Provider 时落到 `"system"`，属性跟系统走而不是跟 `.dark` 走（探针实测：根元素没有 `dark` 类时属性已经是 `dark`）。本包的版本去掉 `next-themes`，在 `Toaster` 内部写 `theme={useRootDark() ? "dark" : "light"}`，这几处也就跟 `.dark` 一致。`useRootDark()` 用 `MutationObserver` 监听根元素的 `class` 属性，经 `useSyncExternalStore` 返回它有没有 `dark` 类。
- Sokami 不用 `richColors`、`invert`、`closeButton`。说明文字与取消按钮在两套主题下的样子没有在界面上看过，用到时确认。
- `toast` 是 Sonner 的 `toast` 原样再导出。调用方传已经从词典取好的文字：`toast(t("…"))`。带操作的 toast 传 `action` 并把 `duration` 设为 8000。
- 什么情况用 toast、为什么错误不只放在 toast 里，见[反馈](../../docs/design/interaction.md#反馈)。
- 相对生成代码的全部改动：主题来源如上；固定上面四个配置项；调用方的 props 只有 `top`，其余不透传给 Sonner；从同一个文件再导出 `toast`；严格 TypeScript 下 `theme` 的类型断言那一行随主题来源的改动一起消失。
- 没有在界面上看过：toast 的堆叠、进出动画、悬停展开的样子。指针悬停时是否暂停计时取决于 Sonner，实现时确认。

## 模态与键盘

本包对键盘只做两件事：给模态对话框打标记，以及把浮层对 `Esc` 的处理说清楚。命令与键位怎样分发在桌面 [`commands`](../../plugins/desktop/commands/README.md)。

- `dialog` 与 `alert-dialog` 的弹出层元素（Base UI 的 `Popup`）带 `data-sokami-modal` 属性。这个元素只在对话框打开期间存在于 DOM 里，所以 `document.querySelector("[data-sokami-modal]")` 不为空就表示有模态对话框开着；`commands` 据此在这期间不分发键位。两点约束：这两个组件不使用 `keepMounted`；关闭动画（100ms）期间元素还在，这段时间键位仍然不分发。
- `popover`、菜单、`tooltip`、`select`、`combobox` 不带这个属性：它们不挡住其余界面。
- Base UI 的浮层关闭时对 `Esc` 的 `keydown` 既调用 `preventDefault()`，也调用 `stopPropagation()`。探针实测（`@base-ui/react` 1.9.0，Dialog、Popover、Menu 三种，发送真实的按键）：挂在 `window` 上的捕获阶段监听器收到事件，当时 `defaultPrevented` 是 `false`；冒泡阶段的监听器收不到；分发结束后 `defaultPrevented` 是 `true`；浮层关闭，焦点回到触发它的按钮。没有浮层时两个监听器都收到，`defaultPrevented` 一直是 `false`。
- 由此：挂在 `window` 冒泡阶段的分发器收不到被浮层用掉的 `Esc`，本包不需要再补 `preventDefault()`。挂在捕获阶段的监听器会先于 Base UI 收到 `Esc`，必须自己判断有没有浮层开着。
- 输入法正在组字时按 `Esc` 不关浮层：Base UI 的监听器在 `isComposing` 时直接返回。这一条只读了源码，没有运行。
- 遮罩：`dialog` 与 `alert-dialog` 的遮罩沿用官方 `bg-black/10 supports-backdrop-filter:backdrop-blur-xs`，另加 `overscroll-contain` 与 `[-webkit-app-region:no-drag]`。
- 遮罩带 `-webkit-app-region: no-drag`（类 `[-webkit-app-region:no-drag]`）。遮罩盖住了标题栏，标题栏是可拖动区域；不加这条，落在标题栏范围内的点击被系统当成拖动窗口，到不了遮罩。
- 焦点：打开时焦点进入对话框并被限制在里面，关闭后回到触发它的控件，这是 Base UI 的行为。`alert-dialog` 的默认焦点在取消上，由调用方把取消按钮放在可聚焦顺序的第一个或用 `initialFocus` 指定（实现时确认 `initialFocus` 的用法）。
- 点击遮罩：`dialog` 关闭；带未保存输入的表单对话框由调用方拦下关闭；`alert-dialog` 不因点击遮罩关闭。这三条是按 Base UI 的文档写的，探针只测了 `Esc`，实现时确认。

## 新增或更新组件

新增一个基础组件有七步，全部经探针实际走过（加的是 `tabs` 与 `sheet`）。动手之前先确认现有组件加一个变体或组合不能满足。

1. 预览。在 `packages/ui-desktop` 目录下运行 `pnpm exec shadcn add <组件名> --dry-run`，看要新建的文件、要覆盖的已有文件、要加的依赖。
2. 添加。同一目录运行 `pnpm exec shadcn add <组件名>`，对每个“已存在，是否覆盖”的提问回答 N。不加 `--overwrite`：它会把已有组件换回 registry 的原样，丢掉 Sokami 的改动。
3. 格式化与自动修复。在仓库根运行 `pnpm exec biome check --write packages/ui-desktop/src`。
4. 类型检查。运行 `pnpm typecheck`。出现 TS2375 或 TS2379 时按下面“严格 TypeScript”的写法改。
5. Lint。运行 `pnpm lint`。有剩余时按下面“Biome”的原则处理。
6. 手改。逐项看：`src/lib/`、`src/hooks/` 下有没有新增的 `.tsx` 文件，有就给 `exports` 加精确条目；`package.json` 的依赖有没有变、是不是精确版本；`theme.css` 有没有被改动；写死的英文文字改成 prop；保留官方 `base-nova` 的 `dark:` 类；在[基础组件](#基础组件)的表里加一行。
7. 构建。运行 `pnpm build`，并且要有代码真的引入了新组件：`exports` 漏了条目时类型检查可能发现不了。

之后在明暗两套主题下把新组件的全部状态看一遍（[界面的人工检查](../../docs/testing.md#界面的人工检查)）。

要避开的：

- 非交互地运行第 2 步会静默失败。探针实测：`pnpm exec shadcn add tabs sheet -y` 在没有终端输入的环境里停在“是否覆盖 `button.tsx`”的提问上，退出码是 0，只写出了 `tabs.tsx`，没有任何报错；`-y` 不回答这个提问。在脚本或 Agent 的命令行里写 `printf 'n\n' | pnpm exec shadcn add <组件名> -y`（每个提问喂一个 `n`），跑完核对文件确实生成了。
- `shadcn init` 与 `shadcn apply` 在本包里不能用（探针实测：报找不到受支持的框架）。`components.json` 是手写的：`style` 为 `base-nova`，`tailwind.css` 指向 `src/styles/theme.css`，`aliases` 用包自引用（`@sokami/ui-desktop/components`、`@sokami/ui-desktop/lib`、`@sokami/ui-desktop/hooks`）。命令行工具按 `package.json` 的 `exports` 解析这些别名，不需要 tsconfig 的 `paths`。
- 更新一个已有组件到 registry 的新版本没有自动的办法：在临时目录里生成新版，与仓库里的文件对比后手工合并。探针没有执行过 `--overwrite`。

严格 TypeScript。根 tsconfig 开着 `exactOptionalPropertyTypes`，生成代码里“把可能是 `undefined` 的值传给可选属性”的地方报 TS2375 或 TS2379。探针里 34 个组件只有两行：

| 文件 | 原样 | 改成 |
|---|---|---|
| `components/sonner.tsx` | `theme={theme as ToasterProps["theme"]}` | `theme={theme as NonNullable<ToasterProps["theme"]>}`（本包改了主题来源之后这一行不再存在） |
| `lib/highlighter.tsx`（属于 `code-block`，v0.1 不在本包里） | `grammarState: state,` | `...(state ? { grammarState: state } : {}),` |

两种改法就是通用的写法：`NonNullable` 断言，或者条件展开。`verbatimModuleSyntax` 与 `erasableSyntaxOnly` 没有引出报错。

Biome。生成代码原样过不了检查（探针：38 个文件 97 个错误），采用的做法是自动修复加对组件目录关掉 5 条规则，不把目录排除出 Biome：这样组件代码与全仓库同一风格，Sokami 自己加的变体也被检查。根 `biome.json` 里与本包有关的片段（取自探针）：

```json
{
  "css": { "parser": { "tailwindDirectives": true } },
  "overrides": [
    {
      "includes": ["packages/ui-desktop/src/components/**"],
      "linter": {
        "rules": {
          "a11y": {
            "noLabelWithoutControl": "off",
            "noNoninteractiveTabindex": "off",
            "useKeyWithClickEvents": "off",
            "useSemanticElements": "off"
          },
          "suspicious": { "noArrayIndexKey": "off" }
        }
      }
    }
  ]
}
```

- 关掉的 5 条都对应生成代码的既定写法（通用的 `<label>` 包装、`role="group"` 的 `div`、按行号做 key 等）。新增组件后 `pnpm lint` 还有剩余时逐条看：属于生成代码的既定写法才往 `overrides` 里加规则，否则改代码。
- 安全修复消不掉的两类（`noDoubleEquals`、`noUnusedImports`）用 `pnpm exec biome lint --write --unsafe --only=suspicious/noDoubleEquals --only=correctness/noUnusedImports packages/ui-desktop/src` 定点修。
- `src/composed/` 不在放宽的范围里。
- `src/styles/theme.css` 另有一条 `overrides`，关掉 `complexity/noImportantStyles`：减少动效的那一段要压过组件自己的动画时长，必须用 `!important`。

新增一个组合组件：先确认它被两个以上的插件使用，只有一个插件用的组件留在那个插件里。文件放 `src/composed/`，文字全部经 props 传入，在[组合组件](#组合组件)写明 props 与行为。

## 测试

组件靠界面检查，不写快照测试，也不写渲染测试；纯函数和样式表的约束有针对性测试。`useRootDark()` 是包着 `MutationObserver` 的几行钩子，没有 DOM 和渲染就测不了，归界面检查：切换主题后已经显示着的 toast 随之换成另一套颜色。测什么、怎么跑见[测试](../../docs/testing.md)。

| 对象 | 测什么 |
|---|---|
| `cn()` | 条件为假的类被去掉；Tailwind 的冲突类后者胜出（`cn("px-2", "px-4")` 得到 `px-4`）。它固定住基础组件依赖的合并行为，升级 `cn` 这个依赖时由它把关 |
| `theme.css` | `:root` 与 `.dark` 定义的变量名集合相同；[颜色](#颜色)一节列出的令牌都在，没有多余的颜色变量；`--sidebar` 与 `--sidebar-foreground` 在两组里都是六位小写的 `#rrggbb` |

`WINDOW_COLORS` 与令牌相等的那项测试属于 [`apps/desktop`](../../apps/desktop/README.md)，它读的是本包的 `src/styles/theme.css`。

界面检查的范围：每个基础组件与组合组件的全部状态（默认、悬停、按下、键盘焦点、禁用，适用时还有选中、进行中、错误），在明暗两套主题下各看一遍。仓库里没有组件陈列页：一个组件在第一个使用它的工作项里、在使用它的那块界面上看，那一项的验收记下看过哪些组件；做法与记录方式见[界面的人工检查](../../docs/testing.md#界面的人工检查)。

## 限制与后续

- 取值都是设计初值。下面这些只有脚本读到的数值，没有人在界面上看过：四层中性色与三个自有令牌在两套主题下的观感；切换 `.dark` 时有没有闪烁；侧栏用 `--sidebar` 的效果；图标线宽 1.5 与 2 哪个合适；`font-medium` 的中英混排是否别扭；toast 的堆叠与动画；焦点环在浅色下是否足够明显。
- 明暗只有两套，没有高对比度主题。不专门适配 Windows 的高对比度模式，但不做阻碍它的事：不用背景图传达信息。
- 只验证了 Windows 11 上的字体。没有 Noto Sans SC、没有 Cascadia 的系统上各落到哪个字体，实现时确认。
- 样式入口里指向 `node_modules` 的路径依赖 pnpm 的 `nodeLinker: hoisted`。
- 运行时才装进来的第三方插件不能依赖构建时没出现过的 Tailwind 工具类；这类插件自带 CSS 或只用语义变量。v0.1 没有这类插件。
- `@shadcn/react` 还在 0.x，接口可能变。版本精确锁定，升级时重跑对话滚动容器与澄清问卷的相关检查。
