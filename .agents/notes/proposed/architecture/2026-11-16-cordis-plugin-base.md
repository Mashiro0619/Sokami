# Agent Note: 插件底座采用 Cordis

Status: proposed

## 问题

Sokami 的产品原则之一是万物皆插件：核心只有契约、装配和生命周期，会话、模型、设置、界面的每一块都是插件。这需要一个底座来回答四件事：服务怎么注册和被找到；一个插件依赖的服务还没就绪或中途消失时怎么办；插件注册的方法、事件监听、界面组件怎么在卸载时全部撤销；清理的顺序和异步清理怎么保证。

旧稿为此设计了一套自有的插件 Host：`sokami.plugin.json` 清单、带版本的契约 ID（`sokami.session@1`）、`services.provide / resolve`、`activate(context)`、手写的依赖排序与释放。生命周期语义是这类设计里最容易出错的部分，而旧稿没有定义依赖消失、重入卸载、异步清理这些情况。

## 提案

Host 进程和桌面渲染进程各起一个 Cordis 上下文，底座用 DSH 发布的发行版 `@deepseek-ai/cordis` 4.1.0（MIT），精确锁定版本。

- Host 插件（`plugins/host/<name>`，包名 `@sokami/host-<name>`）挂在 Host 的上下文里；桌面 GUI 插件（`plugins/desktop/<name>`，包名 `@sokami/desktop-<name>`）挂在渲染进程的上下文里。两边是同一个库、两个互不相通的上下文，只经 RPC 交流，分包的理由见 [Host 插件与 GUI 插件分包](2026-11-16-host-and-gui-plugins.md)。
- 插件是导出 `apply(ctx, config)` 的模块，可带 `name`、`inject`、`Config`。提供服务的插件用 `Service` 子类占一个 `ctx.<key>`，类型经声明合并登记。`inject` 声明依赖：依赖就绪才启动，依赖消失时随之卸载，恢复后重新加载。
- 一切注册都是可撤销的副作用：`ctx.on()`、`ctx.effect(() => disposer)`，或返回清理函数的注册接口。模块顶层不产生副作用。
- 插件配置的 schema 用 Zod 写成插件的 `Config`。Cordis 接受任何 Standard Schema：默认值补齐后传给 `apply`；配置不合法时插件加载失败、不进入 `apply`，错误指出字段。
- 组合用 TypeScript 写的静态清单：`@sokami/profile-desktop` 的 `./host` 与 `./desktop` 各导出一份“插件加配置”的有序列表，由 `apps/host` 和 `apps/desktop` 的渲染入口逐个 `ctx.plugin()`。启动顺序只由 `inject` 决定，清单的顺序不承载依赖关系。不使用 Cordis 的 YAML loader。
- 第三方插件与第一方插件是同一种机制：装进来之后在 Host 进程内运行、拥有应用的全部权限，信任在安装时由用户给出。安装、停用、卸载的设计在[分发与外部插件](../feature/2026-11-16-distribution-and-external-plugins.md)。
- Android 的 GUI 用 Kotlin 与 Compose 写，不在 Cordis 里；Host 插件在 Android 上原样复用。

机制的完整说明在[插件体系](../../../../docs/subsystems/plugins.md)。

## 参考实现

路径相对 `.references/`，DSH 的提交是 `39163dd3`。

- `dsh/vendor/README.md`：DSH 把 Cordis 及其配套库的源码放进仓库维护，再以 `@deepseek-ai` 作用域发布。清单里 `cordis/` 对应上游 `cordis` 4.0.0-rc.12；`dsh/vendor/cordis/package.json` 的发布版本是 4.1.0。本地修改日志现存 21 条（编号排到 V28，另有两条 resolver 适配），其中 V6 是对 `fiber.ts` 生命周期的加固：在 effect 的 setup 内部发起卸载时等待 setup 和已收集的清理完成；同步 setup 失败时回滚已收集的清理；异步清理在完成之前对所有者可见。
- `dsh/vendor/cordis/src/fiber.ts`：fiber 的状态是 `PENDING`（等待所需服务）、`LOADING`、`ACTIVE`、`FAILED`、`DISPOSED`、`UNLOADING`。
- `dsh/packages/client/AGENTS.md`：DSH 的浏览器一侧同样是 Cordis。界面插件只导出 `apply`、`inject`（和 `Config`）；界面扩展点是插槽，`ctx.slots.register({ name, children?, store?, inject? }, Component)`，父组件声明并授权自己渲染的子插槽；组件拿不到 `ctx`；功能插件之间不运行时互相 import，行为走注入的服务，界面走插槽。
- `dsh/docs/subsystems/client-modules.zh.md`：DSH 的组合由 loader 读配置条目完成，浏览器一侧的插件由 Host 扫描声明了 `dsh.client` 的包后以脚本形式提供给页面。这套机制服务于运行时增删插件，Sokami 的 v0.1 不需要。
- `codex/codex-rs/ext/`、`codex/codex-rs/plugin-host/`：Codex 分两层。内部扩展是编进二进制的 crate，经 `ext/extension-api` 的类型化贡献点接入；带代码的用户插件跑在独立的插件进程里。这是“两种机制”方案的参照。

## 验证

联合探针（`F:\work\sokami\probe-toolchain-2026-11-16`，结果见 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`）在 Electron 45.3.2 上实际运行过：

- Host 进程（`utilityProcess`）里的 Cordis 上下文：三个 `Service` 子类插件加一个声明 `inject` 的消费插件，依赖等待和 `ctx.effect()` 正常。
- 渲染进程（`sandbox: true`、`contextIsolation: true`、带 CSP）里的 Cordis 上下文：同一个库在浏览器沙箱里运行正常，一个最小的插槽服务注册并渲染了组件。
- Zod schema 作为插件的 `Config`：默认值被补齐后传给 `apply`；不合法的配置让插件加载失败、不进入 `apply`。类型上，Cordis 从 `apply` 的第二个参数推断 `ctx.plugin()` 接受的配置类型：参数标成 `z.output<typeof Config>` 时，直接调用 `ctx.plugin(插件, 配置)` 的地方会被要求填写带默认值的字段。Sokami 的 `apply` 仍写 `z.output`（它收到的确实是补齐后的值），清单经 `entry()` 取输入类型，测试里传 `Config.parse()` 的结果（[配置](../../../../docs/subsystems/plugins.md#配置与设置)）。
- 开发态与打包态结果一致。渲染端 JS 748 kB，Cordis 和 React 没有分包。

2026-11-17 用同一个发行版在 Node 26.13.1 上补跑了联合探针没有覆盖的行为（脚本与输出在 `F:\work\sokami\takeover-2026-11-17\probe-cordis`）：

- 没有声明 `inject` 就读 `ctx.<服务>` 会抛错（`cannot get property "…" without inject`）；`ctx.get()` 不需要声明，服务不存在时返回 `undefined`。
- 父插件声明了 `inject`，它在 `apply` 里挂载的 `Service` 子类可以经 `this.ctx` 读到这些服务。
- 2026-11-19 补跑（`probe15.ts` 到 `probe19.ts`）：用 `ctx.plugin()` 挂载的服务类失败时父插件仍是 `ACTIVE`；在 `apply` 里直接 `new` 服务类则登记在父插件自己的 fiber 上，服务在 `apply` 成功返回时才出现，任何一步失败都记在父插件上；插件经 `ctx.<自己的服务>` 读不到自己提供的服务；子插件失败时从 `ctx.registry` 读不到它的错误。Sokami 的写法据此定为直接构造（[生命周期](../../../../docs/subsystems/plugins.md#生命周期)）。
- 卸载提供者后，依赖它的服务和使用者都被卸载并回到等待状态；提供者重新挂载后它们自动重新启动。
- 清理函数按注册的逆序启动，异步清理不阻塞后面的清理；`fiber.dispose()` 等全部清理完成才返回。
- `apply` 抛错或配置不合法时，这个插件的 fiber 进入 `FAILED`，其他插件不受影响；第二个插件注册同名服务时失败。
- 五种事件分发模式的行为与 DSH 的入门文档一致。`emit` 在第一个监听者抛错时中断，错误同步抛给发出事件的一方，后面的监听者收不到事件；`parallel` 会调用全部监听者，有失败时以 `AggregateError` 拒绝。通知类事件因此用 `parallel` 分发，规则在[插件体系](../../../../docs/subsystems/plugins.md#事件)。
- “装配有了结果”可以判定：监听 `internal/status`，在没有 fiber 处于 `LOADING` 或 `UNLOADING`、也没有“所需服务都在却仍在等待”的 fiber 时下结论。`await ctx.plugin()` 对停在等待状态的插件会立刻完成，不能用来判断。
- `FiberState` 在发布包里是 `declare const enum`，没有运行时导出，在 `verbatimModuleSyntax` 下也不能作为值使用（`TS2748`）。状态要用数值比较：`PENDING = 0`、`LOADING = 1`、`ACTIVE = 2`、`FAILED = 3`、`DISPOSED = 4`、`UNLOADING = 5`。DSH 的教程能直接 import 它，是因为 DSH 编译的是 vendor 目录里的源码。
- 枚举 `ctx.registry` 里每个 fiber 的 `state` 和 `inject`，再用 `ctx.get()` 逐个检查，可以得到“哪个插件在等哪个服务”。

2026-11-18 又补了几项，它们决定了入口、日志和退出的设计（同一目录的 `probe8` 到 `probe12`）：

- 服务方法里的 `this.ctx` 是调用方的上下文，`this.ctx.fiber.name` 是调用方插件导出的 `name`。按调用方归属的检查（设置键、词典键的第一段）靠它，所以每个插件都导出与目录同名的 `name`。
- 提供方被卸载时，它自己的清理函数要等依赖它的插件全部清理完才开始；依赖方在清理期间仍然可以调用它的服务。按挂载的逆序逐个 `await fiber.dispose()` 时同样成立。所以退出不需要另一套“收尾回调”：每个插件把收尾写在清理函数里，`sessions` 结束轮次时数据库还开着。
- `ctx.logger` 是 Cordis 自带的，每个上下文一开始就有，没有输出端时记录进一个 1000 条的缓冲区（不收 `debug`）。它不是被提供的服务：`inject: ["logger"]` 的插件一直停在等待。日志插件因此只是输出端，经 `ctx.logger.exporter()` 登记，带 `levels: { default: 3 }` 才收到 `debug`。
- 唯一的参数是带 `cause` 的 `Error` 时，日志会把 `cause` 先作为单独的一条记录交给输出端；`AggregateError` 逐个交出内部错误。项目的写法因此是把错误放进字段。
- 没有导出 `Config` 的插件，`apply` 收到的配置就是挂载时传入的那个对象（同一个引用，函数、`AbortSignal`、`Map` 都在）。入口用它把传输、路径和信号直接交给 `platform`、`rpc`、`native`、`connection`。

没有验证的：这些行为在渲染进程里是否相同；卸载进行中再次挂载同一个插件；`ctx.effect()` 的 setup 是异步函数时的行为。

## 曾考虑的替代方案

**自写插件 Host（旧稿）。** 落选原因：它是在重造一个功能更少的 Cordis。服务注册、依赖等待、可撤销的注册、按作用域释放，Cordis 都已经有，还多出依赖消失时自动卸载再恢复、多种事件分发模式、配置 schema 校验、可查询的 fiber 状态。自写就要自己定义并维护生命周期语义，也没有现成的教程和规范可以参照。

**直接依赖上游 `cordis`。** 落选原因：上游的 4.x 还是 rc 版本；DSH 的发行版包含对生命周期问题的修复（上面的 V6），并且在一个规模远大于 Sokami 的同类产品里运行着。

**把 Cordis 源码拷进仓库维护（DSH 自己的做法）。** 落选原因：现在没有修改它的需要。依赖 npm 包并锁定精确版本即可；需要改的时候再拷，MIT 许可允许。

**VS Code 式的扩展宿主。** 独立进程、声明式贡献点、激活事件。落选原因：它适合“核心加第三方扩展”的产品，不适合“第一方功能也是插件”的组合方式；实现成本高得多。

**内置模块与第三方扩展两种机制，第三方强制进程隔离并配权限系统。** 这是重评初期的主张；Codex 是这个结构，PI-Desktop 把它定为目标架构（`pi-desktop/docs/adr/0008-plugin-runtime-isolation-target.md`）。落选原因：项目的插件模型取自 DSH，而 DSH 只有一种插件，树外插件由插件管理器装进来之后在宿主进程内运行，防线在安装环节（每次安装由用户批准，依赖的构建脚本单独批准，版本兼容检查）。两种机制意味着第一方和第三方面对两套接口，“万物皆插件”不再成立；隔离进程加权限系统本身是一项大设计，却只服务 v0.5 才出现的能力。代价写在“风险”里。

**用 Cordis 的 YAML loader 组合插件（DSH 的做法）。** 落选原因：第一方插件随应用一起构建，静态 `import` 能被打包器收进产物、被类型检查覆盖到配置的形状；loader 的价值在运行时增删和改配置，v0.1 没有这个需求。支持外部插件时重新评估。

## 验收标准

- `apps/host` 启动后，[架构地图](../../../../docs/architecture.md)列出的 Host 插件全部进入 `ACTIVE`；调换清单里任意两项的顺序，启动结果不变。
- 桌面渲染入口启动后，桌面 GUI 插件全部进入 `ACTIVE`，`root` 插槽渲染出窗口框架。
- 卸载任意一个插件后，它注册的 RPC 方法、事件监听、插槽内容、命令全部消失，没有残留的定时器、订阅或数据库语句。
- 卸载一个被依赖的服务插件，依赖方随之卸载；重新挂载后依赖方恢复。这一条有针对性测试。
- 给任意插件传入不合法的配置，该插件加载失败，日志指出插件名和字段路径；应用不以默认值静默继续。
- 一个 Host 插件加载失败时，启动流程把失败报告给主进程，窗口显示启动失败视图，不停在空白窗口。
- `package.json` 里 `@deepseek-ai/cordis` 是不带范围符的精确版本。仓库里没有模块顶层的注册调用。

## 风险

- 依赖一个由 DSH 团队维护的发行版。它的发布节奏和兼容承诺不受 Sokami 控制；升级当作一次有评审的变更。发行版停止维护时的退路是拷贝源码自行维护。
- DSH 仓库里的 `vendor/cordis/src` 不等于 npm 上的 4.1.0。4.1.0 发布于 2026-11-04，是 npm 上最新的版本；本地的 DSH 检出是 2026-11-13 的，`package.json` 仍写着 4.1.0，但 `context`、`events`、`fiber`、`reflect`、`registry`、`service`、`utils`、`logger` 八个文件与发布包自带的 `src/` 各有几行到几十行的差别。Cordis 的行为以装进来的包自带的 `src/` 和实测为准；DSH 的文档和 vendor 源码可能描述尚未发布的行为。
- Cordis 4 的接口不多，但语义要读懂才不会写错：清理函数按注册的逆序启动、异步清理并发执行，必须有序的拆除要放进同一个清理函数。写插件之前读 DSH 的 `docs/cordis-primer.zh.md` 和 `docs/cordis-tutorial/`。
- 第三方插件没有运行时沙箱：装了一个恶意插件等于以用户的权限运行它的代码。这是随这个模型而来的性质，有意接受；防线全部在安装环节，安装界面必须直白地说明这一点。
- 放弃 YAML loader 意味着用户不能通过改配置文件增删第一方插件；换一种组合要改 `profiles/` 下的代码并重新构建。
- 渲染端同时带着 Cordis 和 React，首屏脚本体积偏大，分包留到实际测出启动变慢时处理。
