# @sokami/host-rpc

连接关闭后，Hub 取消尚在执行的 RPC、清除订阅并触发进程内事件 `rpc/disconnected(connection, origin)`。连接标识仅在本次 Host 运行期间有效，断线不能证明用户放弃了未保存内容。

GUI 连接在 Host 一侧的全部管理：握手、方法的登记与分发、参数校验、错误的转换、通知与订阅。它提供 `ctx.rpc`，每个有 RPC 方法的 Host 插件都经它登记方法、发通知。

- 依赖的服务：无。
- 它不在组合的清单里，由 [`apps/host`](../../../apps/host/README.md) 固定挂载，挂载时收到入口交来的 `RpcLink`（[组合](../../../docs/subsystems/plugins.md#组合)）。它没有可由用户补丁修改的配置。
- 连接、握手、错误、取消、订阅的规则在[通信协议](../../../docs/subsystems/protocol.md)，连接的实现在 [`@sokami/rpc`](../../../packages/rpc/README.md)。本页是这些规则在 Host 里由谁、按什么步骤执行。

## 服务

```ts
import type { MethodName, NotificationName, ParamsOf, PayloadOf, ResultOf } from "@sokami/contracts";
import type { Transport } from "@sokami/rpc";
import type { z } from "zod";

export type ConnectionId = string & { readonly __brand: "ConnectionId" };
export type ConnectionOrigin = "local" | "remote";

export interface RpcCall {
  readonly connection: ConnectionId;   // 发来这个请求的连接
  readonly origin: ConnectionOrigin;   // 信任边界：本地 MessagePort（"local"）或远程 WebSocket（"remote"）
  readonly signal: AbortSignal;        // 对端取消这个请求、或连接结束时中止
}

export interface MethodDefinition<M extends MethodName> {
  params: z.ZodType<ParamsOf<M>>;
  allowRemote?: boolean;               // 是否允许已鉴权的远程连接调用，默认 false（默认拒绝，返回 protocol.forbidden）
  handler: (params: ParamsOf<M>, call: RpcCall) => ResultOf<M> | Promise<ResultOf<M>>;
}

export interface RpcService {
  method<M extends MethodName>(name: M, definition: MethodDefinition<M>): () => void;
  notify<N extends NotificationName>(name: N, payload: PayloadOf<N>): void;
  notifyOrigin<N extends NotificationName>(origin: ConnectionOrigin, name: N, payload: PayloadOf<N>): void;
  notifyTopic<N extends NotificationName>(topic: string, name: N, payload: PayloadOf<N>): void;
  subscribe(connection: ConnectionId, topic: string): boolean;
  trackTopic(connection: ConnectionId, topic: string, methods: ReadonlySet<string>): number;
  unsubscribe(connection: ConnectionId, topic: string): boolean;
  clearTopic(topic: string): void;
  attachClient(transport: Transport, origin?: ConnectionOrigin): ConnectionId;
  disconnectClient(connection: ConnectionId): boolean;
}
```

| 方法 | 语义 | 失败 |
|---|---|---|
| `method(name, { params, allowRemote, handler })` | 登记一个 RPC 方法（`allowRemote` 默认 `false`，远程默认拒绝）。返回撤销函数；登记挂在调用它的插件上，插件卸载时自动撤销 | 同名方法已经登记：抛 `Error`（`RPC method "<name>" is already registered`），调用它的插件启动失败 |
| `notify(name, payload)` | 把通知发给所有完成握手的连接 | 不失败 |
| `notifyOrigin(origin, name, payload)` | 仅把通知发给指定 `origin`（`"local"` 或 `"remote"`）且已完成握手的连接（防止本地凭据/敏感事件外泄给远程客户端） | 不失败 |
| `notifyTopic(topic, name, payload)` | 把通知发给订阅了 `topic` 的连接 | 不失败。没有订阅者时什么也不做 |
| `trackTopic(connection, topic, methods)` | 为已订阅主题的指定通知附上连续的 `subscriptionCursor`，重复订阅返回当前水位 | 未订阅时不登记，返回 0。断开、取消或清空主题时释放 |
| `subscribe(connection, topic)` | 让这条连接订阅 `topic`。返回 `true` 表示新增，`false` 表示它已经订阅 | 连接已经结束或还没有完成握手：返回 `false`，不登记 |
| `unsubscribe(connection, topic)` | 取消订阅。返回 `true` 表示取消了一项，`false` 表示它本来就没有订阅 | 不失败 |
| `clearTopic(topic)` | 清掉所有连接对 `topic` 的订阅。对象被删除时由它的所有者调用 | 不失败 |
| `attachClient(transport, origin)` | 将已鉴权的外部 GUI 传输（如 `@sokami/host-remote` WebSocket）接入共享 RPC Hub，默认 `origin = "remote"` | 不失败 |
| `disconnectClient(connection)` | 按 `ConnectionId` 主动断开单条客户端连接（用于设备令牌撤销等） | 不存在时返回 `false` |

规则：

- **方法名与类型来自登记。** `name` 必须是插件在自己的 `src/protocol.ts` 里登记到 `Methods` 的名字，`params` 与 `handler` 的类型由它推出，写错在类型检查时报错（[类型登记](../../../packages/contracts/README.md#协议版本与类型登记)）。
- **`params` 是严格的 schema。** 对象一律用 `z.strictObject`，出现没有声明的字段即校验失败。schema 写在插件的 `src/rpc.ts`，不进 `protocol.ts`。没有参数的方法用 `z.strictObject({})`。
- **处理函数拿到的是校验过的参数**，不再检查类型；业务上的检查（对象是否存在、状态是否允许）是它自己的事，失败时抛 `SokamiError`。
- **同步的处理函数保持同步。** 处理函数返回的不是 Promise 时，`rpc` 不在它前后加任何等待。读取类方法（`*/list`、`settings/get`、`session/subscribe`）依赖这一点：读出状态到写出响应之间不经过事件循环的下一轮，响应反映的正是它在消息序列中那个位置的状态（[顺序的保证](../../../packages/rpc/README.md#顺序的保证)）。
- **通知同步写出。** `notify` 与 `notifyTopic` 返回时消息已经按连接建立的先后交给各条连接。调用方在事务提交之后、同一个同步步骤里调用，中间不让出事件循环（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）。
- **发起请求的连接不被特殊对待。** `notify` 不跳过任何连接，处理函数也不需要为“自己这条连接”做任何事。
- **`topic` 的命名**是 `<域>:<对象 ID>`，例如 `session:ses_01jd3k8z5vq4w7r9t2y6n8b0ca`。域与方法的域一致，属于定义它的插件；别的插件不向它发通知。
- **取消。** `call.signal` 在对端发来 `$/cancelRequest` 时中止，在连接结束时也中止。处理函数可以不理会它。响应取消的处理函数在信号中止后抛出 `AbortError`（把信号一路传给 `fetch` 这类调用时自然如此），`rpc` 把它转成 `protocol.request_cancelled`。哪些方法响应取消写在各插件的方法表里。

```ts
// 示意：plugins/host/projects/src/rpc.ts
export function registerRpc(ctx: Context, service: ProjectService): void {
  ctx.rpc.method("project/rename", {
    params: z.strictObject({ projectId: projectIdSchema, name: z.string().trim().min(1).max(100) }),
    handler: ({ projectId, name }) => ({ project: service.rename(projectId, name) }),
  });
}
```

## 协议

`src/protocol.ts` 登记 `initialize`，并定义 `protocol.*` 的错误码。

| 方法 | 谁调用 | 参数 | 返回 | `data.code` |
|---|---|---|---|---|
| `initialize` | 桌面 [`connection`](../../desktop/connection/README.md)，连接建立后的第一条请求 | `{ protocolVersion: number, client: { name: string, version: string } }` | `{ protocolVersion: number, host: { version: string }, plugins: string[] }` | `protocol.version_mismatch`、`protocol.already_initialized`、`protocol.shutting_down` |

参数 schema：`protocolVersion` 是正整数；`client.name` 是 1–64 个字符，`client.version` 是 1–32 个字符，两者只进日志。

| `data.code` | 何时 | `details` |
|---|---|---|
| `protocol.version_mismatch` | `initialize` 的 `protocolVersion` 不等于 `PROTOCOL_VERSION` | `{ hostProtocolVersion, clientProtocolVersion }` |
| `protocol.not_initialized` | 握手成功之前发了别的请求 | — |
| `protocol.already_initialized` | 握手成功之后又发 `initialize` | — |
| `protocol.request_cancelled` | 请求被取消，并且处理函数响应了取消 | — |
| `protocol.shutting_down` | Host 已经开始退出 | — |
| `protocol.forbidden` | 远程连接（`origin === "remote"`）调用未显式声明 `allowRemote: true` 的方法 | `{ method }` |

`protocol.connection_closed` 不由 Host 返回，它由连接的另一端在本地产生（[`@sokami/rpc`](../../../packages/rpc/README.md#request)）。

错误码的写法各插件相同：`protocol.ts` 导出一个常量对象和由它推出的联合类型。Host 一侧抛错时用常量；桌面插件只能 `import type`，所以用联合类型约束自己写的字面量。

```ts
// 示意：src/protocol.ts
export const ProtocolErrorCode = {
  versionMismatch: "protocol.version_mismatch",
  notInitialized: "protocol.not_initialized",
  alreadyInitialized: "protocol.already_initialized",
  requestCancelled: REQUEST_CANCELLED,     // 这两项的字符串定义在 @sokami/rpc，这里引用
  shuttingDown: "protocol.shutting_down",
  forbidden: "protocol.forbidden",
  connectionClosed: CONNECTION_CLOSED,
} as const;
export type ProtocolErrorCode = (typeof ProtocolErrorCode)[keyof typeof ProtocolErrorCode];
```

### 握手

每条连接有两个状态：未握手、已握手。

1. 收到 `initialize`，参数通过校验。
2. 等入口交来的 `link.started` 兑现，它表示 Host 的装配有了结果并且成功，值是已就绪的插件的 `id`（[装配的结果](../../../docs/subsystems/plugins.md#装配的结果)）。装配还没有结果时这条请求一直等待，不报错；装配失败时 `started` 永不兑现，Host 进程随后退出，连接随之结束。
3. `protocolVersion` 不等于 `PROTOCOL_VERSION`：返回 `protocol.version_mismatch`，连接仍是未握手。
4. 否则把连接标为已握手，返回 `{ protocolVersion, host: { version: link.appVersion }, plugins }`，并记一条 `info`（连接 ID、`client.name`、`client.version`）。

未握手的连接收不到任何通知：`notify` 只发给已握手的连接，未握手的连接也订阅不了任何 `topic`。

### 一个请求的处理步骤

连接收到一个请求时，`rpc` 依次：

1. Host 已经开始退出（`link.closing` 已中止）：返回 `protocol.shutting_down`。
2. 方法是 `initialize`：连接已握手则返回 `protocol.already_initialized`，否则按上面的握手处理。
3. 连接未握手：返回 `protocol.not_initialized`。处理函数不会被调用。
4. 没有登记这个方法（包括它所属的插件被停用）：返回 `-32601`，`message` 是 `Method not found: <方法名>`。
5. 用登记的 schema 校验参数。失败：返回 `-32602`，`message` 是 `Invalid params`，`data.issues` 的每一项是 `{ path, message }`：`path` 是用点连接的字段路径（数组下标也用点，例如 `input.blocks.0.text`），`message` 是 Zod 给出的原因。不带字段的值。
6. 调用处理函数。它返回的值或它返回的 Promise 的结果就是响应。
7. 处理函数抛出或拒绝时，按下表转换。

| 抛出的是 | 响应 | 日志 |
|---|---|---|
| `SokamiError` | `-32000`，`message` 原样，`data` 是 `{ code, details }` | 不记：业务失败由处理它的那一层决定是否记录 |
| `@sokami/rpc` 的 `RpcError` | 它的 `code`、`message`、`data`，原样 | 不记 |
| `call.signal` 已中止，并且错误是 `AbortError` | `-32000`，`data.code` 为 `protocol.request_cancelled` | 不记 |
| 别的任何东西 | `-32603`，`message` 固定为 `Internal error`，没有 `data` | `error`：`rpc handler failed`，带方法名和异常 |

- 处理函数自己抛 `RpcError` 只有一种用途：schema 表达不了、要查了数据才知道的参数错误，用 `new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues })` 给出与第 5 步同样形式的 `-32602`。例如 Host `sessions` 的 `session/subscribe` 发现 `afterSeq` 大于会话当前的 `seq`。业务失败仍然用 `SokamiError`。
- 发出之前，`message` 与 `data.details` 经过 [`redact`](../../../packages/contracts/README.md#redact)，`details` 再整理回纯 JSON：值是 `undefined` 的成员去掉，`NaN` 与无穷大变成 `null`。这一步不抛错：`details` 根本无法序列化时不带 `details` 发出，错误码照常，并记一条 `warn`（`rpc error details dropped`，字段 `{ method, code }`）。`RpcError` 的 `data.issues` 按第 5 步的规则只有字段路径和原因，不带字段的值。

第 1 到第 5 步里产生的错误不调用处理函数，也不记日志，只有第 4 步记一条 `warn`（方法名）：正常的界面不会调用不存在的方法。

### 其他入站消息

- GUI 发来的 `$/cancelRequest` 由连接处理，结果是对应请求的 `call.signal` 中止。请求已经完成时没有效果。
- GUI 发来的其他通知：忽略，记一条 `warn`（方法名，不带参数）。
- v0.1 里 Host 不向 GUI 发请求。

## 数据

`rpc` 没有表、设置和文件。它拥有的都是内存里的状态，Host 重启后从空开始：

| 状态 | 何时建立 | 何时释放 |
|---|---|---|
| 连接 | 入口经 `link.onClient` 交来一条传输时，用 `@sokami/rpc/node` 的 `createConnection` 建立，分配一个 `ConnectionId` | 连接结束时；插件卸载时关闭全部连接 |
| 方法登记表 | 插件调用 `method()` | 登记它的插件卸载，或调用撤销函数 |
| 订阅表（连接 → `topic` 的集合） | `subscribe()` | `unsubscribe()`、`clearTopic()`、连接结束 |
| 每个处理中的请求的 `AbortController` | 开始处理时 | 处理结束时 |

连接的生命周期：

- `ConnectionId` 是进程内的序号字符串（`con_1`、`con_2`……），只用来在 `subscribe`、`unsubscribe` 里指认连接和写日志。它不是业务对象的 ID，不落库、不发给 GUI。
- 入口在装配完成之前收到的传输会被排队，`rpc` 调用 `link.onClient(listener)` 时补发，所以窗口可以先于 Host 装配完成去连接。
- 连接结束时（窗口关闭、页面重新加载、端口关闭）：中止这条连接上所有处理中的请求的 `signal`，清掉它的订阅，从连接表里移除，记一条 `info`。已经开始的业务动作不回滚，运行中的轮次继续运行。
- 一条连接只活一次。页面重新加载之后来的是一条新连接，要重新握手、重新订阅。

Host 退出时：

1. 入口中止 `link.closing`。从这一刻起新的请求一律返回 `protocol.shutting_down`；已经在处理的请求照常完成并得到响应。
2. 入口按挂载的逆序卸载各插件。`rpc` 是最后几个被卸载的：依赖它的插件先完成自己的收尾，期间仍然可以发通知（例如 `sessions` 结束运行中的轮次时发出的 `turn/completed`）。
3. `rpc` 的清理函数关闭全部连接，撤销 `link.onClient` 的登记。

## 配置

没有 `Config`。`apply(ctx, link)` 的第二个参数是入口交来的对象：

```ts
import type { Transport } from "@sokami/rpc";

export interface RpcLink {
  readonly appVersion: string;                                        // 握手响应里的 host.version
  onClient(listener: (transport: Transport) => void): () => void;     // 每来一条 GUI 连接调用一次；已到达、尚未取走的在登记时补发
  readonly started: Promise<readonly string[]>;                       // 装配成功时兑现为已就绪的插件 id
  readonly closing: AbortSignal;                                      // Host 开始退出时中止
}
```

`RpcLink` 的各个字段由谁给出、何时兑现，见 [`apps/host`](../../../apps/host/README.md)。

## 模型可见内容

无。

## 测试

请求的处理步骤是纯逻辑，用假的连接测试：未握手时的拒绝；版本不一致；`initialize` 等待 `started`；重复握手；没有登记的方法；参数校验失败时 `issues` 不带字段的值；`SokamiError`、`AbortError`、普通异常三种转换；`-32603` 不带异常文本；`closing` 之后的拒绝；订阅表的增删与连接结束时的清理；`notify` 不发给未握手的连接。

## 限制与后续

- 没有按连接或按方法的频率限制。唯一的调用方是随应用发布的界面。
- 不记录每个请求的耗时。需要排查时把日志级别调到 `debug`，每个请求记一条（方法名、耗时、结果是成功还是错误码，不带参数）。
- 操作审批、澄清问答与 Plan 审阅不需要 Host 向 GUI 发请求，均用通知和方法（[确认与交互请求](../../../docs/subsystems/protocol.md#确认与交互请求)）。`ctx.rpc` 不为此增加方法。
