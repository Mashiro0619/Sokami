# 代码规范

写代码时遵守的规则。Biome 和 TypeScript 能检查的由它们检查，这里不重复列格式细节；流程（检查、提交）在[开发](development.md)，测试在[测试](testing.md)，插件的结构规则在 [plugins/AGENTS.md](../plugins/AGENTS.md)。

## TypeScript

Host 与桌面是两个 TypeScript 程序，各有一份配置。Host 程序里没有 DOM 的类型，桌面程序里没有 Node 的类型，所以 Host 插件里用 `document`、桌面插件里导入 `node:fs` 都在类型检查时报错；桌面程序也看不到 Host 插件对 Cordis `Context` 的声明合并，两边可以各有一个同名的服务键。另有四份配置，分别检查捆绑外部扩展、桌面测试、Web 远程端与 preload。

| 配置 | 检查的文件 | `lib` | `types` |
|---|---|---|---|
| `tsconfig.host.json` | `apps/host`、`apps/desktop` 的主进程与打包钩子、`plugins/host/*`、`profiles/desktop/host.ts`、`scripts`，连同它们的测试文件；两边共用的库里不依赖 DOM 的测试文件 | `ES2024` | `node` |
| `tsconfig.extensions.json` | `extensions/*/src` 下的全部 `.ts` 与 `.tsx`（三款捆绑扩展的 Host 入口、桌面设置页与单元测试） | `ES2024`、`DOM`、`DOM.Iterable` | `node` |
| `tsconfig.desktop.json` | `apps/desktop` 的渲染入口、`plugins/desktop/*`、`profiles/desktop/desktop.ts`、`packages/ui-desktop`、`packages/store`；不含 `*.test.ts` | `ES2024`、`DOM`、`DOM.Iterable` | `vite/client` |
| `tsconfig.desktop-test.json` | 桌面一侧的 `*.test.ts`、共用库里测浏览器一侧代码的测试文件，以及 `plugins/desktop/*` 的全部源码 | 同桌面程序 | `node`、`vite/client` |
| `tsconfig.web.json` | `apps/web/src` 与 `apps/web/vite.config.ts`；不含 `*.test.ts` | `ES2024`、`DOM`、`DOM.Iterable` | `vite/client` |
| `tsconfig.preload.json` | `apps/desktop` 的 preload | `ES2024`、`DOM` | `node` |

`apps/desktop/src/shared/` 下的两个文件各属两个程序：`ipc.ts`（IPC 通道表）由主进程与 preload 共用，进 `tsconfig.host.json` 与 `tsconfig.preload.json`；`bridge.ts`（`SokamiBridge` 的类型）由 preload 与渲染入口共用，进 `tsconfig.preload.json` 与 `tsconfig.desktop.json`。两个文件都只有类型和常量，不依赖 Node 或 DOM 的类型。

`pnpm typecheck` 依次检查这六份配置；其中一份有错时其余的照常检查，一次运行报出六份的全部错误。桌面两份、Web 端与捆绑扩展另设 `"jsx": "react-jsx"`。六份配置共用根 `tsconfig.json` 里的编译选项：

```jsonc
{
  "compilerOptions": {
    "target": "ES2024",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "strict": true,
    "noUncheckedIndexedAccess": true,
    "exactOptionalPropertyTypes": true,
    "verbatimModuleSyntax": true,
    "erasableSyntaxOnly": true,
    "allowImportingTsExtensions": true,
    "skipLibCheck": true,
    "noEmit": true
  }
}
```

两个程序的边界靠下面几条维持。每条里的现象都在工具链探针的源码和依赖上用 TypeScript 7.0.2 复现过；最初四份配置由 [v0.1.0](versions/v0.1.0.md) 的 W01 建立并确认，后续新增的 `tsconfig.web.json` 与 `tsconfig.extensions.json` 沿用同一套严格编译选项。

- 进入桌面程序的文件不导入 `electron`，`import type` 也不行。`electron` 的类型声明引用了 Node 的类型，只要有一个文件导入它，整个桌面程序里的 `node:fs`、`process` 就不再报错。preload 暴露给页面的接口，类型写在不导入 `electron` 的文件里。
- 测试文件导入 `node:test`，需要 Node 的类型，所以不进桌面程序（放进去报 `TS2591`）。桌面一侧的测试由 `tsconfig.desktop-test.json` 检查，它在桌面程序的基础上加上 Node 的类型。桌面插件的全部源码也在这个程序里，不只是测试导入到的那些：桌面插件靠声明合并登记插槽、命令、设置键和 `ctx` 上的服务，只带进一部分文件时，别的插件登记的条目不存在，被测文件对它们的引用报错（一个测试经 `import type` 带进了 `shell` 的入口，`shell` 往 `settings.page` 的注册就因此报过 `TS2322`）。测试文件跟着它测的文件走：测的是只进 Host 程序的文件，就在 Host 程序里检查。
- preload 既用 `window`，又导入 `electron`，两个程序都放不进去：放进桌面程序会把 Node 的类型带进来，放进 Host 程序则因为没有 DOM 的类型而报错。所以单独一份配置。
- 主进程可以导入 `electron`。Host 入口只有 `main.ts` 接触它，并且只 `import type`（`MessagePortMain`；`process.parentPort` 的类型来自 `electron` 对 `NodeJS.Process` 的声明）。`host.ts` 与 Host 插件两种导入都不要。`electron` 的类型声明里用到了 DOM 的类型，而 Host 程序没有 DOM 的类型，所以共用选项里的 `skipLibCheck` 不能去掉。Host 插件不导入 `electron`：类型检查拦不住这一条，由 Biome 的 `noUndeclaredDependencies` 拦住（Host 插件的 `package.json` 里没有 `electron`，配置见[开发](development.md#biome-的其他配置要点)）。
- 两边都用的库（`@sokami/contracts`、`@sokami/rpc`、`@sokami/profile-desktop` 的 `"."`）不整目录列入哪个程序的 `include`，只经导入进入用到它的程序。库里只给一边用的代码按运行位置分文件：`@sokami/rpc` 给 Electron 端口用的读写器导入 `electron`，不能被桌面程序导入；给浏览器端口用的读写器用到 `MessagePort` 类型，放进 Host 程序报 `TS2749`。

规则：

- ESM。所有包 `"type": "module"`。
- 只用可擦除的语法：不用 `enum`、`namespace`、构造函数的参数属性、`import x = require()`。需要枚举时用字符串字面量的联合类型。内部包的 `exports` 直接指向 `.ts` 源码，由 Node 和打包器原样消费（[理由](../.agents/notes/implemented/process/2026-11-16-source-first-packages.md)）。
- 包内的相对导入写 `.ts`、`.tsx` 后缀，由 Biome 的 `useImportExtensions` 检查：`allowImportingTsExtensions` 只是允许这样写，不写后缀时类型检查和构建都照样通过，只有被测试加载到的 `.ts` 文件会在 Node 里报找不到模块。跨包用包名（`@sokami/contracts`），不写穿出包目录的相对路径。
- 只导入类型时用 `import type`。桌面插件对 Host 插件的 `./protocol` 只能 `import type`。
- Host 运行在 Electron 内嵌的 Node 24 上，开发用的 Node 是同一个版本，`@types/node` 锁在 24。
- 不用 `any`。确实无法收窄时在该行写注释说明原因。
- 不用 `as unknown as T` 这类双重断言绕过类型；需要转换就校验后得到类型，或改掉上游的类型。
- 不用非空断言 `!`。用显式判断或提前返回。
- 不用布尔参数切换行为。写成两个函数，或传一个带标签的值。

### 联合类型与 assertNever

状态和结果用带判别标签的联合类型，`switch` 按标签分支。封闭的联合在 `default` 里调用 `assertNever`（参数类型是 `never`、运行到就抛错的函数，在 `@sokami/contracts`），这样新增一个成员时所有没处理它的 `switch` 都编译失败：

```ts
// 示意
type TurnOutcome =
  | { kind: "completed" }
  | { kind: "interrupted" }
  | { kind: "failed"; error: ErrorInfo };

function describe(outcome: TurnOutcome): string {
  switch (outcome.kind) {
    case "completed":
      return "done";
    case "interrupted":
      return "stopped by user";
    case "failed":
      return outcome.error.code;
    default:
      return assertNever(outcome);
  }
}
```

允许别的插件扩展的联合（会话事件类型、条目类型）不是封闭的：`default` 分支写明遇到未知成员时做什么（例如按通用形式渲染），不调用 `assertNever`。

### 信任类型，在边界校验

同一个进程里、有类型的调用之间相信 TypeScript，不做运行时检查，不为静态接口已经保证的值写防御代码和测试。数据从外面进来的地方由所属层校验一次（用 Zod）：

| 边界 | 谁校验 |
|---|---|
| RPC 请求的参数 | Host 插件的 `src/rpc.ts`，注册方法时连同 schema 交给 `ctx.rpc` |
| 插件配置、`profile.patch.json` | 插件的 `Config` schema，加载时 |
| 设置的值 | Host 插件拥有的键：Host 的 `settings` 在写入时按所有者声明的 schema 校验。`view.` 开头的键：拥有它的桌面插件在读出时校验并补默认值，Host 不解读 |
| 数据库里的 JSON 列 | 拥有这张表的插件，读出时 |
| 模型服务的响应、模型给出的工具参数 | 适配器，以及拥有该工具的插件 |
| 文件内容、环境变量、命令行参数 | 读取它的模块 |
| 渲染进程发给主进程的消息 | 主进程的处理函数 |
| Host 发给 GUI 的响应与通知 | 不校验：Host 是受信任的一方，类型由 `protocol.ts` 保证 |

校验通过后得到确定的类型，之后的代码不再检查同一份数据。校验失败是错误，不是“用默认值继续”：RPC 参数不合法返回 `-32602`，配置不合法让插件加载失败并指出字段。

### 默认值

默认值只在一个地方定义：拥有这项配置的模块的 schema 或一个显式的解析函数。下游拿到的是补齐后的完整值，不再写 `?? 默认值`。

```ts
// 示意：请求里可选，解析后必填
interface CheckRequest { timeoutMs?: number }
interface CheckSpec { timeoutMs: number }

function resolveCheck(request: CheckRequest): CheckSpec {
  return { timeoutMs: request.timeoutMs ?? 10_000 };
}

async function runCheck(spec: CheckSpec): Promise<CheckResult> { /* 只读 spec，不再补默认值 */ }
```

- 插件的配置用 Zod 的 `.default()` 写在 `Config` 里，`apply` 收到的就是补齐后的值（类型上的注意点见[插件体系](subsystems/plugins.md)）。
- 设置键的默认值只在所有者那里：Host 插件的键在声明 schema 时给出，`view.` 开头的键由拥有它的桌面插件在读出时补上。别处不写第二份默认值。
- 会变的取值（超时、保留天数、条数上限）不散落在代码里：要么是所属插件 `Config` 的字段，要么是文件顶部带单位后缀的具名常量（`CHECK_TIMEOUT_MS`）。协议常量和安全上的不变量是常量，不做成配置。

## 命名

| 对象 | 规则 | 例 |
|---|---|---|
| 文件、目录 | 小写短横线 | `fold-events.ts`、`model-pi-ai/` |
| React 组件文件 | 小写短横线，不用大驼峰 | `session-list.tsx` |
| 测试文件 | 被测文件名加 `.test` | `fold-events.test.ts` |
| 变量、函数 | 小驼峰 | `appendEvent` |
| 类型、类、组件 | 大驼峰 | `SessionSummary` |
| 常量 | 大写下划线，只用于真正的常量 | `PROTOCOL_VERSION` |
| Host 插件的包 | `@sokami/host-<目录名>` | `@sokami/host-sessions` |
| 桌面插件的包 | `@sokami/desktop-<目录名>` | `@sokami/desktop-composer` |
| 库、应用、组合的包 | `@sokami/<名>`、`@sokami/app-<名>`、`@sokami/profile-<名>` | `@sokami/contracts`、`@sokami/store`、`@sokami/app-host`、`@sokami/profile-desktop` |
| 服务键（`ctx.<键>`） | 小驼峰名词；Host 与桌面各是一个命名空间，可以同名 | `ctx.sessions` |
| 进程内事件 | `<插件名>/<动作>`，小写短横线；域是发出它的插件的名字。分发方式是事件契约的一部分，通知类事件用 `ctx.parallel`（[事件](subsystems/plugins.md#事件)） | `sessions/turn-started`、`projects/removed` |
| RPC 方法与通知 | `域/动作`，每一级小驼峰；域是对象名的单数，与进程内事件的域不同 | `modelProvider/update`、`project/removed` |
| 会话事件类型 | `域.动作`，小写下划线 | `assistant.message`、`turn.completed` |
| 错误码（`data.code`） | `域.原因`，小写下划线；域与方法的域一致 | `session.not_found`、`model_provider.not_found` |
| 数据库的表 | `<插件>_<单数名词>`，小写下划线；插件名里的短横线换成下划线 | `sessions_event`、`models_provider` |
| 数据库的列 | 小写下划线 | `created_at` |
| 设置的键：Host 插件拥有的 | `<Host 插件名>.<名字>`，名字小驼峰 | `models.defaultModel` |
| 设置的键：桌面插件拥有的 | `view.<桌面插件名>.<名字>`，名字小驼峰 | `view.theme.mode`、`view.shell.sidebarWidth` |
| 插槽 | `<拥有区域的域>.<位置>[.<子位置>]`，小驼峰 | `workbench.sidebar.section`、`composer.controls` |
| 命令 | `<桌面插件名>.<动作>`，小驼峰 | `sessions.new`、`models.openSettings` |
| 词典的键 | `<插件>.<区域>.<含义>`，小驼峰 | `sessions.sidebar.newSession` |
| CSS 变量 | shadcn 的语义变量名，小写短横线 | `--muted-foreground`、`--sidebar-border` |

- 一个概念只用一个词，用词以[术语表](glossary.md)为准。
- 缩写只用通用的：`id`、`url`、`rpc`、`ui`。
- 表达单位的后缀：毫秒时间戳 `At`（列名 `_at`），毫秒时长 `Ms`，字节数 `Bytes`，条数 `Count`。
- 名字的归属：方法、通知、错误码的清单在各 Host 插件的 README；插槽的清单在[桌面 GUI](subsystems/desktop-gui.md)；命令与快捷键的总表在[桌面的 commands 插件](../plugins/desktop/commands/README.md)；设置键的归属规则在[存储](subsystems/storage.md#设置)；ID 前缀在 [@sokami/contracts](../packages/contracts/README.md)。

## 文件组织

Host 插件（`plugins/host/<name>/`）：

```text
package.json        name: @sokami/host-<name>；exports: "." 与 "./protocol"
README.md
src/
  index.ts          Cordis 插件：name、inject、Config、apply；对 Context 的声明合并
  protocol.ts       RPC 方法、通知、数据类型、错误码常量；只有类型和常量
  rpc.ts            参数的 Zod schema 与方法的处理函数
  service.ts        服务类
  migrations/       0001-initial.ts 起的迁移模块，一个版本一个文件
  <概念>.ts          其余按概念命名的文件，测试文件紧邻
```

桌面插件（`plugins/desktop/<name>/`）：

```text
package.json        name: @sokami/desktop-<name>；exports: "."
README.md
src/
  index.ts          Cordis 插件：只做 apply 与注册
  model.ts          客户端模型，不导入 React，只依赖 @sokami/store 与类型
  <名字>-store.ts    视图 store：导出工厂函数 createXxxStore()，不导入 React
  components/       纯 props 的组件，一个组件一个 .tsx
  locales/          词典，zh-CN.ts
```

只保留用得上的文件：没有 RPC 的 Host 插件没有 `protocol.ts` 和 `rpc.ts`，没有界面的桌面插件没有 `components/`。各组的完整规则在 [Host 插件](../plugins/host/README.md)与[桌面插件](../plugins/desktop/README.md)的说明里。

通用规则：

- 一个文件一个概念，用它命名。不建 `utils.ts`、`helpers.ts`、`types.ts`、`constants.ts` 这种杂物文件；辅助函数放在使用它的文件里，被多处使用时提到以用途命名的文件（`truncate-text.ts`）。
- 文件内的顺序：导入 → 导出的类型 → 主要的导出 → 它用到的辅助函数（按使用顺序）。
- 按概念拆文件，不按行数拆。一个概念需要很长的文件是可以的。
- 只有一个调用点的单行辅助函数直接内联。
- 不建只做转发的 `index.ts`（桶文件）。包的入口只有 `exports` 里列出的那几个。
- 同一个功能的 Host 插件和桌面插件之间没有共享的运行时代码。两边都要用的纯函数放进 `packages/` 下的库。

### 导出

- 只导出别的模块确实要用的东西。
- Host 插件的 `"."` 只导出 Cordis 装配需要的（`name`、`inject`、`Config`、`apply` 或默认导出的插件）和服务的类型；`"./protocol"` 只导出类型和常量。
- 桌面插件的 `"."` 只导出 Cordis 装配需要的和供别的插件 `import type` 的类型。组件、辅助函数、store 不导出。
- 测试直接导入包内文件的相对路径。不为了让测试能导入而扩大包的导出。

## 注释

- 代码注释用英文。标识符、注释、日志消息、给开发者看的错误消息用英文；文档、界面文案、提交描述用中文。
- 每个文件第一行是一句注释，说明这个文件是做什么的。
- 每个导出有一行文档注释，说明它做什么或保证什么。服务的公开方法写清类型表达不了的东西：什么时候可以调用、副作用、失败的情况、取消时发生什么、资源由谁释放。
- 行内注释只解释“为什么”：代价、竞态、不显然的约束、对外部行为的依赖。不复述下一行代码在做什么。
- 注释只说它旁边的代码，不解释远处的行为。
- 不在注释里记录修改历史、推理过程、被否决的方案。历史在 Git 里，理由在 [Agent Notes](../.agents/notes/README.md) 里。
- `TODO`：确实要回来做的事，写明条件或关联的版本（`// TODO(v0.2): stream tool output`）。`FIXME`：已知是错的，写明错在哪。不留没有说明的标记。

```ts
// 示意
// Folds session events into the summary row shown in the sidebar.

/** Returns the summary after applying `event`; never mutates `summary`. */
export function foldSummary(summary: SessionSummary, event: SessionEvent): SessionSummary {
  // A retried turn reuses the user message, so only count it once.
  ...
}
```

## 错误处理

设计和评审错误处理的完整判断标准在 [sokami-error-handling](../.agents/skills/sokami-error-handling/SKILL.md)。写代码时的规则：

- 业务失败抛 `SokamiError`（在 `@sokami/contracts`）：稳定的 `code`、给开发者看的英文 `message`、可选的结构化 `details`。分支判断用 `code`，不解析消息文本。
- 错误码是所属 Host 插件 `protocol.ts` 里的常量。新增错误码的同一次改动里加上界面文案和 README 的说明。
- 在能处理的地方处理，否则让它传上去。不为了“保险”到处 `try/catch`。
- 不吞错。不捕获异常后返回成功、空数据或旧数据。
- 空的 `catch` 块必须写明捕获的是什么、为什么可以忽略，并且 `try` 里只包一条语句：

  ```ts
  // 示意
  try {
    await unlink(tempPath);
  } catch {
    // ENOENT: the temp file is already gone, which is the state we want.
  }
  ```

- 预期内的“否”不是错误。连接检查没通过、搜索无结果、用户取消，是正常的返回值，用带标签的结果表示。
- 失败要保留现场。已经发生的副作用如实反映在状态里：流到一半失败的回复保留已收到的部分并标为失败，不假装没发生。
- 配置错误在加载时失败，并指出是哪个字段、期望什么。不静默跳过缺失的引用（组合里写了不存在的插件、设置里引用了已删除的模型）。
- 第三方库的错误在适配它的那一层转成 `SokamiError`，库的错误类型不漏到别处。
- 不写猜测性的重试和回退。重试只出现在明确设计过的地方，并且用户看得到。

## 异步与资源

- 每个启动的东西（进程、请求、流、定时器、订阅、监听器）都有明确的所有者：谁负责停止它、什么算结束。
- 插件里的注册和获取的资源都经 `ctx.effect()`、`ctx.on()` 或返回清理函数的注册接口，插件卸载时自动撤销。
- 模块顶层不做有副作用的事：不启动连接、不读文件、不注册。初始化放在 `apply` 里。
- 不用定时器等待“差不多好了”。先后顺序靠 `inject` 的依赖、`await` 和事件表达。
- 取消用 `AbortSignal`，一路传到实际做 I/O 的地方。接受 `signal` 的函数在它中止后尽快结束并释放资源。
- 停止是请求，完成是事实。发出停止后等实际结束再更新状态、发通知；`turn/interrupt` 返回不代表轮次已经结束，`turn/completed` 才是。
- 不留悬空的 Promise。不需要等待的调用显式写 `void`，并且它内部处理了自己的错误：

  ```ts
  // 示意
  void flushDraft().catch((error) => logger.warn("draft flush failed", { error }));
  ```

- 数据库的事务保持小：一个事务只做一件业务上不可分的事，不跨越 `await`。成批的写入分批，每个事务不超过 50 行，批与批之间让出事件循环。模型的流式增量不写库。完整的规则在[存储](subsystems/storage.md#ctxstorage)，数据与理由在 [SQLite 在 Host 进程内](../.agents/notes/implemented/architecture/2026-11-16-sqlite-in-host-process.md)。

## ID 与时间

- ID 的格式是 `<前缀>_<26 位小写 ULID>`，例如 `ses_01jd3k8z5vq4w7r9t2y6n8b0ca`。前缀表明对象类型（`ses` 是会话）。ULID 用 Crockford Base32 的小写形式，一律小写，不是 UUID。
- ULID 的前 10 位是生成时刻的毫秒时间戳，所以同一类 ID 按字典序排序就是按生成时间排序；同一毫秒内生成的 ID 单调递增。Host 需要创建顺序时可以直接按 ID 排序。
- 前缀表、品牌类型、生成函数和校验函数在 [@sokami/contracts](../packages/contracts/README.md)，各处调用它们，不自己拼 ID、不自己写正则。
- ID 是带品牌的类型，不是裸的 `string`，一种 ID 不能当另一种传：

  ```ts
  // 示意
  type SessionId = string & { readonly __id: "ses" };   // 即 @sokami/contracts 的 Id<"ses">
  declare function renameSession(id: SessionId, title: string): void;
  renameSession(turn.id, "x"); // 编译错误：TurnId 不是 SessionId
  ```

- ID 由 Host 生成。GUI 不生成业务对象的 ID，也不解析 ID 的内容（不从 ULID 里取时间）。
- 从外部进来的字符串在边界用 `@sokami/contracts` 的校验函数校验后得到品牌类型；大写、长度不对、前缀不对的字符串都不是合法的 ID。内部不用 `as SessionId` 凭空造 ID，测试除外。
- 时间在存储和传输中都是毫秒时间戳（整数），字段名以 `At` 结尾，数据库的列以 `_at` 结尾。显示时用 `Intl` 按本地时区格式化。
- 时长用毫秒，字段名以 `Ms` 结尾。
- 需要“现在”的纯逻辑把时间作为参数传入，不在函数里调用 `Date.now()`，这样测试不依赖时钟。

## 路径

Sokami 首先是 Windows 应用，路径是一等问题。

- 内部一律用绝对路径，用 `node:path` 处理，不手拼分隔符。
- 比较、去重、用作键之前先规范化：`path.resolve` 后去掉末尾的分隔符；Windows 上盘符和路径不区分大小写，按不区分大小写比较。规范化只有一个实现，各处调用它，不各写一遍。
- 路径可能含空格、中文，可能超过 260 个字符。不假设长度上限，不截断。
- 传给子进程时用参数数组，不拼成一条命令字符串。
- GUI 不拼路径：渲染进程没有 `node:path`，路径由 Host 或主进程给出，GUI 原样显示和回传。
- 不把用户的路径写进会被分享出去的东西（导出、错误报告）里而不加说明。

## 日志

日志的字段、文件位置、轮转与脱敏规则在 [Host 的 logger 插件](../plugins/host/logger/README.md)。调用方的规则：

- 用 `ctx.logger`，不用 `console`。每个插件拿到的是带自己名字的记录器。
- 级别：`error`（出了需要处理的错）、`warn`（异常但已经应对）、`info`（生命周期节点：启动、插件就绪、轮次开始与结束）、`debug`（排查问题时才需要的细节）。
- 消息文本用英文、是固定的字符串；变化的部分放进结构化字段，不拼进文本：

  ```ts
  // 示意
  logger.info("turn completed", { sessionId, turnId, outcome: "completed", durationMs });
  logger.error("request failed", { method, error });
  ```

- 错误放进字段（`{ error }`），不把 `Error` 当作唯一的参数：那样写时 Cordis 会把它的 `cause` 链拆成几条记录。字段里的 `Error` 由输出端转成 `{ name, message, stack }` 并脱敏。
- 不记录：凭据、请求头里的认证信息、用户消息和模型回复的正文、文件内容。记录它们的 ID 和长度。
- 同一个错误只在处理它的那一层记一次，不在每一层都记。
- 桌面插件用桌面的 `ctx.logger`，它把警告和错误转给 Host 落盘。

## 界面文案

- 所有用户可见的文字都从词典取，不写在组件里：按钮、提示、占位文字、错误、可访问名称（`aria-label`）、标题栏文字。
- 词典文件是桌面插件的 `src/locales/zh-CN.ts`，在 `apply` 里注册到 `ctx.i18n`。一个插件只注册以自己名字开头的键。
- 键按位置组织：`<插件>.<区域>.<含义>`，例如 `sessions.sidebar.newSession`、`models.settings.addProvider`。
- 插值用命名参数（`{count} 个模型`），不拼接字符串。
- 组件不直接调用 `ctx.i18n`：组件用的 `t` 是插槽渲染器给的 prop；`apply` 里的代码（命令的处理函数、toast 的文字）用 `ctx.i18n.t`（[词典](subsystems/desktop-gui.md#词典)）。
- 词典由桌面插件 `i18n` 自己实现，不引入 i18next：按完整的键取词，`{name}` 形式的插值，数量有关的词条按 `Intl.PluralRules` 的类别选形式，缺词时显示键本身并记一条警告。
- 不翻译的内容：用户输入、模型输出、文件路径、代码、模型和服务返回的原始错误文本。
- 怎么措辞、状态用什么词，见[文案](design/copy.md)与[术语表](glossary.md)。

## 样式

- 取值只用 [@sokami/ui-desktop](../packages/ui-desktop/README.md) 的语义令牌。令牌沿用 shadcn 的变量名（`--background`、`--muted-foreground`、`--border`……），加上 Sokami 补充的 `--success`、`--warning`、`--link`。
- 用 Tailwind 的工具类，颜色类经主题映射到令牌：写 `bg-background`、`text-muted-foreground`、`border-border`，不写 `bg-[#181818]`、`text-gray-400`、`style={{ color: … }}`。
- 插件的组件里不出现颜色值和 `z-index` 数字；叠放只用 `z-10`（吸顶）与 `z-40`（停靠的浮层）两个工具类，`z-50` 留给基础组件（[层次](../packages/ui-desktop/README.md#层次)）。尺寸用 Tailwind 的间距阶梯，不写任意值（`w-[317px]`）；确实需要一个固定尺寸时把它定义成所属插件 README 里写明的具名值。
- 基础组件只从 `@sokami/ui-desktop` 取。插件不直接导入 `@base-ui/react`，不自己再实现按钮、输入框、菜单、对话框。新增组件前先查 ui-desktop 的组件目录。
- 条件类名用 `cn()`，与 ui-desktop 的组件用的是同一个；不手拼字符串。
- 明暗差异在令牌层解决：根元素上的 `.dark` 类切换令牌的取值。插件的组件里不写 `dark:` 变体，不写 `.dark` 选择器。
- 悬停样式用 Tailwind 的 `hover:` 变体（它只在设备支持悬停时生效）；手写 CSS 时包在 `@media (hover: hover)` 里。
- 中文的层次靠字号和颜色表达，不靠 `font-medium`（500）与 `font-semibold`（600）的差别：微软雅黑只有 Light、Regular、Bold 三个字重，500 显示成 Regular，600 显示成 Bold。需要强调时用颜色、底色或 `font-bold`（[字体](../packages/ui-desktop/README.md)）。
- 插件不带全局 CSS。全局样式只有 ui-desktop 的主题文件。

## React

- 函数组件加 Hooks。一个组件文件只导出组件和它的 props 类型。
- 组件是纯 props 的，不接触 `ctx`：不导入服务、不调用能到达 `ctx` 的钩子、不读插件自建的 React context。`ctx` 只在 `index.ts` 的 `apply` 里用，数据和回调在注册时交给插槽，再以 props 进入组件（[三条通道](subsystems/desktop-gui.md)）。

  ```tsx
  // 示意：components/session-row.tsx
  export interface SessionRowProps {
    title: string;
    active: boolean;
    onSelect: () => void;
  }

  export function SessionRow({ title, active, onSelect }: SessionRowProps) {
    return (
      <button type="button" data-active={active} onClick={onSelect}>
        {title}
      </button>
    );
  }
  ```

- 业务数据以 Host 为准。会话、项目、模型配置由客户端模型（`model.ts`）持有并随通知更新；组件和 store 不另存一份可变副本。
- 视图状态（选中项、展开折叠、正在重命名的对象）放视图 store 或组件本地的 state。视图 store 用 [`@sokami/store`](../packages/store/README.md) 的 `defineStore`（状态加一组固定的写操作），写成导出的工厂函数，在 `apply` 里创建一次，不在模块顶层创建；里面只放可序列化的普通数据。不引入 Zustand 这类状态库。重启后要保留的视图状态写进 `view.` 开头的设置键。
- 不用 `useEffect` 同步状态。能在渲染时算出来的就在渲染时算；响应事件的逻辑放在事件处理函数里；`useEffect` 只用于和 React 之外的系统同步（焦点、滚动位置、尺寸测量）。
- 组件里没有订阅的机制：不写 `useSyncExternalStore`，不手动订阅再镜像到本地 state。订阅由插槽渲染器完成。
- 列表项的 `key` 用稳定的 ID，不用下标。`key` 表达“这是哪个对象”，不用来消除警告。
- 不在渲染过程中定义组件。
- 插件之间不传 React 节点。要把界面放进别人的区域，就往它的插槽注册。

## 依赖

- 新增依赖要有理由：解决什么问题、为什么现有的不行、体积和许可证。运行时依赖的新增写进提交说明的正文。
- 按当前功能引入。不为将来的版本预先装依赖。
- 直接依赖锁精确版本（`pnpm-workspace.yaml` 的 `saveExact: true`）。内部依赖用 `workspace:*`。
- 谁用谁声明。包只能导入自己 `package.json` 里声明的依赖，`import type` 也算；这一条由 Biome 检查。桌面插件对 Host 插件 `./protocol` 的类型引用声明在 `devDependencies`：声明在那里的包只能 `import type`，值导入只允许出现在测试文件里。
- 锁文件的变化当作代码来读。`pnpm-workspace.yaml` 里 `allowBuilds`、`minimumReleaseAgeExclude` 的变化同样要读（[已知的坑](development.md#已知的坑)）。
- 带安装脚本的依赖在 `allowBuilds` 里逐个写明 `true` 或 `false`，写 `true` 之前看它的脚本做什么（[已知的坑](development.md#已知的坑)）。
- 用一个库的 API 之前，看 `node_modules` 里它的类型定义或源码，核对实际安装的版本。不凭记忆写。
- 不为了消掉类型错误而降级依赖或删代码。依赖过时就升级依赖。
- 升级依赖是一次独立的提交。升级工具链的任何一项后按[检查](development.md#检查)表里“工具链升级”一行重跑。

## 兼容性

首个公开版本之前：

- 不保留向后兼容。改接口就在同一次改动里把定义、实现、调用方、界面和 README 一起改完；改数据格式可以要求删库重建。
- 不写“为了兼容旧版本”的分支、回退和别名，不留弃用的旧接口。

首个公开版本之后，持久数据和已发布的插件接口的变化需要迁移和升级说明，规则在那时写进本文。

## 不做的事

- 不做当前版本用不上的抽象、配置项和扩展点。
- 不写“以防万一”的校验、回退和重试。
- 不留注释掉的代码、没有调用方的导出、只有定义没有使用者的接口。
- 不为了让测试通过而放宽公开接口。
- 不在模块顶层产生副作用。
