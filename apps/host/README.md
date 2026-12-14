# apps/host

Host 进程的入口。桌面上主进程用 `utilityProcess.fork` 运行它：它收下启动参数和两类连接的传输，建立 Cordis 上下文，装配 Host 插件，把装配的结果报告出去，在平台要求退出时按逆序卸载插件。业务不在这里，会话、模型、存储都是 [Host 插件](../../plugins/host/README.md)。

- 包名 `@sokami/app-host`，私有，不发布。
- 使用者：[`apps/desktop`](../desktop/README.md) 的主进程启动它，并 `import type` 它的 `./messages` 来构造进程消息。
- 依赖：[`@sokami/profile-desktop`](../../profiles/README.md)（`./host` 的清单；`"."` 的 `resolveProfile` 与 `assemble`）、[`@sokami/host-platform`](../../plugins/host/platform/README.md) 与 [`@sokami/host-rpc`](../../plugins/host/rpc/README.md)（由入口固定挂载，入口实现它们的链接对象）、[`@sokami/rpc`](../../packages/rpc/README.md)（端口上的传输）、[`@sokami/contracts`](../../packages/contracts/README.md)（`SokamiError`、`redact`）、Cordis、Zod。
- 入口是 Host 进程里唯一接触进程级资源的地方：`process.parentPort`、标准输出、标准错误、未捕获的异常、退出码。Host 插件都不碰这些，需要的东西从入口交来的链接对象得到，便于测试与扩展其他桌面/无头宿主。

## 无界面启动与退出

无界面入口通过 Node `fork` 运行[独立编译进程](../../plugins/host/plugin-manager/src/compiler-process.ts)，与桌面共用[编译协调器](src/plugin-compiler.ts)。每个请求同时处理插件声明的 Host 与桌面入口，完成后退出。插件本身仍由 Host 和桌面窗口分别挂载。

第一方插件装配完成后，`initialize` 与 `startHeadlessHost` 的 `onAssembled` 即可返回插件列表。此时扩展可能仍在注册 RPC。无界面入口还会等待 `host/bootStable`，确认已启用扩展完成启动尝试，才交付可供 `connectClient()` 使用的句柄。单个扩展失败可在 `plugin/list` 查看，不影响其余插件。插件管理器整体启动失败、启动期间平台连接断开或 120 秒内未完成握手、扩展启动及远程监听检查时，以 `headless.boot_unavailable` 失败并尝试关闭 Host。

显式要求 `--enable-remote` 时，启动会等待实际监听成功。插件未装载、端口占用或 TLS 配置无法启用监听会触发 `headless.remote_unavailable`，关闭 Host 并以 1 退出。单独使用 `--print-pairing-code` 不会擅自开启远程访问，也要求监听已经就绪。命令行仅在完成所请求的启动操作后输出 `sokami-headless: ready`，同时给出远程监听状态。未要求远程访问时，原有远程设置未能监听会单独告警。

`handle.shutdown()` 返回的结果以 `status` 区分完成（`completed`）、后台拒绝（`failed`）、等待 15 秒超时（`timeout`）和收到回执前断开（`connection_closed`）。重复请求复用同一个 Promise。只有完成时命令行按正常关闭退出，其他结果向标准错误报告原因并以 1 退出。所有路径都会关闭本地连接并清除凭据密钥。

## 结构

```text
apps/host/
  package.json       name: @sokami/app-host；exports: "./messages"
  README.md
  src/
    main.ts          进程入口：接触 process 的唯一文件
    host.ts          runHost()：收进程消息、建链接对象、装配、报告结果、退出
    messages.ts      两种进程消息的类型与 schema
    console-log.ts   开发时写标准输出的输出端
```

- `main.ts` 登记未捕获异常的处理，把 `process.parentPort` 收到的每个端口包成 `Transport`，然后调用 `runHost`。`main.ts` 对 `electron` 只 `import type`（`MessagePortMain`）。`host.ts` 不 import `process` 和 Electron 的类型，消息来源和标准输出的写入函数都从参数进来，所以它的测试不需要启动 Electron。
- 它没有自己的构建配置：入口是 `apps/desktop` 的 `main` 构建的第二个输入，产物与主进程的产物在同一个目录（[构建与打包](../desktop/README.md#构建与打包)）。类型检查归仓库根的 `tsconfig.host.json`。

```ts
// 示意：src/host.ts
import type { Transport } from "@sokami/rpc";
import type { ProfileEntry } from "@sokami/profile-desktop";

export interface HostIo {
  onMessage(listener: (data: unknown, transports: readonly Transport[]) => void): void;   // main.ts 已把端口包成 Transport
  writeStdout(text: string): void;
}

export function runHost(io: HostIo, entries: readonly ProfileEntry[]): void;
```

## 进程消息

主进程经 `child.postMessage(message, [port])` 发来，`main.ts` 在 `process.parentPort` 的 `message` 事件上收：`event.data` 是消息，`event.ports` 是随消息转移来的 `MessagePortMain`。消息只有两种，都是主进程发给 Host。Host 不经进程消息向主进程发任何东西：它给平台的一切都走[平台连接](../../docs/subsystems/protocol.md#平台连接)，保持平台接口单一清晰。

| 消息 | 随消息转移的端口 | 何时 |
|---|---|---|
| `{ type: "start", appVersion, paths, patch, consoleLog }` | 平台连接的端口，1 个 | 启动后的第一条，只发一次 |
| `{ type: "client" }` | 一条 GUI 连接的端口，1 个 | 页面每请求一条 GUI 连接发一次：页面加载、重新加载之后各一次 |

```ts
// src/messages.ts（类型部分）
import type { ProfilePatchSection } from "@sokami/profile-desktop";

export interface StartMessage {
  type: "start";
  appVersion: string;
  paths: { root: string; data: string; credentials: string; logs: string };
  patch: ProfilePatchSection;
  consoleLog: boolean;
}

export interface ClientMessage {
  type: "client";
}

export type HostProcessMessage = StartMessage | ClientMessage;
```

| `start` 的字段 | 规则 | 去向 |
|---|---|---|
| `appVersion` | 非空字符串 | `RpcLink.appVersion`，即握手响应里的 `host.version` |
| `paths.root`、`paths.data`、`paths.credentials`、`paths.logs` | 全部是绝对路径（`path.isAbsolute`） | `PlatformLink.paths`，Host 插件经 `ctx.platform.paths()` 读到。入口不创建这些目录，由各自的所有者在第一次使用时创建（[存储](../../docs/subsystems/storage.md)） |
| `patch` | 对象。用户补丁里 `host` 一段，没有补丁时是 `{}` | `resolveProfile` 的第二个参数。形状由主进程的 `parseProfilePatch` 查过，入口只确认它是对象 |
| `consoleLog` | 布尔值。主进程在未打包运行时给 `true`，打包后给 `false` | 是否登记[标准输出的输出端](#开发时的标准输出) |

- `start` 用 `src/messages.ts` 里的 Zod schema（`z.strictObject`）校验，并且必须恰好带一个端口。通不过是主进程的缺陷（两端是同一次构建的产物），入口抛错，按[未捕获的异常](#未捕获的异常)处理。
- 第二条 `start`、没有恰好带一个端口的 `client`、不认识的 `type`：记 `warn`（`unexpected process message`，字段 `{ type }`），关闭随它而来的端口（对每个传输调用 `transport.close()`），忽略这条消息。
- `client` 可以先于装配完成到达。入口把它的传输放进队列，`rpc` 调用 `rpcLink.onClient()` 时按到达的顺序补发，所以窗口可以先于 Host 装配完成去连接。
- 端口在到达时就包成 `Transport`，但要到插件在上面建立连接、挂上监听之后才 `start()`（[传输](../../docs/subsystems/protocol.md#传输)）。`MessagePortMain` 在 `start()` 之前收到的消息留在端口里（Electron 文档），排队期间页面发来的 `initialize` 不会丢。

## 启动

入口从进程启动到装配有结果依次做六件事。

1. `main.ts` 登记 `uncaughtException` 与 `unhandledRejection` 的处理，然后调用 `runHost`。`process.parentPort` 不存在（不是经 `utilityProcess` 启动的）时抛错。
2. `runHost` 建立根上下文（Cordis 的 `new Context()`）并开始收进程消息。入口自己的记录从此都经根上下文的 `ctx.logger` 写出；`logger` 插件激活之前的记录留在 Cordis 的缓冲区里，激活时补写进日志文件（[记录从哪来](../../plugins/host/logger/README.md#记录从哪来)）。
3. 收到 `start`：校验；`consoleLog` 为 `true` 时登记标准输出的输出端；建立两个[链接对象](#链接对象)。
4. `resolveProfile(hostEntries, start.patch, "host")` 把补丁叠到 `@sokami/profile-desktop/host` 的清单上，得到要装配的条目（[用户补丁](../../profiles/README.md#用户补丁)）。
5. 把固定挂载的 `platform` 与 `rpc` 写成条目排在前面，一起交给 `assemble`。
6. `assemble` 返回后按[启动的结果](#启动的结果)报告，并留下 `mounted`，[退出](#退出)时用。

```ts
// 示意：第 4、5 步
import hostEntries from "@sokami/profile-desktop/host";
import { assemble, resolveProfile, type ResolvedEntry } from "@sokami/profile-desktop";
import * as platform from "@sokami/host-platform";
import * as rpc from "@sokami/host-rpc";

const fixed: ResolvedEntry[] = [
  { id: "platform", plugin: platform, config: platformLink },
  { id: "rpc", plugin: rpc, config: rpcLink },
];
const { result, mounted } = await assemble(ctx, [...fixed, ...resolveProfile(hostEntries, start.patch, "host")]);
```

- `platform` 与 `rpc` 不在清单里：它们需要入口交来的运行时对象，停用它们没有意义。两者都不导出 `Config`，`apply(ctx, link)` 收到的就是入口给的那个对象本身，里面的函数、Promise 和 `AbortSignal` 原样可用（[组合](../../docs/subsystems/plugins.md#组合)）。用户补丁里写 `host.platform` 或 `host.rpc`，`resolveProfile` 按“`id` 不在清单里”报错。
- 清单是 34 个条目（[Host 插件的清单](../../profiles/desktop/README.md)），加上固定挂载的两个（`platform`、`rpc`），装配的结果、失败报告和握手里的 `plugins` 覆盖全部 36 个。
- 装配的先后只由各插件的 `inject` 决定。清单的顺序只在[退出](#退出)时有影响。
- `runHost` 不设装配时限。某个插件的 `apply` 一直不结束时装配没有结果（[装配的结果](../../docs/subsystems/plugins.md#装配的结果)）。桌面由[渲染入口](../desktop/README.md#渲染入口)限制握手等待时间，无界面入口单独设置启动时限。

## 链接对象

入口实现两个链接对象，在挂载时作为 `config` 交给 `platform` 与 `rpc`。接口的定义归使用它的插件：[`PlatformLink`](../../plugins/host/platform/README.md#配置)、[`RpcLink`](../../plugins/host/rpc/README.md#配置)，入口 `import type`。

| 字段 | 入口怎样给出 |
|---|---|
| `PlatformLink.paths` | `start.paths`，整个生命周期不变 |
| `PlatformLink.transport` | `start` 带来的那个端口包成的 `Transport` |
| `PlatformLink.startFailure` | 入口持有的 Promise。补丁不合法或装配的结果是失败时兑现一次；装配成功时永不兑现 |
| `PlatformLink.shutdown()` | 开始[退出](#退出)。全部卸载结束后兑现。收尾出错时在其他插件完成清理后拒绝（见[退出](#退出)） |
| `RpcLink.appVersion` | `start.appVersion` |
| `RpcLink.onClient(listener)` | 登记 GUI 连接的监听者，返回撤销函数。登记时把队列里的传输按到达的顺序逐个交给它，之后每到一条 `client` 调用一次。监听者只有 `rpc` 一个 |
| `RpcLink.started` | 入口持有的 Promise。装配成功时兑现为已挂载条目的 `id`，顺序是 `platform`、`rpc`、清单里没有停用的条目；失败时永不兑现 |
| `RpcLink.closing` | 入口持有的 `AbortController` 的 `signal`。`shutdown()` 被调用时第一件事就是中止它 |

- `startFailure` 与 `started` 在一个 Host 进程里至多兑现其中一个，至多一次。Host 不重试装配：失败之后由平台结束进程，再启动一个新的。
- 两个 Promise 都没有拒绝的情况。

## 启动的结果

`assemble` 返回的 `result` 决定入口兑现哪一个 Promise。

| 情况 | 入口做什么 | 之后 |
|---|---|---|
| `{ ok: true }` | 兑现 `rpcLink.started`，记 `info`（`host started`） | `rpc` 回应等待中的 `initialize`，`result.plugins` 就是这组 `id` |
| `{ ok: false, failed, waiting }` | 兑现 `platformLink.startFailure`（`kind: "assembly"`），记 `error`（`host assembly failed`） | `platform` 发出 `host/startFailed` |
| `resolveProfile` 抛 `profile.invalid` | 只把 `platform` 与 `rpc` 交给 `assemble`，返回后兑现 `startFailure`（`kind: "profile"`），记 `error`（`profile patch invalid`） | 同上。清单里的插件一个都不挂载：不打开数据库，不创建日志文件 |

失败报告 [`StartFailure`](../../plugins/host/platform/README.md#协议) 的各字段这样填：

| 字段 | `kind: "profile"` | `kind: "assembly"` |
|---|---|---|
| `message` | `resolveProfile` 抛出的错误文字，例如 `profile.patch.json: host.sessions.config.autoTitleMaxLength: Too small: expected number to be >=1` | `host assembly failed`，后面列出失败与等待的插件，例如 `host assembly failed; failed: storage; waiting: settings, projects, sessions` |
| `path` | 错误的 `details.path`，例如 `host.sessions.config.autoTitleMaxLength` | 不带 |
| `failed` | 不带 | `result.failed` 的每一项：`id` 原样；错误是 `SokamiError` 时 `code` 取它的 `code`、`message` 取它的 `message`；是别的 `Error` 时只有 `message`；都不是时 `message` 是 `String(error)` |
| `waiting` | 不带 | `result.waiting` 原样 |

- Host 不因为启动失败自己退出。平台收到 `host/startFailed` 后按正常退出的流程发 `host/shutdown`，已经启动的插件照常收尾，Host 回应后平台结束进程（[启动失败的报告](../../plugins/host/platform/README.md#启动失败的报告)）。
- 入口交出的是原文。`message` 与 `failed[].message` 在发出之前的脱敏由 `platform` 做。
- `platform` 自己出现在 `failed` 里时没有通道可以报告：入口抛出它的错误，按[未捕获的异常](#未捕获的异常)处理。
- `resolveProfile` 抛出的不是 `profile.invalid` 时不接：那是缺陷，按未捕获的异常处理。
- 界面怎样把失败报告显示成启动失败视图，见 [`apps/desktop`](../desktop/README.md#启动视图与启动失败视图)。

## 退出

退出就是卸载：插件不登记“退出时的收尾”，每个插件的收尾写在它自己的清理函数里。平台发 `host/shutdown`，`platform` 的处理函数调用 `platformLink.shutdown()`，入口依次：

1. 中止 `rpcLink.closing`。`rpc` 从此对新请求一律返回 `protocol.shutting_down`，已在处理的请求照常完成。
2. 装配还没有结果时，等 `assemble` 返回。一直没有结果时入口就停在这一步，平台等回应的上限到了会直接结束进程。
3. 按 `mounted` 的逆序逐个 `await entry.dispose()`，跳过 `platform`：先是清单里的条目（默认清单下是 `sessions`、`model-pi-ai`、`models`、`projects`、`credentials`、`settings`、`storage`、`logger`），然后是 `rpc`。
4. 收尾无错误时 `platform` 回应 `{}`，收尾报告错误时返回 `host.shutdown_failed`，平台结束进程。

- `mounted` 的每一项是 `assemble` 挂载这个条目时 `ctx.plugin()` 返回的 fiber 的卸载入口（[`assemble` 的返回值](../../profiles/README.md#接口)）。入口不从 `ctx.registry` 里找 fiber：那里的对象与 `ctx.plugin()` 返回的不是同一个。
- `platform` 不在这次卸载之内：它要留着把回应发出去（[`platform` 的退出](../../plugins/host/platform/README.md#退出)）。
- 入口不调用 `process.exit()`。结束进程是平台的事；平台等回应的上限在 [`apps/desktop`](../desktop/README.md#host-进程)，Host 这一侧不给收尾设上限。
- 顺序由两件事保证：入口的逆序，以及 Cordis 自己保证“依赖方的清理全部结束之后，提供方的清理才开始”，依赖方在清理期间仍然可以使用提供方的服务（[生命周期](../../docs/subsystems/plugins.md#生命周期)）。`sessions` 因此可以在清理函数里结束运行中的轮次、写库、发 `turn/completed`，这时 `storage` 与 `rpc` 都还在。
- `logger` 在清单里排第一，所以它是清单里最后一个被卸载的，其他插件收尾时记下的日志都能落盘。这是清单顺序唯一有影响的地方。`logger` 卸载之后的记录（`rpc` 关闭连接、入口的收尾）不落盘，只在 `consoleLog` 为 `true` 时出现在终端里。
- Cordis 会把清理函数的异常记录为错误并继续卸载。入口只在卸载期间收集 `error` 级别的来源名称。这个时间段内任何错误都使收尾报告失败，其他插件仍按逆序清理。
- 没有启动成功的条目（装配失败时处于 `FAILED` 或停在等待的）没有清理函数可运行，对它们调用 `dispose()` 直接完成。这一点实际运行过（[生命周期](../../docs/subsystems/plugins.md#生命周期)）。
- 开始退出之后到达的 `client`：入口对它带来的传输调用 `transport.close()`，不交给 `rpc`。
- 开始退出之后装配才有结果的，入口不再兑现 `started` 或 `startFailure`：这时平台已经在结束 Host。
- `shutdown()` 只会被调用一次：`platform` 把收尾期间重复收到的 `host/shutdown` 合并到同一次收尾上。

## 未捕获的异常

未捕获的异常和未处理的 Promise 拒绝是 Host 自己结束进程的唯一情况。`main.ts` 在最开始登记 `process.on("uncaughtException")` 与 `process.on("unhandledRejection")`，处理函数依次：

1. 把错误整理成文本：第一行是 `sokami-host: uncaught exception` 或 `sokami-host: unhandled rejection`，后面是 `error.stack`；抛出的不是 `Error` 时用 `util.inspect(error)`。
2. 文本经 [`redact`](../../packages/contracts/README.md#redact) 脱敏后用 `fs.writeSync(2, text)` 同步写到标准错误。
3. `process.exit(1)`。

- 不尝试收尾：这时进程里的状态不可信。没有结束的轮次由下次启动的[补记](../../docs/subsystems/sessions.md#启动时补记)处理，数据库靠 WAL 自己恢复。
- 主进程把 Host 的标准错误收进 `logs/main-<日期>.log`（[主进程的日志](../desktop/README.md#主进程的日志)）。界面上只看得到退出码：启动失败视图和提示条不带标准错误的内容，给出的是“打开日志文件夹”。
- 启动失败、退出请求、平台连接意外结束都不走这条路：入口在这些情况下不调用 `process.exit()`。
- 插件自己接住的错误不到这里。Host 插件的 RPC 处理函数抛出的错误由 `rpc` 转成错误响应，通知类事件的监听抛错由发出方接住并记 `error`。

## 日志

入口不写日志文件。它的记录经根上下文的 `ctx.logger` 交给已登记的输出端：落盘的那一个归 [`logger` 插件](../../plugins/host/logger/README.md)，写标准输出的那一个归入口。入口的记录器是 `ctx.logger("entry")`，所以这些记录的 `name` 是 `entry`。

| 级别 | `msg` | 字段 | 何时 |
|---|---|---|---|
| `info` | `host starting` | `{ appVersion }` | 收到 `start` 并通过校验 |
| `info` | `host started` | `{ plugins }` | 装配成功 |
| `error` | `profile patch invalid` | `{ path }` | `resolveProfile` 抛 `profile.invalid` |
| `error` | `host assembly failed` | `{ failed, waiting }` | 装配的结果是失败 |
| `warn` | `unexpected process message` | `{ type }` | 见[进程消息](#进程消息) |
| `info` | `host shutting down` | 无 | `shutdown()` 被调用 |

### 开发时的标准输出

`start.consoleLog` 为 `true` 时，入口在挂载任何插件之前用 `ctx.logger.exporter()` 在根上下文登记一个输出端，把每条记录以一行可读文本写到标准输出。Host 插件自己不写标准输出；`consoleLog` 为 `false` 时 Host 进程不向标准输出写任何东西。

- 级别是 `debug`：全部记录都输出，与日志文件的 `level` 配置无关。
- 一行的形式是 `<HH:mm:ss.SSS> <级别> <name> <msg> <fields>`：时间是本地时间；级别是大写并补到 5 个字符；`fields` 是一行 JSON，没有字段时省略。例如 `14:03:27.512 INFO  sessions turn completed {"sessionId":"ses_01jd3k8z5vq4w7r9t2y6n8b0ca","status":"completed"}`。
- `msg` 与 `fields` 先经 `redact` 脱敏，取字段和脱敏的规则与落盘的输出端相同（[一条记录怎样变成一行](../../plugins/host/logger/README.md#一条记录怎样变成一行)）。
- 用 `io.writeStdout` 写出，不带颜色的转义序列。主进程把 Host 的标准输出转到自己的标准输出，所以开发时这些行出现在启动应用的终端里（[开发时怎样运行](../desktop/README.md#开发时怎样运行)）。
- 输出端登记在根上下文上，不撤销，所以 `logger` 插件卸载之后的记录在终端里仍然看得到。

## 测试

`host.ts` 有针对性测试，用内存里的一对传输和几个最小的插件代替真实的端口与清单，不启动 Electron（[测试](../../docs/testing.md)）：

- `start` 的校验：缺字段、相对路径、多余的键、端口数不是 1 时抛错。
- `client` 先于 `onClient` 到达时排队并按顺序补发；之后到达的立即交付；不认识的 `type` 记 `warn` 后被忽略。
- 装配成功：`started` 兑现为全部条目的 `id`，`startFailure` 不兑现。
- 装配失败：一个插件抛 `SokamiError`、依赖它的插件停在等待时，`startFailure` 的 `failed` 带 `code`，`waiting` 带缺的服务，`started` 不兑现。
- 补丁不合法：只挂载两个固定的插件，`startFailure` 是 `kind: "profile"` 并带 `path`。
- 退出：`closing` 先中止；卸载按挂载的逆序；`platform` 不被卸载；一个清理抛错不影响其余条目，`host/shutdown` 收到失败回执，标准输出里有以该插件为名的 `error`；开始退出之后到达的传输被关闭。
- 标准输出的输出端：`consoleLog` 为 `false` 时不写；为 `true` 时每条记录一行，字段经过脱敏。参数的四种形状由 `@sokami/contracts` 里 `readLogArgs` 的测试覆盖。

`main.ts` 没有单元测试。未捕获的异常让进程以退出码 `1` 结束、错误出现在 `logs/main-<日期>.log` 里，这两点在应用里人工确认。

## 限制与后续

- 一个 Host 进程只装配一次。装配失败后不重试，Host 退出后也不自己重启：监管 Host 的是主进程（[Host 进程](../desktop/README.md#host-进程)）。
- 第一方插件随 Host 启动和退出。受信任的外部插件可在运行时启停、重载和卸载，详见[插件管理器](../../plugins/host/plugin-manager/README.md#热重载与恢复)。
- 清单是静态 `import` 的，增删第一方插件要重新构建（[组合的限制](../../profiles/README.md#限制与后续)）。
- 入口的收尾和 `rpc` 关闭连接的记录不落盘（[`logger` 的限制](../../plugins/host/logger/README.md#限制与后续)）。

### 远程客户端（Android）

Android 端改为纯原生 Kotlin 实现，不在手机上运行本入口与 Node Host；手机端通过可选的桌面远程连接器插件，经加密 WebSocket 传输以普通 GUI 连接的方式接入本 Host（[Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md#远程连接桌面-host)）。
