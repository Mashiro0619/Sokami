# Agent Note: Host 插件与 GUI 插件分包

Status: proposed

## 问题

Sokami 的原则是万物皆插件，界面也不例外：每个平台的 GUI 都由插件组成。这条原则要落到目录和包上，需要回答三件事：一个同时有业务和界面的功能，代码放在几个包里；Android 的界面放在哪；Host 需要的平台能力和界面需要的系统能力各由谁提供。

接手重评时写下的第一版设计是“一个插件，两个面”：一个功能一个目录 `plugins/<name>/`，包名 `@sokami/plugin-<name>`，包内按运行位置分成 `src/host/`（Host 的 Cordis 插件）、`src/client/`（渲染进程的 Cordis 插件）和两者共用的 `src/protocol.ts`，`exports` 是 `./host`、`./client`、`./protocol`；组合是单个文件 `profiles/desktop.ts`，同时列出两边的插件。这版设计只存在于重排前的 `docs/architecture/plugins.md`，没有代码依赖过它。

按它写规格时暴露出四个问题：

- 两边的依赖混在一个 `package.json` 里。Host 一侧要 Node 的库，界面一侧要 React 和组件库；Host 的类型程序和构建要绕开同一个包里的 React 代码，两个 TypeScript 程序的边界落在包的内部。
- 一份 README 要同时写 Host 的契约（服务、协议、表）和桌面界面的规格（状态、文案、快捷键），加上 Android 就是三份内容挤在一篇里。[文档规范](../../../../docs/AGENTS.md#readme-的结构)给 Host 插件和 GUI 插件规定的是两种章节结构。
- 换一个平台的界面不是独立的单元。Android 的界面是 Kotlin 与 Compose 的 Gradle 模块，放不进 pnpm 包的 `src/android/`。
- 类型的边界靠自觉。界面一侧从同一个包里取类型时，容易连带看到 Host 一侧对 Cordis `Context` 的声明合并，界面的类型程序里就出现了 `ctx.storage`。

## 提案

Host 插件和 GUI 插件是分开的包，按运行位置分组。本记录取代上面的“一个插件，两个面”。

```text
plugins/
  host/<name>/      Host 插件      @sokami/host-<name>
  desktop/<name>/   桌面 GUI 插件   @sokami/desktop-<name>
  android/          Android GUI（Kotlin 与 Compose），不是 pnpm 包
```

- Host 插件运行在 Host 的 Cordis 上下文里，只用 Node API，不碰 Electron、DOM、React，Windows 与 Android 共用同一份。`exports` 有两项：`"."` 指向 `src/index.ts`（Cordis 插件），`"./protocol"` 指向 `src/protocol.ts`。
- `src/protocol.ts` 是这个插件对 GUI 的全部契约：RPC 方法、通知、数据类型、错误码常量。它只有类型和常量，没有运行时逻辑，经声明合并登记到 `@sokami/contracts` 的 `Methods` 与 `Notifications`。它不包含对 Cordis `Context` 的声明合并，那一段在 `src/index.ts`。参数的运行时 schema（Zod）在 Host 一侧的 `src/rpc.ts`。
- 桌面 GUI 插件运行在渲染进程的 Cordis 上下文里，只用浏览器 API 和 React。它对 Host 插件只有一种引用：`import type` 它的 `./protocol`；运行时经 `ctx.host` 发请求、收通知。
- 一个功能通常是一个 Host 插件加每个平台各一个 GUI 插件，目录同名，例如 `plugins/host/models` 与 `plugins/desktop/models`。两边不要求一一对应：`storage`、`credentials`、`platform`、`model-pi-ai` 没有界面；`shell`、`slots`、`conversation`、`composer` 没有同名的 Host 插件，其中 `conversation` 与 `composer` 消费 Host `sessions` 的协议。
- Host 与桌面是两个 TypeScript 程序（`tsconfig.host.json`、`tsconfig.desktop.json`）。两边各有一个服务键的命名空间，可以同名：Host 的 `ctx.sessions` 是会话服务，桌面的 `ctx.sessions` 是会话的客户端模型。
- 组合按应用成包：`@sokami/profile-desktop` 的 `./host` 与 `./desktop` 各导出一份清单，分别由 `apps/host` 和 `apps/desktop` 的渲染入口装配。
- Android 的界面在 `plugins/android/`，与 `plugins/desktop/` 对等：消费同一套 Host 协议，按同一份跨平台设计规范实现，但它不在 Cordis 里。运行方式见 [Android](2026-11-16-android.md)。
- 插件之间不互相 import 运行时代码，不论同组还是跨组。行为经服务和事件，界面经插槽，类型用 `import type`，共享的运行时代码放 `packages/`。

规则的现行表述在[插件体系](../../../../docs/subsystems/plugins.md)和[插件规则](../../../../plugins/AGENTS.md)。

### 平台能力的划分

平台才有的能力分成两类，由不同的一方提供。

| 能力 | 谁提供 | 经什么 |
|---|---|---|
| Host 需要、不涉及窗口的：凭据的加解密、报告启动失败、请 Host 收尾 | 平台的应用（桌面是 Electron 主进程，Android 是 Kotlin 应用） | 平台连接：`platform/credential/encrypt`、`platform/credential/decrypt`、`host/startFailed`、`host/shutdown`。数据目录的路径不是方法，随启动参数交给 Host |
| 界面需要、要挂在具体窗口上的：窗口控制、选择文件夹、用系统浏览器打开链接、在文件管理器里显示、系统主题 | GUI 自己的宿主（桌面是 preload 暴露的接口，由桌面插件 `native` 包成 `ctx.native`） | 不经 Host |

- 平台一侧对凭据只做无状态的加解密；密文文件由 Host 的 `credentials` 插件读写。这样每个平台要实现的只有三个无状态的方法。
- 对话框要挂在发起它的那个窗口上，而 Host 没有窗口的概念；Android 上这些能力同样发生在界面一侧。所以它们不走平台连接。
- 窗口的大小与位置由主进程自己保存：建窗口时 Host 还没有启动。

连接与方法的语义在[通信协议](../../../../docs/subsystems/protocol.md#平台连接)。

### 与被取代的设计的对照

| | 一个插件，两个面（已取代） | 分包（现行） |
|---|---|---|
| 目录 | `plugins/<name>/src/{host,client}/` | `plugins/host/<name>/`、`plugins/desktop/<name>/` |
| 包名 | `@sokami/plugin-<name>` | `@sokami/host-<name>`、`@sokami/desktop-<name>` |
| `exports` | `./host`、`./client`、`./protocol` | Host 插件：`.`、`./protocol`；桌面插件：`.` |
| 协议文件 | 包内两面共用 | 属于 Host 插件，GUI 只 `import type` |
| 组合 | 单个文件 `profiles/desktop.ts` | 包 `@sokami/profile-desktop`：`host.ts`、`desktop.ts` |
| README | 一份，混写两边 | 每个包一份，两种固定结构 |
| 用词 | “Host 面”“客户端面” | “Host 插件”“桌面 GUI 插件”；泛指各平台时称 GUI |
| 平台能力 | 选择文件夹、打开外部链接走平台连接（`platform/dialog/openDirectory`、`platform/shell/openExternal`）；凭据是 `platform/credential/set`、`get`、`delete` | 见上表 |

## 参考实现

路径相对 `.references/`。DSH 的提交是 `39163dd3`，Codex 的提交是 `ee344ca`。

- `dsh/packages/README.zh.md`：DSH 的包按能力系列分组（`llm/`、`settings/`、`session/`、`credentials/` 等 53 个组），一项能力在需要独立演进时再拆成 Service Definition、Service Provider、Consumer 几个包。
- `dsh/packages/client/README.zh.md`：浏览器一侧是单独的一组 `client/`，里面是内核包（连接、slot、store、locale）和 56 个 `ui-*` 功能插件。业务能力与它的界面本来就是不同的包：模型配置的界面是 `client/ui-settings-models`，模型能力在 `llm/`；设置的界面是 `client/ui-settings`，设置能力在 `settings/`。
- `dsh/packages/api/README.zh.md`：界面调用 Host 的那一层又是单独的一组 `api/`，每个域一个 `*-controller` 包（`session-controller`、`settings-controller`、`workspace-controller`），跑在类型化的网关上。
- `dsh/packages/client/ui-settings-models/package.json`、`src/index.ts` 与 `dsh/docs/subsystems/client-modules.zh.md`：一个 `ui-*` 包有两个入口。包根是一小段 Host 插件，往页面注入初始化数据；`./client` 是浏览器里的插件。`package.json` 用 `dsh.client`（`platform: 'web'`、`inject`）声明自己，Host 扫描到之后把它的脚本提供给页面。这套机制服务于运行时增删界面插件。
- `dsh/packages/client/AGENTS.md` 的导出纪律：功能插件不运行时 import 另一个功能插件的值，共享声明用 `import type`，行为经注入的服务，界面经插槽。
- `codex/codex-rs/app-server-protocol/`：Codex 把 app-server 的协议类型放在独立的 crate 里，服务端（`app-server/Cargo.toml`）和客户端（`app-server-client/Cargo.toml`）都依赖它。

结论：在 DSH 里，业务能力与界面已经是分开的包，并且一项能力还会再拆成定义、提供者、控制器。Sokami 取第一层分离，不取第二层；桌面 GUI 插件随应用静态打包，所以不需要 DSH 那个负责把界面脚本交给页面的 Host 入口。

## 曾考虑的替代方案

**一个功能一个插件目录，里面分 Host、桌面、Android 几个面。** 这是被取代的第一版设计，再加上 Android。落选原因是“问题”一节的四条：依赖混在一个包里，Host 的构建要绕开 React；README 把 Host 契约和各平台的界面规格混成一篇；换一个平台的 GUI 不是独立的包；类型边界不能由包的 `exports` 强制。它的好处是一个功能的代码在一处，这一点由同名目录和 README 之间的互相链接补上。

**照 DSH 的做法，按能力分组，再把每项能力拆成定义、提供者、控制器、界面多个包。** 落选原因：v0.1 的 10 项 Host 能力各拆成三四个包，包的数量翻几倍，全部由一个维护者照看；拆分的收益是提供者可以独立替换、控制器可以独立演进，v0.1 里真正需要替换提供者的只有模型协议，而它已经用 `ctx.models` 的适配器注册表做成了扩展点。别的能力出现第二个提供者时再拆，那时把服务的定义移进单独的包即可，使用者只依赖服务键，不受影响。

**Android 的 Compose 模块放进各功能目录。** 落选原因：Gradle 工程与 pnpm 工作区交织在同一棵目录里，两套构建各自要排除对方的文件；Android 的界面划分也未必与桌面的插件一一对应。`plugins/android/` 整体是一个 Gradle 工程更简单。

## 验收标准

- `plugins/host/` 下任何一个包的依赖里没有 `react`、`electron` 和 DOM 类型；源码里检索不到对它们的 import。`tsconfig.host.json` 不含 `DOM` 库，类型检查通过。
- `plugins/desktop/` 下对 `@sokami/host-*` 的引用全部是 `import type … from "@sokami/host-<name>/protocol"`，检索不到值导入，也检索不到对 Host 插件包根的引用。
- 桌面的类型程序里看不到 Host 的服务：在任意桌面插件里写 `ctx.storage`，类型检查报错。
- 渲染进程的构建产物里没有任何 Host 插件的运行时代码。
- 每个 `protocol.ts` 只有类型和常量：文件里没有函数体，没有对 `zod`、Cordis 和 Node 模块的值导入。
- `src/rpc.ts` 里每个方法的参数 schema 都标注成对应协议类型的 schema（类型不一致时编译失败），协议类型与运行时校验不会各走各的。
- 从 `profiles/desktop/desktop.ts` 去掉一个功能的 GUI 插件，应用照常启动，只是少了那块界面，Host 不受影响。

## 风险

- 包的数量：v0.1 是 10 个 Host 插件加 14 个桌面插件，每个都有自己的 `package.json` 和 README。新增一个带界面的功能要建两个包，步骤写在 cookbook 里。
- 同名带来的歧义：`@sokami/host-models` 与 `@sokami/desktop-models`，以及两边各一个的 `ctx.models`。文档里提到插件时带上“Host”或“桌面”，不单写插件名。
- 协议类型与 Host 一侧的 Zod schema 是两份表述。靠验收标准里的类型标注把它们绑在一起；绑不住的部分（字符串长度、取值范围）只在 schema 里，写进所属插件 README 的协议一节。
- Android 的界面不在 Cordis 里。在 Android 上，“万物皆插件”只在 Host 一层成立，界面是否需要自己的扩展机制留给 [Android](2026-11-16-android.md) 提案。
- 有意放弃：按能力拆出定义、提供者、控制器的细粒度。等到某项能力真的需要第二个提供者时再做。
