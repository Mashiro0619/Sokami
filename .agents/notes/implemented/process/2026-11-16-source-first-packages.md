# Agent Note: 内部包直接使用源码

Status: implemented

## 问题

仓库是一个 pnpm 工作区，`packages/`、`plugins/`、`profiles/` 下的包被 `apps/` 里的应用使用，彼此之间也互相使用类型。旧稿要求每个共享包按依赖顺序生成 ESM 产物和类型声明，`exports` 指向 `dist`，使用者消费产物。

这些包只在这个仓库里被使用，没有一个要发布。先构建再消费意味着：改一个包要等它重新构建，使用者才看得到；要维护构建顺序和 watch 联动；会出现“源码已经改了、产物还是旧的”这类排查起来很费时间的问题。

## 决策

`packages/`、`plugins/`、`profiles/` 下的包，`exports` 直接指向 TypeScript 源码，没有逐包的构建产物。

```json
{ "name": "@sokami/host-projects", "type": "module", "exports": { ".": "./src/index.ts", "./protocol": "./src/protocol.ts" } }
```

- 这些包的 `package.json` 只有 `name`、`version`、`private`、`type`、`exports` 和依赖：没有脚本，没有 `main`、`types`。`exports` 的目标多数在 `src` 下；组合包的两份清单在包的根目录（`"./host": "./host.ts"`、`"./desktop": "./desktop.ts"`，[组合](../../../../profiles/README.md#一个组合包里有什么)）。
- 应用构建：electron-vite 把这些包当作源码编译进最终产物，不留给运行时解析。它只把应用 `package.json` 的 `dependencies` 留在产物之外；`apps/desktop` 的依赖全部声明在 `devDependencies`，所以不需要 `externalizeDeps` 的配置（[构建与打包](../../../../apps/desktop/README.md#构建与打包)）。
- 类型检查：`pnpm typecheck` 对四份 tsconfig 各运行一次 `tsc`，都不产出文件：Host 与桌面两个程序，加上桌面测试与 preload 两份小配置。一份有错时其余的照常检查（[代码规范](../../../../docs/conventions.md#typescript)）。
- 测试：`node --test` 直接运行 `.ts`，依靠 Node 自带的类型擦除。
- 为此接受三条写法上的约束，各有工具检查。只用可擦除的 TypeScript 语法（不用 `enum`、`namespace`、参数属性），由 `erasableSyntaxOnly` 检查。只导入类型时写 `import type`，由 `verbatimModuleSyntax` 检查。相对导入写 `.ts`、`.tsx` 后缀：`allowImportingTsExtensions` 允许这样写，Biome 的 `useImportExtensions` 要求这样写。

规则的现行表述在[代码规范](../../../../docs/conventions.md)和 [packages](../../../../packages/README.md)。

## 参考实现

路径相对 `.references/`。DSH 的提交是 `39163dd3`，Pi 的提交是 `7cc21c2`。

- `dsh/AGENTS.md` 的 Conventions：“源码面与产物面不混用”。静态检查和测试经 tsconfig 的 `paths` 把工作区内的导入解析到各包的 `src`，在干净的工作树上就能通过；要用构建产物 `lib/` 的检查必须声明这个依赖。DSH 的包要发布到 npm，所以 `exports` 指向 `lib/`，再用 `paths` 把开发时的解析拉回源码（`dsh/tsconfig.base.json`）。Sokami 的包不发布，直接让 `exports` 指向源码，省掉 `paths` 这一层。
- `pi/AGENTS.md`：根配置检查的代码只用可擦除的 TypeScript 语法（Node 的 strip-only 模式），不用参数属性、`enum`、`namespace`。

## 验证

决定之前的探针。联合探针（`F:\work\sokami\probe-toolchain-2026-11-16`，结果见 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`）里，`@sokami/contracts` 的 `exports` 指向 `./src/index.ts`：

- 主进程、Host、渲染进程三处都 import 它，electron-vite 的构建通过，开发态与打包态运行正常。
- 根目录的 `tsc --noEmit`（`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`exactOptionalPropertyTypes`）通过。
- `node --test` 直接运行 `.ts` 测试通过；测试文件 import 另一个工作区包（其 `exports` 指向 `.ts`）也正常。

界面栈探针（`F:\work\sokami\probe-ui-2026-11-16\results.md`）补充了一点：带通配符的 `exports`（`"./lib/*": "./src/lib/*.ts"`）匹配不到 `.tsx` 文件，需要为它另写一条精确的导出。

v0.1.0 做完之后（2026-11-24）按原提案的五条验收标准逐条查过。干净的检出是把仓库 `git clone` 到 `F:\work\sokami\w09-wrap\clean` 得到的，只运行过 `pnpm install --frozen-lockfile --offline`（8 秒，包取自本机的 store）；改源码的探针都在这份克隆里做。脚本和日志在 `F:\work\sokami\w09-wrap`，不在仓库里。

- 清单。29 个包（`packages/` 4 个、`plugins/` 24 个、`profiles/` 1 个）的 `package.json` 都没有 `scripts`、`main`、`types`，包里没有 `dist`、`lib`、`out`、`build` 目录。`exports` 共 46 个目标：42 个是存在的源文件（41 个 `.ts`、1 个 `.css`），4 个是 `packages/ui-desktop` 指向源码目录的通配（`*.ts` 与 `*.tsx` 各两条）。
- 不经构建的检查。克隆里没有 `out` 目录时，`pnpm typecheck` 退出码 `0`（2.7 秒），`pnpm test` 751 条通过（3.9 秒），`pnpm lint` 退出码 `0`（0.8 秒）；运行之后仍然没有 `out` 目录。刚装完依赖的第一次慢一些，类型检查 4 秒，测试 10 秒。
- 不经构建的 `pnpm dev`。第一次在克隆上运行时失败：主进程和 preload 构建完、开发服务器起来之后，electron-vite 以 `Error: Electron uninstall` 结束。原因与包的写法无关：Electron 的可执行文件不随 `pnpm install` 取回，而 electron-vite 不会去取（[开发环境](../../../../docs/development.md#pnpm-install-之后没有-electron-的可执行文件)）。包装脚本 `scripts/run-app.ts` 改成启动之前先取回它。改完再跑：可执行文件从本机的缓存取回用了约 5 秒，命令开始后 6.9 秒 Host 的日志里出现 `host started` 和 10 个插件，9.0 秒工作台渲染出来（第一次启动 Vite 要预打包依赖）；关窗口后命令以退出码 `0` 结束，没有残留的进程。
- 改一个两侧都用的类型。把 Host `sessions` 的 `protocol.ts` 里 `SessionSummary` 的一个字段改名，不构建、不重启任何东西，直接运行类型检查：Host 程序报 3 条，桌面程序 6 条，桌面测试程序 13 条（桌面程序的 6 条加测试文件里的 7 条），preload 0 条。`pnpm typecheck` 当时是用 `&&` 串起来的四次 `tsc`，只报出 Host 程序的 3 条就停了。改成 `scripts/typecheck.ts` 之后一次报出 22 条，末尾列出有错的三份配置。
- 打包后的应用。W09 打出的 `app.asar` 有 333 个条目（含目录）：一个 `package.json`，其余都在 `out/` 下。里面没有 `node_modules`，没有路径带 `@sokami` 的条目，没有 `.ts`、`.tsx` 文件。从包里取出脚本来看：`out/main/host.js`（1.4 MB）里有 Host 入口和 Host 插件才有的字符串（日志消息、表名），渲染进程的主脚本里有桌面插件才有的字符串（插槽名、设置页签的 ID）。
- 语法。脚本扫了 `apps/`、`packages/`、`plugins/`、`profiles/`、`scripts/` 下的 358 个源文件（`.ts` 274 个、`.tsx` 84 个）：没有 `enum`、`namespace`，45 个构造函数都没有参数属性；684 处相对导入全部带后缀（`.ts` 612、`.tsx` 71、`.css` 1）。
- 约束由谁拦住。在一个 Host 插件里放一个带 `enum`、`namespace`、参数属性和不带 `type` 的类型导入的文件：`tsc` 报三条 `TS1294` 和一条 `TS1484`。把一处 `.ts` 和一处 `.tsx` 的相对导入去掉后缀：类型检查、lint、构建都通过；`pnpm test` 里只有一个文件失败（`profiles/desktop/host.test.ts` 加载每个 Host 插件，Node 报 `ERR_MODULE_NOT_FOUND`），`.tsx` 的那处没有任何检查发现。打开 Biome 的 `useImportExtensions` 之后 lint 对这两处各报一条。
- 开发时的耗时，29 个源码包都参与：主进程一侧的构建转换 927 个模块，渲染一侧的生产构建 3992 个，都含第三方依赖。第二次启动，`pnpm dev` 开始后 1.4 秒 Host 启动，2.7 秒工作台渲染出来。改一个桌面插件的组件：从写文件到页面上出现改动约 0.2 秒（三次是 215、214、216 毫秒），终端和页面控制台里报的都是模块热更新，不是整页重载。改 Host 入口的一行：主进程一侧重新构建 0.3 秒，应用重启，从写文件到新的 Host 启动 0.7 秒，到工作台重新出现 1.2 秒。

## 曾考虑的替代方案

**每个包先构建产物再被消费。** 这是旧稿的方案。落选原因：它解决的是“包要被仓库外的使用者消费”的问题，而这里没有这样的使用者；它带来的构建顺序、watch 联动和过期产物都是纯成本。

**`exports` 指向产物，开发时用 tsconfig 的 `paths` 解析到源码。** 这是 DSH 的做法。落选原因：它为发布而设；Sokami 的包不发布，多一层 `paths` 就多一处要与 `exports` 保持同步的映射。

**类型检查用 `tsc -b` 一次检查四份配置。** 在克隆上试过：1.4 秒报出四个程序的全部 22 条错误，比依次运行四次快一半，改一个不在任何 `include` 里的文件它也能发现。落选原因：省下的只有一秒多，换来的是每次检查都在仓库根改写的四个 `tsconfig.*.tsbuildinfo`（7 到 54 KB，已在 `.gitignore` 里）。检查不留状态，查的是什么就容易说清楚；检查时间成为问题时再换。

## 后果

- 原提案的五条验收标准现在都成立。其中两条是这次核对时才成立的：干净的检出上 `pnpm dev` 原来启动不了；类型检查原来只报第一个出错的程序。后缀那一条原来没有工具检查，靠的是全部 684 处都写对了。
- 仓库里没有逐包的构建状态，“源码改了、产物还是旧的”只可能出在一处：`pnpm start` 运行的是上一次 `pnpm build` 的 `apps/desktop/out`。类型检查、测试、`pnpm dev` 都直接读源码。
- 约束了可用的语法。需要 `enum` 的地方用字面量联合类型加常量对象。
- 所有包由同一套编译选项检查，某个包想用不同的选项时做不到。Host 与桌面的差别由四份 tsconfig 承担，它们共用根 `tsconfig.json` 里的编译选项。同一个文件属于两个程序时检查两遍，它的错误也报两遍：桌面插件的源码既在桌面程序里，也在桌面测试程序里。
- Node 不能运行 `.tsx`，所以组件没有自动化测试，要测的逻辑写在 `.ts` 文件里（[测试](../../../../docs/testing.md#不写自动化测试的)）。
- 包之间可以互相引用类型而不必排出先后：桌面 `composer` 与 `models` 互相 `import type`，`pnpm install` 为此给一条循环依赖的警告，类型检查和构建不受影响。逐包构建要按依赖排序，这样的一对包排不出先后。
- “装完依赖就能用”对 `pnpm package:win` 不成立：Electron 的可执行文件还没有取回时它在打包一步失败，报错说明了缺的是哪个目录。先运行过一次 `pnpm dev`、`pnpm start` 或 `pnpm test:electron` 就有了。
- 源码包越多，开发服务器要转换的文件越多。现在的耗时见“验证”；启动明显变慢时再看预构建。
- 将来对外发布插件 SDK 时，那个包需要构建产物和类型声明。到时只为它加构建，不改其他包；支持外部插件的方式见[分发与外部插件](../../proposed/feature/2026-11-16-distribution-and-external-plugins.md)。
- 没有验证的：Windows 之外的系统；一台没有下载过这些依赖的机器（克隆是从本机的 store 离线安装的，Electron 的压缩包也取自本机的缓存）；热更新之后组件的状态是否保住（探针里被改的那个组件的 DOM 节点是重新创建的，原因没有查）。
