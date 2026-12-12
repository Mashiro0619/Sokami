# Agent Note: 桌面界面技术栈

Status: implemented

## 问题

桌面界面要用哪些库、每个库放在哪一层，需要一份有依据的记录：旧决策 0010 选库的时候，插槽与渲染机制还没有定下来，选的库也没有在 Sokami 的工程结构里实际跑过。

旧决策 0010 选的是：React、Tailwind CSS、shadcn/ui 的 Base UI 版本、Lucide、Streamdown，加上 Zustand（视图状态）和 i18next 加 react-i18next（界面文案）。

其中两项在插槽与渲染机制定下来之后不再成立。[桌面 GUI](../../../../docs/subsystems/desktop-gui.md) 的模型是：组件不接触 `ctx`，也不直接订阅任何东西，所有钩子由桌面 [`slots`](../../../../plugins/desktop/slots/README.md) 的渲染器在绑定处生成，数据和 `t` 以 props 的形式交给组件。在这个模型下：

- Zustand 的主要价值是它的 React 绑定（在组件里用钩子选取状态）。组件不自己订阅，这个绑定不会被调用。剩下的需求是一个不依赖 React 的可观察原语，客户端模型、各插件的视图 store 和渲染器都要用。
- react-i18next 的价值同样是 React 绑定（`useTranslation`）。组件拿到的 `t` 是渲染器给的 prop，这个绑定不会被调用。v0.1 只有 `zh-CN`，对词典的需求是按键取词、插值、复数。

其余几项没有被推翻，但当时有一批没有回答的问题：shadcn 的组件能不能直接生成进 workspace 的一个包；Tailwind 4 怎样扫描 workspace 里别的包；生成代码在严格 TypeScript 和 Biome 下要改多少；Streamdown 能不能满足“远程图片不加载”“链接交给应用”“内容安全策略不放宽脚本”这几条约束；对话记录的滚动跟随要不要自己写。

## 决策

v0.1.0 的桌面界面用下面这套栈。版本是探针里实际安装并运行过的版本，与现在各 `package.json` 里的一致；版本的权威来源是 `package.json` 和锁文件。TypeScript、Biome、Vite 的版本与理由在[工具链版本以联合探针为准](../process/2026-11-16-toolchain.md)。

| 项 | 版本 | 放在哪 | 理由 |
|---|---|---|---|
| React、React DOM | 19.3.1 | 渲染入口与全部桌面 GUI 插件 | 组件库与 `@shadcn/react` 以它为前提（后者的 peer 依赖是 `react >=19`） |
| Tailwind CSS | 4.3.5 | 样式入口在 `apps/desktop`，主题在 `@sokami/ui-desktop` | 语义令牌是 CSS 变量，经 `@theme inline` 映射成工具类，换取值不用改组件；按目录扫描，新增插件不用改 CSS |
| shadcn/ui 的 Base UI 版本 | shadcn CLI 4.23.0，style `base-nova`；`@base-ui/react` 1.9.0 | 源码生成进 `@sokami/ui-desktop` 的 `src/components/` | 行为、语义和键盘操作来自 Base UI；样式是仓库里的源码，Sokami 要改的地方（Alert 的警告变体、模态标记、遮罩、写死的英文文字、toast 的主题来源）都能直接改 |
| Lucide | `lucide-react` 1.73.0 | 插件按名字引入 | 按名字引入时每个图标约 230 B；全局线宽用它自带的 `LucideProvider` 一处设定 |
| Sonner | `sonner` 2.0.8 | `@sokami/ui-desktop` 导出 `Toaster` 与 `toast` | 它是 shadcn 的 toast 组件所用的库；位置、间距、条数经配置即可得到 |
| 对话滚动容器 | `@shadcn/react` 0.3.1 的 `message-scroller` | 组件文件在 `@sokami/ui-desktop`，由桌面 `conversation` 使用 | 跟随、用户上滚后停止跟随、回到底部、恢复跟随四个行为实测正确；压缩后约 19 KB，没有运行时依赖 |
| Streamdown | `streamdown` 2.7.1、`@streamdown/cjk` 1.0.5、`@streamdown/code` 2.0.1 | 桌面 [`conversation`](../../../../plugins/desktop/conversation/README.md)；`@sokami/ui-desktop` 只负责它的 `@source` | 流式输出时未闭合的代码块、加粗、链接都能正常显示；在不放宽脚本的内容安全策略下运行 |
| 视图状态与客户端模型 | [`@sokami/store`](../../../../packages/store/README.md) | `packages/store` | 不依赖 React 的可观察原语；不引入 Zustand |
| 界面文案 | 桌面插件 [`i18n`](../../../../plugins/desktop/i18n/README.md) | `plugins/desktop/i18n` | 自己实现词典服务；不引入 i18next 与 react-i18next |

随这套栈定下的做法，细节都在 [`@sokami/ui-desktop` 的 README](../../../../packages/ui-desktop/README.md)：

- `@sokami/ui-desktop` 是库，不是插件，`exports` 指向 `src/`（[内部包直接使用源码](../process/2026-11-16-source-first-packages.md)）。插件不直接引入 `@base-ui/react`、`sonner`、`cn`、`class-variance-authority`。
- 组件由 `shadcn add` 生成进包里。`components.json` 手写，别名用包自引用；新增组件按七步走。
- 主题样式表在包里，由应用入口引入。包用 `@source "../"` 声明自己的源码，入口用 `@source` 指向 `plugins/desktop` 这个目录。
- 明暗由根元素的 `.dark` 类决定，不跟系统。toast 的主题从这个类取，不用 `next-themes`（它只被生成的 `sonner.tsx` 用到）。
- 生成代码与全仓库用同一套 Biome 规则，自动修复之后对组件目录关掉 5 条规则。
- Streamdown 的配置在桌面 `conversation`（[助手消息](../../../../plugins/desktop/conversation/README.md#助手消息)）：`@streamdown/cjk` 与 `@streamdown/code` 两个插件；`components.img` 与 `components.a` 的覆盖并关掉 `linkSafety`；从它自带的 rehype 插件里去掉 `raw`，模型输出里的 HTML 不解析；代码块只留“复制”，表格没有控件；界面文字经 `translations` 换成词典里的。Tailwind 的 `@source` 指向它的构建产物。
- `shadcn` 这个 npm 包留在 `@sokami/ui-desktop` 的依赖里：主题引入了它的 `shadcn/tailwind.css`。

## 验证

决定之前的探针。界面栈探针在一个与目标结构相同的 monorepo 里把这套栈实际跑了一遍，结果在 `F:\work\sokami\probe-ui-2026-11-16\results.md`，工程在同目录的 `mono\`。环境：Node 26.13.1、pnpm 12.21.0（`nodeLinker: hoisted`）、Vite 8.3.8、TypeScript 7.0.2、Biome 2.6.8、Electron 45.3.2（Chromium 156）、Windows 11。

探针里写“引擎”的结论来自不显示窗口的 Electron：构建产物经自定义协议加载并带内容安全策略的响应头，点击、滚轮、按键是真实的输入事件，结果读自 DOM、计算样式与布局数值。没有截图，没有人看过画面，所以它证明不了观感。

九项的结论：

| 项 | 结论 |
|---|---|
| shadcn 组件放进 workspace 包 | 通过。`shadcn add` 直接写进 `packages/ui-desktop/src`，生成代码的包内引用全是包名路径；`shadcn init` 在裸包里失败，所以 `components.json` 手写。非交互运行 `shadcn add` 会停在“是否覆盖”的提问上，退出码 0、后面的文件不生成 |
| Tailwind 4 扫描 | 通过。`@source` 相对它所在的 CSS 文件解析；写成以目录结尾的通配时不报错也扫不到任何东西；新增插件不用改 CSS；开发态热更新成立且保留 React 状态 |
| 主题变量 | 通过。切换 `.dark` 后计算样式立即变化，组件源码不改；自有令牌 `--success`、`--warning`、`--link` 经 `@theme inline` 映射后工具类可用；去掉 `shadcn/tailwind.css` 构建不报错但一批类消失 |
| 严格 TypeScript | 通过。34 个生成组件只改 2 行（都是 `exactOptionalPropertyTypes`），`exports` 加 1 条精确条目；`exports` 用数组回退时 `tsc` 通过而 `vite build` 失败 |
| Biome | 有条件通过。原样 97 个错误；安全修复之后对组件目录关掉 5 条规则、定点修 2 处即为 0 |
| Streamdown | 有条件通过。带 CJK 插件、图片与链接的覆盖、`@source`、一处类型断言这四项配置后满足约束；不带 CJK 插件时全角标点旁的 `**加粗**` 渲染错误 |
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

v0.1.0 做完之后（2026-11-24）对着仓库和构建产物查的，都是脚本读文件，没有打开窗口：

- 上表的版本与 `package.json` 里声明的逐项相同。锁文件里没有 `next-themes`、`zustand`、`i18next`、`react-i18next`。
- `plugins/desktop/` 与 `apps/desktop/src` 的 204 个源文件里，没有对 `@base-ui/react`、`sonner`、`cn`、`class-variance-authority` 的引入。
- `@sokami/ui-desktop` 现在有 29 个基础组件和 4 个组合组件。基础组件里 25 个被插件或应用入口引入，`label`、`toggle` 只被包里别的文件用到，`item`、`switch` 没有任何使用者。4 个组合组件都有使用者。
- 构建产物没有压缩（electron-vite 6 对三个目标默认都是 `minify: false`）。渲染进程的主脚本 3.9 MB（gzip 0.9 MB），样式表 122 KB，另有 310 个按需加载的脚本共 9.8 MB，是代码高亮的语法与主题。
- 主脚本按来源分（带源码映射构建一次，按映射把字节归到各个包）：Markdown 与高亮的一组库（Streamdown、`parse5`、`marked`、`micromark`、Shiki 的内核等）26%，Base UI 与它用的 Floating UI 14%，React 与 React DOM 13%，工作区自己的代码 12%，`zod` 4%，`vscode-jsonrpc` 2%，类名工具（`cn`、`tailwind-merge` 等）2%，Sonner 与 Cordis 各 1%，`lucide-react` 0.4%（14 KB，没有整包进来）；没有映射的字节（注释、缩进、空行）占 21%。
- 打开压缩再构建一次作对照：主脚本 1.7 MB（gzip 0.5 MB），渲染进程的脚本合计从 13.7 MB 降到 10.8 MB。没有采用，见“后果”。

应用里看过的（都经调试协议读页面，模型服务是本机的替身，没有人看过窗口）：

- 切换主题：依次选深色、浅色、跟随系统，根元素的 `dark` 类、`--sidebar` 的取值、页面底色每次都随之变化（[v0.1.0 的 W04](../../../../docs/versions/v0.1.0.md#w04-桌面界面基础)）。
- 空应用的 9 屏在明暗两个主题下共 282 处文字按 WCAG 的公式算过对比度，查出的一处已改；最终的内容安全策略下依次打开 10 个会话和设置的三页，没有拦截报告（[v0.1.0 的 W09](../../../../docs/versions/v0.1.0.md#w09-收尾与验收)）。
- 对话里的 Markdown：全角标点后的加粗、表格、代码高亮正常；图片显示成“图片：<说明>”的链接，页面里没有 `<img>`；`file:` 与 `mailto:` 链接是普通文字；模型输出里的 `<script>` 和带 `onerror` 的 `<img>` 显示成文字，没有被执行；流式输出时贴底、上滚后不被拉回、“回到底部”可用（[`conversation` 验证过的行为](../../../../plugins/desktop/conversation/README.md#验证过的行为)）。

## 曾考虑的替代方案

**Zustand。** 它的价值在 React 绑定。组件不接触 `ctx`、不自己订阅，钩子由 `slots` 的渲染器生成，这个绑定用不上。剩下的需求（`getSnapshot()` 加 `subscribe()` 的可观察原语、一个可写的快照存储、浅比较）由 `@sokami/store` 提供，它不依赖 React，数据层的插件用它时不必依赖 React 组件包。

**i18next 加 react-i18next。** 同样的原因：组件的 `t` 是渲染器给的 prop，`useTranslation` 用不上。v0.1 只有 `zh-CN`，需要的是按完整的键取词、`{name}` 插值、按 `Intl.PluralRules` 选复数形式、缺词时返回键本身并记一条警告，桌面 `i18n` 插件自己实现。

**把组件目录排除出 Biome。** 文件与 registry 的原样逐字节一致，升级时好对比。落选是因为 Sokami 改过的组件代码就没有任何检查了，仓库里也会有两种代码风格。

**按组件维护 Tailwind 的 `@source` 清单。** 只扫用到的 5 个组件时 CSS 是 36 047 B，全扫 34 个是 116 291 B。落选是因为省下的约 80 KB（gzip 约 11 KB）不值得每加一个组件就改一次清单，而且用到的组件越多差距越小。

**把仓库根当作 Tailwind 的扫描根（`source("<仓库根>")`）。** 结果正确，但它扫所有没被 `.gitignore` 排除的文本文件，`docs/` 与 `.agents/` 里的词会被当成类名来源。

**用 `rehype-harden` 的 `allowedImagePrefixes: []` 拦图片。** 图片变成固定的英文文字 `[Image blocked: …]`，不是链接，`data:` 图片也一并被拦，不符合“显示成链接”。

**自己写对话记录的滚动跟随。** 要重新处理内容高度变化的时机、区分用户滚动与程序滚动、键盘滚动这些边界，`message-scroller` 已经处理并且实测正确；往前加载历史时保持位置、滚到指定消息这些以后会用到的能力它也有。

**保留 `next-themes` 给 Sonner 提供主题。** 没有它的 Provider 时主题落到 `"system"`，toast 的主题属性跟系统走而不跟 `.dark` 类走。主题的所有者是桌面 `theme` 插件加在根元素上的类，从这个类取值即可，不需要第二个主题状态。

## 后果

- 这份记录说的是 v0.1.0 的界面。项目所有者 2026-11-23 说明桌面前端之后会大改，改到什么程度（观感与布局，还是连组件库和技术栈一起换）还没有定（[当时的问题记录](https://github.com/Mashiro0619/Sokami/blob/36f65663583f439bb13d8532acf72407f8acf455/docs/STATUS.md#等项目所有者回答)第 21 条）。改版换掉这套栈里的任何一项时，新写一份记录取代这一份。换界面不动 Host：边界见 [Host 插件与 GUI 插件分包](2026-11-16-host-and-gui-plugins.md)。
- 原提案的验收标准做到哪。成立的：`@sokami/ui-desktop` 是有 `package.json` 的包，类型检查、lint、构建通过；插件和应用入口没有引入留给这个包的库；最终的内容安全策略下打开过的界面没有违规；对话里的远程图片显示成链接。部分成立的：“构建里引入了每一个基础组件”差两个（`item`、`switch`）；切换主题时主区与侧栏换色看过，卡片、浮层、toast 没有逐个看；点击链接交给应用只在探针里看过，应用里没有点。没有做的：探针“未在界面上确认的事项”逐条在真实窗口里、两套主题下看一遍。
- 没有人看过画面。探针和应用里的检查证明的是 DOM、计算样式、布局数值、事件和请求；颜色的观感、切换主题时的闪烁、图标线宽、流式渲染时的跳动、滚动跟随的抖动、toast 的堆叠与动画都没有人看过。令牌的取值是设计初值。改版之前不专门去做这一条。
- 首屏脚本 3.9 MB（探针那个页面是 1.2 MB），压缩之后是 1.7 MB。不压缩是 electron-vite 的默认，2026-11-24 量过之后保持不变：错误带着调用栈进日志，压缩之后不带源码映射就读不了；应用从本地磁盘加载，压缩换来的是两侧的脚本合计从 16.9 MB 降到 12.7 MB，而安装包是 118 MB。启动耗时没有专门测过，测出启动慢时再看。
- `@streamdown/code` 带来 310 个按需加载的语法文件共 9.8 MB，全部进安装包。要压小就自己实现高亮插件（`shiki/core` 加选定的语言），那个写法只验证了能打包。
- 模型输出里的 HTML 不解析，所以探针里“`id` 不加前缀”那一条不再成立。指向本地文件的链接现在显示成普通文字，怎样表示这类链接还没有设计（[当时的问题记录](https://github.com/Mashiro0619/Sokami/blob/36f65663583f439bb13d8532acf72407f8acf455/docs/STATUS.md#等项目所有者回答)第 10 条）。
- 内容安全策略的 `style-src` 带 `'unsafe-inline'`：Sonner 在运行时插入 `<style>`，组件库写 `style` 属性。收紧的做法和代价在[安全](../../../../docs/subsystems/security.md)。
- `@shadcn/react` 还在 0.x，接口可能变。版本精确锁定，升级时重跑滚动跟随的那组检查。
- 改过的组件与 registry 的原样不同，不能用 `--overwrite` 重装；更新到 registry 的新版本要手工合并，没有做过。
- `shadcn` 命令行工具成了构建时的依赖，只为它带的一份样式。去掉它不会报错，只会让一批类静默消失。
- 两条指向 `node_modules` 的路径（Streamdown 的 `@source`、`shadcn/tailwind.css`）只在 `nodeLinker: hoisted` 下验证过。
- 字体只在一台 Windows 11 上测过。没有 Noto Sans SC 的系统上默认字体栈的中文落到哪里没有验证，所以字体栈里显式写出中文字体名。输入法组字过程中按 `Esc` 不关浮层这一条只读了源码。
- 运行时才装进来的第三方插件用到的、构建时没出现过的 Tailwind 工具类没有样式。这是推论，没有实测；有了这类插件时要规定它们自带 CSS 或只用语义变量。
- 有意放弃的：按引用裁剪组件 CSS；生成代码与 registry 逐字节一致；Zustand 与 i18next 的生态（开发者工具、中间件、语言检测与按需加载）。
