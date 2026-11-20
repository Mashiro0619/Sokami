# @sokami/desktop-logger

桌面插件 `logger` 是界面日志的输出端。它把页面里 `ctx.logger` 的记录输出到开发者工具的控制台，把其中的 `warn` 与 `error`、连同页面里没有被接住的异常，成批经 `log/write` 转给 Host，由 Host 写进日志文件。它不提供服务：`ctx.logger` 是 Cordis 自带的，各桌面插件直接用。

- 包名 `@sokami/desktop-logger`，导出的 `name` 是 `logger`，在[桌面清单](../../../profiles/desktop/README.md)里，导出 `Config`。
- 依赖的服务：`host`（桌面 [`connection`](../connection/README.md)）。
- 消费的 Host 协议：Host [`logger`](../../host/logger/README.md#协议) 的 `log/write`。条目的类型 `LogEntry` 从 `@sokami/host-logger/protocol` 用 `import type` 取得。
- 依赖的库：[`@sokami/contracts`](../../../packages/contracts/README.md#redact)（`readLogArgs`、`redact`）、[`@sokami/rpc`](../../../packages/rpc/README.md#错误的编解码)（`businessCode`）。
- 各插件怎样写日志（固定的英文消息加字段对象）见[代码规范](../../../docs/conventions.md#日志)；落盘的格式、保留天数、脱敏归 Host `logger`。本页写页面这一侧：记录怎样到控制台、怎样到 Host。

## 记录的来源

本插件处理三种来源，去向不同：

| 来源 | 控制台 | 转给 Host |
|---|---|---|
| 本插件激活之后各插件经 `ctx.logger` 写的记录 | 级别不低于 `level` 的 | `warn` 与 `error` |
| 本插件激活之前留在 `ctx.logger.buffer` 里的记录 | 同上，激活时按原来的先后补上 | 同上 |
| `window` 的 `error` 与 `unhandledrejection` 事件 | 不输出：浏览器自己已经打印 | 作为 `error` |

- 记录的名字是写它的插件的 `name`，或者 `ctx.logger("<名字>")` 另起的名字。
- 本插件在 `ctx.host` 出现之后才激活，在那之前没有任何输出端：桌面 [`native`](../native/README.md)、[`connection`](../connection/README.md) 以及先于它激活的插件写下的记录都在 Cordis 自带的缓冲区里，那里只留最近 1000 条、只收 `info` 及以上。
- `debug` 的记录在本插件激活之前不进缓冲区，所以补不回来。
- 第三方库直接调用 `console` 的输出不经过本插件，只在控制台上。

## 一条记录的处理

Cordis 交给输出端的是 `{ ts, name, type, level, args }`，其中 `type` 是 `error`、`warn`、`info`、`debug` 之一，`level` 是对应的数值 0 到 3。本插件对每条记录依次：

1. 解读 `args`，得到消息 `msg` 和可选的字段对象 `fields`。用的是 Host `logger` 也在用的 `readLogArgs`，所以与它的[那张表](../../host/logger/README.md#一条记录怎样变成一行)逐行相同：`[字符串]`、`[字符串, 普通对象]`、`[Error]`、其他。消息里的 `%s` 这类占位符不展开。
2. 对 `msg` 与 `fields` 调用 `redact`。它去掉形状像凭据的内容，并把 `Error` 转成 `{ name, message, stack }` 这样的普通对象（[`redact` 的规则](../../../packages/contracts/README.md#redact)）。控制台上的和转给 Host 的都是这一步之后的内容。
3. `level` 不高于配置的 `level` 对应的数值：输出到控制台。
4. `type` 是 `warn` 或 `error`：按[条目的上限](#条目的上限)做成 `LogEntry`，放进转发队列。

输出端的 `export` 不向外抛错：处理一条记录时出了异常，本插件接住它，用 `console.error("[logger] exporter failed", error)` 直接打印，写日志的那个调用照常返回。

## 控制台

每条记录调用一次与级别同名的 `console` 方法：`console.error`、`console.warn`、`console.info`、`console.debug`。

- 第一个参数是 `[<name>] <msg>`，例如 `[connection] host connected`。
- 有 `fields` 时它是第二个参数，以对象的形式传入，开发者工具里可以展开；没有时只传一个参数。
- 不加时间和颜色。开发者工具自己显示级别、时间和调用位置。
- 开发者工具默认不显示 `console.debug` 的输出，要在它的级别筛选里勾上 Verbose。
- 控制台只在开发模式和直接运行构建产物时看得到：打包后的应用打不开开发者工具（[安全](../../../docs/subsystems/security.md)）。打包后的应用里，界面的记录只有转给 Host 的那部分留得下来。

## 转发

`warn` 与 `error` 的条目先进一个内存里的队列，再按批经 `ctx.host.request("log/write", { entries })` 发给 Host。Host 一侧的校验、脱敏、落盘和每条连接每 10 秒 200 条的上限在 [Host `logger`](../../host/logger/README.md#协议)。

### 条目的上限

Host 用严格的 schema 校验 `log/write`，一条不合格整批都不写。所以每个条目在入队之前就裁到上限之内：

| 字段 | 取值 | 超出时 |
|---|---|---|
| `ts` | 记录的 `ts`，毫秒；`window` 事件用收到事件的时刻 | — |
| `level` | 记录的 `type` | — |
| `name` | 记录的 `name` | 截到前 64 个字符；空字符串换成 `unknown` |
| `msg` | 上一节第 2 步之后的消息 | 截到前 2000 个字符；空字符串换成 `(empty)` |
| `fields` | 上一节第 2 步之后的字段，用 `JSON.stringify` 变成文本；没有字段时不带这一项 | 文本超过 8192 个字符时换成 `{ "truncated": true }`；序列化抛错时换成 `{ "unserializable": true }` |

- 长度都按字符串的 `length` 计。
- 发出的 `fields` 是那段文本用 `JSON.parse` 读回来的对象，不是原来的对象。这样量过长度的和发出的是同一份内容，里面也只有 JSON 能表示的值：GUI 连接上的消息经结构化克隆传递，带函数的对象克隆不了。

### 队列与批

| 常量 | 值 | 含义 |
|---|---|---|
| 批的大小 | 50 条 | 一次 `log/write` 最多带的条目数，等于 Host 的上限 |
| 间隔 | 1000 ms | 从决定发下一批到发出之间等待的时间 |
| 队列的容量 | 200 条 | 含已经发出、还没有收到响应的那一批 |

入队：

1. 不转发时（见[不转发的情况](#不转发的情况)）丢弃条目。
2. 队列已有 200 条时不入队，丢弃计数加一。此后第一次有空位时，先入队一条 `warn`（`name` 为 `logger`，`msg` 为 `log queue overflowed`，`fields` 为 `{ "dropped": <计数> }`，`ts` 取新条目的），计数清零，再入队新条目；空位只有一个时它被这条 `warn` 占掉，新条目记入下一轮的丢弃计数。留下的是先到的条目：一连串错误里最早的那几条通常指向原因。
3. 入队之后，如果连接状态是 `connected`、没有在途的请求、也没有定时器，起一个 1000 ms 的定时器。

发送，由定时器或 `ctx.host.onConnected` 的监听触发：

1. 有在途的请求、队列是空的，或连接状态不是 `connected`：什么也不做。
2. 取队列头上至多 50 条发出。这些条目在收到响应之前仍然留在队列里。
3. 请求兑现：从队列里移除这一批。队列里还有条目时再起一个 1000 ms 的定时器。

同一时刻至多有一个在途的 `log/write`，所以条目按入队的先后到达 Host，速率不超过每秒 50 条。超过 Host 上限的部分由 Host 丢弃并在日志里记下条数。

### 失败与断开

转发失败不产生新的日志记录：本插件不为它调用 `ctx.logger`，自己发出的每个请求的拒绝都在内部接住，不会成为未处理的拒绝。

| `log/write` 的结果 | 这一批 | 之后 |
|---|---|---|
| 兑现 | 移除 | 队列里还有就再起定时器 |
| 以 `protocol.connection_closed` 拒绝 | 留在队列头上 | 不起定时器，等下一次连上 |
| 以别的错误拒绝 | 移除，不重发 | 用 `console.warn("[logger] log forwarding failed", error)` 直接打印；队列里还有就再起定时器 |

- 连接断开期间，新的条目照常入队（至多 200 条），不发送。桌面 `connection` 在断开时记的 `host exited`，以及各插件因为请求失败记下的错误，都在这段时间里进队列。
- 重新连上后，`onConnected` 的监听立即发送一次，不等定时器。Host 的日志文件因此有界面在断开期间看到的情况。
- 因 `protocol.connection_closed` 留下的那一批会重发。Host 可能在连接结束之前已经写下它，这时日志文件里出现两份 `ts` 相同的行。

### 不转发的情况

Host 的 `logger` 不在 `ctx.host.plugins` 里时（用户补丁停用了它），Host 没有 `log/write`。本插件在每次 `onConnected` 的监听里重新判断：不在就清空队列和丢弃计数，此后的条目不入队，控制台的输出不受影响；Host 重新启动之后又有了，就恢复转发。第一次判断之前到达的条目（激活时从缓冲区补上的那些）先留在队列里，由第一次判断决定发出还是清掉。

### 未接住的异常

本插件在 `window` 上监听两个事件，把它们做成 `error` 条目直接入队。它们不经 `ctx.logger`，也不调用 `preventDefault()`：浏览器照常把它们打印在控制台上，本插件不再打印第二遍。

| 事件 | `name` | `msg` | 入队之前的 `fields` |
|---|---|---|---|
| `error`（`ErrorEvent`） | `window` | `uncaught error` | `{ error: event.error, message: event.message, source: event.filename, line: event.lineno, column: event.colno }` |
| `unhandledrejection` | `window` | `unhandled rejection` | `{ error: event.reason }` |

- `fields` 同样经过 `redact` 和[条目的上限](#条目的上限)。`event.reason` 不是 `Error` 时照样放在 `error` 字段里。
- [`@sokami/store`](../../../packages/store/README.md#createstore) 的订阅者抛出的错误就是经这条路到达 Host 的。
- 监听里出了异常时用 `console.error` 直接打印，不再抛出。

## 启动与卸载

`apply(ctx, config)` 是同步的，依次：

1. 把 `ctx.logger.buffer` 里已有的记录按先后各做一遍[一条记录的处理](#一条记录的处理)。
2. 用 `ctx.logger.exporter({ levels: { default: <数值> }, export })` 接上输出端。数值是 `level` 对应的数值与 1 之间较大的那个，这样 `level` 是 `"error"` 时 `warn` 仍然到得了本插件；控制台的输出在 `export` 里再按 `level` 过滤一次。
3. 在 `window` 上挂 `error` 与 `unhandledrejection` 的监听。
4. 调用 `ctx.host.onConnected(listener)`。连接是 `connected` 时监听当场被调用一次，第 1 步攒下的条目随即发出第一批；不是时等下一次连上。

第 1 步与第 2 步之间没有让出事件循环，所以没有记录被漏掉或重复。

卸载时在同一个清理函数里依次：撤销输出端、`window` 上的两个监听和 `onConnected` 的监听；取消定时器；等在途的那个请求结束；连接是 `connected` 时把队列里剩下的条目分批发出，等每一批的响应，任何一批失败就丢掉其余的。此后到达的条目不再入队。

## 界面

无。本插件不渲染任何东西，不往插槽注册，不注册命令。它的结果在两处看得见：

| 看得见的结果 | 谁呈现 |
|---|---|
| 控制台里的日志行 | Chromium 的开发者工具 |
| 日志文件 `logs/host-<本地日期>.log` 里带 `"src":"desktop"` 的行 | Host [`logger`](../../host/logger/README.md) 写入；打开日志文件夹的入口在关于页，由桌面 [`shell`](../shell/README.md) 渲染 |

## 状态

本插件没有源，没有客户端模型，不写设置键，不落盘。它的状态都在 `apply` 的闭包里，页面重新加载后清空：

| 状态 | 形式 | 说明 |
|---|---|---|
| 转发队列 | 数组，至多 200 条 `LogEntry` | 含在途的那一批 |
| 丢弃计数 | 整数 | 队列满时没能入队的条数 |
| 定时器 | 至多一个 | 下一批的发送时刻 |
| 在途的请求 | 至多一个 | 当前的 `log/write` |
| 是否转发 | 布尔 | Host 的 `logger` 在不在 `ctx.host.plugins` 里 |

日志文件归 Host `logger`；控制台里的内容归开发者工具，关掉就没有了。

## 配置

```ts
export const Config = z.strictObject({
  level: z.enum(["error", "warn", "info", "debug"]).default("info"),
});
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `level` | `"info"` | 输出到控制台的最低级别。开发时要看 `debug` 的记录，在[用户补丁](../../../profiles/README.md#用户补丁)里改成 `"debug"`：`{ "desktop": { "logger": { "config": { "level": "debug" } } } }`，重新打开应用后生效 |

- `level` 只管控制台。转给 Host 的固定是 `warn` 与 `error`，不随它变化。
- 级别对所有记录器一样。数值是 Cordis 的：`error` 0、`warn` 1、`info` 2、`debug` 3；Cordis 的 `LoggerLevel` 是 `const enum`，代码里用数值常量。
- 批的大小、间隔、队列的容量是代码里的常量，不是配置。

## 测试

条目的生成与转发是纯逻辑，有针对性测试（[测试](../../../docs/testing.md)）。代码分成三个文件，前两个不接触 `window` 与 `console`：

| 文件 | 内容 |
|---|---|
| `src/entry.ts` | 解读 `args`、调用 `redact`、按上限做成 `LogEntry` |
| `src/forwarder.ts` | 队列、丢弃计数、定时器、发送与失败的处理。`ctx.host` 里用到的三样（`request`、`connection`、`plugins`）、定时器、打印失败的函数由外面传入 |
| `src/index.ts` | `name`、`inject`、`Config`、`apply`：补缓冲区、接输出端、控制台输出、`window` 的监听 |

测试用一个假的 `ctx.host`：`request` 记录每次调用并由测试决定何时兑现或拒绝，`connection` 的状态由测试控制，`plugins` 可以改；`onConnected` 的监听做的事是转发器的 `connected()`，由测试直接调用。定时器用测试自己推进的假时钟。覆盖：

- `args` 的四种形状各得到什么；与 Host `logger` 的表逐行对应。
- 上限：`name` 65 个字符、`msg` 2001 个字符、`fields` 的文本 8193 个字符各自的结果；空的 `name` 与 `msg`；`fields` 里有函数、`bigint`、`Error`、循环引用时发出的是 JSON 能表示的对象。
- 攒批：1000 ms 之内的多条合成一个请求；一批最多 50 条；有在途的请求时不发第二个；条目按入队的先后发出。
- 队列满：第 201 条被丢弃；有了空位之后先出现 `log queue overflowed` 和正确的条数。
- 断开：不发送；重新连上后立即发送；以 `protocol.connection_closed` 失败的那一批被重发。
- 其他失败：这一批被丢掉，打印失败的函数被调用一次，`ctx.logger` 上没有新的记录。
- Host 没有 `logger`：不发任何请求；`plugins` 里有了之后恢复。
- 卸载：剩下的条目被发出，定时器被取消；先等在途的请求；一批失败后其余的不再发；断开时不发。

`src/index.ts` 靠在应用里操作确认。做过的（W02，构建产物，经调试协议）：在页面里执行 `setTimeout(() => { throw new Error("w02") })`，一两秒后日志文件里出现一行 `"src":"desktop"`、`"msg":"uncaught error"`；未处理的拒绝同样到达，消息里的 `token=…` 已经是 `[REDACTED]`；激活之前 `connection` 写下的 `host connected` 以 `[connection] host connected` 出现在控制台；把 `level` 改成 `"error"` 后这一行不再出现；Host 的 `logger` 被停用时不发请求，异常只在控制台。没有做的：把 `level` 改成 `"debug"` 后控制台里出现 `debug` 的记录，这时页面里还没有插件在本插件激活之后写 `debug`。

## 限制与后续

- 握手没有成功时 `ctx.host` 不出现，本插件不激活：这次启动的记录留在 `ctx.logger.buffer` 里，控制台上没有它们，也到不了 Host。启动失败时渲染入口把其中 `warn` 与 `error` 的最近 50 条附在启动失败视图的详情里，并连同原因一起交给主进程写进 `logs/main-<日期>.log`（[`apps/desktop`](../../../apps/desktop/README.md#启动视图与启动失败视图)）。
- `info` 与 `debug` 只在控制台，不落盘。打包后的应用打不开开发者工具，所以那里看不到界面的这两级记录。
- 窗口关闭或页面重新加载时页面直接销毁，清理函数不运行：队列里还没有发出的条目（通常是最近 1 秒之内的）丢失。
- 窗口不在前台时 Chromium 会放慢页面的定时器，转发相应变慢。放慢的程度没有测过。
- 不合并重复的记录，不抽样。同一个错误反复出现时，靠队列的容量和 Host 的频率上限挡住，被丢弃的条数记在日志里。
- 本插件在一次页面生命周期里只激活一次，因为 `ctx.host` 不撤销。它如果被卸载后再次挂载，缓冲区里的记录会被再处理一遍。
- 主进程和 preload 的日志不经过本插件，见 [`apps/desktop`](../../../apps/desktop/README.md)。
