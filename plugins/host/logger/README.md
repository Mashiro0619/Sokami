# @sokami/host-logger

日志的落盘输出端：把 Host 里每条 `ctx.logger` 的记录脱敏后写进当天的日志文件，并接收界面转来的警告与错误。它不提供服务：`ctx.logger` 是 Cordis 自带的，每个插件直接用，本插件只决定这些记录去哪。

- 依赖的服务：`platform`（日志目录的路径）、`rpc`（方法 `log/write`）。
- 使用者：没有插件依赖它。桌面的 [`logger`](../../desktop/logger/README.md) 经 `log/write` 把界面的警告与错误转来。
- 怎样写日志（级别、固定的英文消息、结构化字段、不记录什么）是调用方的规则，在[代码规范](../../../docs/conventions.md#日志)。日志不是业务数据，目录的位置见[存储](../../../docs/subsystems/storage.md#目录)。

## 服务

不提供服务。任何插件都不把 `logger` 写进 `inject`，也不在“依赖的服务”里列它：自带的 `ctx.logger` 不是被提供的服务，写进 `inject` 的插件会一直等待（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。

本插件停用或启动失败时，`ctx.logger` 照常可用，记录只进 Cordis 自带的缓冲区（最近 1000 条），不落盘。

### 记录从哪来

| 来源 | 怎样到达 | `src` |
|---|---|---|
| Host 插件与入口的 `ctx.logger.info()`、`warn()`、`error()`、`debug()` | 本插件经 `ctx.logger.exporter()` 登记的输出端 | `host` |
| 本插件启动之前产生的记录 | 激活时从 `ctx.logger.buffer` 取出，按原来的顺序和时间写入 | `host` |
| 界面的警告与错误 | `log/write` | `desktop` |

主进程的日志不经过这里，它写自己的 `main-<日期>.log`（[apps/desktop](../../../apps/desktop/README.md)）。Host 进程因未捕获的异常退出时，最后的错误由入口写到标准错误，主进程把它记进自己的那一份（[apps/host](../../../apps/host/README.md)）。

### 一条记录怎样变成一行

Cordis 交给输出端的是 `{ ts, name, type, level, args }`。`args` 按调用约定 `ctx.logger.info("fixed english message", { 字段 })` 解读，由 [`@sokami/contracts`](../../../packages/contracts/README.md#readlogargs) 的 `readLogArgs` 实现，三个输出端共用：

| `args` 的形状 | `msg` | `fields` |
|---|---|---|
| `[字符串]` | 这个字符串 | 没有 |
| `[字符串, 普通对象]` | 这个字符串 | 这个对象 |
| `[Error]` | 它的 `message` | `{ error }`，不带 `cause` |
| 其他 | 第一个参数是字符串时取它，否则是空字符串 | `{ args: 其余的参数 }` |

- `msg` 与 `fields` 都经过 [`redact`](../../../packages/contracts/README.md#redact) 再序列化。字段里的 `Error` 由它转成 `{ name, message, stack, … }`。
- 第三行是 Cordis 自己和第三方代码的写法。Cordis 遇到“唯一的参数是带 `cause` 的 `Error`”时，先把 `cause` 作为单独的一条记录交出来，再交这个错误本身；遇到 `AggregateError` 时逐个交出里面的错误。所以这一行不再重复 `cause`。本项目的代码把错误放进字段：`ctx.logger.error("request failed", { error })`。
- 消息里的 `%s` 这类占位符不展开，原样写出。消息是固定的字符串，变化的部分在字段里。
- 一行序列化之后超过 65536 个字符时，`fields` 换成 `{ "truncated": true }`。
- 序列化失败时（字段里有 `redact` 之后仍然不能表示成 JSON 的值），`fields` 换成 `{ "unserializable": true }`。记录本身不丢。

## 协议

`src/protocol.ts` 登记一个方法。

```ts
// src/protocol.ts
import type { JsonObject } from "@sokami/contracts";

export interface LogEntry {
  ts: number;                  // 界面记下这条日志的时刻，毫秒
  level: "warn" | "error";
  name: string;                // 记录器的名字，通常是桌面插件名
  msg: string;
  fields?: JsonObject;
}

declare module "@sokami/contracts" {
  interface Methods {
    "log/write": { params: { entries: LogEntry[] }; result: Record<string, never> };
  }
}
```

| 方法 | 谁调用 | 参数 | 返回 | `data.code` | 引发的通知 |
|---|---|---|---|---|---|
| `log/write` | 桌面 `logger`，把攒下的警告与错误成批转来 | `{ entries }` | `{}` | — | — |

参数 schema（`src/rpc.ts`，都是 `z.strictObject`）：

| 字段 | 限制 |
|---|---|
| `entries` | 1 到 50 项 |
| `ts` | 正整数 |
| `level` | `"warn"` 或 `"error"`。界面的 `info` 与 `debug` 不转给 Host，只在开发者工具的控制台里 |
| `name` | 1 到 64 个字符 |
| `msg` | 1 到 2000 个字符 |
| `fields` | 可选。JSON 对象，序列化之后不超过 8192 个字符 |

- 不满足 schema 的请求得到 `-32602`，整批不写。桌面的 `logger` 在发出之前把自己的记录裁到这些上限之内。
- 转来的内容当作数据：`msg` 与 `fields` 经过 `redact`，写出的行带 `"src":"desktop"` 和连接的 ID，不会被当成 Host 自己的记录。
- 级别低于配置的 `level` 的条目不写，也不计入频率上限：`level` 为 `"error"` 时转来的 `warn` 被略过。
- 频率上限按连接计：每 10 秒最多 200 条。窗口是固定的：这条连接上第一条被接受的条目开启一个 10 秒的窗口，窗口内接受满 200 条之后的条目被丢弃；窗口结束后到达的第一条开启下一个窗口。时间取 `performance.now()`，测试里换成假的时钟。超出的条目被丢弃，请求照常返回 `{}`。之后这条连接上第一条被接受的条目之前，先写一条 `warn`（`desktop log entries dropped`，字段 `{ connection, dropped }`）。这条连接此后再没有条目时（页面已经重新加载），这条 `warn` 在别的连接开启新窗口时写出，过期的窗口随之清掉。
- 处理函数是同步的，返回时这批记录已经写出。
- 这个方法只写日志，不触发任何别的行为。

## 数据

### 文件

`<日志目录>/host-<日期>.log`，例如 `logs/host-2026-11-18.log`。日志目录取自 `ctx.platform.paths().logs`，不存在时由本插件创建（`mkdir` 带 `recursive`）。桌面上主进程也往这个目录写自己的 `main-<日期>.log`，通常已经先建好了它；两边各自在写之前确认目录存在，各管各的文件。日期是本机时区的年月日。

文件是 UTF-8 的 JSON Lines：一行一条记录，一个 JSON 对象，以 `\n` 结尾。

```json
{"time":"2026-11-18T14:03:21.123+08:00","level":"info","src":"host","name":"sessions","msg":"turn completed","fields":{"sessionId":"ses_01jd3k8z5vq4w7r9t2y6n8b0ca","turnId":"trn_01jd3k8z6c0m3e5g7j9n1q3s5v","outcome":"completed","durationMs":8421}}
{"time":"2026-11-18T14:03:25.007+08:00","level":"error","src":"desktop","conn":"con_1","name":"conversation","msg":"render failed","fields":{"error":{"name":"TypeError","message":"…","stack":"…"}}}
```

| 字段 | 内容 |
|---|---|
| `time` | 记录产生的时刻，本机时区的 ISO 8601，带毫秒与时区偏移。界面转来的记录用条目里的 `ts` |
| `level` | `error`、`warn`、`info`、`debug` |
| `src` | `host` 或 `desktop` |
| `conn` | 只在 `src` 为 `desktop` 时：转来这条记录的连接的 ID |
| `name` | 记录器的名字。默认是插件名（`sessions`、`model-pi-ai`）；`ctx.logger("sessions:title")` 得到另起名字的记录器 |
| `msg` | 固定的英文消息 |
| `fields` | 可选。脱敏之后的结构化字段 |

### 写入

- 记录用同步的追加写入逐条写出（`fs.writeSync`，文件以追加方式打开）。调用 `ctx.logger.info()` 返回时这一行已经交给操作系统：进程异常退出不丢已经记下的记录，行的顺序就是调用的顺序。不逐条 `fsync`。
- 写到哪个文件由写入时的日期决定。日期变了就关闭旧文件、打开新文件，并做一次清理（见下）。
- 单个文件的上限是 32 MiB（常量 `MAX_FILE_BYTES`）。打开文件时取它已有的大小作起点（同一天重启后接着算），之后按写出的字节数累加。一条记录写进去会超过上限时，改写最后一条 `warn`（`log file size limit reached`），这条记录和当天其余的记录丢弃。`info` 级别下一天的日志量远小于这个数，它防的是出错的循环把磁盘写满。
- 写入失败（磁盘已满、文件被移走）或换日期时新文件打不开，输出端都不抛错：`ctx.logger` 的调用方不应当因为日志写不进去而失败。输出端关闭文件并丢弃之后的记录，30 秒（常量 `REOPEN_DELAY_MS`）后的下一条记录到来时重新打开；恢复之后先写一条 `warn`（`log records were dropped`，字段 `{ dropped, code }`，`code` 是失败的错误码）。
- 本插件自己的这几条记录（`log file size limit reached`、`log records were dropped`、`desktop log entries dropped`，以及保留一节的两条）直接写进文件，`name` 是 `logger`，不经 `ctx.logger`：经它会在输出端里再次进入输出端。所以它们不出现在开发时的终端里。

### 保留

激活时和每次换日期时，删除日志目录里日期早于“今天减去 `retentionDays`”的 `host-<日期>.log`。只删文件名匹配 `host-YYYY-MM-DD.log` 的文件，别的文件（主进程的 `main-<日期>.log`、用户放进来的东西）不动。删不掉的文件记一条 `warn`（`old log file not removed`，字段 `{ file, code }`），下次再试；目录读不出来时记 `log retention failed`。

### 启动与卸载

激活时依次：创建日志目录；打开当天的文件；做一次清理；把 `ctx.logger.buffer` 里已有的记录按级别过滤后写入；登记输出端；登记 `log/write`。目录建不出来或文件打不开时，`apply` 抛 `SokamiError`：`code` 为 `logger.open_failed`（`src/protocol.ts` 的常量对象 `LoggerErrorCode` 的 `openFailed`），`details` 是 `{ path }`，`path` 是日志目录。打开之后核对它是普通文件：Windows 上以追加方式打开一个同名的文件夹不报错，要到写入时才失败，所以不是普通文件时当作打不开。Host 的装配随之失败（[启动失败的报告](../platform/README.md#启动失败的报告)）。

卸载时在同一个清理函数里先撤销输出端、再关闭文件。写入是同步的，没有需要等待的缓冲。Host 退出时本插件是清单里最后一个被卸载的，所以其他插件收尾时记下的日志都能落盘（[apps/host](../../../apps/host/README.md)）。

本插件没有表和设置。

## 配置

```ts
export const Config = z.strictObject({
  level: z.enum(["error", "warn", "info", "debug"]).default("info"),
  retentionDays: z.number().int().min(1).max(365).default(14),
});
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `level` | `"info"` | 写进文件的最低级别。排查问题时在[用户补丁](../../../profiles/README.md#用户补丁)里改成 `"debug"`：`{ "host": { "logger": { "config": { "level": "debug" } } } }`，重启后生效 |
| `retentionDays` | `14` | 日志文件保留的天数 |

级别经输出端的 `levels.default` 生效，对所有记录器一样。数值是 Cordis 的：`error` 0、`warn` 1、`info` 2、`debug` 3；Cordis 的 `LoggerLevel` 是 `const enum`，代码里用数值常量。

## 模型可见内容

无。日志不进入模型请求。日志里也没有对话正文：调用方只记 ID 和长度。

## 验证过的行为

下面的行为在 `@deepseek-ai/cordis` 4.1.0 上实际运行过（探针 `probe10`、`probe12`），并对照了包内的 `src/logger.ts`：

- 每条记录都进 `ctx.logger.buffer`：它由 Cordis 自带的一个输出端填写，这个输出端一直在，与本插件登记的输出端并列。缓冲区上限 1000 条，不收 `debug`。
- 输出端收到的记录有 `sn`、`ts`、`name`、`type`、`level`、`args`、`fiber` 七个字段；`ts` 是毫秒时间戳。
- 输出端带 `levels: { default: 3 }` 时收到 `debug`；不带时只收到 `info` 及以上。
- 记录的 `name` 取自插件导出的 `name`；`ctx.logger("model-pi-ai:stream")` 的记录以它为名。
- 唯一的参数是带 `cause` 的 `Error` 时输出端收到两条记录，`cause` 在前；`AggregateError` 时每个内部错误一条，没有它自己的一条。字段里的 `Error` 原样到达。
- 消息里的 `%s` 原样到达：格式化由输出端自己决定做不做。
- 登记输出端的插件卸载后，输出端被撤销。
- 名叫 `logger` 的插件能正常激活。

在应用里运行过的（W02，构建产物，经调试协议操作页面并读日志文件）：

- 启动之前的记录从缓冲区补写：文件的头两行是入口的 `host starting`、`host started`，它们产生在本插件激活之前。
- `log/write`：页面里没有被接住的异常以 `"src":"desktop"`、`"conn":"con_1"` 落盘；消息里的 `token=…` 落盘后是 `[REDACTED]`。
- `level` 经用户补丁改成 `"warn"` 后文件里没有 `info` 记录；配置里拼错的字段在加载补丁时被拒绝，本插件不启动，文件不创建。
- 当天的文件名被一个文件夹占着：`apply` 抛 `logger.open_failed`，启动失败视图显示“无法写入日志文件。”；删掉文件夹后“重试”恢复。`fs.openSync(<文件夹>, "a")` 在 Windows 上不报错这一点就是在这里发现的。

换日期、大小上限、写入失败后的恢复、保留、频率上限只由测试覆盖（真实的文件、假的时钟），没有在应用里触发。测试在开发用的 Node 24.22.2 与 Electron 内嵌的 Node 24.22.2 上都通过。

## 测试

有针对性测试，在临时目录里用真实的文件，`ctx.platform` 与 `ctx.rpc` 用假的，时钟用假的。代码分成五个文件：

| 文件 | 内容 |
|---|---|
| `src/line.ts` | 一条记录变成一行：字段的顺序、本地时间、脱敏、超长与序列化不了的字段 |
| `src/log-file.ts` | 当天的文件：追加写入、换日期、大小上限、写入失败与恢复、保留 |
| `src/rpc.ts` | `log/write` 的 schema、频率上限、处理函数 |
| `src/exporter.ts` | 启动的各步：打开文件、补写缓冲区、登记输出端与 `log/write`；时钟由外面传入 |
| `src/index.ts` | `name`、`inject`、`Config`、`apply` |

覆盖：

- “一条记录怎样变成一行”表里的四种形状；字段里的凭据被替换；超长的行与序列化不了的字段。
- 级别：`level` 为 `info` 时 `debug` 不写；为 `debug` 时写。
- 启动之前的记录从缓冲区写入，顺序与时间不变。
- 换日期后写进新文件；早于保留天数的 `host-*.log` 被删，别的文件不动。
- 到达大小上限后只多一条 `warn`，之后的记录不写。
- 写入失败时 `ctx.logger.info()` 不抛错，30 秒之内不再碰文件；恢复后有一条说明丢弃条数的 `warn`。换日期时新文件打不开也一样。
- 当天的文件名被一个文件夹占着时，`apply` 抛 `logger.open_failed`。
- 卸载之后的记录不写，文件已经关闭。
- `log/write`：写出的行带 `src` 与 `conn`，时间取条目的 `ts`；低于 `level` 的条目不写；schema 的每一项上限各有一个被拒绝的例子和一个刚好合格的例子（拒绝在 Host 的 `rpc` 里成为 `-32602`）；超出频率上限的条目被丢弃并留下一条 `warn`，窗口是固定的，再没有条目的连接由别的连接带出它的条数。

## 限制与后续

- 本插件启动之前的 `debug` 记录不保留：那时只有 Cordis 的缓冲区在收，它不收 `debug`。
- 本插件卸载之后的记录（`rpc` 关闭连接、入口的收尾）不落盘。
- 没有按记录器分别设置级别。输出端的 `levels` 支持按名字给，需要时在 `Config` 里加一个映射。
- 不压缩、不上传日志。界面上“打开日志文件夹”的入口在设置的“关于”页（[桌面的 `shell`](../../desktop/shell/README.md)）。
- 开发时在终端里看 Host 的日志，由入口负责，不经本插件（[apps/host](../../../apps/host/README.md)）。
- v0.2 起：命令的输出、文件的内容同样不进日志，只记 ID、长度和退出码。
