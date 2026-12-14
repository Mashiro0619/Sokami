# 通信协议

GUI 与 Host 之间、Host 与平台（桌面上是 Electron 主进程）之间都用 JSON-RPC 2.0。本页定义两条连接共同遵守的规则：握手、命名、请求与通知的语义、订阅、错误、并发修改、取消、传输。每个方法的参数、返回和错误码在所属 Host 插件 README 的“协议”一节，本页不重复。

设计取自 Codex 的 `app-server`（`.references/codex/codex-rs/app-server/README.md`，见[参考项目](../references.md)），两者的异同见[与 Codex 的对照](#与-codex-的对照)。

## 连接

| 连接 | 两端 | 桌面上的传输 | 用途 |
|---|---|---|---|
| GUI 连接 | 一个窗口 ↔ Host | Electron MessagePort，每个窗口一条 | 全部业务调用与通知 |
| 平台连接 | Host ↔ 主进程 | Electron MessagePort，共一条 | Host 请平台加解密凭据、报告启动失败；主进程通知 Host 退出 |

- 两条连接都由主进程建立。主进程为每条连接创建一个 `MessageChannelMain`：一端随进程消息交给 Host；GUI 连接的另一端经 preload 转交给页面，页面拿到的是浏览器的 `MessagePort`；平台连接的另一端留在主进程。建立的步骤见 [apps/desktop](../../apps/desktop/README.md)。
- 默认组合下本地桌面 GUI 仅经主进程交付的 MessagePort 连接 Host，不开启监听端口；仅在用户或无界面启动参数显式启用 [`remote`](../../plugins/host/remote/README.md) 服务后，Host 才按配置监听 HTTP / WebSocket(S) 端口并强制一次性配对码与设备 Bearer 令牌鉴权（见[安全](security.md#主进程与-host)）。
- 连接的实现在 [`@sokami/rpc`](../../packages/rpc/README.md)，底层是 `vscode-jsonrpc`。插件不直接接触它：Host 插件用 [`ctx.rpc`](../../plugins/host/rpc/README.md)，桌面 GUI 插件用 [`ctx.host`](../../plugins/desktop/connection/README.md)，平台连接由 [`ctx.platform`](../../plugins/host/platform/README.md) 封装。
- 一条连接只活一次，不重连。窗口关闭或页面重新加载时端口关闭，连接结束；重新加载后的页面拿到的是一条新连接，要重新握手、重新订阅。
- Host 进程退出由主进程发现并告知各窗口，GUI 不靠端口事件判断 Host 是否还在。Host 不自动重新启动：用户在提示条上点“重新启动”之后，主进程重新启动 Host 并把它的状态报告给各窗口。每个窗口的桌面插件 `connection` 看到 Host 再次运行，向主进程请求一条新的 GUI 连接并在新端口上重新握手，页面不重新加载。握手完成后各客户端模型重新取初始数据、重新订阅，和页面刚加载时走同一条路径（[`ctx.host.onConnected`](../../plugins/desktop/connection/README.md#onconnected)）。
- 连接结束时，Host 取消该连接上未完成的请求（处理函数收到取消信号）并清掉它的订阅。会话、轮次这些业务对象不受影响：窗口关了，运行中的轮次继续运行。
- GUI 一侧，连接结束时还没有收到响应的请求以 `protocol.connection_closed` 失败。这个错误由 GUI 的连接在本地产生，形式与 Host 返回的业务错误相同，调用方照样按 `data.code` 分支。它只说明没有等到响应：请求可能已经被 Host 执行，结果以重新取回的数据为准。

## 握手

GUI 连接建立后的第一条请求必须是 `initialize`。它由 Host 的 [`rpc` 插件](../../plugins/host/rpc/README.md)处理。平台连接没有握手：两端是同一次构建的产物。

```jsonc
// GUI → Host
{ "jsonrpc": "2.0", "id": 1, "method": "initialize",
  "params": { "protocolVersion": 1, "client": { "name": "sokami-desktop", "version": "0.1.0" } } }
// Host → GUI
{ "jsonrpc": "2.0", "id": 1,
  "result": { "protocolVersion": 1, "host": { "version": "0.1.0" }, "plugins": ["logger", "rpc", "platform", "storage", "..."] } }
```

| 字段 | 含义 |
|---|---|
| `params.protocolVersion` | GUI 实现的协议版本，整数。常量 `PROTOCOL_VERSION` 在 `@sokami/contracts` |
| `params.client.name`、`client.version` | GUI 的标识与应用版本，只进日志 |
| `result.protocolVersion` | Host 的协议版本，握手成功时与请求里的相等 |
| `result.host.version` | Host 的应用版本 |
| `result.plugins` | Host 已就绪的插件的 `id`，含入口固定挂载的 `platform` 与 `rpc`。GUI 插件据此判断对应的 Host 能力在不在 |

规则：

- Host 的装配有了结果并且成功之后才回应 `initialize`（判定见[装配的结果](plugins.md#装配的结果)）；在那之前到达的 `initialize` 等待，不报错。这段时间 GUI 显示启动视图。装配失败时这条请求得不到响应：Host 经平台连接把失败报告发给平台（`host/startFailed`），平台随后结束 Host，连接随之结束，窗口显示启动失败视图，原因由主进程转交（见 [apps/desktop](../../apps/desktop/README.md)）。
- 协议不给 `initialize` 规定时限。启动阶段等多久算失败由桌面应用掌握：超过它的时限仍没有响应时显示启动失败视图，原因是后台进程没有响应（时限的数值见 [apps/desktop](../../apps/desktop/README.md)）。
- 两端的 `protocolVersion` 必须相等。不相等时 Host 返回 `-32000`，`data.code` 为 `protocol.version_mismatch`，`data.details` 为 `{ "hostProtocolVersion": 1, "clientProtocolVersion": 2 }`；连接保持未握手状态，GUI 显示启动失败视图。
- `initialize` 成功之前，其他任何请求都返回 `protocol.not_initialized`，处理函数不会被调用；Host 也不在这条连接上发任何通知。
- 握手成功后再次发送 `initialize` 返回 `protocol.already_initialized`，连接状态不变。
- GUI 和 Host 随同一个安装包发布，正常情况下版本不会不一致。这个检查用来发现构建或打包造成的两端不同步，以及 Android 上 Kotlin 一侧的协议实现落后于 Host。
- `PROTOCOL_VERSION` 在协议发生不兼容的变化时加一：删除或改名方法、通知、字段，或改变已有字段的含义。只新增方法、通知或可选字段不加。Host 只接受与自己相等的版本，代码里没有按版本分支的逻辑。

## 命名

- **方法**：`域/动作`，多级用斜杠，每一级小驼峰。`session/list`、`turn/start`、`modelProvider/listRemoteModels`、`platform/credential/encrypt`。`initialize` 是唯一没有域的方法。
- **通知**：同样的形式，用过去式或名词表达已经发生的变化。`session/updated`、`item/started`、`item/delta`、`turn/completed`。
- **`updated` 与 `removed`**：`<对象>/updated` 同时表示新建和修改，载荷是完整的对象，GUI 按 ID 新增或替换；`<对象>/removed` 不带对象的内容，只带它的 ID，必要时加上它所属对象的 ID。没有单独的 `created` 通知。
- 以 `$/` 开头的方法名留给 JSON-RPC 库（`$/cancelRequest`），插件不使用。
- 参数和结果都是对象，不用位置参数。没有数据要返回的方法返回空对象 `{}`。
- 字段小驼峰。时间是毫秒时间戳，字段名以 `At` 结尾；时长是毫秒，以 `Ms` 结尾。
- ID 是 `<前缀>_<26 位小写 ULID>` 形式的字符串，例如 `ses_01jd3k8z5vq4w7r9t2y6n8b0ca`，都由 Host 生成。前缀表、品牌类型和校验函数在 [`@sokami/contracts`](../../packages/contracts/README.md)，使用规则在[代码规范](../conventions.md#id-与时间)。
- 消息里只放 JSON 能表示的值：对象、数组、字符串、有限的数字、布尔、`null`。不放 `undefined`、`Date`、`Map`、`BigInt`、二进制缓冲区，即使 MessagePort 的结构化克隆能传它们，因为同一份协议需要支持经 JSON 文本远程传输（例如 Android 端远程连接电脑端桌面 Host）。二进制内容用 base64 字符串。
- 没有值的可选字段省略不写。`null` 只用于“明确为空”本身是一个取值的字段，例如不属于任何项目的会话的 `projectId`。
- 参数、结果、通知的载荷和设置的值，类型解析之后的形状限于：对象（字段可以可选）、数组、字符串、数字、布尔、与 `null` 的联合、字符串字面量的联合、带一个字面量标签字段（`type` 或 `kind`）的对象联合、`Record<string, T>`、ID 的品牌类型。元组、函数、不带标签字段的对象联合不用。写法不限：`Pick`、`Omit`、`Partial` 解析之后仍是对象。这样同一套 JSON-RPC 协议易于跨语言解析（包括 Android 远程客户端，见 [Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md#远程连接桌面-host)）。

每个域属于一个插件。一个插件的方法、通知、数据类型和错误码常量定义在它自己的 `src/protocol.ts`（包路径 `@sokami/host-<name>/protocol`），用声明合并登记到 `@sokami/contracts` 的 `Methods` 与 `Notifications`；GUI 一侧只 `import type` 这个入口（[插件体系](plugins.md)）。

```ts
// plugins/host/sessions/src/protocol.ts（示意）
declare module "@sokami/contracts" {
  interface Methods {
    "turn/start": { params: { sessionId: SessionId; input: { text: string } }; result: { turnId: TurnId } };
  }
  interface Notifications {
    "session/updated": { session: SessionSummary };
  }
}
```

| 方法与通知的域 | `data.code` 的域 | Host 插件 |
|---|---|---|
| `initialize` | `protocol.*` | [`rpc`](../../plugins/host/rpc/README.md) |
| `log/` | — | [`logger`](../../plugins/host/logger/README.md) |
| `settings/` | `settings.*` | [`settings`](../../plugins/host/settings/README.md) |
| `project/` | `project.*` | [`projects`](../../plugins/host/projects/README.md) |
| `prompt/` | `prompt.*` | [`prompts`](../../plugins/host/prompts/README.md) |
| `modelProvider/`、`model/` | `model_provider.*`、`model.*` | [`models`](../../plugins/host/models/README.md) |
| `session/`、`turn/`、`item/`、`draft/`、`execution/` | `session.*`、`turn.*`、`draft.*`、`execution.*` | [`sessions`](../../plugins/host/sessions/README.md) |
| `permission/`、`approval/`、`clarification/`、`plan/` | `permission.*`、`approval.*`、`clarification.*`、`plan.*` | [`permissions`](../../plugins/host/permissions/README.md) |
| `changes/` | `changes.*` | [`changes`](../../plugins/host/changes/README.md) |
| `resource/`（工具输出读取 `resource/readToolOutput` 仅限本机桌面） | `resource.*` | [`resources`](../../plugins/host/resources/README.md) |
| `reference/` | `reference.*` | [`references`](../../plugins/host/references/README.md) |
| `workspace/` | `workspace.*` | [`workspace`](../../plugins/host/workspace/README.md) |
| `terminal/` | `terminal.*` | [`terminals`](../../plugins/host/terminals/README.md) |
| `shell/` | `shell.*` | [`tool-shell`](../../plugins/host/tool-shell/README.md) |
| `git/` | `git.*` | [`git`](../../plugins/host/git/README.md) |
| `diagnostics/` | `diagnostics.*` | [`diagnostics`](../../plugins/host/diagnostics/README.md) |
| `browser/` | `browser.*` | [`browser`](../../plugins/host/browser/README.md) |
| `computerUse/` | `computer_use.*` | [`computer-use`](../../plugins/host/computer-use/README.md) |
| `sandbox/` | `sandbox.*` | [`sandbox`](../../plugins/host/sandbox/README.md) |
| `skills/`、`mcp/`、`hooks/` | `skills.*`、`mcp.*`、`hooks.*` | [`skills`](../../plugins/host/skills/README.md)、[`mcp`](../../plugins/host/mcp/README.md)、[`hooks`](../../plugins/host/hooks/README.md) |
| `memory/`、`search/` | `memory.*`、`search.*` | [`memory`](../../plugins/host/memory/README.md)、[`search`](../../plugins/host/search/README.md) |
| `subagents/`、`swarm/` | `subagents.*`、`swarm.*` | [`subagents`](../../plugins/host/subagents/README.md)、[`swarm`](../../plugins/host/swarm/README.md) |
| `plugin/`、`remote/` | `plugin.*`、`remote.*` | [`plugin-manager`](../../plugins/host/plugin-manager/README.md)、[`remote`](../../plugins/host/remote/README.md) |
| `platform/`、`host/`（只在平台连接上） | `platform.*` | [`platform`](../../plugins/host/platform/README.md) |

`credentials` 和 `storage` 没有 RPC。密钥随拥有它的对象的方法进入 Host（例如 `modelProvider/create` 的 `apiKey` 字段）；常规列表与通知不返回明文，仅在用户主动查看或复制本机已保存 Key 时经 `modelProvider/revealApiKey` 按需单次解密返回。

## 请求与通知

GUI 连接上的消息方向：

| 消息 | 方向 | 用途 |
|---|---|---|
| 请求 | GUI → Host | 查询；发起动作 |
| 通知 | Host → GUI | 报告已经发生的变化 |
| `$/cancelRequest` 通知 | GUI → Host | 取消一次等待，见[取消](#取消)。GUI 不向 Host 发其他通知；Host 收到别的通知时忽略它并记一条 `warn` |
| 请求 | Host → GUI | 没有。需要用户决定的事用通知加方法，见[确认与交互请求](#确认与交互请求) |

请求：

- `session/start`、`turn/start` 和 `turn/enqueue` 的消息去重使用 [发送回执](sessions.md#首发与发送回执)。操作 ID 跨连接保持，独立于 JSON-RPC 请求 ID。
- 发起动作的请求在动作被接受后就返回，不等动作做完。`turn/start` 在用户消息落库、轮次建立后返回轮次 ID，之后的进展走通知。例外是“停止”这类动作：`turn/interrupt` 等轮次真正结束才返回（[会话](sessions.md#停止)）。
- 每个方法在 Host 入口处用它登记的 Zod schema 校验一次参数。schema 是严格的：出现没有声明的字段也算校验失败，这样两端不同步时立刻暴露。校验通过后进入业务代码的是确定的类型，不再重复检查。
- GUI 不校验 Host 的响应和通知：Host 是同一版本的受信任代码。
- Host 按到达顺序开始处理同一条连接上的请求，但处理函数可以是异步的，所以响应的顺序不保证与请求一致。GUI 需要先后关系时，等前一个响应回来再发下一个。
- 请求没有超时：协议不规定时限，`ctx.host.request` 也不加默认时限。一个在 GUI 一侧超时、却已经被 Host 执行的请求，会让界面显示一个不存在的失败。请求只有三种结局：响应、被取消、连接结束。
- 长时间的网络操作（`modelProvider/check`、`modelProvider/listRemoteModels`）在 Host 一侧有自己的时限，到时以正常的结果返回，GUI 也可以提前取消。
- Host 进程还在、但不再处理消息时（例如被一次很慢的同步操作占住），请求一直等待，协议不检测这种情况。用户退出应用时，主进程等 `host/shutdown` 到上限后结束 Host 进程。

通知：

- 通知是事实，不是指令：它报告 Host 的状态已经变了。GUI 的业务数据只随通知和查询结果更新，不根据“我刚发了请求”预先修改。
- Host 在变化真正发生之后才发通知：数据库事务提交之后，与这次变化在同一个同步步骤里，中间不让出事件循环。失败的操作不发通知。
- 一次请求在返回之前造成的变化，通知先于这次请求的响应发出：`session/create` 返回时新会话的摘要已经到了，`turn/start` 返回时轮次已经是运行中，`turn/interrupt` 返回时轮次已经结束。界面因此不会出现“动作成功了、对象还没到”的中间状态。
- 发起动作的连接不被特殊对待，它和其他连接收到同样的通知。GUI 用通知按 ID 新增或替换对象，用响应取回 ID 和结束等待状态。响应里带回的对象与通知里的内容相同，并入一次结果不变，所以 GUI 的并入逻辑不依赖两者的先后。
- 同一条连接上，Host 发出消息的顺序就是状态变化的顺序，传输不丢、不乱序，GUI 按到达顺序逐条处理。读取类方法（`*/list`、`settings/get`、`session/subscribe`）的处理函数在读出状态和返回之间不让出事件循环，所以响应反映的正是它在消息序列中那个位置的状态：GUI 用列表响应整体替换、用之后的通知逐个更新，结果与 Host 一致。
- Host 可以把相邻的 `item/delta` 合并成一条再发。GUI 不假设一条通知对应模型的一个分片。

## 订阅

通知按范围分两类：

| 范围 | 通知 | 发给谁 |
|---|---|---|
| 本地设置 | `settings/changed` | 仅本地窗口，`{ values }` 包含同一事务的全部变化项，无需订阅 |
| 全局对象 | `project/updated`、`project/removed`、`modelProvider/updated`、`modelProvider/removed`、`model/updated`、`model/removed`、`session/updated`、`session/removed` | 所有完成握手的连接，不需要订阅 |
| 会话内容 | `turn/started`、`turn/completed`、`item/started`、`item/delta`、`item/completed` | 订阅了该会话的连接 |

全局对象的初始值由 GUI 在握手后调用 `settings/get`、`project/list`、`modelProvider/list`、`session/list` 取得，之后随通知更新。会话摘要（标题、状态、最后活动时间）属于全局对象，所以侧栏不需要订阅任何会话就能显示哪个会话在运行。

### 订阅一个会话

```jsonc
// GUI → Host：第一次打开，取最近一页
{ "method": "session/subscribe", "params": { "sessionId": "ses_01jd3k8z5vq4w7r9t2y6n8b0ca" } }
// GUI → Host：手里有到第 41 条事件为止的内容，只要之后的
{ "method": "session/subscribe", "params": { "sessionId": "ses_01jd3k8z5vq4w7r9t2y6n8b0ca", "afterSeq": 41 } }
```

- 会话事件有按会话从 1 递增、没有空洞的序号 `seq`（[存储](storage.md#会话事件)）。订阅的响应带 `seq`：响应里的内容对应到第几条事件为止。响应的形状与内容的模型见[会话](sessions.md#订阅)。
- 首次订阅返回最近一页。每页最多 30 轮，桌面目标 512 KiB，远程目标 256 KiB。使用 `session/readPage({sessionId, cursor: olderCursor})` 回读，游标的 `generation` 标识活动历史代次，`beforeSeq` 是不包含在下一页内的上界。页可能在轮内切开，按轮次 ID 和条目 ID 合并，保留已收到的较新状态。轮次的 `partialStart` 或 `partialEnd` 为真表示同轮还有更早或更晚的条目。合并相邻片段时沿用最早片的起点和最晚片的终点标记。增量响应给出整轮或要求重新订阅。旧页不推进实时水位。
- 搜索定位或恢复远处阅读位置时，用 `session/readWindow({ sessionId, generation, turnId, itemId? })` 直接读包含目标的一页。`generation` 来自本次订阅的历史游标。向前沿用 `session/readPage`，向后传 `session/readWindow({ sessionId, newerCursor })`，其 `afterSeq` 是排他下界。达到当前快照末尾后不再返回 `newerCursor`。代次、轮次或条目不符时返回 `session.history_stale`。定位结果不改变实时订阅进度。客户端单独保留实时尾部，不得跨缺页直接拼接。
- 超大条目的 `deferred` 含版本和原始 JSON 字节数。`session/readItem` 绑定会话、轮次、条目和版本，从 `offset: 0` 开始逐次使用返回的 `nextOffset`，到 `null` 为止。按序拼接 `chunk` 后解析，并在展示前再核对身份。偏移是 Host 返回的续读位置，客户端不能用字节数或字符串长度推算。
- 带 `afterSeq` 时返回变化的完整轮次和活动轮。越过当前事件序号返回 `-32602`。跨越回退、页游标或条目版本失效、增量超过预算时返回 `session.history_stale`，重新订阅该会话的最新页即可。
- 运行中的轮次总是在响应里，与 `afterSeq` 无关。它的最后一个条目是正在生成的助手消息，带着到此刻为止的内容；条目在这次模型请求开始时就有了自己的 `seq`，还没有落库的只是它的内容。之后到达的 `item/delta` 接在它后面。
- Host 在同一个同步步骤里登记订阅并生成响应，中间不让出事件循环；追加事件和发出它引起的通知也在同一个同步步骤里。因此对一条连接来说，响应之后到达的通知恰好是响应之后发生的变化，不重不漏。
- 订阅属于连接，按会话 ID 去重。对已订阅的会话再次调用 `session/subscribe` 不产生第二份通知，只是再返回一次内容。
- `session/unsubscribe` 取消订阅。对没有订阅的会话、已经不存在的会话调用也成功：调用之后“这条连接没有订阅它”都成立。连接结束时它的订阅全部取消。会话被删除时 Host 发 `session/removed` 并清掉所有连接对它的订阅。
- 会话不存在时 `session/subscribe` 返回 `session.not_found`。

### 位置与缺口

- 会话内容通知里，`turn/started`、`item/started`、`item/completed`、`turn/completed` 带 `seq`：应用这条通知之后，内容对应到第几条事件。同一个会话里它只增不减；一条事件引出几条通知时，这几条的 `seq` 相同。`item/delta` 不带 `seq`，它不对应任何事件；丢掉它不影响最终状态，因为 `item/completed` 带完整内容。
- GUI 为每个已订阅的会话记住本地内容的位置：订阅的响应给出初值，之后每应用一条带 `seq` 的通知，就把位置设为它的 `seq`。
- `subscriptionCursor` 按连接和会话独立计数，只覆盖上述五种内容通知。订阅快照带当前值。客户端暂存订阅中的通知，丢弃水位以内的重复项，连续应用更新。缺口或暂存溢出时单独重订阅该会话。事件序号跨过了未广播事件，不能据此判定丢包。
- 取消订阅、清理主题及断开连接均释放订阅进度。重连可带本地缓存的 `afterSeq`，新的订阅进度以新快照为准。

### 多个窗口

- 每个窗口是一条独立的连接，有自己的订阅集合。两个窗口订阅同一个会话时，各自收到同样的通知，顺序相同。
- 任何窗口都可以对任何会话发起动作。窗口 A 发的消息，窗口 B 经通知看到；窗口 B 可以停止窗口 A 开始的轮次。
- 需要“只有一个生效”的地方由 Host 判定，不靠窗口之间协调：同一会话同时只有一个运行中的轮次，第二个 `turn/start` 得到 `turn.already_running`。
- 多个桌面窗口共享 Host，各自持有独立连接。连接级资源在所属连接断开时释放，共享资源由各服务跟踪其他使用者。

## 错误

错误用 JSON-RPC 的错误对象。协议层的错误用标准码；其余一律用 `-32000`，具体原因放在 `data.code`。

| 情况 | `code` | `data` | GUI 的处理 |
|---|---|---|---|
| 方法不存在（包括所属插件被停用） | `-32601` | — | 程序错误：记日志，显示通用的出错提示 |
| 参数不符合 schema | `-32602` | `{ "issues": [{ "path": "input.text", "message": "..." }] }` | 同上 |
| 处理函数抛出了不是 `SokamiError` 的异常 | `-32603` | — | 同上。Host 以 `error` 级别记下方法名和异常 |
| 业务失败，或握手与连接状态不允许 | `-32000` | `{ "code": "session.not_found", "details": { ... } }` | 按 `data.code` 分支，从词典取文案 |

```jsonc
{ "code": -32000, "message": "Session not found",
  "data": { "code": "session.not_found", "details": { "sessionId": "ses_01jd3k8z5vq4w7r9t2y6n8b0ca" } } }
```

- `data.code` 是稳定的标识，形式 `域.原因`，全小写、下划线分词。GUI 按它分支和选文案，不解析 `message`。
- 错误码的域是出了问题的那个对象的域（见[命名](#命名)的表），通常属于拥有这个方法的插件：`turn/start` 在会话不存在时返回 `session.not_found`。出问题的是别的插件的对象时，方法返回那个插件定义的错误码，含义和 `details` 与它的定义相同，不另起一个：`session/create` 指定的项目不在册时返回 `project.not_found`。`protocol.*` 任何方法都可能返回。每个方法可能返回哪些码，写在所属插件 README 的方法表里。
- `data.details` 是可选的结构化上下文，字段由那个错误码定义。里面只放 ID、数值、枚举值这类说明“是哪个对象、差在哪”的字段，不放整个业务对象：`details` 在发出前按字段名脱敏，对象里名字像凭据的字段（模型服务的 `apiKey`、请求头里的 `Authorization`）会被换成 `[REDACTED]`，界面拿到的就不是原来的对象。要给界面当前内容的错误，带上足以让它重新读取的标识（见[并发修改](#并发修改)）。
- `message` 是给开发者看的英文短句，进日志，不显示给用户。它和 `details` 在发出前都经过[脱敏](security.md#凭据)。
- `-32602` 的 `issues` 每项只有字段路径和原因，不带字段的值：参数里可能有密钥。
- `-32603` 的 `message` 固定是 `Internal error`，不带异常的文本；异常只进 Host 的日志。
- 错误码在所属插件的 `protocol.ts` 里定义为常量对象加同名的联合类型（写法见 [Host 的 `rpc`](../../plugins/host/rpc/README.md#协议)）。两个例外是库自己产生的码，定义在库里：`@sokami/rpc` 的 `protocol.connection_closed`、`protocol.request_cancelled`，`@sokami/profile-desktop` 的 `profile.invalid`。新增错误码时同时加上界面文案。
- Host 插件抛出 `SokamiError`（在 `@sokami/contracts`）表示业务失败，`rpc` 把它转成 `-32000`。其他异常是缺陷，转成 `-32603`，不伪装成业务错误。
- 调用成功但业务结果是“否”的情况不是错误。连接检查失败时 `modelProvider/check` 正常返回 `{ "type": "failed", ... }`。模型请求失败也不是 RPC 错误：它记录在会话里，经通知到达（[会话](sessions.md#失败与重试)）。
- 不合法的 JSON-RPC 消息不在上表里：两端的消息都由 JSON-RPC 库生成，正常情况下不会出现。`vscode-jsonrpc` 收到这样的消息时记一条错误并丢弃，不产生响应，所以协议里没有 `-32600` 和 `-32700`。

`protocol.*` 的错误码：

| `data.code` | 何时 |
|---|---|
| `protocol.version_mismatch` | `initialize` 的 `protocolVersion` 与 Host 不相等 |
| `protocol.not_initialized` | 握手成功之前发了其他请求 |
| `protocol.already_initialized` | 握手成功之后又发 `initialize` |
| `protocol.request_cancelled` | 请求被 `$/cancelRequest` 取消 |
| `protocol.shutting_down` | Host 已开始退出，不再接受新请求 |
| `protocol.connection_closed` | 连接结束时请求还没有响应。由 GUI 的连接在本地产生，Host 不返回它 |

## 并发修改

多个窗口可能同时改同一个对象。规则按修改的方式分两种：

- **整表单提交的对象带 `revision`。** 模型服务和模型在设置页里以表单编辑，一次提交覆盖多个字段；基于旧内容提交会悄悄抹掉另一个窗口刚做的修改。这类对象带 `revision`（不透明字符串），`modelProvider/update`、`model/update` 的参数里必须带上 GUI 载入表单时看到的那个 `revision`。
- **单一取值的修改后写的生效。** `session/rename`、`session/setModel`、`project/rename`、`project/relocate`、`settings/set` 表达的是“把这个值设成 X”，一次请求只动一个取值，不存在抹掉别的字段的问题。它们不带 `revision`，后到的覆盖先到的，所有窗口随通知看到结果。
- `draft/set` 用 `expectedRevision` 同步整份草稿。冲突时返回 `draft.conflict`，由客户端保留两份供选择。详见[会话草稿](sessions.md#草稿)。

单一取值的修改不用 `revision` 的理由：

- 对象级的 `revision` 会让互不相干的修改互相冲突。项目的改名和重新定位改的是两个字段，带上同一个 `revision` 后，先完成的那个会让另一个失败，在同一个窗口里连续操作也会遇到。
- 会话的标题会被自动标题改掉。用户正在输入新名字时自动标题到达，不该让用户的改名失败。

`revision` 的规则：

- `revision` 只用来比较是否相等，不比较大小，不跨对象比较。
- 只有用户可编辑的字段变了，`revision` 才变。别的变化不改变它：给模型服务添加或删除模型，模型服务的 `revision` 不变。
- 请求带的 `revision` 与当前值不相等时，Host 不做修改，返回 `<域>.conflict`，`data.details` 是 `{ revision }`：对象当前的 `revision`。当前内容不放在错误里（[错误](#错误)一节 `details` 的规则）；GUI 从自己的镜像取：引起冲突的那次修改的通知发给所有连接，已经先到。镜像里这个对象的 `revision` 与 `details.revision` 不相等时（镜像正在重读），GUI 先重新读取一次。
- GUI 收到冲突后保留用户填的内容，提示“已在别处修改”，并展示当前值，由用户决定覆盖还是放弃。不自动重试。
- 删除不带 `revision`。对象已经不在时返回 `<域>.not_found`。

## 取消

取消一次等待和停止一个轮次是两件事。

| | 取消一次等待 | 停止一个轮次 |
|---|---|---|
| 方式 | JSON-RPC 的 `$/cancelRequest` 通知，带请求的 `id` | 业务方法 `turn/interrupt` |
| 谁能做 | 发出那条请求的连接 | 任何连接 |
| 效果 | 那条请求的处理函数收到 `AbortSignal` | 中止模型请求，写入已收到的内容，轮次以 `interrupted` 结束 |
| 是否留下记录 | 否 | 是，会话事件 |

- GUI 经 `ctx.host.request(method, params, { signal })` 发请求，`signal` 中止时连接发出 `$/cancelRequest`。Host 一侧，`ctx.rpc` 登记的处理函数收到对应的 `AbortSignal`，把它一路传到实际做 I/O 的地方。
- 被取消的请求返回 `protocol.request_cancelled`。GUI 把它当作用户自己放弃，不显示错误。
- 取消只对还在等待的工作起作用。请求已经完成或动作已经被接受时，取消没有效果：对已经返回轮次 ID 的 `turn/start` 发取消不会停下轮次。
- 取消不回滚已经发生的副作用。已经写入的数据留着，并如实反映在状态里。
- 具体方法是否响应取消由业务所有者决定。模型连接探测可中止网络请求，[图片读取](../../plugins/host/resources/README.md)按剩余使用者决定是否停止缩放。取消请求不能证明有副作用的操作已经回滚。
- 界面上的“停止”按钮调用 `turn/interrupt`，过程见[会话](sessions.md#停止)。关闭窗口不会停止轮次。

## 平台连接

桌面主进程和无界面 Node 入口各自实现 Host 的私有平台连接。Android 远程端通过客户端协议使用 Host，本机后端不启动这条连接。字段见 [`platform` 的 README](../../plugins/host/platform/README.md)。

[平台消息表](../../plugins/host/platform/README.md#协议)列出本连接上的全部请求、通知、超时和失败行为。

- 数据目录、凭据目录、日志目录的路径不经平台连接取得：它们和应用版本、用户补丁一起，在平台启动 Host 时作为启动参数交给 Host 入口，Host 插件经 `ctx.platform.paths()` 读到。启动参数的字段与交付方式见 [apps/host](../../apps/host/README.md)。
- 平台加解密不落盘。密文文件由 Host 的 `credentials` 插件读写（[存储](storage.md#凭据)）。Windows 上加解密用 Electron 的 `safeStorage`。
- 明文和密文在消息里都是字符串，密文用 base64。平台的加密不可用时两个方法返回错误，Host 不退化成明文保存。
- 平台不调用 Host 的业务方法，Host 也不经平台连接替 GUI 办事。
- 收到 `host/shutdown` 后，Host 拒绝新业务请求，按挂载逆序卸载插件。桌面主进程和无界面入口各自处理失败、超时和连接断开，详见[退出](../../plugins/host/platform/README.md#退出)。
- 平台连接的错误沿用[错误](#错误)一节的形式。

### 需要窗口的系统能力不走平台连接

选择文件夹、用系统浏览器打开链接、在文件管理器里显示、窗口控制、读取系统主题，这些由 GUI 自己的宿主提供：桌面上是 preload 暴露的接口，由桌面插件 [`native`](../../plugins/desktop/native/README.md) 包成 `ctx.native`。

- 对话框要挂在发起它的那个窗口上，而 Host 没有窗口的概念，也不知道请求来自哪个窗口。
- 这些动作由用户在界面上触发、结果回到界面。绕道 Host 只会多出一段转发，并让 Host 依赖桌面才有的能力。
- Android 上它们同样发生在界面一侧（系统的文件选择器、Intent）。

需要 Host 知道结果的，GUI 拿到结果后再调用业务方法：用户选好文件夹，GUI 用得到的路径调用 `project/add`，Host 校验路径后登记。划分的理由见 [Host 插件与 GUI 插件分包](../../.agents/notes/implemented/architecture/2026-11-16-host-and-gui-plugins.md)。

## 传输

连接的语义与传输无关，换传输不改方法、通知和错误。

| 传输 | 用在 | 消息的形式 |
|---|---|---|
| MessagePort | 桌面的两条连接 | 每条消息是一个 JSON-RPC 对象，经结构化克隆传递，不序列化成文本、不分帧 |
| stdio | 预留给未来命令行/子进程传输（目前无使用者） | UTF-8 的 JSON 文本，每条消息前有 `Content-Length: <字节数>\r\n\r\n` 头（`vscode-jsonrpc` 的流读写器） |

- MessagePort 上，Host 一侧拿到的是 Electron 的 `MessagePortMain`，页面一侧是浏览器的 `MessagePort`；两种端口各有一个读写器实现，都在 `@sokami/rpc`。端口在挂上监听之后调用 `start()`。
- 两种传输都保证有序、不丢失。协议不含重发、确认和去重。
- [历史分页](#订阅一个会话)控制首屏和增量响应大小。传输层的帧限制和待发送缓冲限制仍独立生效。
- Android 端不在手机上运行 Node Host，而是通过加密 WebSocket 远程连接器消费桌面 Host 的同一套 JSON-RPC 协议（[Android 提案](../../.agents/notes/proposed/architecture/2026-11-16-android.md#远程连接桌面-host)）。

## 确认与交互请求

操作审批、多题澄清问答（`ask_user`）与实现计划审阅（`propose_plan`）均需要用户作决定。它们不用 Host 向 GUI 发请求：挂起中的交互请求是 Host 拥有的全局对象，出现和解决各发一条通知，回答是一个普通的 RPC 方法。`@sokami/rpc` 的连接本身是双向的，但 GUI 一侧始终不登记处理函数，Host 发来的请求返回 `-32601`。

原则（完整方法与载荷见 [Host `permissions`](../../plugins/host/permissions/README.md)）：

- 挂起对象出现（`approval/requested`、`clarification/requested`、`plan/proposed`）和解决（`approval/resolved`、`clarification/resolved`、`plan/resolved`）时通知所有完成握手的连接，不限于订阅了那个会话的：侧栏和远程客户端都能感知挂起状态。
- GUI 在握手后调用 `approval/listPending` 取得全部挂起中的审批、澄清问答与 Plan 审阅，之后随通知更新。窗口关掉重开或晚连上的客户端都能看到并回答。
- 任何连接都可以回答（`approval/respond`、`clarification/respond`、`plan/respond`）。第一个到达的回答生效，之后的得到 `permission.not_found`；解决通知随状态提交发出，其余连接收起界面。
- 没有任何连接时请求一直等待，轮次停在挂起状态；Host 不替用户放行，也不因无客户端而自动拒绝。
- 停止轮次、删除会话或 Host 退出会撤回名下所有未决交互请求。
- 不做成 Host 向 GUI 的请求，是因为回答不属于某一条连接：任何窗口或远程客户端都可以回答，窗口重开后请求仍在。做成请求就要另外补“已解决”通知和重连重发，而全局对象现成地满足这两点。

## 变更规则

- 改方法、通知、字段或错误码时，在同一次改动里改完：`protocol.ts` 的定义、Host 的 schema 与处理函数、GUI 的调用方与界面、所属插件 README 的“协议”一节。跨插件的语义变了再改本页。
- 新增方法时在插件 README 里写出：谁调用、参数、成功返回什么、有哪些 `data.code`、引发哪些通知、取消时发生什么。
- 新增通知时写出：载荷、属于全局对象还是会话内容、带不带 `seq`。
- 新增错误码时同时加词典里的界面文案。
- 不兼容的变化把 `PROTOCOL_VERSION` 加一。首个公开版本之前不保留旧行为：不留别名、不留按版本的分支。
- 分步做法见[添加一个 RPC 方法](../cookbook/adding-an-rpc-method.md)。

## 与 Codex 的对照

对照的是 Codex app-server 的这些文件（路径相对 `.references/codex/codex-rs/`）：`app-server/README.md`、`app-server/src/error_code.rs`、`app-server/src/message_processor.rs`、`app-server/src/request_processors/initialize_processor.rs`、`app-server/src/request_processors/turn_processor.rs`、`app-server/src/outgoing_message.rs`、`app-server-protocol/src/rpc.rs`、`app-server-protocol/src/protocol/v1.rs`、`app-server-transport/src/transport/`。

| 方面 | Codex | Sokami |
|---|---|---|
| 握手 | `initialize` 带 `clientInfo` 和 `capabilities`；未握手的请求返回 `-32600`“Not initialized”，重复握手返回 `-32600`“Already initialized” | 同样的门禁。用一个整数版本代替能力协商，因为两端随同一个安装包发布 |
| 方法命名 | `thread/start`、`turn/interrupt`、`item/completed` | 同样的 `域/动作`；`thread` 称为 `session` |
| 错误 | 标准码加英文消息，个别错误在 `data.reason` 里带标识 | 业务错误统一 `-32000`，每个错误都有稳定的 `data.code`，界面文案只按它选 |
| 停止 | `turn/interrupt` 在轮次真正中止后才回应 | 相同 |
| 并发修改 | 线程已读状态的修改带 `expectedRevision`，配置文件的写入带 `expectedVersion`；线程改名（`thread/name/set`）不带。已读状态冲突时错误数据带当前值，要求客户端不盲目重试；`revision` 只比较相等 | 同样的划分：整表单提交的对象带 `revision`，单一取值的修改不带。请求里的字段就叫 `revision` |
| Host 向界面的请求 | 未解决的请求在连接重新接上会话时重发；解决后发 `serverRequest/resolved` | v0.2 起采用同样的做法 |
| 信封 | 省略 `"jsonrpc": "2.0"` 字段 | 标准信封，由 `vscode-jsonrpc` 生成 |
| 传输 | stdio 上每行一条 JSON；另有 WebSocket 和 Unix 套接字；入站队列有界，满了返回 `-32001` | MessagePort 上直接传对象；stdio 用 `Content-Length` 分帧；本机单用户，不设过载保护 |
| 实验性接口 | 握手时声明 `experimentalApi` 才能用 | 没有：首个公开版本之前协议整体可变 |
