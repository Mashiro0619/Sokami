# Agent Note: 全量升级官方 shadcn `base-rhea` 风格预设与生态原语

Status: implemented

## 问题

Sokami 此前基于 shadcn `base-nova` 维护了 51 个官方原语（零闲置），但随项目所有者要求对 `https://ui.shadcn.com/docs` 完整生态做系统审计后发现仍存在明显利用缺口：

1. **视觉风格停留在硬朗直角的 `base-nova`**：按钮、输入框、菜单与浮层使用 `rounded-lg`/`rounded-xl`，与新版 shadcn 官方柔和胶囊美学存在代差；
2. **缺少官方流式排版与多色盘**：桌面端与 `apps/web` 手写 `.sw-md` / Prose 间距规则，且仅有单一 Neutral 灰阶，未接入官方 `shadcn/typeset` 与 7 套 OKLCH 基础色盘；
3. **剩余高价值官方原语与 AI Elements 模式未收编**：长工具输出缺少侧滑抽屉（`ToolSheet`）、网页抓取缺少来源聚合（`Sources`）与行内引用悬停预览（`Inline Citation`）、改动文件卡缺少目录树压缩视图（`FileTree`）、`TodoDock` 未区分待办/已完成分组（`Queue`）、8 位远程配对码仍为纯文本/普通输入框（`InputOTP`）、上下文 6 维度缺少可视化图表（`Chart`）、权限规则与已配对设备缺少可排序/筛选表格（`DataTable`）、多图灯箱缺少轮播切换（`Carousel`）、设置弹窗侧栏缺少可折叠图标栏（`Sidebar` `sidebar-13`），桌面插件中仍残留 6 处独立原生 `<button>`。

## 决策

经项目所有者拍板（全上 Tier 1 + Tier 2 + Tier 3、`base-rhea` 风格预设），一次性按终态架构落地：

1. **全量迁移至官方 `base-rhea` 风格预设（`packages/ui-desktop/components.json`）**
   - 经 Biome 规范化三方合并（本地 + `base-nova` + `base-rhea`）更新全部 41 个 `src/components/*.tsx`（含 `sonner.tsx` 圆角同步；另 10 个与上游一致），剥离注册表原始占位符（`IconPlaceholder`、`cn-font-heading`、`cn-menu-target`、`cn-menu-translucent`）。
   - 保持 `--radius: 0.625rem`（10px）与紧凑桌面高度（`h-8` 32px / `h-7` 28px），`rounded-2xl`（18px > 16px 半高）自然形成完整胶囊按钮与输入框，浮层/悬停卡升至 `rounded-3xl`，卡片/弹窗升至 `rounded-[min(var(--radius-4xl),24px)]`，`sonner.tsx` 同步 `--border-radius: var(--radius-2xl)`。
   - 完整保留 Sokami 全部既有护栏：`data-sokami-modal`、`[-webkit-app-region:no-drag]`、`overscroll-contain`、Windows 32px 标题栏避让（`top-[calc(50%+16px)]` / `max-h-[calc(100dvh-48px)]` / `DEFAULT_COLLISION_PADDING`）、`outline-solid`/`destructive-solid`、`focusableWhenDisabled`、`surface`、`TabsList variant="pill"`、`Toggle size="xs"`、桌面 `text-sm` 输入框、`text-xs` 键位提示、本地化关闭/复制 Tooltip 及 WCAG 2.1 AA 对比度。
2. **引入官方 `shadcn/typeset` 与 7 套 OKLCH 基础色盘**
   - 将官方 `https://ui.shadcn.com/typeset.css`（零优先级 `:where()`、自动跳过 `[data-slot]` 与 `.not-typeset`）离线落地为 `packages/ui-desktop/src/styles/typeset.css`（导出 `./typeset.css`）并同步至 `apps/web/src/typeset.css`（删除 76 行旧样式，其中 `.sw-md` 69 行，并在 `.sw-md` 内将 `--color-muted` 映射为 `--sw-surface-2`），追加 `.typeset-chat` / `.typeset-compact` / `.typeset-docs` 桌面密度预设，防止 Electron `<768px` 窄窗触发 1.125× 移动端字号跳变。
   - 从官方 `ui.shadcn.com/r/colors/*.json` 生成 `packages/ui-desktop/src/styles/palettes.css`，覆盖 `stone`、`zinc`、`mauve`、`olive`、`mist`、`taupe` 6 套非默认色盘（默认仍为 `theme.css` 经 AA 微调且 `--sidebar`/`--sidebar-foreground` 保持 `#rrggbb` 的 Neutral）及 `[data-palette-swatch="..."]` 选择器；微调 6 套色盘明暗 `--muted-foreground`、`--ring`、`--accent`/`--sidebar-accent` 阶差与 `olive` 深色 `--card` 以全量通过 WCAG 2.1 AA（由 `theme.test.ts` OKLCH→sRGB 自动化守卫）；桌面 `theme` 插件新增 `view.theme.baseColor`，实时切换 `html[data-base-color]`、同步原生标题栏并经 `window-state.json` + preload `boot.baseColor` + `sessionStorage` 实现冷启动与重载防闪。
   - 在 `theme.css` 补齐官方 `--chart-1..5`（明暗 OKLCH 语义色）与 `--sidebar-primary`/`--sidebar-primary-foreground`/`--sidebar-ring` 令牌，并在 `theme.test.ts` 中回归守卫。
3. **新增 4 个官方基础组件与 1 个组合组件（精确锁版本，官方基础组件总数 51 → 55）**
   - `input-otp`（`input-otp@1.5.0`，桌面端与 `apps/web` 共用）：远程访问 8 位 Crockford Base32 配对码分为两组 4 格（`XXXX — XXXX`），Web 端支持粘贴规范化与激活态光标。
   - `chart`（`recharts@3.8.0`）：**CSP 安全改造**——不生成官方模板的 `dangerouslySetInnerHTML` 内联 `<style>` 标签，改为 React 内联 `style` 注入 `--color-*` 变量配合 `useRootDark()`；再导出 Recharts 原语，插件不直接依赖 `recharts`。落地于 `ContextInspectorModal` 6 维度横向 `BarChart`。
   - `carousel`（`embla-carousel-react@8.6.0`）：本地化 `CarouselPrevious`/`CarouselNext` 的 `label`；落地于 `UserMessage` 多图 `ImageLightboxDialog`（支持方向键切换、`i / N` 计数与逐张懒加载）。
   - `sidebar`（含 `hooks/use-mobile.ts`）：移除不适用于 Electron `file://`/`sokami://` 的 `document.cookie` 写入；新增 `SidebarProvider` 的 `keyboardShortcut?: boolean`（避免内嵌弹窗劫持工作台 `Ctrl/Cmd+B`）与 `responsive?: boolean`（设为 `false` 时 `<768px` 窄窗仍切换桌面 `open` 状态并保留折叠态图标 Tooltip）、`Sidebar` 的 `contained?: boolean`（`absolute inset-y-0 h-full` 内联于相对容器），并修复上游 `SidebarGroupLabel` 折叠态 `-mt-8 opacity-0` 缺少 `pointer-events-none` 遮挡上一分组末项图标的命中缺陷。落地于 `SettingsView` 官方 `sidebar-13` 可折叠图标栏。
   - `composed/data-table.tsx`（`@tanstack/react-table@9.3.1`）：采用 v9 模块化 `tableFeatures` + `useTable` + `<table.FlexRender />`（支持 `rowSortingFeature`、`columnFilteringFeature`、`globalFilteringFeature`），提供 `DataTable` 与 `DataTableColumnHeader`，落地于权限持久化规则表与远程已配对设备表。
4. **补齐剩余 AI Elements 模式并清零桌面插件独立原生 `<button>`**
   - `FileTree`（`desktop-changes`）：纯函数 `buildFileTree` 支持单子目录压缩、目录优先与 POSIX/Windows 分隔符，在 `TurnChangesCard` 与 `ChangesReviewTab` 提供平铺/目录树切换。
   - `Queue`（`desktop-tools` `TodoDock`）：待办与已完成同时非空时拆分为两个可折叠 `TraceCollapsible` 分组（总数 > 4 时自动折叠已完成组）。
   - `Sources` + `Inline Citation`（`desktop-conversation` + `ui-desktop/composed/markdown`）：从非错误网页/浏览器工具调用提取去重来源，在 `TurnSources` 折叠条（摘要域名去重）与 Markdown 匹配链接的胶囊 `HoverCard` 中零额外网络请求展示标题与摘要。
   - `ToolSheet`（`desktop-tools` `tool-call-card.tsx`）：超过 `1000` 字符或 `18` 行的输出/Diff 提供 `PanelRightOpen` 按钮，在带 `modal` 标记与 `sheetBodyRef` 初始聚焦（避免打开即弹出复制 Tooltip 遮挡首行）的右侧 `Sheet` 抽屉内以带行号 `CodeBlock` 检视。
   - 流式消息微动效（`theme.css` `sokami-message-enter` `160ms`，遵循 `prefers-reduced-motion: reduce`）。
   - 收编桌面插件中最后 6 处独立原生 `<button>`，并将诊断问题与 Git 文件列表行升级为官方 `ItemGroup`/`Item`/`Button`。
5. **明确排除的 10 个未安装注册表原语**
   - 实时 `registry:ui` 共 65 项，已装 55 项（0 闲置）。其余 10 项有意不引入：`aspect-ratio`、`calendar`、`direction`、`drawer`（移动端 Vaul 抽屉，桌面已有 `sheet`）、`menubar`（Electron 自带原生菜单）、`native-select`（已有 Base UI `select`）、`navigation-menu`（营销站顶栏）、`pagination`（桌面表走搜索筛选与虚拟/滚动），以及已被 `field`/`sonner` 取代的旧版 `form`/`toast`。

## 曾考虑的替代方案

- **选择 `base-luma` 而非 `base-rhea`**：`base-luma` 拥有同款大圆角，但控件高度更偏宽松展示型（`h-9`/`h-10`），在 Sokami 的多栏工作台、侧栏会话行、Diff 工具栏与 `720×480` 最小窗口下会明显压缩有效信息密度；`base-rhea` 在保持紧凑桌面高度（`h-8`/`h-7`）的同时提供完整胶囊与大圆角，综合体验最优。
- **在 `chart.tsx` 中保留官方 `<style dangerouslySetInnerHTML>`**：虽然当前桌面 CSP 允许 `style-src 'unsafe-inline'`（仅因 Sonner 与自定义字体），但新增组件不应扩大内联 `<style>` 依赖；改用 React 内联 `style` 注入 CSS 自定义属性与 `useRootDark()` 零开销且天然兼容更严格的 `style-src-elem 'self'`。
- **使用 TanStack Table v8 API**：安装锁定版本为 `@tanstack/react-table@9.3.1`，已移除 v8 `useReactTable`/`getCoreRowModel`，直接采用 v9 `tableFeatures` 可获得更好的 tree-shaking 与严格 TypeScript 兼容性。
- **直接覆盖 `shadcn add --overwrite`**：会抹掉 Sokami 的标题栏避让、模态标记、`focusableWhenDisabled`、本地化 Tooltip、WCAG AA 对比度等关键改动；采用 Biome 规范化三方合并保留了 100% 既有不变量。

## 后果

- **收益**：桌面端与 `apps/web` 在圆角层次、流式排版、多色盘、数据可视化、可排序筛选表格、8 位配对码输入、多图轮播与设置折叠导航上全面对齐最新版 `ui.shadcn.com` 生态，同时清零桌面插件独立原生 `<button>` 与 `title=`；后续 3 路对抗审查（`0` P0 / `16` P1 / `24` P2 / `8` P3）经 4 个原子化修复全量收口（含 Streamdown `@layer utilities` 级联剥离、6 套 OKLCH AA 与 `--accent` 阶差、`Button` `data-variant` 与 `plain` 变体、4 个新原语与 `DataTable` 边界加固、`Sources` 凭据拒绝与查询串脱敏、`ToolSheet` 实时 `sheetMode`、`Carousel` 懒加载与边缘键盘导航、`prompt-bar` 换行与控制符/异常空白 `CodeBlock` 展开、`apps/web` `.sw-md` `--color-muted` 与窄屏弹性 OTP、冷启动 `baseColor` 防闪）。
- **代价与维护点**：
  - `@sokami/ui-desktop` 新增 4 个精确锁定依赖（`input-otp@1.5.0`、`recharts@3.8.0`、`embla-carousel-react@8.6.0`、`@tanstack/react-table@9.3.1`），`apps/web` 新增 `input-otp@1.5.0`；后续升级 `shadcn` 基础组件时仍需在临时目录生成 `base-rhea` 新版并手工三方合并。
  - `typeset.css` 在 `packages/ui-desktop/src/styles/` 与 `apps/web/src/` 各存一份离线副本（因 `apps/web` 保持独立轻量构建不依赖 `@sokami/ui-desktop`），更新上游 `typeset.css` 时需同步两处。
  - 相关参考见 [2026-12-05-frontend-ui-ux-shadcn-alignment.md](./2026-12-05-frontend-ui-ux-shadcn-alignment.md) 与 [2026-12-06-ai-elements-adoption-and-todo-write.md](./2026-12-06-ai-elements-adoption-and-todo-write.md)。
