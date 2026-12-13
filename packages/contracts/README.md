# @sokami/contracts

Host、GUI 和主进程共同依赖的最小约定：ID、业务错误、协议版本、发送回执与身份校验、首发与权限服务共用的模式枚举、RPC 方法与通知的类型登记、设置键的类型登记、JSON 值类型、脱敏函数、日志参数的解读。`isSendReceiptFor` 核对[发送回执](../../docs/subsystems/sessions.md#首发与发送回执)与提交目标。具体 RPC 和会话数据仍由 Host 插件的 `./protocol` 定义。

- 使用者：全部 Host 插件、[`@sokami/rpc`](../rpc/README.md)、`apps/host`、`apps/desktop`；桌面 GUI 插件主要用它的类型。
- 依赖：无。不导入 Node 模块、DOM 类型、Cordis、Zod，所以两个 TypeScript 程序（Host 与桌面）都能直接包含它。
- 规则的出处：ID 与时间见[代码规范](../../docs/conventions.md#id-与时间)，错误与版本见[通信协议](../../docs/subsystems/protocol.md)，脱敏见[安全](../../docs/subsystems/security.md#凭据)。本页是这些规则落到代码上的接口。

## 接口

```ts
// JSON
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type JsonObject = { [key: string]: JsonValue };

// ID
export type IdPrefix = "prj" | "ses" | "trn" | "stp" | "itm" | "mpr" | "mdl" | "crd" | "res";
export type Id<P extends IdPrefix> = string & { readonly __id: P };
export type ProjectId = Id<"prj">;
export type SessionId = Id<"ses">;
export type TurnId = Id<"trn">;
export type StepId = Id<"stp">;
export type ItemId = Id<"itm">;
export type ModelProviderId = Id<"mpr">;
export type ModelId = Id<"mdl">;
export type CredentialId = Id<"crd">;
export type ResourceId = Id<"res">;
export function newId<P extends IdPrefix>(prefix: P, now?: number): Id<P>;
export function isId<P extends IdPrefix>(prefix: P, value: unknown): value is Id<P>;

// 业务错误
export class SokamiError extends Error {
  readonly code: string;
  readonly details: JsonObject | undefined;
  constructor(code: string, message: string, options?: { details?: JsonObject; cause?: unknown });
}
export function isSokamiError(value: unknown): value is SokamiError;

// 协议
export const PROTOCOL_VERSION = 1;
export interface Methods {}
export interface Notifications {}
export type MethodName = keyof Methods & string;
export type ParamsOf<M extends MethodName> = Methods[M] extends { params: infer P } ? P : never;
export type ResultOf<M extends MethodName> = Methods[M] extends { result: infer R } ? R : never;
export type NotificationName = keyof Notifications & string;
export type PayloadOf<N extends NotificationName> = Notifications[N];

// 设置键
export interface SettingValues {}
export type SettingKey = keyof SettingValues & string;

// 封闭联合的穷尽检查
export function assertNever(value: never): never;   // 运行到就抛 Error，message 带上 value 的 JSON

// 脱敏
export const REDACTED = "[REDACTED]";
export function redact(value: string, options?: { secrets?: readonly string[] }): string;
export function redact(value: unknown, options?: { secrets?: readonly string[] }): unknown;

// 日志参数
export interface LogArgs { msg: string; fields: Record<string, unknown> | undefined }
export function readLogArgs(args: readonly unknown[]): LogArgs;

// 键级异步互斥与可回退事件投影
export class KeyedMutex {
  run<T>(key: string, task: () => Promise<T>): Promise<T>;
  get(key: string): Promise<void> | undefined;
  keys(): IterableIterator<string>;
}
export function projectRewindableLog<T extends { readonly seq: number }>(
  entries: readonly T[],
  rewindTarget: (entry: T) => number | undefined,
): { readonly active: T[]; readonly maxRewindSeq: number };
```

### ID

ID 的格式是 `<前缀>_<26 位小写 ULID>`，共 30 个字符，例如 `ses_01jd3k8z5vq4w7r9t2y6n8b0ca`。

| 前缀 | 对象 | 生成它的 Host 插件 |
|---|---|---|
| `prj` | 项目 | `projects` |
| `ses` | 会话 | `sessions` |
| `trn` | 轮次 | `sessions` |
| `stp` | 步骤（一次模型请求） | `sessions` |
| `itm` | 条目 | `sessions` |
| `mpr` | 模型服务 | `models` |
| `mdl` | 模型 | `models` |
| `crd` | 凭据 | `models`（凭据属于引用它的对象） |
| `res` | 资源（附件、大段粘贴、截断工具输出、Plan 文档） | `resources` |
| `apr` | 审批与 Plan 审阅请求 | `permissions` |
| `prl` | 持久化权限规则 | `permissions` |
| `que` | 运行期中途插入 / 待发排队消息 | `sessions` |
| `job` | 后台 Shell 任务 | `tool-shell` |
| `clr` | 结构化澄清问答请求（`ask_user`） | `permissions` |

- ULID 的 26 个字符用 Crockford Base32 的小写字母表 `0123456789abcdefghjkmnpqrstvwxyz`（没有 `i`、`l`、`o`、`u`）：前 10 个是 48 位的毫秒时间戳，后 16 个是 80 位随机数。第一个字符只会是 `0` 到 `7`。
- `newId(prefix)` 生成一个新 ID。同一类 ID 按字符串比较的顺序就是生成的顺序：时间戳在前；同一毫秒内再次调用时，随机部分在上一个的基础上加一。系统时钟回拨时沿用上一次的时间戳继续加一，所以顺序不会倒退。
- 这个单调性在一个进程内成立，靠模块里的一份“上一个 ID”状态。这是包里唯一的模块级状态：ID 生成器没有生命周期，不随插件装卸。
- 第二个参数 `now` 只给测试用，用来固定时间戳。
- 随机数来自全局的 `crypto.getRandomValues`（Node 与浏览器都有），不导入 `node:crypto`。
- `isId(prefix, value)` 检查前缀、长度、字母表和首字符，同时收窄类型。它是校验 ID 的唯一入口：别处不自己写正则、不自己拼 ID。
- 只有 Host 生成 ID。GUI 不生成业务对象的 ID，也不从 ID 里取时间。
- ID 在 RPC 参数里用 Zod 校验时，由所属插件在放参数 schema 的 `src/rpc.ts` 里包一层：`z.custom<SessionId>((value) => isId("ses", value))`。`src/protocol.ts` 不值导入 Zod；本包不依赖 Zod，所以不提供现成的 schema。

### SokamiError

Host 插件用它表示业务失败：`throw new SokamiError("session.not_found", "Session not found", { details: { sessionId } })`。

- `code` 是稳定的标识，形式 `域.原因`（[错误](../../docs/subsystems/protocol.md#错误)）。每个错误码在所属单元里定义为常量，抛出时用常量，不写字面量：插件的在它的 `src/protocol.ts`，库的在库自己的导出里（[错误](../../docs/subsystems/protocol.md#错误)）。
- `message` 是给开发者看的英文短句，进日志，不显示给用户。
- `details` 是这个错误码定义的结构化上下文，必须是 JSON 对象。不放凭据和正文。
- `cause` 是原始错误，只进日志，不随 RPC 发出。
- 用 `isSokamiError(error)`（跨模块副本安全的品牌符号守卫，兼容 `error instanceof SokamiError`）判断。Host 的 [`rpc`](../../plugins/host/rpc/README.md) 把它转成 JSON-RPC 的 `-32000` 错误（`data.code`、`data.details`）；别的异常是缺陷，转成 `-32603`。转换与反向的解析在 [`@sokami/rpc`](../rpc/README.md)。
- GUI 一侧收到的不是 `SokamiError`，是 `@sokami/rpc` 的 `RpcError`，按它的 `data.code` 分支。

### 协议版本与类型登记

`PromptTextLimits` 给出审批拒绝原因、澄清补充说明与计划反馈的 UTF-16 长度上限。Host 参数校验、桌面与 Web 输入框和计数提示共用这些数值。

- `PROTOCOL_VERSION` 是 GUI 连接的协议版本，握手时两端比较，何时加一见[握手](../../docs/subsystems/protocol.md#握手)。
- `Methods` 与 `Notifications` 是两个空接口，供各 Host 插件的 `protocol.ts` 用声明合并登记自己的方法与通知。它们只存在于类型层面。

  ```ts
  // 示意：plugins/host/projects/src/protocol.ts
  import type { ProjectId } from "@sokami/contracts";

  export interface Project { id: ProjectId; name: string; /* … */ }

  declare module "@sokami/contracts" {
    interface Methods {
      "project/list": { params: Record<string, never>; result: { projects: Project[] } };
      "project/rename": { params: { projectId: ProjectId; name: string }; result: { project: Project } };
    }
    interface Notifications {
      "project/updated": { project: Project };
      "project/removed": { projectId: ProjectId };
    }
  }
  ```

- `ParamsOf`、`ResultOf`、`PayloadOf` 从登记推出类型。Host 的 `ctx.rpc` 与桌面的 `ctx.host` 用它们给注册处理函数、发请求、发通知、订阅通知加上类型，方法名写错或参数不对在类型检查时报错。
- 一个 GUI 插件看得见哪些方法，取决于它 `import type` 了哪些 Host 插件的 `./protocol`：没有导入 `@sokami/host-projects/protocol` 的插件，类型上就没有 `project/list`。
- 平台连接上的方法不在这两个接口里。它们只有 Host 的 `platform` 插件和平台的应用两个使用者，类型在 [`@sokami/host-platform`](../../plugins/host/platform/README.md) 的 `./protocol`。
- `SettingValues` 是第三个空接口，登记设置键和它的值的类型，同样用声明合并。Host 插件在 `protocol.ts` 里登记自己的键（`"models.defaultModel": ModelId | null`），桌面 GUI 插件在自己的源码里登记 `view.` 键。Host 的 [`ctx.settings`](../../plugins/host/settings/README.md) 与桌面的 [`ctx.settings`](../../plugins/desktop/settings/README.md) 用它给读写加上类型。Host 的程序里没有桌面插件的登记，所以 Host 插件在类型上读写不了 `view.` 键；桌面插件 `import type` 了哪个 Host 插件的 `./protocol`，就看得见哪个插件的键。键的命名规则见[设置](../../docs/subsystems/storage.md#设置)。

### 时间

时间一律是整数毫秒的 Unix 时间戳，类型就是 `number`，字段名以 `At` 结尾；时长是毫秒，以 `Ms` 结尾。本包不为它们另设类型和函数。

### redact

`redact(value, options?)` 返回 `value` 的一份脱敏后的拷贝，不修改传入的值。它按形状尽力而为：挡住常见的泄露方式，不保证认出一切形式的密钥。所以它是第二道防线，第一道是不把凭据和正文交给日志与错误（[代码规范](../../docs/conventions.md#日志)）。做法取自 Codex 的 `sanitizer.rs`（`.references/codex/codex-rs/secrets/src/sanitizer.rs`，见[参考项目](../../docs/references.md)）。

规则：

| 对象 | 规则 | 例 |
|---|---|---|
| 对象的字段，按名字 | 名字不分大小写、去掉 `-` 与 `_` 之后，是 `authorization`、`proxyauthorization`、`cookie`、`setcookie`，或以 `apikey`、`accesskey`、`secretkey`、`privatekey`、`token`、`secret`、`password`、`passwd` 结尾：值整体换成 `[REDACTED]`。值是 `null` 或 `undefined` 时保留 | `Authorization`、`x-api-key`、`apiKey`、`access_token`、`clientSecret` |
| 字符串，按形状 | `Bearer ` 后面 16 个以上的令牌字符；`sk-` 开头的 20 个以上字符；`AIza` 开头的 39 位 Google/Gemini API Key；`http(s)://user:pass@` 与 `socks5(h)://user:pass@` 代理或请求 URL 认证段；URL 查询参数 `key`、`api_key`、`apikey`、`token`、`access_token` 的值；`api_key`、`token`、`secret`、`password` 后面跟 `:` 或 `=` 再跟 8 个以上非空白字符 | `?key=…&alt=sse` 变成 `?key=[REDACTED]&alt=sse`；`http://u:p@127.0.0.1:7890` 变成 `http://[REDACTED]@127.0.0.1:7890` |
| 字符串，按值 | `options.secrets` 里的每个值，出现在任何字符串里都被替换。短于 8 个字符的值不参与 | 这次请求用的 API Key、自定义请求头的值、代理 URL 密码 |
| `Error` | 转成普通对象 `{ name, message, stack }`，`SokamiError` 另带 `code`、`details`，有 `cause` 时带 `cause`；其中的字符串照上面的规则处理 | — |
| 数组与普通对象 | 逐项递归。嵌套超过 8 层的部分换成 `[Truncated]` | — |
| 其他 | 数字、布尔、`null` 原样；`bigint` 转成十进制字符串；超过 16384 个字符的字符串截断并以 `…` 结尾，截断处不切开代理对（落在一对代理的中间时退一个码元）。截断在脱敏之后：先截断会让横跨截断处的密钥留下一段认不出来的开头 | — |

- 单独叫 `key` 的字段不算凭据：设置的键、插槽的键都叫这个名字。`keyHint`、`inputTokens`、`maxTokens` 这类名字也不会被替换。
- 短于 8 个字符的值不按值替换：本地模型服务常用 `ollama`、`none` 这样的占位 Key，按值替换会把普通文字切碎。
- 它是无状态的，不记住任何值。知道明文的只有持有它的那段代码，由它把明文放进 `secrets`。

谁在哪调用：

| 调用方 | 什么时候 | `secrets` |
|---|---|---|
| Host [`logger`](../../plugins/host/logger/README.md) | 每条日志写出之前，包括 GUI 经 `log/write` 转来的 | 无 |
| Host [`rpc`](../../plugins/host/rpc/README.md) | 把错误交给连接之前，处理 `message` 与 `data.details` | 无 |
| Host [`models`](../../plugins/host/models/README.md) | 请求路径上，凡是从适配器出来的错误文本，在写进会话事件、日志或 `SokamiError` 之前 | 这次请求的 API Key，以及自定义请求头的全部值 |

### readLogArgs

`readLogArgs(args)` 把一次 `ctx.logger.info(…)` 调用的参数按[日志的调用约定](../../docs/conventions.md#日志)分成固定的消息 `msg` 与结构化字段 `fields`。四种形状各得到什么，见 Host `logger` 的[一条记录怎样变成一行](../../plugins/host/logger/README.md#一条记录怎样变成一行)。

- 使用者是三个输出端：Host [`logger`](../../plugins/host/logger/README.md)（落盘）、桌面 [`logger`](../../plugins/desktop/logger/README.md)（控制台与转发）、[`apps/host`](../../apps/host/README.md#开发时的标准输出)（开发时的标准输出）。放在本包是因为 Host 与桌面两边都要用。
- 它不脱敏，调用方接着对 `msg` 与 `fields` 调用 `redact`。唯一的例外是“唯一的参数是 `Error`”那一行：`fields.error` 是这个错误经 `redact` 转成的普通对象，去掉了 `cause`。
- `args` 的类型是 `readonly unknown[]`，本包不依赖 Cordis。

## 测试

ID 与脱敏都是纯逻辑，有针对性测试（[测试](../../docs/testing.md)）：

- ID：格式；`isId` 拒绝别的前缀、大写、字母表之外的字符、首字符大于 `7`；同一毫秒内 2000 个 ID 严格递增且不重复；时钟回拨后仍然递增。
- 日志参数：四种形状各得到什么；原型为 `null` 的对象算普通对象，数组和 `Date` 不算。
- 脱敏：上表每一行各有正例与反例（`key`、`keyHint`、`inputTokens` 不被替换）；短值不参与；不修改传入的值；深度与长度的上限。

这些行为用一份参考实现检查过（31 项全部通过），本包实现时把它改写成正式的测试。

## 限制与后续

- `redact` 认不出没有固定形状、又没有经 `secrets` 给出的密钥。新接入一种凭据时，在持有明文的地方把它放进 `secrets`，并给它的形状补一条规则。
- `Methods` 的登记靠 `import type` 带入。运行时没有方法清单，Host 的 `rpc` 以实际登记的处理函数为准。
- 交互审批、澄清与 Plan 审阅均通过通知与普通 RPC 方法协作，不需要 Host 向 GUI 发请求的登记接口。
