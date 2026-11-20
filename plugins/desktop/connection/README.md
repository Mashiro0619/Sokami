# @sokami/desktop-connection

桌面插件 `connection` 提供 `ctx.host`：页面一侧的 GUI 连接。它向主进程要来端口、完成握手，之后其他桌面插件经它向 Host 发请求、收通知、读连接状态；Host 退出并重新启动后，它在新的端口上重新握手，页面不重新加载。

- 包名 `@sokami/desktop-connection`，导出的 `name` 是 `connection`，提供的服务是 `host`。
- 挂载：不在 `profiles/desktop/desktop.ts` 的清单里，由渲染入口（`apps/desktop` 的 `src/renderer`）固定挂载，排在桌面 [`native`](../native/README.md) 之后、清单的条目之前。不导出 `Config`。
- 依赖的服务：无，`inject` 为空。
- 使用者：向 Host 发请求或收通知的每个桌面插件；桌面 [`shell`](../shell/README.md)（断开时的提示条）；桌面 [`logger`](../logger/README.md)（转发日志）。
- 依赖的库：[`@sokami/rpc`](../../../packages/rpc/README.md)（`"."` 与 `"./browser"`）、[`@sokami/store`](../../../packages/store/README.md)、[`@sokami/contracts`](../../../packages/contracts/README.md)。
- 消费的 Host 协议：Host [`rpc`](../../host/rpc/README.md#协议) 的 `initialize`。其余的方法与通知它只传递、不认识内容，类型从 `@sokami/contracts` 的 `Methods` 与 `Notifications` 推出。
- 握手、请求与通知、取消在协议一层的规则见[通信协议](../../../docs/subsystems/protocol.md)；本页写这个插件的接口和它保证的行为。

## 挂载

渲染入口把一个链接对象作为 `apply` 的第二个参数交进来，本插件只经它使用 preload 桥，自己不读 `window.sokami`。

```ts
// @sokami/desktop-connection 导出；ConnectionBridge 由 apps/desktop 的 preload 实现
import type { StartFailure } from "@sokami/host-platform/protocol";

export interface ConnectionLink {
  readonly appVersion: string;                         // 握手时作为 client.version 发给 Host
  readonly bridge: ConnectionBridge;                   // 入口传入 window.sokami.host
}

export interface ConnectionBridge {
  connect(): void;                                     // 请求一条新的 GUI 连接；端口随后以 window 的 message 事件到达
  status(): Promise<HostStatus>;
  onStatus(listener: (status: HostStatus) => void): () => void;
  restart(): Promise<void>;                            // 让主进程重新启动 Host；只在 Host 已退出时有效
}

export type HostStatus =
  | { state: "starting" }
  | { state: "running" }                               // 进程在运行（不表示握手已完成）
  | { state: "exited"; code: number | null; failure?: StartFailure };   // failure 是 Host 发来的 host/startFailed

export const name = "connection";
export function apply(ctx: Context, link: ConnectionLink): Promise<void>;
```

- 没有导出 `Config` 的插件，`apply` 收到的就是挂载时传入的那个对象，Cordis 不复制也不校验它（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。
- `apply` 是异步的：握手成功后才提供 `ctx.host` 并返回；握手失败时抛错，装配的结果是失败。过程见[启动时的握手](#启动时的握手)。

本插件要求 `apps/desktop`（preload 与主进程）做到下面几条，实现在 [`apps/desktop`](../../../apps/desktop/README.md)：

| 接口 | 要求 |
|---|---|
| `connect()` | Host 的状态是 `running` 时，每调用一次交付一个新端口，只交付一个：preload 用 `window.postMessage("sokami:host-port", window.location.origin, [port])` 转交。状态不是 `running` 时什么也不做 |
| 端口 | 交到页面之前没有被 `start()` 过，上面没有挂过监听 |
| `onStatus(listener)` | Host 进程状态的每一次变化按发生的先后各报告一次，只报告变化。`running` 在此后的 `connect()` 会被受理时才报告；`exited` 在进程确实退出之后才报告，Host 报告过启动失败时带上 `failure` |
| `status()` | 返回主进程此刻记录的状态 |
| `restart()` | 只在状态是 `exited` 时受理；受理后依次报告 `starting`、`running`，Promise 在报告 `starting` 之后兑现。没有受理时（状态不是 `exited`、应用正在退出）什么也不做并照常兑现；启动进程本身抛错时拒绝（[Host 进程](../../../apps/desktop/README.md#host-进程)）。本插件原样转交 |

## 服务

`ctx.host` 的全部成员如下。握手成功之前它不存在；**提供之后不因断开而撤销**，断开只反映在状态源上：撤销服务会让依赖它的插件全部卸载，界面消失、视图状态丢失，提示条也无处显示。

```ts
import type { MethodName, NotificationName, ParamsOf, PayloadOf, ResultOf } from "@sokami/contracts";
import type { Source } from "@sokami/store";

export interface HostService {
  request<M extends MethodName>(method: M, params: ParamsOf<M>, options?: { signal?: AbortSignal }): Promise<ResultOf<M>>;
  onNotification<N extends NotificationName>(name: N, listener: (payload: PayloadOf<N>) => void): () => void;
  onConnected(listener: () => void | Promise<void>): () => void;
  readonly connection: Source<ConnectionState>;
  readonly plugins: readonly string[];
  restart(): Promise<void>;
}

export type ConnectionState =
  | { state: "connected" }
  | { state: "reconnecting" }
  | { state: "disconnected"; reason: DisconnectReason };

export type DisconnectReason =
  | { kind: "host_exited"; code: number | null; failure?: StartFailure }
  | { kind: "connection_closed" }
  | { kind: "handshake_failed"; code?: string; message: string };

declare module "@deepseek-ai/cordis" {
  interface Context {
    host: HostService;
  }
}
```

### request

`request(method, params, { signal })` 向 Host 发一个请求，返回它的结果。

| 情况 | 结果 |
|---|---|
| 状态不是 `connected` | 不发出请求，以 `RpcError` 拒绝：`code` 为 `-32000`，`data.code` 为 `protocol.connection_closed` |
| 发出时 `signal` 已经中止 | 不发出请求，以 `protocol.request_cancelled` 拒绝 |
| Host 返回结果 | 以结果兑现，不校验 |
| Host 返回错误 | 以 `RpcError` 拒绝，`code`、`message`、`data` 与 Host 发来的相同 |
| 等待期间 `signal` 中止 | 向 Host 发 `$/cancelRequest`，请求继续等响应：方法响应取消时以 `protocol.request_cancelled` 拒绝，不响应时照常以结果兑现（[取消](../../../docs/subsystems/protocol.md#取消)） |
| 等待期间连接结束 | 以 `protocol.connection_closed` 拒绝 |

- 表里的情况从上到下判断：状态不是 `connected` 时，即使 `signal` 已经中止，得到的也是 `protocol.connection_closed`。
- 状态是 `connected` 时，请求原样转给当前连接的 [`request`](../../../packages/rpc/README.md#request)，后四行就是它的行为。
- 没有超时，本插件不加时限：请求只有三种结局，即响应、Host 响应了取消、连接结束（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）。
- `request` 不同步抛错，所有失败都经返回的 Promise。
- 失败都是 `@sokami/rpc` 的 `RpcError`。调用方用同一个包的 `businessCode(error)` 取出 `data.code` 再分支；`protocol.connection_closed` 只说明没有等到响应，含义见[连接](../../../docs/subsystems/protocol.md#连接)。
- `method` 只能是 `Methods` 里登记过的名字，`params` 与返回值的类型由它推出。Host 插件在自己的 `protocol.ts` 里用声明合并登记方法（[类型登记](../../../packages/contracts/README.md#协议版本与类型登记)），所以调用方要 `import type` 对应的 `@sokami/host-<name>/protocol`，方法名才出现在类型里。
- 断开期间的请求不排队，重连之后也不重发。
- 请求不随调用方插件的卸载而取消。调用方需要时自己传 `signal`，在清理函数里中止。

### onNotification

`onNotification(name, listener)` 登记一个通知的监听，返回撤销函数。

- 登记挂在调用方身上：实现是 `return this.ctx.effect(() => 清理函数)`，调用方插件卸载时自动撤销，也可以提前调用返回的函数。撤销函数重复调用没有效果。
- 同一个通知名可以有多个监听，按登记的先后调用。
- 收到一条通知时，本插件在处理下一条消息之前同步调用这个名字下的全部监听，所以监听看到的顺序就是 Host 发出的顺序。监听的返回值被忽略；监听里要做异步的事时自己安排，分发不等它。
- 消息按到达的先后逐条处理。Host 在一次请求的响应之前发出的通知（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)），它的监听在这次 `request` 的 Promise 兑现之前调用完，所以 `await ctx.host.request(…)` 之后的代码看到的客户端模型已经并入了这些通知。这一条依赖 `vscode-jsonrpc` 逐条分发消息的方式，见[验证过的行为](#验证过的行为)，并有测试。
- 一个监听抛错时记一条 `error`（`notification listener failed`，带通知名、登记它的插件的 `name`、异常），其余监听照常调用。
- 没有监听的通知被丢弃，不记日志。载荷不校验。
- 订阅表属于本插件，不属于某一条连接：重连之后原来的登记仍然有效，不用重新登记。Host 一侧按连接保存的订阅（`session/subscribe` 这一类）随旧连接一起清掉了，由拥有它的客户端模型在 [`onConnected`](#onconnected) 的监听里重新发起。

### connection

`ctx.host.connection` 是连接状态的源（[`Source`](../../../packages/store/README.md#source)），快照是 `ConnectionState`。

| `state` | 含义 | 这时的 `request` |
|---|---|---|
| `connected` | 握手完成，连接可用 | 发出 |
| `reconnecting` | 新的 Host 进程正在启动，或已经调用 `bridge.connect()` 请求新端口而握手还没有结果 | 立即以 `protocol.connection_closed` 拒绝 |
| `disconnected` | 没有可用的连接，也没有进行中的握手；`reason` 是原因 | 同上 |

| `reason.kind` | 何时 | 其余字段 |
|---|---|---|
| `host_exited` | 主进程报告 Host 的状态是 `exited` | `code` 与 `failure` 原样取自那次 `HostStatus` |
| `connection_closed` | Host 的状态仍是 `running`，连接却结束了（传输报错，或 Host 关闭了这条连接） | 无 |
| `handshake_failed` | 重连时 `initialize` 返回了错误 | `code` 是错误的 `data.code`（例如 `protocol.version_mismatch`），错误不带它时没有这个字段；`message` 是错误的 `message` |

- `ctx.host` 在第一次握手成功时才出现，所以这个源的第一个快照是 `{ state: "connected" }`。
- 通知方式是 `"sync"`：订阅者在状态变化的那个同步步骤里被调用。主进程报告 Host 退出时，本插件先换快照、再关闭连接，所以被拒绝的请求的后续处理运行时，快照已经是 `disconnected`。连接自己先结束的那种情况（`connection_closed`）没有这个先后。
- 每次变化换一个新的快照对象。连续两次 `disconnected`（例如重新启动的 Host 又退出了）也各是一个对象，订阅者两次都被通知。
- 状态的转换见[断开](#断开)与[重连](#重连)。

### onConnected

`onConnected(listener)` 登记“连接可用”的监听，返回撤销函数。客户端模型用它取初始数据，并在每次重连之后重新读取（[客户端模型的规则](../../../docs/subsystems/desktop-gui.md#store-与客户端模型)）。

- 登记时状态是 `connected`：在 `onConnected` 返回之前同步调用一次 `listener`。
- 登记时状态不是 `connected`：不调用，等下一次握手成功。
- 之后每次握手成功都调用一次。调用时 `plugins` 已经换成新值、快照已经是 `connected`，监听里可以直接发请求。
- 监听按登记的先后同步调用。一个监听抛错，或它返回的 Promise 被拒绝时，记一条 `error`（`connected listener failed`，带插件的 `name` 和异常），其余监听照常调用。拒绝的原因是 `protocol.connection_closed` 时不记：连接在读取途中又断了，状态源已经反映。
- 监听里的请求因为连接再次断开而失败时不用重试，下一次连上时监听会再被调用。
- 登记挂在调用方身上，与 `onNotification` 相同。

客户端模型先登记通知、再登记 `onConnected`，一条代码路径同时覆盖初次读取和重连后的读取：

```ts
// 示意：一个客户端模型的 apply 里
ctx.host.onNotification("project/updated", ({ project }) => projects.update((list) => upsert(list, project)));
ctx.host.onConnected(async () => {
  const { projects: list } = await ctx.host.request("project/list", {});
  projects.set(list);
});
```

### restart

`restart()` 把调用转给 `bridge.restart()` 并返回它的 Promise，让主进程重新启动 Host。

- 它只在 Host 已退出时有效，也就是快照是 `disconnected` 且 `reason.kind` 是 `host_exited` 的时候。其他时候调用的结果由主进程决定，本插件不预先判断。
- 它自己不改状态源。之后的变化都来自主进程报告的 Host 状态，顺序见[重连](#重连)。
- 本插件从不自己调用它：没有自动重启，只有用户点“重新启动”时桌面 [`shell`](../shell/README.md) 才调用。

### plugins

`ctx.host.plugins` 是最近一次握手成功时 Host 返回的 `result.plugins`：Host 一侧已就绪的插件的 `id`。桌面插件据此判断对应的 Host 能力在不在。

- 断开期间保持上一次的值。
- 每次握手成功换成一个新的只读数组，在 `onConnected` 的监听被调用之前换好。
- Host 重新启动后这组 `id` 可以与之前不同（用户补丁在两次启动之间改过）。按它决定行为的插件在 `onConnected` 的监听里判断，不只在 `apply` 里判断一次。

## 连接的过程

每调用一次 `bridge.connect()` 算一次连接尝试，同一时刻至多有一次尝试、至多有一条连接。

### 启动时的握手

`apply` 依次做下面几步：

1. 在 `window` 上挂 `message` 监听，见[端口的接收](#端口的接收)。
2. 调用 `bridge.onStatus(listener)` 订阅 Host 进程的状态。
3. 等 `bridge.status()` 给出当前状态。它兑现之前已经收到过 `onStatus` 的报告时，以报告为准，丢弃这次的结果。
4. 状态是 `starting`：等下一次报告。状态是 `running`：调用 `bridge.connect()`。状态是 `exited`：`apply` 失败。
5. 端口到达后，用 `@sokami/rpc/browser` 的 `portTransport(port)` 与 `createConnection(transport, { onNotification })` 建立连接，发出 `initialize`，参数是 `{ protocolVersion: PROTOCOL_VERSION, client: { name: "sokami-desktop", version: link.appVersion } }`。
6. `initialize` 兑现：记下 `result.plugins`，状态源的初值是 `connected`，构造 `Service` 子类 `HostService`（`new HostService(ctx, …)`，构造函数里 `super(ctx, "host")`）；记一条 `info`（`host connected`，带 `hostVersion`、`protocolVersion`、插件的个数）。`apply` 返回，服务 `host` 在这一刻出现（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。

- `apply` 返回之前 `ctx.host` 不存在，依赖它的插件停在 `PENDING`，渲染入口显示启动视图。
- Host 的装配有了结果并且成功之后才回应 `initialize`（[握手](../../../docs/subsystems/protocol.md#握手)），所以第 5 步等多久取决于 Host 的启动。本插件不设时限；“30 秒内装配没有结果”由渲染入口判断。
- 连接不带 `onRequest`：Host 发来的请求一律得到 `-32601`。v0.1 里 Host 不向 GUI 发请求。

`apply` 失败的情况：

| 情况 | `apply` 抛出的 |
|---|---|
| `initialize` 返回错误：`protocol.version_mismatch`、`protocol.shutting_down`，或参数校验失败的 `-32602` | Host 返回的 `RpcError`，原样 |
| 握手完成之前主进程报告 `exited`，包括第 3 步取到的就是 `exited` | `RpcError`：`code` 为 `-32000`，`data.code` 为 `protocol.connection_closed` |
| 握手完成之前连接结束 | 同上 |
| `bridge.status()` 被主进程拒绝 | 它的错误，原样 |

- 抛出之前本插件撤掉两处监听，关闭已经建立的连接；之后它不再做任何事，不重试。
- 渲染入口把装配失败显示成启动失败视图。Host 已退出时，视图上的原因取自入口自己从 `bridge` 读到的 `HostStatus`（`failure` 与退出码），不取自本插件抛出的错误。

### 端口的接收

端口经 `window` 的 `message` 事件到达。监听在第一次调用 `connect()` 之前挂好，插件卸载时才撤掉。

- 只接受同时满足四条的消息：`event.origin === window.location.origin`、`event.source === window`、`event.data === "sokami:host-port"`、`event.ports.length === 1`。其余的消息不理会，也不记日志。
- 端口到达时本插件正在等它（已经调用 `connect()`、还没有收到端口）：接下它，开始握手。
- 端口到达时本插件没有在等（Host 在 `connect()` 之后、端口到达之前退出了）：调用 `port.close()`，记一条 `debug`（`unexpected host port`）。
- 本插件不对端口调用 `start()`，不在上面挂监听，直接交给 `portTransport`（[传输](../../../packages/rpc/README.md#传输)）。

### 断开

连接可用之后，下面两种情况让它断开。本插件不靠端口事件判断 Host 是否还在：浏览器的 `MessagePort` 在对端消失时不可靠地报告关闭，Host 退出由主进程告知。

| 事件 | 本插件做什么 | 快照 |
|---|---|---|
| 主进程报告 `exited` | 换快照；对当前连接调用 `close()`；记一条 `warn`（`host exited`，带 `code`，有 `failure` 时带它的 `kind` 与 `message`） | `disconnected`，`reason.kind` 是 `host_exited` |
| 当前连接的 `closed` 兑现，而不是本插件关的 | 换快照；记一条 `error`（`host connection closed`） | `disconnected`，`reason.kind` 是 `connection_closed` |

- 连接结束时，未完成的请求全部以 `protocol.connection_closed` 拒绝（[连接结束](../../../packages/rpc/README.md#连接结束)）；此后的 `request` 立即以同一个错误拒绝。
- 快照已经是 `connection_closed` 的 `disconnected`、随后主进程报告 `exited` 时，`reason` 换成 `host_exited`。
- 通知的订阅表和 `onConnected` 的监听表不动。

### 重连

主进程报告 `starting` 或 `running`，而本插件既没有连接、也没有进行中的尝试时，开始重连：快照从 `starting` 起就是 `reconnecting`，界面从用户点“重新启动”的那一刻就显示正在重新连接，不会在进程起来之前再给出一次“重新启动”；端口到 `running` 才请求。一次完整的重新启动：

| 发生了什么 | 主进程报告 | 本插件做什么 | 快照 |
|---|---|---|---|
| Host 进程退出 | `exited` | 关闭连接 | `disconnected`（`host_exited`） |
| 用户点“重新启动” | 无 | `bridge.restart()` | 不变 |
| 新的 Host 进程在启动 | `starting` | 无 | `reconnecting` |
| 新的 Host 进程在运行 | `running` | `bridge.connect()` | 不变 |
| 端口到达 | 无 | 建立新连接，发 `initialize` | 不变 |
| Host 装配成功并回应 | 无 | 换 `plugins`；记 `info`（`host connected`）；调用 `onConnected` 的监听 | `connected` |

- `initialize` 返回错误：关闭这条连接，快照变为 `disconnected`，`reason.kind` 是 `handshake_failed`，记一条 `error`（`host handshake failed`，带 `code` 与 `message`）。本插件停在这里，不重试，直到主进程下一次报告 `running`。
- 握手期间主进程报告 `exited`：按[断开](#断开)的第一行处理，`reason.kind` 是 `host_exited`。被关闭的那次 `initialize` 随后以 `protocol.connection_closed` 失败，这个结果被丢弃，不会把 `reason` 改成 `handshake_failed`。
- 握手的结果和 `closed` 到达时，本插件先核对它们是否属于当前的尝试，不属于的一律丢弃。
- 重连没有时限。新的 Host 装配成功之前 `initialize` 一直等待，快照停在 `reconnecting`；Host 装配失败时主进程结束它并报告 `exited`，快照变为带 `failure` 的 `disconnected`。
- 重连成功后，各客户端模型在自己的 `onConnected` 监听里重新读取、重新订阅，和页面刚加载时一样。断开期间 Host 发出的通知不会补发。
- 快照是 `connection_closed` 的 `disconnected` 时，Host 的状态没有变化，所以不会触发重连，见[限制与后续](#限制与后续)。

## 界面

无。本插件不渲染任何东西，不往插槽注册，不注册命令。它的状态在界面上的结果由别处渲染：

| 看得见的结果 | 谁渲染 | 依据 |
|---|---|---|
| 启动视图、启动失败视图 | 渲染入口（[`apps/desktop`](../../../apps/desktop/README.md)） | 装配的结果（含本插件 `apply` 的失败）、入口自己读到的 `HostStatus` |
| 断开时的提示条：“重新启动”（Host 已退出）或“重新加载”（连接意外结束、重新握手失败） | 桌面 [`shell`](../shell/README.md) | `ctx.host.connection` 的快照；“重新启动”调用 `ctx.host.restart()` |
| 一次操作失败的原因 | 发起操作的桌面插件 | `request` 拒绝时 `RpcError` 的 `data.code` |

## 状态

本插件拥有的状态全部在内存里，挂在 `apply` 的闭包和服务实例上，页面重新加载后从头建立。它不保存业务数据，不写设置键，不落盘。

| 状态 | 形式 | 说明 |
|---|---|---|
| 连接状态 | `Source<ConnectionState>`，用 [`createStore`](../../../packages/store/README.md#createstore) 建，`notify` 为 `"sync"` | 本插件唯一对外的源 |
| 当前连接 | `@sokami/rpc` 的 `Connection`，或没有 | 只在 `connected` 与握手期间存在 |
| `plugins` | 只读数组 | 最近一次握手的结果 |
| 通知的订阅表 | 通知名到监听列表的映射，每项记着登记它的插件的 `name` | 跨连接保留 |
| `onConnected` 的监听表 | 列表，每项记着登记它的插件的 `name` | 跨连接保留 |
| Host 进程最近一次的状态 | `HostStatus` | 来自 `bridge` |
| 当前尝试的序号 | 整数 | 用来丢弃过期的握手结果与 `closed` |

本插件拥有三项资源：`window` 的 `message` 监听、`bridge.onStatus` 的订阅、当前连接。它们在同一个清理函数里依次释放：撤掉两处监听，对当前连接调用 `close()`，等它的 `closed` 兑现。`ctx.host` 只在本插件卸载时随之撤销。

## 配置

无。本插件不导出 `Config`，`apply` 的第二个参数是[挂载](#挂载)一节的 `ConnectionLink`；没有设置键。

## 验证过的行为

本插件提供服务的方式依赖 Cordis 的下面几条行为，它们在 `@deepseek-ai/cordis` 4.1.0、Node 26.13.1 上实际运行过：

- 异步的 `apply` 在等待之后直接构造 `Service` 子类。`apply` 兑现之前 `ctx.get("host")` 是 `undefined`，`inject` 里写了 `host` 的插件是 `PENDING`，本插件是 `LOADING`；兑现之后本插件是 `ACTIVE`，服务出现，依赖它的插件随后启动。构造之后 `apply` 被拒绝时服务不出现。
- 这样提供的服务，方法里的 `this.ctx.fiber.name` 是调用方插件的 `name`。
- 服务实例上的数据属性每次读到的是同一个对象，所以 `ctx.host.connection` 是一个稳定的源。
- 没有导出 `Config` 时，`apply` 的第二个参数与挂载时传入的是同一个对象。
- 异步的 `apply` 抛错后 fiber 是 `FAILED`，等待这个 fiber 得到的是同一个错误。

通知与响应的先后在 `vscode-jsonrpc` 10.0.0、Node 26.13.1 上实际运行过，用的是 `vscode-jsonrpc/node` 和 `node:worker_threads` 的 `MessageChannel`：

- 处理函数在返回之前发出的通知，对端的通知监听先于这次请求的 Promise 兑现被调用。同步的处理函数、`async` 的处理函数、响应之前连续 20 条通知，结果相同。

读源码确认的：`vscode-jsonrpc/browser` 与 `vscode-jsonrpc/node` 调用同一个 `common/api` 的 `createMessageConnection`，消息的逐条分发在 `common/connection.js` 里，两个入口的差别在计时器的实现。页面里的先后实现时再确认一次。

连接一层的其他行为见 [`@sokami/rpc` 验证过的行为](../../../packages/rpc/README.md#验证过的行为)。

## 测试

握手、断开、重连是纯逻辑，有针对性测试（[测试](../../../docs/testing.md)）。为了能在 Node 里测试，代码分成四个文件：`vscode-jsonrpc/browser` 在 Node 里加载不了，所以只有 `src/index.ts` 导入 `@sokami/rpc/browser`，连接的建立由它传给别的文件。

| 文件 | 内容 | 依赖 |
|---|---|---|
| `src/client.ts` | Host 状态的处理、连接尝试、握手、订阅表、状态源 | `@sokami/rpc` 的 `"."`、`@sokami/store`、`@sokami/contracts` |
| `src/service.ts` | `HostService`：把 `client.ts` 接成 Cordis 的服务，登记时取调用方的 `name` 并用 `this.ctx.effect` 挂上撤销 | Cordis |
| `src/port.ts` | `window` 的 `message` 监听与四项核对 | DOM |
| `src/index.ts` | `name`、`apply`；把 `link.bridge`、`port.ts`、`@sokami/rpc/browser` 的 `createConnection` 与 `portTransport` 接到 `client.ts`，握手成功后挂载 `HostService` | Cordis、`@sokami/rpc/browser` |

```ts
// 示意：src/client.ts 的入口
export interface ClientOptions {
  appVersion: string;
  bridge: ConnectionBridge;
  onTransport(listener: (transport: Transport) => boolean): () => void;   // 端口到达；监听返回 false 表示没有在等，index.ts 随即关闭端口
  createConnection(transport: Transport, options?: ConnectionOptions): Connection;
  logger: Logger;                                                      // ctx.logger
}
```

测试覆盖 `src/client.ts` 与 `src/service.ts`，用一个假的 `ConnectionBridge`（由测试给出 `status()` 的结果、触发 `onStatus`、记录 `connect()` 与 `restart()` 的调用）和内存里的一对传输；传输的另一端用 `@sokami/rpc/node` 的 `createConnection` 扮演 Host。覆盖：

- 启动：状态是 `running` 时调用一次 `connect()`；状态是 `starting` 时不调用，报告 `running` 之后才调用；`status()` 兑现之前到达的报告优先。
- `initialize` 的参数；成功后 `plugins` 与快照的值。
- `apply` 失败的三种情况各抛出什么；失败之后假桥上的监听已撤掉、连接已关闭。
- 断开：未完成的请求以 `protocol.connection_closed` 拒绝；之后的请求立即被拒绝，对端没有收到；由报告 `exited` 引起的断开里，拒绝的后续处理运行时快照已经是 `disconnected`。
- 重连：快照依次是 `disconnected`、`reconnecting`、`connected`；`onConnected` 的监听被调用，其中的请求走新连接；原来登记的通知监听在新连接上照常收到通知。
- 重连时握手失败停在 `handshake_failed`；握手期间报告 `exited` 时 `reason.kind` 是 `host_exited`；没有在等时到达的传输被拒收（监听返回 `false`）。
- 通知按到达顺序分发；对端在响应之前发出的通知，监听先于这次请求的兑现被调用；一个监听抛错不影响其余；撤销之后不再收到；调用方插件卸载时登记自动撤销。
- `onConnected`：登记时已连接则同步调用一次；以 `protocol.connection_closed` 拒绝时不记日志。
- `request`：发出时 `signal` 已中止；等待期间中止后对端收到取消。

`src/port.ts` 与 `src/index.ts` 的接线不在 Node 的测试里，靠人工操作确认：启动应用；结束 Host 进程，看到提示条，点“重新启动”，界面恢复且数据重新读出。

## 限制与后续

- Host 仍在运行而连接结束（`reason.kind` 是 `connection_closed`）只在出现缺陷时发生，本插件不自动重连，这时 `restart()` 也无效。桌面 [`shell`](../shell/README.md) 的提示条在这种情况和 `handshake_failed` 时给出“重新加载”：这个窗口的页面重新加载，从头握手。
- 断开期间的请求不排队、不重发。一次没有等到响应的写操作可能已经被 Host 执行，以重连后重新读到的数据为准。
- Host 进程还在、但不再处理消息时，请求一直等待，本插件不检测这种情况（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）。
- 重新启动之后的握手同样没有时限（启动时有渲染入口的 30 秒，这里没有）：新的 Host 装配卡住时快照停在 `reconnecting`，提示条一直显示正在重新连接。Host 装配失败不属于这种情况，主进程会报告 `exited`。
- 一个页面只有一条 GUI 连接。
- `event.source === window` 这一项核对取自 Electron 文档里从 preload 向页面转交端口的写法；在应用里成立（握手完成）。

### v0.2 起

v0.2 的操作确认不需要 Host 向 GUI 发请求：确认请求是全局对象，用通知和方法（[提案](../../../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md#确认请求)）。连接仍然不带 `onRequest`，`ctx.host` 不增加登记请求处理函数的方法。
