# Agent Note: 插件底座采用 Cordis

Status: implemented

## 问题

Sokami 的产品原则之一是万物皆插件：核心只有契约、装配和生命周期，会话、模型、设置、界面的每一块都是插件。这需要一个底座来回答四件事：服务怎么注册和被找到；一个插件依赖的服务还没就绪或中途消失时怎么办；插件注册的方法、事件监听、界面组件怎么在卸载时全部撤销；清理的顺序和异步清理怎么保证。

旧稿为此设计了一套自有的插件 Host：`sokami.plugin.json` 清单、带版本的契约 ID（`sokami.session@1`）、`services.provide / resolve`、`activate(context)`、手写的依赖排序与释放。生命周期语义是这类设计里最容易出错的部分，而旧稿没有定义依赖消失、重入卸载、异步清理这些情况。

## 决策

Host 进程和桌面渲染进程各起一个 Cordis 上下文，底座用 DSH 发布的发行版 `@deepseek-ai/cordis` 4.1.0（MIT），精确锁定版本。

- Host 插件（`plugins/host/<name>`，包名 `@sokami/host-<name>`）挂在 Host 的上下文里；桌面 GUI 插件（`plugins/desktop/<name>`，包名 `@sokami/desktop-<name>`）挂在渲染进程的上下文里。两边是同一个库、两个互不相通的上下文，只经 RPC 交流，分包的理由见 [Host 插件与 GUI 插件分包](2026-11-16-host-and-gui-plugins.md)。
- 插件是导出 `apply(ctx, config)` 的模块，带 `name`，可带 `inject`、`Config`。`name` 与目录名、与它在组合里的 `id` 相同。`inject` 声明依赖：依赖就绪才启动，依赖消失时随之卸载，恢复后重新加载。
- 提供服务的插件在 `apply` 里直接构造 `Service` 子类，占一个 `ctx.<key>`，类型经声明合并登记。不用 `ctx.plugin()` 挂载服务类：那样失败记不到这个插件上。
- 一切注册都是可撤销的副作用：`ctx.on()`、`ctx.effect(() => disposer)`，或返回清理函数的注册接口。模块顶层不产生副作用。收尾也写在清理函数里，没有另一套“退出时的回调”。
- 插件配置的 schema 用 Zod 写成插件的 `Config`。Cordis 接受任何 Standard Schema：默认值补齐后传给 `apply`；配置不合法时插件加载失败、不进入 `apply`，错误指出字段。
- 组合是 TypeScript 写的静态清单：`@sokami/profile-desktop` 的 `./host` 与 `./desktop` 各导出一份条目的列表，由 `apps/host` 和 `apps/desktop` 的渲染入口装配。两个入口各自先固定挂载两个不在清单里的插件（Host 的 `platform`、`rpc`，桌面的 `native`、`connection`），它们的配置是入口手里的运行时对象。不使用 Cordis 的 YAML loader。
- 启动顺序只由 `inject` 决定，清单的顺序不承载依赖关系。清单的顺序只在一处有影响：Host 退出时入口按挂载的逆序卸载，`logger` 因此排在 Host 清单的第一位。
- 装配成功还是失败由 `@sokami/profile-desktop` 的 `assemble()` 判定，两个入口共用：`await ctx.plugin()` 对停在等待的插件立刻完成，回答不了这个问题。
- 用户可以用数据根目录里的 `profile.patch.json` 停用清单里的条目或覆盖它的配置，不能增加条目。写错了就启动失败并指出位置。
- Android 的 GUI 用 Kotlin 与 Compose 写，不在 Cordis 里。

机制的完整说明在[插件体系](../../../../docs/subsystems/plugins.md)，清单与补丁在[组合](../../../../profiles/README.md)。

第三方插件还没有实现。定下来的只有模型：它与第一方插件是同一种 Cordis 插件，装进来之后在 Host 进程内运行、拥有应用的全部权限，信任在安装时由用户给出（[外部插件与信任](../../../../docs/subsystems/plugins.md#外部插件与信任)）。安装、停用、卸载的设计在[分发与外部插件](../../proposed/feature/2026-11-16-distribution-and-external-plugins.md)。

## 参考实现

路径相对 `.references/`，DSH 的提交是 `39163dd3`。

- `dsh/vendor/README.md`：DSH 把 Cordis 及其配套库的源码放进仓库维护，再以 `@deepseek-ai` 作用域发布。清单里 `cordis/` 对应上游 `cordis` 4.0.0-rc.12；`dsh/vendor/cordis/package.json` 的发布版本是 4.1.0。本地修改日志现存 21 条（编号排到 V28，另有两条 resolver 适配），其中 V6 是对 `fiber.ts` 生命周期的加固：在 effect 的 setup 内部发起卸载时等待 setup 和已收集的清理完成；同步 setup 失败时回滚已收集的清理；异步清理在完成之前对所有者可见。
- `dsh/vendor/cordis/src/fiber.ts`：fiber 的状态是 `PENDING`（等待所需服务）、`LOADING`、`ACTIVE`、`FAILED`、`DISPOSED`、`UNLOADING`。
- `dsh/packages/client/AGENTS.md`：DSH 的浏览器一侧同样是 Cordis。界面插件只导出 `apply`、`inject`（和 `Config`）；界面扩展点是插槽，`ctx.slots.register({ name, children?, store?, inject? }, Component)`，父组件声明并授权自己渲染的子插槽；组件拿不到 `ctx`；功能插件之间不运行时互相 import，行为走注入的服务，界面走插槽。
- `dsh/docs/subsystems/client-modules.zh.md`：DSH 的组合由 loader 读配置条目完成，浏览器一侧的插件由 Host 扫描声明了 `dsh.client` 的包后以脚本形式提供给页面。这套机制服务于运行时增删插件，Sokami 的 v0.1 不需要。
- `codex/codex-rs/ext/`、`codex/codex-rs/plugin-host/`：Codex 分两层。内部扩展是编进二进制的 crate，经 `ext/extension-api` 的类型化贡献点接入；带代码的用户插件跑在独立的插件进程里。这是“两种机制”方案的参照。

## 验证

决定之前的探针。联合探针（`F:\work\sokami\probe-toolchain-2026-11-16`，结果见 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`）在 Electron 45.3.2 上实际运行过：

- Host 进程（`utilityProcess`）里的 Cordis 上下文：三个 `Service` 子类插件加一个声明 `inject` 的消费插件，依赖等待和 `ctx.effect()` 正常。
- 渲染进程（`sandbox: true`、`contextIsolation: true`、带 CSP）里的 Cordis 上下文：同一个库在浏览器沙箱里运行正常，一个最小的插槽服务注册并渲染了组件。
- Zod schema 作为插件的 `Config`：默认值被补齐后传给 `apply`；不合法的配置让插件加载失败、不进入 `apply`。类型上，Cordis 从 `apply` 的第二个参数推断 `ctx.plugin()` 接受的配置类型：参数标成 `z.output<typeof Config>` 时，直接调用 `ctx.plugin(插件, 配置)` 的地方会被要求填写带默认值的字段。Sokami 的 `apply` 仍写 `z.output`（它收到的确实是补齐后的值），清单经 `entry()` 取输入类型，测试里传 `Config.parse()` 的结果（[配置](../../../../docs/subsystems/plugins.md#配置与设置)）。
- 开发态与打包态结果一致。

2026-11-17 到 2026-11-19 用同一个发行版在 Node 26.13.1 上补跑了联合探针没有覆盖的行为（脚本与输出在 `F:\work\sokami\takeover-2026-11-17\probe-cordis`）。它们决定了入口、日志、退出和服务写法的设计，逐条的结论写在[插件体系的“生命周期”](../../../../docs/subsystems/plugins.md#生命周期)，那里是它们的归属。探针覆盖的题目：

- 没有声明 `inject` 时读服务；父插件的 `inject` 对它挂载的服务类是否有效；服务方法里的 `this.ctx` 是谁的上下文。
- 服务类用 `ctx.plugin()` 挂载与在 `apply` 里直接构造的区别；插件能不能读到自己提供的服务；子插件失败时父插件看到什么。
- 卸载提供者时依赖方的去向、提供者与依赖方清理的先后、重新挂载之后的恢复；清理函数的顺序与异步清理。
- `apply` 抛错或配置不合法时别的插件是否受影响；同名服务的第二个提供者。
- 五种事件分发模式：`emit` 在第一个监听者抛错时中断，`parallel` 调用全部监听者并以 `AggregateError` 拒绝，通知类事件因此用 `parallel`（[事件](../../../../docs/subsystems/plugins.md#事件)）。
- 怎样判定“装配有了结果”，怎样得到“哪个插件在等哪个服务”（[装配的结果](../../../../docs/subsystems/plugins.md#装配的结果)）。
- `FiberState` 在发布包里是 `declare const enum`，没有运行时导出，状态用数值比较。DSH 的教程能直接 import 它，是因为 DSH 编译的是 vendor 目录里的源码。
- `ctx.logger` 是自带的，不是被提供的服务；带 `cause` 的 `Error` 作为唯一参数时 `cause` 被拆成单独的一条记录，项目的写法因此是把错误放进字段。
- 没有导出 `Config` 的插件收到的配置就是挂载时传入的那个对象。

v0.1.0 做完之后（2026-11-24）对着仓库和应用查的：

- 仓库里 27 个 `package.json` 写的都是 `"@deepseek-ai/cordis": "4.1.0"`，没有范围符。
- 插件、`packages/`、`profiles/` 的源码里没有模块顶层的调用语句（脚本粗查：行首的裸调用、`new`、`await`）。有顶层语句的只有 Host 入口 `apps/host/src/main.ts`。
- 构建后的应用启动，Host 的日志里 `host started` 列出 10 个插件，工作台渲染出来。把 Host 与桌面两份清单的条目各自倒过来排，重新构建再启动：Host 启动的还是这 10 个，工作台、输入区、设置的三页与页签的顺序都和原来一样，控制台没有警告。查完把清单改了回去。
- 卸载一个提供服务的条目时，依赖它的条目先完成清理并回到等待，服务随后消失；再挂载一次，依赖方自动重新启动。这一条写成了 `@sokami/profile-desktop` 的测试，在开发用的 Node 和 Electron 内嵌的 Node（都是 24.22.2）上通过。
- 测试里建真实 Cordis 上下文的：Host 插件的 10 个测试文件，桌面插件的 3 个，`@sokami/profile-desktop` 的装配测试，以及把整个 Host 入口跑起来的 `apps/host` 的测试。它们用的都是这个发行版。

应用里看过的失败（[v0.1.0](../../../../docs/versions/v0.1.0.md) 的 W01、W03）：补丁写成不合法的 JSON、写了清单里没有的 `id`，启动失败视图指出位置；`storage` 发现数据库比代码新，视图指出失败的插件和错误码；用补丁停用 `storage`，视图列出 `waiting: settings (missing: storage)`。

## 曾考虑的替代方案

**自写插件 Host（旧稿）。** 落选原因：它是在重造一个功能更少的 Cordis。服务注册、依赖等待、可撤销的注册、按作用域释放，Cordis 都已经有，还多出依赖消失时自动卸载再恢复、多种事件分发模式、配置 schema 校验、可查询的 fiber 状态。自写就要自己定义并维护生命周期语义，也没有现成的教程和规范可以参照。

**直接依赖上游 `cordis`。** 落选原因：上游的 4.x 还是 rc 版本；DSH 的发行版包含对生命周期问题的修复（上面的 V6），并且在一个规模远大于 Sokami 的同类产品里运行着。

**把 Cordis 源码拷进仓库维护（DSH 自己的做法）。** 落选原因：现在没有修改它的需要。依赖 npm 包并锁定精确版本即可；需要改的时候再拷，MIT 许可允许。

**VS Code 式的扩展宿主。** 独立进程、声明式贡献点、激活事件。落选原因：它适合“核心加第三方扩展”的产品，不适合“第一方功能也是插件”的组合方式；实现成本高得多。

**内置模块与第三方扩展两种机制，第三方强制进程隔离并配权限系统。** 这是重评初期的主张；Codex 是这个结构，PI-Desktop 把它定为目标架构（`pi-desktop/docs/adr/0008-plugin-runtime-isolation-target.md`）。落选原因：项目的插件模型取自 DSH，而 DSH 只有一种插件，树外插件由插件管理器装进来之后在宿主进程内运行，防线在安装环节（每次安装由用户批准，依赖的构建脚本单独批准，版本兼容检查）。两种机制意味着第一方和第三方面对两套接口，“万物皆插件”不再成立；隔离进程加权限系统本身是一项大设计，却只服务 v0.5 才出现的能力。代价写在“后果”里。

**用 Cordis 的 YAML loader 组合插件（DSH 的做法）。** 落选原因：第一方插件随应用一起构建，静态 `import` 能被打包器收进产物、被类型检查覆盖到配置的形状；loader 的价值在运行时增删和改配置，v0.1 没有这个需求。支持外部插件时重新评估。

## 后果

- v0.1.0 的 10 个 Host 插件和 14 个桌面插件都是这一种插件，核心里没有自己写的服务注册、依赖排序和释放。启动失败时能说出是哪个插件失败、哪个插件在等哪个服务，这直接来自 fiber 的状态。
- 没有任何一条规则是靠“卸载后没有残留”的总检查保证的。每个有登记的插件各自有卸载的测试（Host 的 `rpc`、`settings`、`storage`、`logger`、`model-pi-ai`、`sessions`，桌面的 `native`、`connection`、`sessions`、`models`），没有一条测试对全部插件逐个卸载并检查定时器、订阅和数据库语句。v0.1 里 Host 的插件只在 Host 退出时卸载；运行中卸载单个插件要等外部插件才会发生。
- 依赖一个由 DSH 团队维护的发行版。它的发布节奏和兼容承诺不受 Sokami 控制；升级当作一次有评审的变更。发行版停止维护时的退路是拷贝源码自行维护。
- DSH 仓库里的 `vendor/cordis/src` 不等于 npm 上的 4.1.0。2026-11-17 核对时：4.1.0 发布于 2026-11-04，是 npm 上最新的版本；本地的 DSH 检出是 2026-11-13 的，`package.json` 仍写着 4.1.0，但 `context`、`events`、`fiber`、`reflect`、`registry`、`service`、`utils`、`logger` 八个文件与发布包自带的 `src/` 各有几行到几十行的差别。Cordis 的行为以装进来的包自带的 `src/` 和实测为准；DSH 的文档和 vendor 源码可能描述尚未发布的行为。
- Cordis 4 的接口不多，但语义要读懂才不会写错：清理函数按注册的逆序启动、异步清理并发执行，必须有序的拆除要放进同一个清理函数；清理函数抛错只进日志，卸载的调用方看不到。写插件之前读[插件体系](../../../../docs/subsystems/plugins.md#写插件之前)列的材料。
- 没有验证的：探针里的生命周期行为在渲染进程里是否逐条相同（应用的渲染进程用的是同一个库，装配、`inject` 和插槽都正常，但那些探针没有在页面里跑过）；卸载进行中再次挂载同一个插件；`ctx.effect()` 的 setup 是异步函数时的行为。
- 第三方插件没有运行时沙箱：装了一个恶意插件等于以用户的权限运行它的代码。这是随这个模型而来的性质，有意接受；防线全部在安装环节，安装界面必须直白地说明这一点。
- 没有 YAML loader，用户不能通过改配置文件增加插件或换掉条目的插件；换一种组合要改 `profiles/` 下的代码并重新构建。停用条目和改配置可以用 `profile.patch.json`，没有编辑它的界面。
- 渲染端同时带着 Cordis 和 React，没有为它们分包。v0.1.0 的构建产物里渲染进程的主脚本约 4 MB，另有三百来个按需加载的分块，最大的几个是代码高亮的语法。启动耗时没有专门测过，分包留到实际测出启动变慢时处理。
