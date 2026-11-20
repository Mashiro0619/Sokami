# Agent Note: 内部包直接使用源码

Status: proposed

## 问题

仓库是一个 pnpm 工作区，`packages/`、`plugins/`、`profiles/` 下的包被 `apps/` 里的应用使用，彼此之间也互相使用类型。旧稿要求每个共享包按依赖顺序生成 ESM 产物和类型声明，`exports` 指向 `dist`，使用者消费产物。

这些包只在这个仓库里被使用，没有一个要发布。先构建再消费意味着：改一个包要等它重新构建，使用者才看得到；要维护构建顺序和 watch 联动；会出现“源码已经改了、产物还是旧的”这类排查起来很费时间的问题。

## 提案

`packages/`、`plugins/`、`profiles/` 下的包，`exports` 直接指向 TypeScript 源码，不为它们单独构建产物。

```json
{ "name": "@sokami/host-projects", "type": "module", "exports": { ".": "./src/index.ts", "./protocol": "./src/protocol.ts" } }
```

- 应用构建：electron-vite 把这些包当作源码编译进最终产物，不作为外部依赖留给运行时解析。electron-vite 只把应用 `package.json` 的 `dependencies` 留在产物之外；`apps/desktop` 把全部依赖声明在 `devDependencies`，所以不需要 `externalizeDeps` 的配置（[构建与打包](../../../../apps/desktop/README.md#构建与打包)）。
- 类型检查：根目录的 `tsc --noEmit`，依次检查四份 tsconfig：Host 与桌面两个程序，加上桌面测试与 preload 两份小配置（[代码规范](../../../../docs/conventions.md#typescript)）。
- 测试：`node --test` 直接运行 `.ts`，依靠 Node 自带的类型擦除。
- 为此接受两条语法约束：只用可擦除的 TypeScript 语法（不用 `enum`、`namespace`、参数属性）；相对导入写 `.ts` 后缀。tsconfig 用 `erasableSyntaxOnly`、`verbatimModuleSyntax`、`allowImportingTsExtensions` 强制。
- 这些包的 `package.json` 只有 `name`、`type`、`exports` 和依赖：没有构建脚本，没有 `main`、`types`。`exports` 的目标多数在 `src` 下；组合包的两份清单在包的根目录（`"./host": "./host.ts"`、`"./desktop": "./desktop.ts"`，[组合](../../../../profiles/README.md#一个组合包里有什么)）。

规则的现行表述在[代码规范](../../../../docs/conventions.md)和 [packages](../../../../packages/README.md)。

## 参考实现

路径相对 `.references/`。DSH 的提交是 `39163dd3`，Pi 的提交是 `7cc21c2`。

- `dsh/AGENTS.md` 的 Conventions：“源码面与产物面不混用”。静态检查和测试经 tsconfig 的 `paths` 把工作区内的导入解析到各包的 `src`，在干净的工作树上就能通过；要用构建产物 `lib/` 的检查必须声明这个依赖。DSH 的包要发布到 npm，所以 `exports` 指向 `lib/`，再用 `paths` 把开发时的解析拉回源码（`dsh/tsconfig.base.json`）。Sokami 的包不发布，直接让 `exports` 指向源码，省掉 `paths` 这一层。
- `pi/AGENTS.md`：根配置检查的代码只用可擦除的 TypeScript 语法（Node 的 strip-only 模式），不用参数属性、`enum`、`namespace`。

## 验证

联合探针（`F:\work\sokami\probe-toolchain-2026-11-16`，结果见 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`）里，`@sokami/contracts` 的 `exports` 指向 `./src/index.ts`：

- 主进程、Host、渲染进程三处都 import 它，electron-vite 的构建通过，开发态与打包态运行正常。
- 根目录的 `tsc --noEmit`（`strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`exactOptionalPropertyTypes`）通过。
- `node --test` 直接运行 `.ts` 测试通过；测试文件 import 另一个工作区包（其 `exports` 指向 `.ts`）也正常。

界面栈探针（`F:\work\sokami\probe-ui-2026-11-16\results.md`）补充了一点：带通配符的 `exports`（`"./lib/*": "./src/lib/*.ts"`）匹配不到 `.tsx` 文件，需要为它另写一条精确的导出。

探针没有覆盖：四份 tsconfig 分开检查同一批包；几十个源码包同时参与时开发服务器的启动与热更新耗时。

## 曾考虑的替代方案

**每个包先构建产物再被消费。** 这是旧稿的方案。落选原因：它解决的是“包要被仓库外的使用者消费”的问题，而这里没有这样的使用者；它带来的构建顺序、watch 联动和过期产物都是纯成本。

**`exports` 指向产物，开发时用 tsconfig 的 `paths` 解析到源码。** 这是 DSH 的做法。落选原因：它为发布而设；Sokami 的包不发布，多一层 `paths` 就多一处要与 `exports` 保持同步的映射。

## 验收标准

- 仓库里 `packages/`、`plugins/`、`profiles/` 下没有任何包带构建脚本或 `dist` 目录，`exports` 的每个目标都是源文件（`.ts`、`.tsx`、`.css`），不是构建产物。
- 在干净的检出上，`pnpm install` 之后不经任何构建，`pnpm typecheck`、`pnpm test`、`pnpm dev` 直接可用。
- 改动一个被多处使用的包里的类型，不重启任何进程，下一次类型检查就报出所有使用处的错误。
- 打包后的应用里，这些包的代码在 electron-vite 的产物中，`node_modules` 里没有对应的 `@sokami/*` 目录。
- 源码里没有 `enum`、`namespace`、参数属性；相对导入都带 `.ts` 或 `.tsx` 后缀。

## 风险

- 约束了可用的语法。需要 `enum` 的地方用字面量联合类型加常量对象。
- 所有包由同一套编译配置检查，某个包想用不同的编译选项时做不到。Host 与桌面的差别由四份 tsconfig 承担，它们共用根 `tsconfig.json` 里的编译选项。
- 源码包越多，开发服务器要转换的文件越多。v0.1 有三十多个包，启动变慢时再看预构建。
- 将来对外发布插件 SDK 时，那个包需要构建产物和类型声明。到时只为它加构建，不改其他包；支持外部插件的方式见[分发与外部插件](../feature/2026-11-16-distribution-and-external-plugins.md)。
