# @sokami/ui-desktop

`TraceCollapsibleTrigger` 的整行都可点击，最小高度为 24px。

`@sokami/ui-desktop` 是桌面的视觉系统：主题样式表（明暗两套语义令牌）、`cn()`、基础组件、几个组合组件和 `toast`。它是库，不是插件：没有 `apply`，不进组合，不接触 `ctx`。

- 使用者：`apps/desktop` 的渲染入口（引入样式表、画启动视图）和全部桌面 GUI 插件。插件怎样使用它见[桌面插件规则](../../plugins/desktop/AGENTS.md)与[代码规范的样式一节](../../docs/conventions.md#样式)。
- 依赖：`react`、`@base-ui/react`、`@shadcn/react`（对话滚动容器与澄清问卷）、`@fontsource-variable/geist`、`@fontsource-variable/geist-mono`、`@tanstack/react-table`（v9 `DataTable`）、`@tanstack/react-virtual`（`useVirtualRows` 动态行高、视口预渲染与键盘焦点保留）、`class-variance-authority`、`cmdk`、`cn`、`embla-carousel-react`（多图 `Carousel`）、`input-otp`（8 位配对码 `InputOTP`）、`katex`、`lucide-react`、`mermaid`、`react-resizable-panels`（可拖拽分栏）、`recharts`（`Chart` 数据可视化）、`rehype-katex`、`remark-math`、`shiki`、`sonner`、`streamdown`、`@streamdown/cjk`、`@streamdown/code`；构建时需要 `tailwindcss`、`tw-animate-css`、`shadcn`（命令行工具，同时提供 `shadcn/tailwind.css`）。不依赖任何 `@sokami/*` 包。
- 本文写什么：令牌的名字与取值、什么场合用哪个组件、Sokami 对组件库的源码改了什么。组件库自己的默认 props 不重抄（[组件库与规范的分工](../../docs/design/README.md#组件库与规范的分工)）；各平台一致的交互规则在[交互](../../docs/design/interaction.md)；一块界面的规格在拥有它的桌面插件的 README。

本文的事实有三种来源，行文里分开写。“探针实测”是界面栈探针实际运行得到的结果，记录在[桌面界面技术栈](../../.agents/notes/implemented/architecture/2026-11-16-desktop-ui-stack.md)的“验证”一节。“读源码”是只读了生成代码或依赖的源码、没有运行。其余是设计上的决定。颜色、字号、圆角、阴影的取值是设计初值：令牌的名字和角色固定，取值在真实界面上看过才算定下来，规则见[规范怎么用](../../docs/design/README.md#规范怎么用)。

键盘操作通过 `@sokami/ui-desktop/lib/keyboard` 的 `primaryModifier`、`primaryEnter` 和 `shortcutLabel` 统一处理平台差异。仅对快捷键标签和含快捷键的界面提示应用格式化，配置值和用户文本保持原样。

## 结构与导出

包是源码优先的：`exports` 直接指向 `src/` 下的 `.ts`、`.tsx`、`.css`，没有构建步骤，由应用的 Vite 与 TypeScript 直接处理。

```text
packages/ui-desktop/
  package.json
  components.json            shadcn 命令行工具的配置，手写
  src/
    styles/theme.css         主题样式表：令牌（含 --chart-1..5、--sidebar-*）、Tailwind 的主题映射、扫描范围与流式消息微动效
    styles/typeset.css       vendored 官方 shadcn/typeset 零优先级流式排版与 .typeset-chat/.typeset-compact/.typeset-docs 预设
    styles/palettes.css      官方 6 套非默认 OKLCH 基础色盘（stone/zinc/mauve/olive/mist/taupe）与 [data-palette-swatch] 规则
    components/              shadcn add 生成的 base-rhea 基础组件（55 个），一个组件一个文件
    composed/                Sokami 自己写的组合组件
      confirm-dialog.tsx
      data-table.tsx         基于 TanStack Table v9 的可排序与全局搜索筛选表格
      details.tsx
      diff-view.tsx
      icon-action-button.tsx
      inline-rename-input.tsx
      markdown.tsx
      menu-entries.tsx
      rich-blocks.tsx        离线 KaTeX 数学公式、严格模式 Mermaid 图表（含 XML DOM SVG 清洗）与沙箱 Artifact 预览块
      row-error.tsx
      setting-row.tsx
      sokami-logo.tsx        官方纯代码 `>_<` 品牌矢量标志（`glyph` 裸符号 / `tile` 无框素纸白瓷砖）
      subagent-orb.tsx
      trust-banner.tsx
      ui-provider.tsx
    hooks/use-lasting.ts     一件事持续够久了没有：等待超过 300ms 才显示进度
    hooks/use-mobile.ts      响应式视口断点（<768px）检测，供 Sidebar 使用
    hooks/use-root-dark.ts   读根元素有没有 .dark 类
    workers/                 独立 Worker 入口，避开外部插件共享模块在渲染器中的预加载
    lib/
      code-fence.ts          围栏代码块元信息解析与行号策略
      diff-highlighter.ts    Shiki JS 引擎 Diff 行高亮
      diff-rows.ts           统一/双栏 Diff 行模型构建
      format.ts              Token 紧凑/精确格式化与会话家族根查找
      motion.ts              `prefers-reduced-motion` 查询与滚动行为辅助
      overlay.ts             浮层默认 collisionPadding 与模态关闭后 Tooltip 焦点恢复抑制（markModalClosed）
      plain-links.ts         http(s)/页内链接校验与非 web 链接纯文本化 rehype 插件
      utils.ts               cn()
```

`exports` 有六条：

```json
{
  "exports": {
    "./theme.css": "./src/styles/theme.css",
    "./typeset.css": "./src/styles/typeset.css",
    "./components/*": "./src/components/*.tsx",
    "./composed/*": "./src/composed/*.tsx",
    "./lib/*": "./src/lib/*.ts",
    "./hooks/*": "./src/hooks/*.ts"
  }
}
```

| 引入路径 | 得到什么 |
|---|---|
| `@sokami/ui-desktop/theme.css` | 主题样式表（内置引入 `typeset.css` 与 `palettes.css`），只由应用入口的 CSS 引入一次（[样式入口](#样式入口)） |
| `@sokami/ui-desktop/typeset.css` | 官方 `shadcn/typeset` 零优先级流式排版样式与桌面密度预设（`.typeset-chat` / `.typeset-compact` / `.typeset-docs`） |
| `@sokami/ui-desktop/components/<文件名>` | 一个基础组件文件的全部具名导出，例如 `import { Button } from "@sokami/ui-desktop/components/button"`（[基础组件](#基础组件)） |
| `@sokami/ui-desktop/components/sonner` | `Toaster` 与 `toast`（[toast](#toast)） |
| `@sokami/ui-desktop/hooks/use-text-preview` | `useTextPreview` 按需读取当前 UTF-8 文本预览，关闭时释放，切换资源忽略旧结果 |
| `@sokami/ui-desktop/lib/text-pages` | `readTextPages` 按解码出的实际字节数续读，调用方传入不可变数据源和分页函数 |
| `@sokami/ui-desktop/composed/confirm-dialog` | `ConfirmDialog` |
| `@sokami/ui-desktop/composed/data-table` | `DataTable`、`DataTableColumnHeader`、`DataTableColumnDef`（TanStack Table v9） |
| `@sokami/ui-desktop/composed/details` | `Details` |
| `@sokami/ui-desktop/composed/diff-view` | `DiffView` |
| `@sokami/ui-desktop/composed/icon-action-button` | `IconActionButton` |
| `@sokami/ui-desktop/composed/inline-rename-input` | `InlineRenameInput` |
| `@sokami/ui-desktop/composed/markdown` | `Markdown`、`MarkdownCitation`、`markdownLabels` |
| `@sokami/ui-desktop/composed/menu-entries` | `DropdownMenuEntries`、`ContextMenuEntries` |
| `@sokami/ui-desktop/composed/rich-blocks` | `MermaidBlock`、`MathFenceBlock`、`ArtifactPreviewCard` |
| `@sokami/ui-desktop/composed/row-error` | `RowError` |
| `@sokami/ui-desktop/composed/setting-row` | `SettingGroup`、`SettingRow` |
| `@sokami/ui-desktop/composed/sokami-logo` | `SokamiLogo` |
| `@sokami/ui-desktop/composed/subagent-orb` | `SubagentOrb` |
| `@sokami/ui-desktop/composed/trust-banner` | `TrustBanner` |
| `@sokami/ui-desktop/composed/ui-provider` | `UiProvider` |
| `@sokami/ui-desktop/lib/code-fence` | `parseCodeFenceMeta`、`isShellFenceLanguage`、`trimTrailingNewlines`、`shouldShowCodeLineNumbers` |
| `@sokami/ui-desktop/lib/diff-highlighter` | Diff 语法高亮工具 |
| `@sokami/ui-desktop/lib/diff-rows` | Unified/Split Diff 行构建与选择范围工具 |
| `@sokami/ui-desktop/lib/format` | `formatCompactTokens`、`formatExactTokens`、`resolveRootSessionId` |
| `@sokami/ui-desktop/lib/motion` | `prefersReducedMotion`、`preferredScrollBehavior`（同步命令式 JS 滚动/光标闪烁与系统减少动效偏好） |
| `@sokami/ui-desktop/lib/overlay` | `DEFAULT_COLLISION_PADDING`（`{ top: 36, right: 8, bottom: 8, left: 8 }`）、`FOCUS_RESTORE_SUPPRESS_MS`（`300`）、`markModalClosed`、`isModalFocusRestoring` |
| `@sokami/ui-desktop/lib/plain-links` | `MAX_WEB_URL_LENGTH`、`isWebUrl`、`isSafeExternalWebUrl`、`normalizeCitationUrl`、`formatSafeDisplayUrl`、`isInPageLink`、`plainLinks` |
| `@sokami/ui-desktop/lib/utils` | `cn()`：合并条件类名，Tailwind 的冲突类后者胜出 |
| `@sokami/ui-desktop/hooks/use-lasting` | `useLasting(active, delayMs?)`：`active` 持续满 `delayMs`（默认 `PROGRESS_DELAY_MS`，300）之后为 `true`，一结束就回到 `false`。各处“超过 300ms 才出现转圈”都用它 |
| `@sokami/ui-desktop/hooks/use-mobile` | `useIsMobile(): boolean`（`<768px`） |
| `@sokami/ui-desktop/hooks/use-root-dark` | `useRootDark(): boolean` |

规则：

- 没有 `"."` 入口。按文件引入，应用只打包用到的组件。
- 插件不直接引入 `@base-ui/react`、`@tanstack/react-table`、`embla-carousel-react`、`input-otp`、`react-resizable-panels`、`recharts`、`sonner`、`cn`、`class-variance-authority`，只从本包引入。图标直接从 `lucide-react` 按名字引入（[图标](#图标)）。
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
- 明暗的差异由令牌层与基础组件自身的官方 `dark:` 类共同表达。插件的组件不写 `dark:` 变体；`src/components/` 下的基础组件完整保留 shadcn 官方 `base-rhea` 默认的 `dark:` 类（如输入框与描边按钮的 `dark:bg-input/30`、开关滑块的 `dark:data-checked:bg-primary-foreground` / `dark:data-unchecked:bg-foreground`、危险态的 `dark:bg-destructive/20`），确保深浅两套主题与 `ui.shadcn.com` 官方视觉质感一致。
- 基础色盘由根元素上的 `data-base-color` 属性控制（默认 `neutral` 使用 `theme.css`）；`src/styles/palettes.css` 定义官方其余 6 套 OKLCH 基础色盘（`stone`、`zinc`、`mauve`、`olive`、`mist`、`taupe`）的明暗覆写与 `[data-palette-swatch="..."]` 色点样式，插件内零硬编码色值。

### 颜色

下表是 `theme.css` 里全部的颜色变量。配色基于 `ui.shadcn.com` 官方 Neutral 灰阶，并对浅色 `--muted-foreground`（`#616161`）、`--destructive`（`#b13428`）、`--ring`（`#737373`）与深色 `--muted-foreground`（`#adadad`）做了纯中性/深红微调以确保全表面满足 WCAG 2.1 AA 对比度（由 `theme.test.ts` 回归守卫）；另保留 `--success`、`--warning`、`--link`、`--agent-1`–`6`、`--diff-*` 与 CodeMirror 6 `--cm-tok-*` 语义令牌。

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
| `--muted-foreground` | `#616161` | `#adadad` | 说明、时间、占位文字 |
| `--accent` | `#e5e5e5` | `#404040` | 持续的选中、菜单与列表的高亮项 |
| `--accent-foreground` | `#171717` | `#fafafa` | 选中项、高亮项上的文字 |
| `--destructive` | `#b13428` | `#ff6568` | 错误、失败、删除 |
| `--border` | `#e5e5e5` | `rgb(255 255 255 / 10%)` | 分隔线、卡片与浮层的描边 |
| `--input` | `#e5e5e5` | `rgb(255 255 255 / 15%)` | 控件描边，及深色下输入框/描边按钮的 `dark:bg-input/30` 填充基底 |
| `--ring` | `#737373` | `#737373` | 中性键盘焦点环 |
| `--sidebar` | `#fafafa` | `#171717` | 标题栏与侧栏的底色，也是窗口底色与标题栏按钮区的底色 |
| `--sidebar-foreground` | `#0a0a0a` | `#fafafa` | 标题栏与侧栏上的文字，也是标题栏按钮区的符号色 |
| `--sidebar-accent` | `#ebebeb` | `#262626` | 侧栏里选中的行 |
| `--sidebar-accent-foreground` | `#171717` | `#fafafa` | 侧栏里选中行的文字 |
| `--sidebar-border` | `#e5e5e5` | `rgb(255 255 255 / 10%)` | 侧栏与主区之间的分隔线 |
| `--success` | `#1a7f3c` | `#73bd8b` | 成功、已连接、代码新增 |
| `--warning` | `#8a5a00` | `#d7b07a` | 警告、需要注意 |
| `--link` | `#0b62d6` | `#7ab7ff` | 链接 |
| `--agent-1`–`--agent-6` | `#16a34a` / `#0284c7` / `#db2777` / `#7c3aed` / `#d97706` / `#0d9488` | `#5ee9b5` / `#7dd3fc` / `#e879a9` / `#c4b5fd` / `#fbbf24` / `#5eead4` | 子代理标识几何徽标（`SubagentOrb`）的确定性配色 |
| `--diff-add-bg` / `--diff-add-gutter` | `rgb(26 127 60 / 10%)` / `18%` | `rgb(115 189 139 / 13%)` / `22%` | `DiffView` 新增行与行号槽底色 |
| `--diff-del-bg` / `--diff-del-gutter` | `rgb(177 52 40 / 9%)` / `16%` | `rgb(255 101 104 / 13%)` / `22%` | `DiffView` 删除行与行号槽底色 |
| `--diff-hunk-bg` / `--diff-select-bg` | `rgb(11 98 214 / 7%)` / `15%` | `rgb(122 183 255 / 10%)` / `18%` | `DiffView` hunk 头与选区底色 |
| `--sidebar-primary` / `--sidebar-primary-foreground` / `--sidebar-ring` | 官方 `Sidebar` 令牌 | 官方 `Sidebar` 令牌 | 侧栏主强调与焦点环（`theme.css` 定义，`palettes.css` 随色盘覆写） |
| `--chart-1`–`--chart-5` | 官方明色 OKLCH 序列 | 官方暗色 OKLCH 序列 | `Chart` 数据可视化语义色（上下文 6 维度横向柱状图等） |
| `--cm-tok-*`（9 项） | GitHub Light 语义色（见 `theme.css`） | GitHub Dark 语义色（见 `theme.css`） | CodeMirror 6 零重建主题语法高亮 |

规则：

- `:root` 声明 `color-scheme: light`，`.dark` 声明 `color-scheme: dark`，页面 `<head>` 声明 `<meta name="color-scheme" content="light dark">`；`@layer base` 给 `body` 设 `bg-background text-foreground antialiased`，并通过 `::-webkit-scrollbar` 统一设置 `6px` 无三角箭头圆角细滚动条（避免 `scrollbar-width: thin` 在 Windows Chromium 下回退为原生三角箭头；`ScrollArea` 视口与 `.no-scrollbar` 显式隐藏原生滚动条）。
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

| 前景 | 浅色：基础表面（最低） | 浅色：`--accent` 上 | 深色：基础表面（最低） | 深色：`--accent` 上 |
|---|---|---|---|---|
| `--foreground` | 19.80（`#ffffff`） | 15.72 | 17.18（`#171717`） | 9.93 |
| `--muted-foreground` | 5.93（`#fafafa`） | 4.92 | 7.99（`#171717`） | 4.62 |
| `--sidebar-foreground` 的 80% | 10.90（`--sidebar`） | 10.59（`--muted`） | 11.23（`--sidebar`） | 9.77（`--muted`） |
| `--destructive` | 5.93（`#fafafa`） | 4.92 | 6.24（`#171717`） | 3.61（仅图标） |
| `--destructive` 在危险按钮底色上 | 5.31（10%）/ 4.51（20% hover） | — | 4.66（20% dark） | — |
| `--success` | 5.07 | 4.02（仅图标） | 8.01 | 4.63 |
| `--warning` | 5.93 | 4.71 | 8.86 | 5.13 |
| `--link` | 5.63 | 4.47（仅图标） | 8.58 | 4.96 |
| `--ring`（1px 边框，非文本 ≥ 3:1） | 4.54（`--sidebar`）/ 4.74（`#ffffff`） | 4.35（`--muted`） | 3.78（`#171717`）/ 4.18（`#0a0a0a`） | — |
| `--primary-foreground` 在 `--primary` 上 | 17.18 | — | 14.23 | — |

- 正文与弱文字（`--foreground`、`--muted-foreground`、`--sidebar-foreground` 80%）在明暗两套的全部基础与高亮表面上均 ≥ 4.5:1（由 `src/styles/theme.test.ts` 自动校验）。
- 浅色 `--destructive` 取 `#b13428`，在危险按钮的 10% 底色（5.31:1）、20% 悬停底色（4.51:1）及 `diff-del-gutter`（4.82:1）上均 ≥ 4.5:1。
- 浅色 `--ring` 取 `#737373`，在 `#ffffff` 与 `#fafafa` 上 ≥ 4.54:1；Windows 高对比度（`forced-colors: active`）下由 `theme.css` 统一兜底 `2px solid Highlight` 外轮廓。
- 禁止在插件中对 `text-muted-foreground` 叠加 `/60`–`/80` 半透明衰减导致文字跌破 4.5:1。

### 字体与字号

默认内置离线打包的官方可变字体 `@fontsource-variable/geist`（`Geist Variable`）与 `@fontsource-variable/geist-mono`（`Geist Mono Variable`）覆盖西文、数字与代码，中文字符与中文标点默认回退到 Windows 系统字体（`Microsoft YaHei UI` / `Microsoft YaHei`）。`theme.css` 在 `@theme inline` 中将 `--font-sans` 与 `--font-mono` 映射到可运行时覆写的自定义属性 `--sokami-font-sans` 与 `--sokami-font-mono`（由桌面 [`theme`](../../plugins/desktop/theme/README.md) 按用户的自定义字体设置覆写）：

| 令牌 | 默认取值 |
|---|---|
| `--font-sans` | `var(--sokami-font-sans, "Geist Variable", "Segoe UI", "Microsoft YaHei UI", "Microsoft YaHei", system-ui, sans-serif)` |
| `--font-mono` | `var(--sokami-font-mono, "Geist Mono Variable", "Cascadia Mono", "Cascadia Code", Consolas, "Microsoft YaHei UI", "Microsoft YaHei", monospace)` |

- `Geist Variable` 与 `Geist Mono Variable` 的 `@font-face` 仅覆盖 Latin / Cyrillic / Vietnamese 的 `unicode-range` 且支持连续字重 `100–900`，不会拦截中文字符或中文标点。
- 默认中文字体微软雅黑仍只有 Light / Regular / Bold 三个离散字重，中文层级依然优先靠字号与颜色区分。
- 等宽字体的中文默认回退到微软雅黑（或用户指定的中文字体），不追求中英文严格 2:1 等宽。

字号沿用 Tailwind 的默认阶梯，另加三个 Sokami 的字号。字号和行高成对使用，写一个工具类同时得到两者。

| 工具类 | 字号／行高 | 用途 |
|---|---|---|
| `text-xs` | 12px／16px | 徽标、键位提示、说明、时间、分组标题、行下方的错误 |
| `text-ui-sm` | 13px／20px | 紧凑界面列表行（侧栏项目与会话行、搜索结果标题、紧凑导航按钮） |
| `text-code` | 13px／20px | 代码块、行内代码、等宽的原文 |
| `text-sm` | 14px／20px | 界面的默认字号：按钮、菜单项、侧栏行、输入框、表单标签、设置行 |
| `text-prose` | 15px／26px | 对话正文：用户消息、助手回复、输入区 |
| `text-base` | 16px／24px | 卡片标题、小节标题 |
| `text-xl` | 20px／28px | 页面标题 |
| `text-2xl` | 24px／32px | 空状态的大标题 |

- `text-ui-sm`、`text-code` 与 `text-prose` 在 `src/styles/theme.css` 的 `@theme` 里定义，并在 `src/lib/utils.ts` 中通过 `cn/config` 的 `createCn` 注册进 `theme.text`（由 `src/lib/utils.test.ts` 校验与 `@theme` 同步）。所有组件必须经 `@sokami/ui-desktop/lib/utils` 导入 `cn`，禁止直接 `from "cn"`，否则自定义字号会被误判为文字颜色并吞掉 `text-muted-foreground` 等颜色类。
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
| `rounded-md` | 8px（0.8 倍） | 紧凑微件、表格滚动容器 |
| `rounded-lg` | 10px（1 倍） | 内嵌小徽章与细节容器 |
| `rounded-xl` | 14px（1.4 倍） | 菜单项、侧栏/目录导航行、紧凑列表项 |
| `rounded-2xl` | 18px（1.8 倍） | 按钮、输入框、分段控件、菜单、代码块、表格外框（在 `h-8` 32px 下形成完整胶囊） |
| `rounded-3xl` | 22px（2.2 倍） | 浮层（Popover / HoverCard / Select / DropdownMenu）与用户消息气泡（`bubble`） |
| `rounded-4xl` | 26px（2.6 倍） | 卡片、对话框（`rounded-[min(var(--radius-4xl),24px)]`）与胶囊徽标（`badge`） |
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
| 菜单、弹出层 | `shadow-lg` 加 `ring-1 ring-foreground/5 dark:ring-foreground/10`，这是 `base-rhea` 生成代码的原样 |
| 对话框 | `shadow-xl` 加 `ring-1 ring-foreground/5 dark:ring-foreground/10` 与遮罩 |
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

- 基础组件的焦点样式统一为 `focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/30`（`base-rhea` 默认值），即 1px 描边变为 `--ring`，外加一圈 3px、30% 透明的 `--ring`。输入框也是这一组，不另有一套。
- 插件自己组合的可聚焦元素写 `outline-none` 加同样的三个类，并且要有 1px 的描边供它变色；没有可见描边的元素写 `border border-transparent`。
- `--ring` 对四层基础表面的对比度见[对比度](#对比度)一节（浅色不低于 5.07，深色不低于 7.05），这是那一圈 1px 描边的对比度。外面 50% 的那一圈叠到表面上之后，浅色是 2.15 至 2.22，深色是 2.86 至 3.09（计算值），单看它达不到 3:1。焦点在两套主题下是否足够明显，在真实界面上确认；不够时把基础组件里的 `ring-ring/50` 改成 `ring-ring`。
- 焦点与悬停、选中叠加时的要求见[控件状态](../../docs/design/interaction.md#控件状态)。

### 图标

图标统一用 Lucide（`lucide-react`），在用到的文件里按名字引入。

- 写 `import { PanelLeft } from "lucide-react"`。侧栏开关的 `PanelLeft`、设置页目录的 `Palette`、`Box`、`Info` 都是这样引入的。插件里用不带 `Icon` 后缀的名字；生成的基础组件用带后缀的别名（`XIcon`、`Loader2Icon`），保持原样。
- 不写 `import * as icons` 再按字符串取，也不用 `DynamicIcon`。探针实测：按名字引入时每个图标约 230 B，`import *` 会让整个图标集进包，多 840 035 B。需要“按名字选图标”时写一张显式的映射表。
- 尺寸由类决定，不传 `size`。基础组件用 CSS 给内部的 `svg` 定默认 16px（`size-4`）；要改某个图标的大小，给它加 `size-*` 类。
- 线宽全应用统一为 `1.75`（`apps/web` 同步），由 [`UiProvider`](#uiprovider) 里的 `LucideProvider` 给出，单个图标不传 `strokeWidth`。经实机 14–16px 验收从初值 `1.5`（缩至 `0.875–1.0px` 偏虚）上调至 `1.75`（`1.02–1.17px`，兼顾中文笔画粗细与 24px 轻盈感），复制进来的组件里的图标也跟着变。
- 颜色跟随文字（`stroke="currentColor"`）。图标单独出现时用 `text-muted-foreground`，悬停变 `text-foreground`。
- 同一个动作在所有地方用同一个图标。只有图标的按钮必须有可访问名称和悬停提示。
- v0.1 不使用各家模型服务的品牌标志。

### 控件状态的样式

悬停、选中这些状态各用哪个令牌是固定的，插件自己画的行与基础组件保持一致。状态的含义和叠加时的要求在[控件状态](../../docs/design/interaction.md#控件状态)。

| 状态 | 主区、卡片、浮层里 | 侧栏里 |
|---|---|---|
| 默认 | 文字 `text-foreground` | 文字 `text-sidebar-foreground`（分组标题 `text-sidebar-foreground/70`） |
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

列表行（侧栏的会话行、设置视图的目录行）用这张表：高 32px（`h-8`），`rounded-xl`，水平内边距 8px–12px（`px-2` / `px-3`），`text-sm` / `text-ui-sm`，标题单行截断。选中（`--accent` / `--sidebar-accent`）与悬停（`--muted`）在全部 7 套色盘的明暗两套下均保持明显阶差（由 `theme.test.ts` 回归校验）。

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
- 相对 `shadcn init` 生成的样式表，`theme.css` 的改动：去掉 `@import "tailwindcss"`（挪到应用入口）；引入 `@fontsource-variable/geist` 与 `@fontsource-variable/geist-mono` 并通过 `--sokami-font-sans`/`--sokami-font-mono` 支持桌面 `theme` 动态覆写字体栈；引入 `./typeset.css` 与 `./palettes.css`；加两条 `@source`；保留官方 Neutral 颜色、`--chart-1..5` 与 `--sidebar-*` 令牌并追加 `--success`/`--warning`/`--link`/`--agent-1..6`/`--diff-*`/`--cm-tok-*`；加两个字号、流式消息微动效 `sokami-message-enter`（160ms）和“减少动效”的规则。
- Streamdown（`streamdown`、`@streamdown/cjk`、`@streamdown/code`）由本包的 `composed/markdown.tsx`（及配套 `lib/plain-links.ts`、`lib/code-fence.ts`）统一封装，供桌面 [`conversation`](../../plugins/desktop/conversation/README.md) 与 [`permissions`](../../plugins/desktop/permissions/README.md)（Plan Card）复用；其样式靠 `theme.css` 中的 `@source` 扫描构建产物（不加时标题、链接类不生成；加上增加约 12 311 B）。`streamdown/styles.css` 只有 `animated` 属性用的动画，不引入。
- 两条指向 `node_modules` 的路径（Streamdown 的 `@source`、`shadcn/tailwind.css` 的解析）只在 pnpm 的 `nodeLinker: hoisted` 下验证过。
- Biome 要开 `css.parser.tailwindDirectives`，否则 `theme.css` 与入口 CSS 里的 `@source`、`@custom-variant`、`@theme`、`@apply` 报解析错误。
- 开发态热更新成立：改插件或本包的文件加一个新类，页面无刷新地得到新样式，React 状态保留。开发服务器里的类只增不减，删掉的类留在开发态的 CSS 里；生产构建每次从头扫描，不受影响。
- 推论，没有实测：Tailwind 的类是构建时生成的，运行时才装进来的第三方插件用到的、构建时没出现过的工具类没有样式。

### 内容安全策略

页面的内容安全策略由 [`apps/desktop`](../../apps/desktop/README.md) 设置，取值与理由在[安全](../../docs/subsystems/security.md)。本包对它的要求只有 `style-src` 里的 `'unsafe-inline'`，由 Sonner、`input-otp`（运行时注入 `<style id="input-otp-style">` 隐藏原生输入光标与选中底色）及桌面 `theme` 动态字体样式表（`<style id="sokami-custom-fonts">`）共同使用；`chart` 已做 CSP 安全改造，不注入 `<style>` 标签。

- 探针实测（`style-src 'self' 'unsafe-inline'`、`script-src 'self'`）：Card、Button、Switch、Tabs、Alert、Dialog、Popover、DropdownMenu、对话滚动容器、toast、Streamdown 加代码高亮，违规 0 条。
- 探针实测（把 `style-src` 收紧成 `'self'`）：违规只有 2 条，都来自 Sonner。Sonner 在被引入时往页面插一个 `<style>` 元素，不管有没有挂载 `Toaster`；它被拦下后 toast 失去定位和背景。其余组件、Streamdown 与 Shiki 照常：它们的行内样式经 React 设置，不受 `style-src-elem` 限制。
- 以后要去掉 `'unsafe-inline'` 时的做法（探针实测可行）：在样式入口加 `@import "sonner/dist/styles.css";`，Sonner 的样式随主 CSS 加载，toast 恢复正常；CSS 增加 14 046 B，那 2 条违规仍会出现在控制台里，因为运行时的插入照旧发生、照旧被拦。当前的策略允许内联样式，所以不加这行。
- 探针用的是自拟的完整策略，不是应用最终的策略；应用的策略定下来之后，这两组结果要在应用里重新确认。没有放进探针页面的组件（Tooltip、ContextMenu、Select、Combobox 等）在收紧的策略下是否有违规，实现时确认。

## 基础组件

基础组件是 shadcn/ui 的 Base UI 版本（style **`base-rhea`**，55 个原语、0 闲置）的源码，由 `shadcn add` 写进 `src/components/`。保持紧凑桌面高度（`h-8`/`h-7`）与柔和胶囊/卡片圆角（`rounded-2xl` 按钮/输入框/菜单/代码块、`rounded-3xl` 浮层/悬停卡、`rounded-[min(var(--radius-4xl),24px)]` 卡片/对话框）。下表一行一个文件：什么场合用、Sokami 改了什么。组件的部件名和 props 以源码为准，这里不抄。

所有文件共同的改动：经 Biome 格式化；保留官方 `base-rhea` 的 `dark:` 样式类；剥离注册表占位符；写死的英文文字改成由调用方传入（下表各行写明是哪个 prop）。组件自身不含界面文字，文字来自调用方的词典。

| 文件 | 场合 | Sokami 改了什么 |
|---|---|---|
| `button` | 一切按钮。变体：`default`（一个视图里最主要的操作，最多一个）、`outline`、`outline-solid`（实心 `bg-background` 描边）、`secondary`（普通操作）、`ghost`（工具栏、与内容并排的操作）、`plain`（无背景悬停的透明触发器，避免 `ghost` 的 `dark:hover:bg-muted/50` 穿透插件行容器）、`destructive`（柔和危险态）、`destructive-solid`（实心高危确认）、`link`。尺寸：`default` 32px、`sm` 28px、`xs` 24px、`lg` 36px；只有图标的正方形 `icon` 32px、`icon-sm` 28px、`icon-xs` 24px、`icon-lg` 36px | 透传 `data-variant={variant}` 以匹配 `ButtonGroup` 的 `has-[>[data-variant=outline]]` 规则；`disabled` 加 `focusableWhenDisabled` 由本包处理，不交给 Base UI（[控件状态的样式](#控件状态的样式)）；过渡限定于颜色/背景/边框/阴影/变换/透明度（`duration-100`）；`outline-solid` / `destructive-solid` / `plain` 消除插件 `!important` 与 `dark:` 覆盖。只有图标的按钮由调用方给 `aria-label` 并包一层 Tooltip |
| `input` | 单行文本 | 无 |
| `textarea` | 多行文本；设置里的等宽原文加 `font-mono text-code` | 无 |
| `input-group` | 带前置图标、后置操作或上下扩展栏的输入组合（对话输入区卡片、设置搜索栏、API Key 显隐） | 禁用样式只在输入控件本身被禁用时出现；点 addon 空白处同时兼容聚焦 `input` 与 `textarea`；位于 `combobox-content` 内部时抑制重复的焦点环与外描边；支持 `surface?: "default" \| "card" \| "background"` |
| `field` | 表单字段的外壳：标签在上、说明在下、错误替换说明的位置（`FieldError`）。必填不用星号，选填在标签后标明 | 无 |
| `label` | 不在 `field` 里的单个标签 | 无 |
| `select` | 选项不超过 20 个的下拉选择。字段的标签只给触发器命名；列表的名称由调用方传给 `SelectContent`：`aria-labelledby` 指向那个标签，没有可见标签时传 `aria-label` | `SelectContent` 的 `aria-label` 与 `aria-labelledby` 交给里面的列表（`role="listbox"`），并共用 `DEFAULT_COLLISION_PADDING`；`SelectTrigger` 支持 `surface?: "default" \| "background"` |
| `combobox` | 带搜索的选择（模型选择器、字体选择器）。另有多选并直接排在页面里的形态：`<Combobox multiple inline open>`，列表不经浮层（模型页的“从服务获取”） | `ComboboxInput` 新增可选 `showSearch` 前置搜索图标，仅在需要尾随按钮时渲染后置 addon；置于 `ComboboxContent` 内部时以全宽无外框底部分隔线的搜索头呈现 |
| `switch` | 即时生效的二元设置 | 未选中态与深色边框改用语义 `foreground` 透明度以增强对比度 |
| `toggle`、`toggle-group` | 分段控件：2 到 4 个互斥的选项（主题模式），写 `<ToggleGroup variant="outline" spacing={0}>`，各段连在一起、共用描边。另有多选形态 `<ToggleGroup multiple …>`：一组可以各自开关、也可以一个都不选的选项（模型的思考档位，六段） | 选中的段由 `bg-muted` 改成 `bg-accent text-accent-foreground`：`--muted` 在 Sokami 是悬停的填充，选中要比悬停明显；新增 `size="xs"`（24px）且 `spacing={0}` 默认水平内边距可被调用方 `px-*` 直接覆盖（无需 `!important`）。键盘与空值见表后 |
| `dropdown-menu` | 按钮打开的操作菜单。危险项用 `variant="destructive"`，快捷键提示放在项的右侧 | 无 |
| `context-menu` | 右键菜单。里面的每一项在别处也有入口 | 无 |
| `popover` | 不挡住其余界面的小浮层 | 透传 `anchor` prop 给 Positioner |
| `tooltip` | 悬停或键盘聚焦时的简短说明，只放文字和键位提示，不承载必要信息 | 延迟由 `UiProvider` 统一给 500ms；默认加 `collisionPadding.top = 36` 避开 Windows 标题栏按钮区；模态框关闭后 `FOCUS_RESTORE_SUPPRESS_MS`（300ms）内抑制焦点恢复触发的滞留提示 |
| `hover-card` | 悬停或键盘聚焦时展示多行结构化元数据的卡片（模型与 Token 用量明细等） | 默认加 `collisionPadding.top = 36` 避开 Windows 标题栏按钮区 |
| `dialog` | 模态对话框（含设置弹窗、添加/编辑模型、远端模型获取） | 弹出层带 `data-sokami-modal`、`overscroll-contain`，默认在 Windows 32px 标题栏下方区域居中（`top-[calc(50%+16px)] max-h-[calc(100dvh-48px)]`）；`DialogBackdrop` 启用 `forceRender` 防止嵌套弹窗缺遮罩与点击穿透，次级嵌套遮罩经 `theme.css` 自动柔化（去双重模糊）；未取消关闭与卸载时调用 `markModalClosed()`；退场期加 `data-closed:pointer-events-none`；`DialogContent` 的 `showCloseButton` 默认改为 `false`，为 `true` 时必须传 `closeLabel`；`DialogFooter` 的 `showCloseButton` 删掉（[模态与键盘](#模态与键盘)） |
| `sheet` | 侧边/上下滑出抽屉（窄窗侧栏与工作台面板、Worktree 审阅与合回抽屉） | 基于 Base UI Dialog，层级 `z-40`（低于顶层设置/搜索/命令模态），支持可选 `modal` prop 声明模态遮罩与 `data-sokami-modal`；退场期加 `data-ending-style:pointer-events-none`，带 `overscroll-contain` 与 `no-drag`，默认从 `top-8`（32px 标题栏下方）起算并限制 `max-w-[calc(100vw-3rem)]`；`showCloseButton` 默认 `false`，为 `true` 时必填 `closeLabel` 并带 Tooltip；过渡 `150ms ease-out` |
| `resizable` | 可拖拽、可键盘调节的分栏布局（工作台侧栏/底部终端/右侧面板、双栏对话、Changes 文件大纲、Git 文件与 Diff 上下分栏） | 基于 `react-resizable-panels` v4，再导出 `GroupImperativeHandle` / `PanelImperativeHandle` / `PanelSize` / `Layout` / `LayoutChangedMeta` 类型；`ResizableHandle` 扩展 8px 命中区、在 hover/active/focus-visible 高亮 `--ring`，并支持 `collapsed?: boolean` 隐藏收起态手柄 |
| `alert-dialog` | 破坏性操作的确认。确认按钮写具体的动作，默认焦点在取消上 | 弹出层带 `data-sokami-modal`；遮罩 `forceRender`、退场 `pointer-events-none` 与 `markModalClosed()` 同 `dialog` |
| `alert` | 内容区里的提示条。变体：`default`（中性的说明、进行中）、`destructive`（错误）、`warning`（警告）。左侧图标、正文，可以放操作和 [`Details`](#details) | 新增 `warning` 变体。根元素自带 `role="alert"`；不是错误的提示由调用方传 `role="status"` 覆盖 |
| `card` | 贴在页面上的内容容器，没有阴影 | 无 |
| `badge` | 小标签 | 新增 `warning` 与 `success` 语义变体（镜像官方 `destructive` 变体写法） |
| `avatar` | 实体/模型服务头像或首字母标识（`Avatar`、`AvatarImage`、`AvatarFallback`、`AvatarBadge`、`AvatarGroup`、`AvatarGroupCount`） | 无 |
| `button-group` | 相邻按钮与分裂按钮组合（`ButtonGroup`、`ButtonGroupSeparator`、`ButtonGroupText`） | 无 |
| `tabs` | 水平或垂直标签页（工作台面板栏、设置目录、终端多标签、Git/Hooks/Memory/Skills 视图切换） | `TabsList` 与 `TabsTrigger` 改为匹配自身 `data-horizontal:` / `data-vertical:` 防止嵌套穿透；新增 `variant="pill"` 与 `size?: "default" \| "sm" \| "auto"` |
| `table` | 结构化可横向滚动表格（对话 Markdown 表格等） | 外层 `[data-slot="table-container"]` 启用 `overflow-x-auto` 与焦点环（依赖 Chromium 130+ 原生可滚容器键盘聚焦，避免无溢出表格产生多余 Tab 停靠点） |
| `radio-group` | 互斥单选组（数据目录迁移模式选择卡等） | 无 |
| `accordion` | 纵向堆叠的手风琴折叠区（设置页提示词/记忆/技能展开区） | 单一 `ChevronDownIcon` 150ms 旋转过渡；面板使用 `--accordion-panel-height` 150ms `ease-out` 高度过渡 |
| `skeleton` | 脉冲加载占位骨架 | 无 |
| `command` | 命令面板与可搜索列表（`Command`、`CommandDialog`、`CommandInput`、`CommandList`、`CommandEmpty`、`CommandGroup`、`CommandItem`、`CommandSeparator`、`CommandShortcut`） | 对齐官方 `base-rhea`；`CommandDialog` 的 `title`/`description`/`closeLabel` 改为必填本地化 prop，支持 `topLevelOverlay?: boolean`（标 `data-sokami-overlay="top-level"`）与 `onKeyDown` 透传到 `DialogContent`，且将 `DialogHeader` 置于 `DialogContent` 内保证读屏可达；`CommandInput` 支持 `endAddon`；选中态使用 `bg-accent text-accent-foreground` |
| `spinner` | 转圈，颜色跟随文字，只在真的有操作在进行时出现 | `aria-label="Loading"` 改成 prop `label?: string`：传了就是 `role="status"` 加这个名称；不传就是 `aria-hidden="true"`，用在已经有文字说明的按钮里 |
| `kbd` | 键位提示与键位组（`Kbd`、`KbdGroup`） | 无 |
| `separator` | 分隔线 | 无 |
| `empty` | 空状态：图标、标题、一句说明、可选的操作 | 无 |
| `item` | 设置行与列表行（`SettingRow` 底层复用） | 无 |
| `scroll-area` | 自己画滚动条的滚动区域：滚动条盖在内容上，不占布局宽度 | 根容器为 `flex flex-col overflow-hidden` 以约束弹性高度（调用方做响应式显隐时需写 `hidden md:flex`，不可写 `md:block`）；视口使用内嵌焦点环 `ring-inset` 避免被裁切 |
| `collapsible` | 展开与折叠 | 默认基于 `--collapsible-panel-height` 做 150ms `ease-out` 高度过渡 |
| `breadcrumb` | 路径面包屑（设置弹窗顶栏、会话标题栏） | 移除写死的英文 `aria-label="breadcrumb"` 与 `"More"`，由调用方传本地化文本；`BreadcrumbPage` 去掉无焦点的 `role="link"` |
| `checkbox` | 二元勾选框（高危风险确认等） | 深色未选中边框改用语义 `foreground` 透明度以增强对比度 |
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
| `input-otp` | 分格一次性验证码 / 8 位远程配对码（`InputOTP`、`InputOTPGroup`、`InputOTPSlot`、`InputOTPSeparator`，再导出 `REGEXP_ONLY_*`） | 支持 `readOnly` 上下文抑制激活焦点环与假光标、`group/input-otp` 联动兄弟 `<input aria-invalid="true">` 错误描边，以及非首格激活态无抖动左侧 1px `before:` 边框补齐（基于 `input-otp@1.5.0`；运行时注入 `<style id="input-otp-style">`） |
| `carousel` | 多图灯箱与横/纵向轮播（`Carousel`、`CarouselContent`、`CarouselItem`、`CarouselPrevious`、`CarouselNext`、`CarouselApi`） | 冒泡阶段 `onKeyDown`（忽略修饰键/IME/可编辑与方向键交互目标）、支持 `opts.axis === "y"` 垂直轴与 RTL 镜像、卸载时 cleanup 调用 `setApi(undefined)`、`useMemo` 稳定 context，并为 `CarouselPrevious`/`CarouselNext` 新增本地化 `label` prop（基于 `embla-carousel-react@8.6.0`） |
| `chart` | 数据可视化图表容器与浮层提示（`ChartContainer`、`ChartTooltip`、`ChartTooltipContent`、`ChartLegend`、`ChartLegendContent`，再导出常用 Recharts 原语） | **CSP 安全改造**：移除 `dangerouslySetInnerHTML` 内联 `<style>`，改为 React 内联 `style` 注入 `--color-*` 变量并结合 `useRootDark()` 响应明暗切换；先过滤 `type !== "none"`、正确渲染数字型 `label` 与 `0`、修复 `hideIcon` 仍画色块并补齐 `item.value` 回退与 `min-w-0`（基于 `recharts@3.8.0`） |
| `sidebar` | 可折叠图标导航侧栏（如设置弹窗 `sidebar-13` 模式） | 去除不适用于 Electron 的 `document.cookie` 写入；修复 `variant="outline"` 的 Tailwind v4 `var(--sidebar-*)`（去 `hsl(...)`）与 `SidebarSeparator` `data-horizontal:w-auto`；修复非受控 `onOpenChange` 更新与 `Ctrl/Cmd+B` 大小写/修饰键/IME/模态守卫；`SidebarProvider`/`Sidebar` 自动联动 `contained` 并支持 `keyboardShortcut`、`responsive`、移动 `Sheet` `modal` 与本地化 `mobileTitle`/`mobileDescription`/`label`；折叠 `offcanvas` 与图标态 `SidebarGroupLabel` 补 `inert` 与 `pointer-events-none`；`SidebarMenuSkeleton` 改用 `useId()` 确定性宽度 |
| `sonner` | 全应用唯一的 toast 容器 | 见 [toast](#toast)（圆角同步为 `--radius-2xl`） |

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
- 桌面和 Web 消息板共用 `useMessageBoard` 的动态高度虚拟列表、`lib/message-board` 的连续分页合并和本机草稿。调用方提供团队身份、会话绑定和已记录提及，`composed/mention-text` 负责跳过代码与邮箱。
- 桌面对话用 `message-scroller` 管理滚动视口、定位和可访问名称，`useVirtualRows` 以 `anchorEnd` 启用动态行高、向前翻页时的位置保持和贴底跟随。阅读独立历史窗口时关闭追加追底。固定行高的文件树和标签栏保持默认起始端定位。
- 桌面渲染入口在页面隐藏时给根元素加 `data-window-hidden`，停用过渡和动画。此时新开的 `MessageScrollerProvider` 等页面可见后才挂载内容，按最新会话状态和保存的阅读位置定位。已挂载的对话保留原有滚动和展开状态。会话订阅和主输入区在滚动容器之外继续工作。
- 探针页面里放过、在引擎里读过 DOM 与计算样式的组件是 Button、Card、Switch、Tabs、Alert、Dialog、Popover、DropdownMenu、对话滚动容器、toast。Tooltip、ContextMenu、Select、Combobox、ScrollArea、ToggleGroup 等只确认了类型检查、lint 与构建通过，表里关于它们的行为是按组件库的文档写的。
- `alert-dialog` 同时带 `data-sokami-modal-blocking=""` 标记不可经遮罩关闭的阻塞确认框；全部 7 类 Positioner 浮层（`tooltip`、`hover-card`、`popover`、`dropdown-menu`、`select`、`context-menu`、`combobox`）共用 `DEFAULT_COLLISION_PADDING`（`top: 36`），避开 Windows 32px `titleBarOverlay` 系统按钮区。
- 页面的内容安全策略允许 `style-src 'unsafe-inline'`，由 Sonner、`input-otp`（`<style id="input-otp-style">`）运行时插入样式与桌面 `theme` 动态注入 `<style id="sokami-custom-fonts">` 使用。

## 组合组件

组合组件是 Sokami 用基础组件拼出来、多个插件共用的组件，在 `src/composed/`：`ConfirmDialog`、`DataTable`、`Details`、`DiffView`、`IconActionButton`、`InlineRenameInput`、`Markdown`、`DropdownMenuEntries` / `ContextMenuEntries`、`MermaidBlock` / `MathFenceBlock` / `ArtifactPreviewCard`（`rich-blocks.tsx`）、`RowError`、`SettingGroup` / `SettingRow`、`SubagentOrb`、`TrustBanner`、`UiProvider`。它们同样不含界面文字：`Details` 的四个固定用词由 `UiProvider` 的 `labels` 给，其余文字由调用方传入。

- `ConfirmDialog`：基于官方 `AlertDialog` 的破坏性/不可逆操作确认框；默认焦点落在取消按钮（`initialFocus={cancelRef}`）、异步确认期间锁定不可关闭并用 `useLasting(300ms)` 延迟显示 `Spinner`。
- `DataTable`：基于 `@tanstack/react-table@9.3.1`（`tableFeatures` + `useTable` + `<table.FlexRender />`）的可排序、可列筛选与全局搜索筛选表格，配套 `DataTableColumnHeader`（支持三态排序重置与 Shift 多列排序、`aria-sort`）与 `InputGroup` 搜索栏；传入自定义 `filterFn` 时前置 `useMemo` 过滤以兼容纯展示列与动态闭包。
- `DiffView` 对超过 96 行的差异按 12 行一组动态测高，按需生成视口内的行与配对信息。外层滚动列表可传 `scrollRoot` 和 `scrollOrigin`，行内批注通过 `editingRange` 保持挂载。每个窗口共用一条按需启动的 Worker 处理词级差异与 Shiki 高亮，空闲 15 秒后释放。语法缓存按最近使用顺序回收，上限 3,000 行和估算 6 MiB。单行超过 1,200 个 UTF-16 码元跳过语法高亮，超过 4,096 个码元跳过词级比较，原文和行号仍可用。
- `IconActionButton`：内置 `Tooltip` 与自动 `aria-label` 的图标按钮；`wrapDisabledTooltip` 默认 `true`（禁用态仍可悬停查看原因，置于 `<ButtonGroup>` 内时传 `false`）。
- `InlineRenameInput`：行内重命名输入框（自动聚焦/全选、IME 组字保护、`Enter`/失焦提交、`Esc` 取消、编辑即清除旧错）；`floatingError` 经非抢焦点 Portal `Popover` 锚定输入框展示错误，避免被 `overflow-hidden` 裁切。
- `Markdown`：基于 Streamdown + `shadcn/typeset`（`.typeset-chat`/`.typeset-compact`，经无样式语义标签覆写与 `space-y-0` + `revert-layer` 剥离 Streamdown `@layer utilities` 覆盖）+ `CodeBlock` + `@streamdown/code` + KaTeX + Mermaid 的安全 Markdown 渲染器（禁原始 HTML、禁外链图片、消除 `[![alt](img)](url)` 嵌套 `<a>`、凭据拒绝与敏感查询参数 `REDACTED` 脱敏、支持可选 `citations` 映射将匹配的网页链接渲染为可折行带 `HoverCard` 摘要预览的胶囊行内引用、表格外包 `not-typeset rounded-2xl first:mt-0`）。
- `DropdownMenuEntries` / `ContextMenuEntries`：将 `ActionMenuEntry[]` 统一渲染为下拉菜单或右键菜单项与分隔线。
- `rich-blocks`：`MermaidBlock`（strict 模式 + XML DOM SVG 清洗与放大灯箱）、`MathFenceBlock`（离线 KaTeX `trust: false`）与 `ArtifactPreviewCard`（无同源隔离沙箱 HTML/SVG 预览）。
- `SubagentOrb`：按 `seed` 生成的确定性子 Agent 几何徽标，仅使用 `--agent-1`–`--agent-6` 令牌。
- `TrustBanner`：统一的 Trust-by-Digest 安全确认横幅（复用 `Alert`、`Badge`、`Button`），响应式弹性排版避免窄栏裁切动作按钮，供 `skills`、`mcp`、`hooks`、`diagnostics` 共用。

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

- `SettingGroup` 用 `section` 包含分组标题和无阴影的卡片。可选标题位于卡片上方 8px，使用 `text-sm font-medium text-foreground`，同时作为分组的可访问名称。组间距由页面控制。
- `SettingRow` 左右内边距 16px、上下 12px，最小高 56px。左边是名称与可换行的次要说明，右侧控件在空间不足时换行。
- [设置目录](../../plugins/desktop/settings/README.md#目录)通过 `data-slot="setting-group"` 和 `data-slot="setting-row"` 定位匹配项。两者可接收程序化焦点，键盘定位有焦点环，不增加 Tab 停靠点。
- 同一张卡片里第二行起，行的上边有一条 1px 的 `--border`，左右各缩进 16px。
- `below` 渲染在行的内边距之内、内容区的下方，所以 `RowError` 的左边与名称对齐。
- 它们没有状态，不读设置：值、禁用、错误都由页面传入。

### UiProvider

`UiProvider` 是界面上下文，每个 React 根的最外层各有一个。它有两个 prop：`children`，和必填的 `labels`（`{ details: string; copy: string; copied: string; copyFailed: string }`）。`labels` 是 [`Details`](#details) 的四个固定用词：“详情”“复制”“已复制”和写入剪贴板失败时的那句 toast。它们由挂载 `UiProvider` 的一方从自己的词典取一次，用到 `Details` 的插件不再各写一份。页面里有两个根（[渲染入口](../../apps/desktop/README.md#渲染入口)）：入口自己的根用它包住启动视图与启动失败视图；桌面插件 [`slots`](../../plugins/desktop/slots/README.md) 创建的根里，桌面 [`shell`](../../plugins/desktop/shell/README.md) 的根组件把它放在最外层。别的插件不挂载它。

- 它包了 `lucide-react` 的 `LucideProvider`，`strokeWidth` 是 `1.75`（[图标](#图标)）。
- `labels` 经 React context 给到 `Details`。`Details` 渲染在没有 `UiProvider` 的树里时抛错，`message` 是 `Details must be rendered inside UiProvider`。
- 它包了 `tooltip` 的 `TooltipProvider`，`delay` 是 500ms：悬停 500ms 后出现提示。从一个提示移到相邻的另一个时是否立即出现取决于 Base UI 的 Provider，实现时确认。

## toast

toast 用 Sonner。`Toaster` 与 `toast` 都从 `@sokami/ui-desktop/components/sonner` 引入，插件不直接依赖 `sonner`。

- `Toaster` 接受可选 `bottomOffset`（默认 `16`）与 `inset`（默认 `16`）。桌面 [`shell`](../../plugins/desktop/shell/README.md#toaster) 在根组件的末尾挂载一次，全应用只有这一个。
- 内部配置固定为 `position="bottom-right" offset={{ bottom: bottomOffset, right: inset }} visibleToasts={3} duration={3500} closeButton`：统一 `300px` 等宽（`--width: 300px`，`max-w-[calc(100vw-2rem)]`）使堆叠对齐；带 `closeButton` 可随时手动关闭；避开顶部设置 `×` 与工作台 `统一 | 分栏` 控件，也不遮挡设置弹窗左下导航。
- 各语义状态图标使用 `text-success` / `text-warning` / `text-destructive` 语义令牌。
- 明暗跟根元素的 `.dark` 类。`Toaster` 没有 `theme` 参数，不依赖 `next-themes`，也不需要任何插件把主题传进来。
- toast 的底色、文字、描边取语义令牌：`sonner.tsx` 把 Sonner 的 `--normal-bg`、`--normal-text`、`--normal-border` 接到 `--popover`、`--popover-foreground`、`--border`，圆角接到 `--radius-2xl`；`theme={useRootDark() ? "dark" : "light"}` 同步 `data-sonner-theme`。
- Sokami 不用 `richColors`、`invert`。`toast` 是 Sonner 的 `toast` 原样再导出；调用方传已本地化的文字，带操作的 toast 传 `action` 并把 `duration` 设为 `8000`。
- 什么情况用 toast、为什么错误不只放在 toast 里，见[反馈](../../docs/design/interaction.md#反馈)。

## 模态与键盘

本包对键盘只做两件事：给模态对话框打标记，以及把浮层对 `Esc` 的处理说清楚。命令与键位怎样分发在桌面 [`commands`](../../plugins/desktop/commands/README.md)。

- `dialog`、`sheet` 与 `alert-dialog` 的弹出层元素（Base UI 的 `Popup`）带 `data-sokami-modal` 属性。打开期间及关闭动画（100ms–150ms）期间该元素可见（不带 `hidden`），`commands` 与 `notifications` 通过 `document.querySelector("[data-sokami-modal]:not([hidden])")` 判断是否有模态层开着（`SheetContent` 传 `keepMounted` 时，关闭动画结束后 Base UI 会自动挂上 `hidden`）。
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
6. 手改。逐项看：`src/lib/`、`src/hooks/` 下有没有新增的 `.tsx` 文件，有就给 `exports` 加精确条目；`package.json` 的依赖有没有变、是不是精确版本；`theme.css` 有没有被改动；写死的英文文字改成 prop；保留官方 `base-rhea` 的 `dark:` 类；在[基础组件](#基础组件)的表里加一行。
7. 构建。运行 `pnpm build`，并且要有代码真的引入了新组件：`exports` 漏了条目时类型检查可能发现不了。

之后在明暗两套主题下把新组件的全部状态看一遍（[界面的人工检查](../../docs/testing.md#界面的人工检查)）。

要避开的：

- 非交互地运行第 2 步会静默失败。探针实测：`pnpm exec shadcn add tabs sheet -y` 在没有终端输入的环境里停在“是否覆盖 `button.tsx`”的提问上，退出码是 0，只写出了 `tabs.tsx`，没有任何报错；`-y` 不回答这个提问。在脚本或 Agent 的命令行里写 `printf 'n\n' | pnpm exec shadcn add <组件名> -y`（每个提问喂一个 `n`），跑完核对文件确实生成了。
- `shadcn init` 与 `shadcn apply` 在本包里不能用（探针实测：报找不到受支持的框架）。`components.json` 是手写的：`style` 为 `base-rhea`，`tailwind.css` 指向 `src/styles/theme.css`，`aliases` 用包自引用（`@sokami/ui-desktop/components`、`@sokami/ui-desktop/lib`、`@sokami/ui-desktop/hooks`）。命令行工具按 `package.json` 的 `exports` 解析这些别名，不需要 tsconfig 的 `paths`。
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
