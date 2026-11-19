# Agent Note: 桌面界面技术栈

Status: proposed

## 问题

桌面界面要用哪些库、每个库放在哪一层，需要一份有依据的记录：旧决策 0010 选库的时候，插槽与渲染机制还没有定下来，选的库也没有在 Sokami 的工程结构里实际跑过。

旧决策 0010 选的是：React、Tailwind CSS、shadcn/ui 的 Base UI 版本、Lucide、Streamdown，加上 Zustand（视图状态）和 i18next 加 react-i18next（界面文案）。

其中两项在插槽与渲染机制定下来之后不再成立。[桌面 GUI](../../../../docs/subsystems/desktop-gui.md) 的模型是：组件不接触 `ctx`，也不直接订阅任何东西，所有钩子由桌面 [`slots`](../../../../plugins/desktop/slots/README.md) 的渲染器在绑定处生成，数据和 `t` 以 props 的形式交给组件。在这个模型下：

- Zustand 的主要价值是它的 React 绑定（在组件里用钩子选取状态）。组件不自己订阅，这个绑定不会被调用。剩下的需求是一个不依赖 React 的可观察原语，客户端模型、各插件的视图 store 和渲染器都要用。
- react-i18next 的价值同样是 React 绑定（`useTranslation`）。组件拿到的 `t` 是渲染器给的 prop，这个绑定不会被调用。v0.1 只有 `zh-CN`，对词典的需求是按键取词、插值、复数。

其余几项没有被推翻，但当时有一批没有回答的问题：shadcn 的组件能不能直接生成进 workspace 的一个包；Tailwind 4 怎样扫描 workspace 里别的包；生成代码在严格 TypeScript 和 Biome 下要改多少；Streamdown 能不能满足“远程图片不加载”“链接交给应用”“内容安全策略不放宽脚本”这几条约束；对话记录的滚动跟随要不要自己写。

## 提案

桌面界面用下面这套栈。版本是探针里实际安装并运行过的版本；工程建立之后，版本的权威来源是 `package.json` 和锁文件。TypeScript、Biome、Vite 的版本与理由在[工具链](../process/2026-11-16-toolchain.md)。

| 项 | 版本 | 放在哪 | 理由 |
|---|---|---|---|
| React、React DOM | 19.3.1 | 渲染入口与全部桌面 GUI 插件 | 组件库与 `@shadcn/react` 以它为前提（后者的 peer 依赖是 `react >=19`） |
| Tailwind CSS | 4.3.5 | 样式入口在 `apps/desktop`，主题在 `@sokami/ui-desktop` | 语义令牌是 CSS 变量，经 `@theme inline` 映射成工具类，换取值不用改组件；按目录扫描，新增插件不用改 CSS |
| shadcn/ui 的 Base UI 版本 | shadcn CLI 4.23.0，style `base-nova`；`@base-ui/react` 1.9.0 | 源码生成进 `@sokami/ui-desktop` 的 `src/components/` | 行为、语义和键盘操作来自 Base UI；样式是仓库里的源码，Sokami 要改的地方（Alert 的警告变体、模态标记、遮罩、写死的英文文字、toast 的主题来源）都能直接改 |
| Lucide | `lucide-react` 1.73.0 | 插件按名字引入 | 按名字引入时每个图标约 230 B；全局线宽用它自带的 `LucideProvider` 一处设定 |
| Sonner | `sonner` 2.0.8 | `@sokami/ui-desktop` 导出 `Toaster` 与 `toast` | 它是 shadcn 的 toast 组件所用的库；位置、间距、条数经配置即可得到 |
| 对话滚动容器 | `@shadcn/react` 0.3.1 的 `message-scroller` | 组件文件在 `@sokami/ui-desktop`，由桌面 `conversation` 使用 | 跟随、用户上滚后停止跟随、回到底部、恢复跟随四个行为实测正确；压缩后约 19 KB，没有运行时依赖 |
| Streamdown | `streamdown` 2.7.1、`@streamdown/cjk` 1.0.5、`@streamdown/code` 2.0.1 | 桌面 [`conversation`](../../../../plugins/desktop/conversation/README.md)；`@sokami/ui-desktop` 只负责它的 `@source` | 流式输出时未闭合的代码块、加粗、链接都能正常显示；净化原始 HTML；在不放宽脚本的内容安全策略下运行 |
| 视图状态与客户端模型 | [`@sokami/store`](../../../../packages/store/README.md) | `packages/store` | 不依赖 React 的可观察原语；不引入 Zustand |
| 界面文案 | 桌面插件 [`i18n`](../../../../plugins/desktop/i18n/README.md) | `plugins/desktop/i18n` | 自己实现词典服务；不引入 i18next 与 react-i18next |

随这套栈定下的做法，细节都在 [`@sokami/ui-desktop` 的 README](../../../../packages/ui-desktop/README.md)：

- `@sokami/ui-desktop` 是库，不是插件，源码优先（`exports` 指向 `src/`）。插件不直接引入 `@base-ui/react` 与 `sonner`。
- 组件由 `shadcn add` 生成进包里。`components.json` 手写，别名用包自引用；新增组件按七步走。
- 主题样式表在包里，由应用入口引入。包用 `@source "../"` 声明自己的源码，入口用 `@source` 指向 `plugins/desktop` 这个目录。
- 明暗由根元素的 `.dark` 类决定，不跟系统。toast 的主题从这个类取，去掉 `next-themes`（它只被生成的 `sonner.tsx` 用到）。
- 生成代码与全仓库用同一套 Biome 规则，自动修复之后对组件目录关掉 5 条规则。
- Streamdown 带四项配置使用：`@streamdown/cjk` 插件；`components.img` 与 `components.a` 的覆盖并关掉 `linkSafety`；Tailwind 的 `@source` 指向它的构建产物；`code` 插件处的一处类型断言。
- `shadcn` 这个 npm 包留在 `@sokami/ui-desktop` 的依赖里：主题引入了它的 `shadcn/tailwind.css`。

## 验证

界面栈探针在一个与目标结构相同的 monorepo 里把这套栈实际跑了一遍，结果在 `F:\work\sokami\probe-ui-2026-11-16\results.md`，工程在同目录的 `mono\`。环境：Node 26.13.1、pnpm 12.21.0（`nodeLinker: hoisted`）、Vite 8.3.8、TypeScript 7.0.2、Biome 2.6.8、Electron 45.3.2（Chromium 156）、Windows 11。

探针里写“引擎”的结论来自不显示窗口的 Electron：构建产物经自定义协议加载并带内容安全策略的响应头，点击、滚轮、按键是真实的输入事件，结果读自 DOM、计算样式与布局数值。没有截图，没有人看过画面，所以它证明不了观感。

九项的结论：

| 项 | 结论 |
|---|---|
| shadcn 组件放进 workspace 包 | 通过。`shadcn add` 直接写进 `packages/ui-desktop/src`，生成代码的包内引用全是包名路径；`shadcn init` 在裸包里失败，所以 `components.json` 手写。非交互运行 `shadcn add` 会停在“是否覆盖”的提问上，退出码 0、后面的文件不生成 |
| Tailwind 4 扫描 | 通过。`@source` 相对它所在的 CSS 文件解析；写成以目录结尾的通配时不报错也扫不到任何东西；新增插件不用改 CSS；开发态热更新成立且保留 React 状态 |
| 主题变量 | 通过。切换 `.dark` 后计算样式立即变化，组件源码不改；自有令牌 `--success`、`--warning`、`--link` 经 `@theme inline` 映射后工具类可用；去掉 `shadcn/tailwind.css` 构建不报错但一批类消失 |
| 严格 TypeScript | 通过。34 个生成组件只改 2 行（都是 `exactOptionalPropertyTypes`），`exports` 加 1 条精确条目；`exports` 用数组回退时 `tsc` 通过而 `vite build` 失败 |
| Biome | 有条件通过。原样 97 个错误；安全修复之后对组件目录关掉 5 条规则、定点修 2 处即为 0 |
| Streamdown | 有条件通过。带上面四项配置后满足约束；不带 CJK 插件时全角标点旁的 `**加粗**` 渲染错误 |
| 对话类组件 | 通过。`message-scroller` 的四个行为实测正确；`autoScroll` 默认关，必须显式传 |
| 图标 | 通过。按名字引入时每个图标约 230 B；`import *` 多 840 KB；`LucideProvider` 的全局线宽对复制进来的组件同样生效 |
| 最终检查 | 通过。`pnpm typecheck`、`pnpm lint`、`pnpm build` 都是 `exit=0`；首屏 JS 1 262 218 B（gzip 388 922 B），CSS 140 025 B |

顺带确认的三件事：

- Sonner：`position="bottom-right" offset={16} visibleToasts={3}` 下容器距右、距下各 16px，连发 5 条时可见 3 条。它是探针里唯一需要内联样式的库：`style-src` 不带 `'unsafe-inline'` 时它在运行时插入的 `<style>` 被拦；改为在入口 CSS 引入 `sonner/dist/styles.css` 后恢复正常。
- 微软雅黑：`font-weight` 500 用 Regular，600 用 Bold，没有合成粗体。不显式写出字体名时，本机的中文落到 Noto Sans SC。Segoe UI 的 500 是 Semibold。
- Base UI 的浮层关闭时对 `Esc` 既调用 `preventDefault()` 也调用 `stopPropagation()`：挂在 `window` 冒泡阶段的监听器收不到这次按键。

Streamdown 一项里影响取舍的事实：

- 内容安全策略为 `script-src 'self'` 时，流式渲染加两个代码块的高亮，违规 0 条、对外请求 0 个。不需要 `'unsafe-eval'`，不需要 WebAssembly（`@streamdown/code` 自己指定了 JavaScript 正则引擎）。
- 远程图片：覆盖 `components.img` 之后页面里没有 `<img>` 元素，图片显示成链接；不覆盖时由 `img-src` 拦下。显示成什么由组件覆盖决定，内容安全策略是兜底。
- 链接：覆盖 `components.a` 之后点击交到应用的回调，没有导航，没有 `window.open`。脚注的回跳链接也走这个组件，`#` 开头的地址按页内跳转处理。
- `file:` 与自定义协议的链接被默认拦成 `[blocked]`，不经过链接组件。
- 原始 HTML 默认解析并净化：`<script>`、`<iframe>`、事件属性、`style`、`class` 被删掉；`id` 原样保留、不加前缀。
- 体积：核心让首屏 JS 增加约 530 KB；`@streamdown/code` 再增加约 194 KB，并带 310 个按需加载的文件共 9.5 MB（Shiki 的全部语言与主题）；自己实现高亮插件（`shiki/core` 加 16 种语言）可以压到 22 个文件 964 KB，这个写法只验证了能打包。

`@sokami/store` 的参考实现有一份行为检查脚本：`F:\work\sokami\takeover-2026-11-17\probe-cordis\store-check.ts`，11 项行为检查通过。

## 曾考虑的替代方案

**Zustand。** 它的价值在 React 绑定。组件不接触 `ctx`、不自己订阅，钩子由 `slots` 的渲染器生成，这个绑定用不上。剩下的需求（`getSnapshot()` 加 `subscribe()` 的可观察原语、一个可写的快照存储、浅比较）由 `@sokami/store` 提供，它不依赖 React，数据层的插件用它时不必依赖 React 组件包。

**i18next 加 react-i18next。** 同样的原因：组件的 `t` 是渲染器给的 prop，`useTranslation` 用不上。v0.1 只有 `zh-CN`，需要的是按完整的键取词、`{name}` 插值、按 `Intl.PluralRules` 选复数形式、缺词时返回键本身并记一条警告，桌面 `i18n` 插件自己实现。

**把组件目录排除出 Biome。** 文件与 registry 的原样逐字节一致，升级时好对比。落选是因为 Sokami 改过的组件代码就没有任何检查了，仓库里也会有两种代码风格。

**按组件维护 Tailwind 的 `@source` 清单。** 只扫用到的 5 个组件时 CSS 是 36 047 B，全扫 34 个是 116 291 B。落选是因为省下的约 80 KB（gzip 约 11 KB）不值得每加一个组件就改一次清单，而且用到的组件越多差距越小。

**把仓库根当作 Tailwind 的扫描根（`source("<仓库根>")`）。** 结果正确，但它扫所有没被 `.gitignore` 排除的文本文件，`docs/` 与 `.agents/` 里的词会被当成类名来源。

**用 `rehype-harden` 的 `allowedImagePrefixes: []` 拦图片。** 图片变成固定的英文文字 `[Image blocked: …]`，不是链接，`data:` 图片也一并被拦，不符合“显示成链接”。

**自己写对话记录的滚动跟随。** 要重新处理内容高度变化的时机、区分用户滚动与程序滚动、键盘滚动这些边界，`message-scroller` 已经处理并且实测正确；往前加载历史时保持位置、滚到指定消息这些以后会用到的能力它也有。

**保留 `next-themes` 给 Sonner 提供主题。** 没有它的 Provider 时主题落到 `"system"`，toast 的主题属性跟系统走而不跟 `.dark` 类走。主题的所有者是桌面 `theme` 插件加在根元素上的类，从这个类取值即可，不需要第二个主题状态。

## 验收标准

- `packages/ui-desktop` 有 `package.json`，`exports` 与它的 README 一致；`pnpm typecheck`、`pnpm lint`、`pnpm build` 通过，且构建里有代码真的引入了每一个基础组件。
- `plugins/desktop/` 与 `apps/desktop` 的源码里没有对 `@base-ui/react`、`sonner`、`next-themes`、`zustand`、`i18next`、`react-i18next` 的引入。
- 在应用窗口里切换主题：根元素的 `dark` 类变化后，主区、侧栏、卡片、浮层、toast 同时换色，没有残留的另一套颜色。
- 在应用最终的内容安全策略下打开每一块 v0.1 的界面，控制台里没有违规。
- 对话里的远程图片显示成链接、没有对外请求；点击链接交给应用，窗口不导航。
- 探针“未在界面上确认的事项”逐条在真实窗口里、明暗两套主题下看过，取值按结果调整并写回 `@sokami/ui-desktop` 的 README。
- 本记录移到 `implemented/`。

## 风险

- 没有人看过画面。探针证明的是 DOM、计算样式、布局数值、事件和请求；颜色的观感与对比度、切换主题时的闪烁、图标线宽、流式渲染时的跳动、滚动跟随的抖动、toast 的堆叠与动画都要在真实窗口里确认。Tooltip、ContextMenu、Select、Combobox 等没有放进探针页面，只通过了类型检查、lint 与构建。
- 取值是设计初值。`@sokami/ui-desktop` 的 README 里的颜色取自旧设计稿并经过对比度计算，探针里的三个自有令牌用的是占位取值，两者都没有在界面上看过。
- `@shadcn/react` 还在 0.x，两个月发了 5 版，接口可能变。版本精确锁定，升级时重跑滚动跟随的那组检查。
- 改过的组件与 registry 的原样不同，不能用 `--overwrite` 重装；更新到 registry 的新版本要手工合并。探针没有执行过覆盖。
- `shadcn` 命令行工具（32 个依赖）成了构建时的依赖，只为它带的一份 16 KB 的样式。去掉它不会报错，只会让一批类静默消失。
- 两条指向 `node_modules` 的路径（Streamdown 的 `@source`、`shadcn/tailwind.css`）只在 `nodeLinker: hoisted` 下验证过。
- Streamdown 让首屏 JS 增加约 530 KB，`@streamdown/code` 让安装包增加约 9.5 MB。桌面应用从本地磁盘加载，代价是安装包的大小；要压小就自己实现高亮插件，那个写法的渲染没有验证。
- 模型输出里指向本地文件的链接（`file:`、自定义协议）会被 Streamdown 拦成 `[blocked]`，怎样表示这类链接还没有设计。
- 原始 HTML 里的 `id` 不加前缀，模型输出可以造出与界面元素同名的 `id`。完全不解析 HTML 的做法是从 `rehypePlugins` 里去掉 `raw`。
- Sonner 需要 `style-src` 的 `'unsafe-inline'`。收紧这一条时要改为引入它的样式文件，并接受控制台里留下 2 条违规记录。应用的内容安全策略见[安全](../../../../docs/subsystems/security.md)；探针用的是自拟的策略，应用的策略定下来之后要重跑。
- 字体只在一台 Windows 11 上测过。没有 Noto Sans SC 的系统上默认字体栈的中文落到哪里没有验证，所以字体栈里显式写出中文字体名。输入法组字过程中按 `Esc` 不关浮层这一条只读了源码。
- Streamdown 的 `translations`、`controls`、`icons` 三个属性只读了类型，没有运行；它的界面文字默认是英文，要经 `translations` 换成词典里的文字。
- 运行时才装进来的第三方插件用到的、构建时没出现过的 Tailwind 工具类没有样式。这是推论，没有实测；有了这类插件时要规定它们自带 CSS 或只用语义变量。
- 有意放弃的：按引用裁剪组件 CSS；生成代码与 registry 逐字节一致；Zustand 与 i18next 的生态（开发者工具、中间件、语言检测与按需加载）。
