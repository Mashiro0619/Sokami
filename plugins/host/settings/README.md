# @sokami/host-settings

应用级的小设置：一张键值表，按键声明的 schema 校验，变化时通知 Host 里的监听和所有窗口。它提供 `ctx.settings`，并在 GUI 连接上提供 `settings/get`、`settings/set` 与通知 `settings/changed`。

- 依赖的服务：`storage`（表）、`rpc`（方法与通知）。
- 使用者：Host 的 [`models`](../models/README.md)（`models.defaultModel`、`models.defaultReasoning`）；桌面的 [`settings`](../../desktop/settings/README.md)，它把全部键镜像到界面一侧，别的桌面插件经它读写。
- 键的归属与命名规则在[存储](../../../docs/subsystems/storage.md#设置)，设置与插件配置的区别在[插件系统](../../../docs/subsystems/plugins.md#配置与设置)。本页是声明、读写、校验和通知的精确语义。

设置键分两类，本插件对它们的处理不同：

| | Host 插件的键 | 桌面 GUI 插件的键 |
|---|---|---|
| 形式 | `<Host 插件名>.<名字>`，例如 `models.defaultModel` | `view.<桌面插件名>.<名字>`，例如 `view.theme.mode` |
| 谁声明 schema 与默认值 | 拥有它的 Host 插件，经 `ctx.settings.declare()` | 拥有它的桌面插件，在界面一侧 |
| 本插件写入时 | 按声明的 schema 校验 | 不校验，原样保存 |
| `settings/get` 里的值 | 当前值；没有保存过时是默认值 | 保存过的值；没有保存过的键不出现 |
| Host 里读写 | `ctx.settings.get`、`set`、`watch` | 类型上不可用：Host 不解读它们 |

## 服务

```ts
import type { SettingKey, SettingValues } from "@sokami/contracts";
import type { z } from "zod";

export interface SettingDefinition<K extends SettingKey> {
  schema: z.ZodType<SettingValues[K]>;
  default: SettingValues[K];
}

export interface SettingsService {
  declare<K extends SettingKey>(key: K, definition: SettingDefinition<K>): () => void;
  get<K extends SettingKey>(key: K): SettingValues[K];
  set<K extends SettingKey>(key: K, value: SettingValues[K]): void;
  watch<K extends SettingKey>(key: K, listener: (value: SettingValues[K]) => void): () => void;
}
```

四个方法都是同步的。键与值的类型来自 [`@sokami/contracts` 的 `SettingValues`](../../../packages/contracts/README.md#协议版本与类型登记)：插件在自己的 `src/protocol.ts` 里登记，键写错或值的类型不对在类型检查时报错。

```ts
// 示意：plugins/host/models/src/protocol.ts
declare module "@sokami/contracts" {
  interface SettingValues {
    "models.defaultModel": ModelId | null;
    "models.defaultReasoning": ReasoningLevel;
  }
}

// 示意：plugins/host/models/src/index.ts 的 apply 里
ctx.settings.declare("models.defaultModel", { schema: modelIdSchema.nullable(), default: null });
```

| 方法 | 语义 | 失败 |
|---|---|---|
| `declare(key, { schema, default })` | 声明一个键。返回撤销函数；声明挂在调用它的插件上，插件卸载时自动撤销。声明时就用 `schema` 检查库里已有的值（见[读出时的校验](#读出时的校验)） | 抛 `Error`，调用它的插件启动失败。三种情况见下 |
| `get(key)` | 返回当前值：保存过并且通过校验的值，否则是默认值。不读库，值来自内存 | 键没有声明：抛 `Error` |
| `set(key, value)` | 把值设成 `value`。与当前值相同（两者 `JSON.stringify` 的文本相同，与 `view.` 键的比较方式一样）时什么也不做；否则写库，然后依次调用这个键的监听、发 `settings/changed` | 键没有声明：抛 `Error`。写库失败时抛出 SQLite 的错误，内存里的值不变，不调用监听、不发通知 |
| `setMany(values)` | 同一事务保存全部变化项，提交成功后先更新完整镜像，再调用各键监听，最终只发一条 `settings/changed` | 任一项写入失败时回滚全部写入，内存和监听保持不变 |
| `watch(key, listener)` | 值变化时用新值调用 `listener`。登记时不调用。返回撤销函数；登记挂在调用方身上 | 键没有声明：抛 `Error` |

`declare` 的失败（都是程序错误，`message` 里带键）：

| 情况 | `message` |
|---|---|
| 键不是 `<插件名>.<名字>` 的形式，第一段不是调用它的插件的名字，或第一段是 `view` | `setting "<key>" must be declared by plugin "<第一段>"` |
| 这个键已经声明过 | `setting "<key>" is already declared` |
| `default` 通不过它自己的 `schema` | `default of setting "<key>" does not match its schema` |

规则：

- **先声明，后使用。** 插件在 `apply` 里声明自己的全部键。读写别的插件的键时把那个插件写进 `inject`：它的声明先于自己完成。
- **键的形式。** `<插件名>.<名字>`：插件名是所有者导出的 `name`（与它的目录名相同，[生命周期](../../../docs/subsystems/plugins.md#生命周期)），名字是小驼峰的一段（`[a-z][a-zA-Z0-9]*`）。整个键不超过 128 个字符。第一段由本插件检查：它取调用方的插件名（`this.ctx.fiber.name`）来比对，所以一个插件声明不了别人的键。
- **值是 JSON。** `SettingValues` 里登记的类型只用 JSON 能表示的值；`undefined`、`Date`、`Map` 不能用。序列化之后不超过 65536 个字符。
- **`schema` 只检查值的形状。** 值指向别的对象时（例如模型 ID），那个对象是否还在由所有者在使用时判断，不写进 schema：对象被删除不应当让已经保存的设置变成“不合法”。
- **Host 里的 `set` 不再校验。** 调用方是带类型的同进程代码。从 GUI 连接进来的写入在 `settings/set` 的处理函数里校验。
- **读出的值不要修改。** `get` 返回的对象是内存里的那一份，改它不会保存，还会让下一次比较出错。要改就构造新值再 `set`。
- **不要在 `ctx.storage.transaction` 的回调里调用 `set`。** `set` 写库之后立刻通知；它若处在别人的事务里，通知发出时外层事务还没有提交，外层回滚之后界面拿到的就是一个不存在的值。需要“改一个对象并同时改一个设置”时，先提交对象的事务，再调用 `set`。两步之间崩溃留下的不一致由读取方承担，例如默认模型指向一个已经删除的模型时，界面把它当作没有设置，改用第一个模型（[桌面的 `models`](../../desktop/models/README.md#新会话的默认选择)）。
- **监听的调用。** 同步，按登记的先后。一个监听抛错时记 `error`（键、异常），其余监听照常调用，`set` 不因此失败。监听先于 `settings/changed`：监听里引起的别的通知先到达界面。

### 读出时的校验

库里的值在两个时刻被检查，各一次：

1. 插件激活时把 `settings_entry` 全部读进内存。`value_json` 不是合法 JSON 的行被当作不存在，记一条 `warn`（键）。
2. `declare` 时用 `schema` 检查这个键已保存的值。通不过的值被当作没有保存过：`get` 返回默认值，记一条 `warn`（键与 Zod 给出的原因，不带值）。

两种情况下行都留在库里，下一次 `set` 把它覆盖。设置是偏好，一个读不懂的偏好不应当让应用启动失败；它也不会被悄悄用成别的含义，因为生效的是所有者声明的默认值。

## 协议

`src/protocol.ts` 登记两个方法、一个通知，定义 `settings.*` 的错误码。

```ts
// src/protocol.ts
import type { JsonValue } from "@sokami/contracts";

declare module "@sokami/contracts" {
  interface Methods {
    "settings/get": { params: Record<string, never>; result: { values: { [key: string]: JsonValue } } };
    "settings/set": { params: { key: string; value: JsonValue }; result: Record<string, never> };
  }
  interface Notifications {
    "settings/changed": { values: Record<string, JsonValue> };
  }
}

export const SettingsErrorCode = {
  unknownKey: "settings.unknown_key",
  invalidValue: "settings.invalid_value",
} as const;
export type SettingsErrorCode = (typeof SettingsErrorCode)[keyof typeof SettingsErrorCode];
```

| 方法 | 谁调用 | 参数 | 返回 | `data.code` | 引发的通知 |
|---|---|---|---|---|---|
| `settings/get` | 桌面 `settings`，握手之后一次 | `{}` | `{ values }` | — | — |
| `settings/set` | 桌面 `settings`，代拥有或使用这个键的桌面插件 | `{ key, value }` | `{}` | `settings.unknown_key`、`settings.invalid_value` | 值变了时 `settings/changed` |

| 通知 | 内容 | 何时 | 发给谁 |
|---|---|---|---|
| `settings/changed` | `{ values }`，只含本次提交中改变的键值 | `settings/set`、`ctx.settings.set()` 或 `ctx.settings.setMany()` 提交后 | 全部本地窗口，包括发起方 |

参数 schema（`src/rpc.ts`，都是 `z.strictObject`）：

- `key`：字符串，不超过 128 个字符，匹配 `KEY_PATTERN`：`^(?:view\.[a-z][a-z0-9-]*|(?!view\.)[a-z][a-z0-9-]*)\.[a-z][a-zA-Z0-9]*$`。也就是 `<插件名>.<名字>` 或 `view.<插件名>.<名字>`；`view.<名字>` 这样只有两段的不接受，否则它会被当作界面键原样保存。
- `value`：`z.json()`，并且 `JSON.stringify(value)` 不超过 65536 个字符。`z.json()` 拒绝 `undefined`、`NaN`、无穷大这些 JSON 表示不了的值。

不满足 schema 的请求得到 `-32602`。它们是界面的缺陷，不是用户会遇到的失败。

### settings/get

返回一个对象，包含：

- 每个已经声明的 Host 键和它的当前值。没有保存过的键给出默认值，所以界面不需要、也不应当再写一份 Host 键的默认值。
- 每个保存过的 `view.` 键和它保存的值。没有保存过的 `view.` 键不出现，由拥有它的桌面插件补默认值。

没有声明者的 Host 键（它的插件被停用，或已经从应用里移除）不出现，即使库里有这一行。

处理函数是同步的：响应反映的正是它在消息序列中那个位置的状态，之后的变化由 `settings/changed` 逐条带来（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）。

### settings/set

1. 键以 `view.` 开头：不校验值。与库里保存的值相同（序列化后的文本相同）时直接返回；否则写库、发 `settings/changed`。
2. 否则，键没有声明：`settings.unknown_key`，`details` 是 `{ key }`。
3. 如果声明为 `serviceOnly: true`，要求通过拥有者插件的专用方法整体更新，单独设置会返回 `settings.invalid_value`。其余键用声明的 `schema` 校验值。失败：`settings.invalid_value`，`details` 是 `{ key, issues }`，`issues` 的每一项是 `{ path, message }`，不带值。
4. 通过：效果与 `ctx.settings.set()` 相同，保存的是 `schema` 解析之后的值。与当前值相同时不写库、不通知。

- 请求成功只表示“值现在是这个”。值没有变化时没有通知，发起方不要等通知来确认。
- 多个窗口同时写同一个键时后写的生效，所有窗口随通知看到同一个结果（[并发修改](../../../docs/subsystems/protocol.md#并发修改)）。
- `view.` 键不需要事先登记：桌面插件第一次写入时这一行才出现。

## 数据

```sql
CREATE TABLE settings_entry (
  key        TEXT    NOT NULL PRIMARY KEY,   -- 设置键
  value_json TEXT    NOT NULL,               -- 值的 JSON 文本
  updated_at INTEGER NOT NULL                -- 最近一次写入的时间，毫秒
) STRICT;
```

- 一个键一行。没有行表示没有保存过：Host 键取默认值，`view.` 键由桌面的所有者补默认值。
- 写入是一条 `INSERT … ON CONFLICT (key) DO UPDATE`，自成一个事务。
- 迁移在 `src/migrations/0001-initial.ts`，激活时经 `ctx.storage.migrate("settings", …)` 执行。
- 激活时把整张表读进内存里的一个映射，此后 `get` 与 `settings/get` 都不读库。表很小：v0.1 有两个 Host 键和五个 `view.` 键。
- 本插件自己没有设置键。v0.1 的全部键和各自的所有者：

| 键 | 所有者 |
|---|---|
| `models.defaultModel`、`models.defaultReasoning`、`models.retryMaxAttempts`、`models.retryStrategy`、`models.retryBaseDelayMs`、`models.proxyMode`、`models.proxyUrl`、`models.noProxy` | Host 的 [`models`](../models/README.md) |
| `view.theme.mode` | 桌面的 [`theme`](../../desktop/theme/README.md) |
| `view.shell.sidebarWidth`、`view.shell.sidebarCollapsed` | 桌面的 [`shell`](../../desktop/shell/README.md) |
| `view.sessions.lastOpened` | 桌面的 [`sessions`](../../desktop/sessions/README.md) |
| `view.projects.collapsed` | 桌面的 [`projects`](../../desktop/projects/README.md) |
| `view.conversation.thinkingDisplay` | 桌面的 [`conversation`](../../desktop/conversation/README.md) |
| `view.composer.sendKey` | 桌面的 [`composer`](../../desktop/composer/README.md) |

每个键的类型、默认值与含义写在所有者的 README 里，这张表只用来找到它们。

## 配置

没有配置。键的长度上限（128）与值的大小上限（65536）是常量。

## 模型可见内容

无。设置不进入模型请求；影响模型请求的设置（例如默认模型）由读取它的插件决定怎样使用，并由那个插件记录进会话事件。

## 验证过的行为

- 服务方法里的 `this.ctx.fiber.name` 是调用方的插件名，`this.ctx.effect()` 登记的清理在调用方卸载时运行（Cordis 探针 `probe8`；本插件的测试也覆盖：别的插件声明不了 `test.` 的键，声明和监听随调用方卸载而撤销）。
- Zod 4.6.7 的 `z.json()` 接受嵌套的对象与数组，拒绝带 `undefined` 字段的对象、`NaN`、无穷大、`Date`、函数、`bigint`；`z.strictObject` 对多余的字段给出 `unrecognized_keys`（探针 `probe12`）。
- 本页“服务”与“协议”两节的行为由测试覆盖，见[测试](#测试)。测试在开发用的 Node 24.22.2 与 Electron 45.3.2 内嵌的 Node 上都通过。
- 写库失败（测试里用一个拒绝插入的触发器）：`set` 与 `settings/set` 抛出 SQLite 的错误，内存里的值不变，不调用监听、不发通知。

没有在应用里经界面运行过：v0.1.0 里第一个调用 `settings/get` 的桌面插件在 W05 之后才有。

## 测试

`src/settings.test.ts`，17 条。用真实的 Host `storage`（临时目录里的数据库）和假的 `platform`、`rpc`；假的 `rpc` 像真的一样先用参数 schema 校验再调用处理函数。测试用的键都以 `test.` 或 `view.test.` 开头，登记在测试文件自己的 `SettingValues` 里。

- `declare`：四种失败（别人的键、形式不对、重复、默认值不合 schema）；所有者卸载后 `settings/get` 不再给出这个键、`settings/set` 报 `settings.unknown_key`，重新声明后保存的值还在。
- `get` 与 `set`：没有保存过时是默认值；`set` 之后写了一行、监听被调用、发了一条 `settings/changed`，顺序是监听在前；值相同时（包括等于从没保存过的默认值）三件事都不发生；监听抛错记 `error`，其余监听和通知照常；撤销的监听、已卸载插件的监听不再被调用；没有声明的键在 `get`、`set`、`watch` 里抛错。
- 读出时的校验：库里的值通不过 schema 时 `get` 给默认值、行还在、`warn` 里不带值；`value_json` 不是 JSON 时同样。
- `settings/set`：`view.` 键原样保存，值变了才通知；没有声明的 Host 键是 `settings.unknown_key`；值不合法时是 `settings.invalid_value` 且 `issues` 不带值；键的形式不对、值过大、`NaN`、多余的字段是 `-32602`。
- `settings/get`：包含已声明的 Host 键（含默认值）与保存过的 `view.` 键，不包含没有声明者的 Host 键。
- 插件重新加载后保存的值还在。

## 限制与后续

- 没有删除一个键、恢复默认值的方法。要回到默认值就把默认值写进去。
- 不再使用的键（改了名的、所属插件已经移除的）留在表里，不清理。首个公开版本起，改名或删除一个键时带一条迁移。
- 没有按项目、按会话的设置。属于某个对象的偏好存在那个对象自己的表里（会话的模型在会话摘要里）。
- `view.` 键的值本插件不校验，写错的值会被保存并发给所有窗口，由所有者在读取时校验并退回默认值（[桌面的 `settings`](../../desktop/settings/README.md)）。
- 设置不随 `profile.patch.json` 改变：补丁改的是插件配置，见[配置与设置](../../../docs/subsystems/plugins.md#配置与设置)。
