# @sokami/rpc

JSON-RPC 2.0 连接的实现：把一条传输（MessagePort 或 stdio）包成能发请求、发通知、登记处理函数的连接，并负责错误对象的编解码。底层是 `vscode-jsonrpc` 10.0.0。它不认识任何业务方法；方法名与参数的类型由使用它的插件加上。

- 使用者：Host 插件 [`rpc`](../../plugins/host/rpc/README.md)（GUI 连接）与 [`platform`](../../plugins/host/platform/README.md)（平台连接）；桌面插件 [`connection`](../../plugins/desktop/connection/README.md)；`apps/host` 与 `apps/desktop` 的主进程（建立传输）。其他插件不直接用它，用 `ctx.rpc`、`ctx.host`、`ctx.platform`。
- 依赖：`vscode-jsonrpc` 10.0.0、[`@sokami/contracts`](../contracts/README.md)。不依赖 `electron`、Cordis、Zod。
- 协议的规则（握手、错误、取消、订阅）在[通信协议](../../docs/subsystems/protocol.md)；本页是连接这一层的接口和它保证的行为。

## 入口

包有四个入口。`vscode-jsonrpc` 的包根入口建出的连接不能直接使用，Node 与浏览器各有自己的入口，所以本包也分开：

| 入口 | 内容 | 谁用 |
|---|---|---|
| `"."` | 类型（`Transport`、`Connection`）、`RpcError`、错误的编解码。不带运行时的连接实现，Host 与桌面两个程序都能导入 | 所有使用者 |
| `"./node"` | `createConnection`（基于 `vscode-jsonrpc/node`）、`portTransport`（Electron 的 `MessagePortMain`） | `apps/host`、主进程、Host 插件 `rpc` 与 `platform` |
| `"./browser"` | `createConnection`（基于 `vscode-jsonrpc/browser`）、`portTransport`（浏览器的 `MessagePort`） | 桌面插件 `connection` |
| `"./testing"` | `memoryTransportPair()`：同进程里连通的一对传输；`memoryPortPair()`：连通的一对端口本身。依赖 `node:worker_threads` | 只有测试文件 |

连接的包装逻辑只有一份，在 `src/connection.ts`，两个入口各自把对应的 `createMessageConnection` 传给它。

## 接口

```ts
// "."
import type { MessageReader, MessageWriter } from "vscode-jsonrpc";
import type { JsonObject, SokamiError } from "@sokami/contracts";

export interface Transport {
  readonly reader: MessageReader;
  readonly writer: MessageWriter;
  close(): void;                                     // 关闭底层的端口；重复调用没有效果
}

export interface RpcErrorData {
  code?: string;                                     // 业务错误码，形如 session.not_found
  details?: JsonObject;
  issues?: { path: string; message: string }[];      // 只在 -32602 里
}

export class RpcError extends Error {
  readonly code: number;                             // JSON-RPC 的错误码
  readonly data: RpcErrorData | undefined;
  constructor(code: number, message: string, data?: RpcErrorData);
}

export const RPC_CODE = {
  methodNotFound: -32601,
  invalidParams: -32602,
  internalError: -32603,
  application: -32000,
} as const;
export const CONNECTION_CLOSED = "protocol.connection_closed";
export const REQUEST_CANCELLED = "protocol.request_cancelled";

export function isRpcError(value: unknown): value is RpcError;
export function toRpcError(error: unknown): RpcError;
export function businessCode(error: unknown): string | undefined;
export function isDisconnectedError(error: unknown): boolean;
export function rpcErrorText(error: unknown, options?: { readonly includeIssues?: boolean }): string;

export type RequestHandler = (method: string, params: unknown, signal: AbortSignal) => unknown;
export type NotificationHandler = (method: string, params: unknown) => void;

export interface Connection {
  request(method: string, params: unknown, options?: { signal?: AbortSignal }): Promise<unknown>;
  notify(method: string, params: unknown): void;
  readonly closed: Promise<void>;
  close(): void;
}

export interface ConnectionOptions {
  onRequest?: RequestHandler;
  onNotification?: NotificationHandler;
}

// "./node" 与 "./browser" 各自导出
export function createConnection(transport: Transport, options?: ConnectionOptions): Connection;
export function portTransport(port: PortLike): Transport;      // "./node"
export function portTransport(port: MessagePort): Transport;   // "./browser"

// "./testing"：只给测试文件导入
export function memoryTransportPair(): [Transport, Transport];
export function memoryPortPair(): [PortLike, PortLike];
```

`Transport.close()` 关闭底层的端口。建立了连接的传输由 `Connection.close()` 关闭（它先结束连接，再调用 `transport.close()`）；还没有建立连接的传输由拿着它的一方直接调用，例如 Host 入口丢弃一条不该到达的 `client` 消息带来的端口。对端因此看到端口关闭。

`memoryTransportPair()` 给出同一个进程里互相连通的一对传输，用 `node:worker_threads` 的 `MessageChannel` 实现：消息经结构化克隆、异步送达、有序，一端 `close()` 后另一端看到关闭，与真实的端口一致。它是全仓唯一共用的测试设施：五个单元（本包、Host 的 `platform` 与 `rpc`、`apps/host`、`apps/desktop` 的主进程、桌面的 `connection`）的测试都要一对连通的传输，各抄一份会让它们与真实端口的差别各不相同。`memoryPortPair()` 给出同样连通、还没有 `start()` 的一对 `PortLike`，给自己建通道、自己包装端口的被测代码用（`apps/desktop` 的 Host 监管）。产品代码不导入 `"./testing"`。

### createConnection

建立连接并立刻开始收发。`onRequest` 与 `onNotification` 各是一个总入口：收到的每个请求、每条通知都交给它，由使用者自己按方法名分发（Host 的 `rpc` 查自己的登记表，桌面的 `connection` 查订阅表）。

- 没有给 `onRequest` 的连接，对收到的任何请求回应 `-32601`。v0.1 里 GUI 一侧就是这样：Host 不向 GUI 发请求。
- `$/cancelRequest` 由 `vscode-jsonrpc` 自己处理，不会到达 `onNotification`。

### request

`request(method, params, { signal })` 发出请求，返回对端的结果。

| 情况 | 结果 |
|---|---|
| 对端返回结果 | 以结果兑现。结果不校验 |
| 对端返回错误 | 以 `RpcError` 拒绝，`code`、`message`、`data` 与对端发来的相同 |
| `signal` 中止 | 向对端发 `$/cancelRequest`。**请求不会因此立刻结束**：它仍然等对端的响应。对端的处理函数响应取消时，以对端返回的错误拒绝；不响应时照常以结果兑现 |
| 发出时 `signal` 已经中止 | 不发出请求，以 `RpcError` 拒绝：`code` 为 `-32000`，`data.code` 为 `protocol.request_cancelled` |
| 连接已经结束，或在等待期间结束 | 以 `RpcError` 拒绝：`code` 为 `-32000`，`data.code` 为 `protocol.connection_closed` |

- `request` 不同步抛错，所有失败都经返回的 Promise。
- 没有超时。请求只有三种结局：响应、对端响应了取消、连接结束（[请求与通知](../../docs/subsystems/protocol.md#请求与通知)）。
- `protocol.connection_closed` 和“发出时已经中止”的 `protocol.request_cancelled` 是本包在本地产生的，形式与对端返回的业务错误相同，调用方照样按 `data.code` 分支。这两个字符串只在本包定义（`CONNECTION_CLOSED`、`REQUEST_CANCELLED`）；Host 的 `rpc` 在自己的 `ProtocolErrorCode` 里引用这两个常量，不另写一遍。其余的 `protocol.*` 错误码由 Host 的 `rpc` 定义和产生。`vscode-jsonrpc` 在连接结束时不会自己拒绝未完成的请求，本包在连接结束时把它们全部拒绝。

### notify

`notify(method, params)` 发一条通知，不等待。

- 写出是同步的：调用返回时消息已经交给传输。连续调用的顺序就是对端收到的顺序。
- 连接已经结束时什么也不做。通知是“已经发生的事”的告知，发不出去不是调用方要处理的错误。

### 处理请求

收到请求时调用 `onRequest(method, params, signal)`：

| `onRequest` 的结果 | 发给对端的 |
|---|---|
| 返回一个值，或返回的 Promise 兑现 | 结果 |
| 抛出或拒绝 `RpcError` | 它的 `code`、`message`、`data` |
| 抛出或拒绝 `SokamiError` | `-32000`，`message` 原样，`data` 为 `{ code, details }` |
| 抛出或拒绝别的东西 | `-32603`，`message` 固定为 `Internal error`，没有 `data` |

- 最后一行是本包必须自己做的：`vscode-jsonrpc` 的默认行为是把异常的 `message` 拼进错误发给对端（`Request <方法> failed with message: …`），会把内部细节带出进程。本包在把结果交给它之前先用 `toRpcError` 转换，不让普通的异常到达它。
- 本包不记日志、不脱敏。使用者在自己的 `onRequest` 里先接住错误：Host 的 `rpc` 在那里记录 `-32603` 的原因，并对 `message` 与 `details` 脱敏。
- `signal` 在对端发来 `$/cancelRequest` 时中止。处理函数不理会它也可以，请求照常完成。连接结束时 `signal` 不会自动中止，由使用者在 `closed` 之后自己中止还在运行的处理（Host 的 `rpc` 这样做）。
- 处理函数并发执行：收到下一个请求时不等上一个结束，响应的顺序取决于各自完成的先后。

### 顺序的保证

订阅的正确性依赖下面两条（[会话的订阅](../../docs/subsystems/sessions.md#订阅)），所以它们是本包的契约，有测试：

- 处理函数在返回之前发出的通知，先于这次请求的响应到达对端。同步返回与 `async` 处理函数都一样。
- 同步返回的处理函数，它的响应在同一轮事件循环的微任务阶段写出：在这次返回之后、下一轮事件循环（I/O、`setImmediate`、定时器）之前。所以响应一定先于此后由别的事件引起的通知。处理函数返回之后在微任务里发出的通知仍然会先于响应，使用者不这样做。

### 连接结束

连接在下面任何一种情况发生时结束，`closed` 随之兑现，只兑现一次：

- 调用了 `close()`。它同时关闭传输。
- 传输报告关闭（`MessagePortMain` 的 `close` 事件）。
- 传输报告错误。

结束时未完成的请求全部以 `protocol.connection_closed` 拒绝；之后的 `request` 立刻以同一个错误拒绝，`notify` 什么也不做。连接不重连，要重新连接就用新的传输建一条新连接。

浏览器的 `MessagePort` 在对端消失时不可靠地报告关闭，所以桌面的 `connection` 不靠端口判断 Host 是否还在：主进程告诉它 Host 退出了，它调用 `close()`。

### 错误的编解码

- `toRpcError(error)`：`RpcError` 原样返回；`SokamiError` 转成 `-32000` 加 `data: { code, details }`；其余转成 `-32603`、`Internal error`。它是纯函数。
- `businessCode(error)`：`error` 是 `RpcError` 且带 `data.code` 时返回它，否则返回 `undefined`。界面按它选文案。
- 使用者需要协议层的错误时直接构造：`new RpcError(RPC_CODE.methodNotFound, "Method not found: x")`、`new RpcError(RPC_CODE.invalidParams, "Invalid params", { issues })`。

### 传输

| 函数 | 传输 | 消息的形式 |
|---|---|---|
| `"./node"` 的 `portTransport(port)` | Electron 的 `MessagePortMain`：Host 进程里的两条连接、主进程里平台连接的一端 | JSON-RPC 对象经结构化克隆传递，不序列化成文本、不分帧 |
| `"./browser"` 的 `portTransport(port)` | 浏览器的 `MessagePort`：页面里 GUI 连接的一端 | 同上 |

```ts
// "./node"：结构上与 Electron 的 MessagePortMain 相容，本包因此不依赖 electron 的类型
export interface PortLike {
  on(event: "message", listener: (event: { data: unknown }) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  off(event: "message", listener: (event: { data: unknown }) => void): unknown;
  postMessage(message: unknown): void;
  start(): void;
  close(): void;
}
```

- 端口在挂上 `message` 监听之后才调用 `start()`，由 `portTransport` 的读取器在开始监听时完成。调用方交来的端口不要自己先 `start()`。
- 写入器按调用顺序 `postMessage`，不排队、不合并。
- `"./node"` 的读写器写法取自工具链探针的 `port-transport.ts`，在 Electron 45.3.2 的 `utilityProcess` 里运行过；`"./browser"` 用 `vscode-jsonrpc/browser` 的 `BrowserMessageReader` 与 `BrowserMessageWriter`，在同一个探针的渲染进程里运行过。

## 验证过的行为

本页写的 `vscode-jsonrpc` 10.0.0 的行为在 Node 26 上实际运行过，传输用 `node:worker_threads` 的 `MessageChannel`：

- 处理函数里发出的通知先于响应；同步处理函数的响应在微任务阶段写出，先于 `setImmediate` 里发出的通知。
- 处理函数抛出普通 `Error` 时，对端收到的 `message` 带着异常文本；抛出 `ResponseError` 时 `code`、`message`、`data` 原样送达。
- 没有登记的方法得到 `-32601`。
- 取消：处理函数拿到的取消标记被触发；不理会取消的处理函数照常返回结果。
- 对端关闭端口后，未完成的请求一直挂着，直到调用 `dispose()` 才以 `-32097` 拒绝；之后再发请求抛 `ConnectionError`。
- 同一条连接上的请求按到达顺序开始处理，并发执行。

## 测试

连接的行为有针对性测试，用 `"./testing"` 的 `memoryTransportPair()`（[测试](../../docs/testing.md)）：上面“验证过的行为”各一条；`toRpcError` 的三种输入；`-32603` 的 `message` 固定且不含异常文本；连接结束后未完成的请求与新请求都以 `protocol.connection_closed` 拒绝；`notify` 在连接结束后不抛错。测试只能导入 `"./node"`：`vscode-jsonrpc/browser` 在 Node 里加载不了。

## 限制与后续

- 消息大小不设上限，不分片。
- 没有重连、重发和去重：两种端口都有序、不丢失。
- Android 阶段可能加 stdio 传输：Host 在那里作为子进程运行时，`"./node"` 增加一对流上的分帧（带 `Content-Length` 头的 UTF-8 JSON 文本）和按通道名把一对流分成多个 `Transport` 的函数。是否需要取决于探针的结果（[传输](../../docs/subsystems/protocol.md#传输)）。v0.1 不实现它。
- Host 向 GUI 发请求：连接本身是双向的，但没有使用者。操作审批、澄清问答与 Plan 审阅均用通知和方法（[确认与交互请求](../../docs/subsystems/protocol.md#确认与交互请求)），桌面的 `connection` 不给 `onRequest`。
