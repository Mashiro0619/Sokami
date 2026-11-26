# @sokami/desktop-i18n

桌面 GUI 插件 `i18n` 提供服务 `ctx.i18n`：各插件的词典注册、按键取词、插值与复数，以及时间和数量的格式化。界面上的每一段文字都经它得到。

- 依赖的服务：无。不消费任何 Host 协议。
- 依赖的库：[`@sokami/store`](../../../packages/store/README.md)（`Source`、`createStore`）、`@sokami/contracts`（`SokamiError`）。不导入 React，不用 i18next。
- 使用者：每个桌面插件注册自己的词典；`apply` 里的代码用 `ctx.i18n.t`；组件用 [`slots`](../slots/README.md#组件的-props) 的渲染器给的 prop `t`；[`commands`](../commands/README.md) 用它把命令标题变成文字。
- 词典的模型（键怎么命名、文字不写在组件里）在[桌面 GUI](../../../docs/subsystems/desktop-gui.md#词典)，文案的写法在[文案](../../../docs/design/copy.md)。本页写接口、取词的规则、格式化函数的规则。
- 别的插件对本包只做两件事：`import type`，以及用声明合并扩充 `Messages`。

## 服务

```ts
import type { Source } from "@sokami/store";

export type Locale = "zh-CN";

export interface Messages {}

export type MessageKey = { [P in keyof Messages]: keyof Messages[P] & string }[keyof Messages];

export interface PluralForms {
  readonly zero?: string;
  readonly one?: string;
  readonly two?: string;
  readonly few?: string;
  readonly many?: string;
  readonly other: string;
}

export type Message = string | PluralForms;

export type Dictionary<P extends string = string> = { readonly [K in `${P}.${string}`]: Message };

export type MessageParams = { readonly [name: string]: string | number };

export type Translate = (key: MessageKey, params?: MessageParams) => string;

export interface I18n {
  register(locale: Locale, dictionary: Dictionary): () => void;
  readonly t: Translate;
  readonly locale: Source<Locale>;
  readonly formatRelativeTime: (timestamp: number, now?: number) => string;
  readonly formatDateTime: (timestamp: number) => string;
  readonly formatDuration: (ms: number) => string;
  readonly formatCount: (n: number) => string;
  readonly formatNumber: (n: number) => string;
}
```

- `src/index.ts` 用声明合并把 `i18n: I18n` 加到 `@deepseek-ai/cordis` 的 `Context` 上。
- `t` 和五个格式化函数是不依赖 `this` 的函数，引用在 `i18n` 的整个生命周期里不变，可以直接作为值传出去：`inject: () => ({ formatRelativeTime: ctx.i18n.formatRelativeTime })`。
- 类型定义在 `src/types.ts`，从包根导出；逻辑在不依赖 Cordis 的 `src/core.ts`（`createCore`），`src/index.ts` 里的服务只负责取调用方的插件名和挂撤销。
- 上面的类型，连同[类型登记](#类型登记)里的写法和反例（写错的键、第一段不是本插件的键、没有登记的语言），在 TypeScript 7.0.2 的 `strict` 下做过类型检查。取词与格式化的规则由测试覆盖，见[测试](#测试)。

### register

`ctx.i18n.register(locale, dictionary)` 注册一个插件在一种语言下的词典，返回撤销函数。撤销同时挂在调用它的插件上（`return this.ctx.effect(() => 撤销)`），插件卸载时自动执行；重复调用没有效果。

- `locale`：v0.1 只有 `"zh-CN"`。
- `dictionary`：键到词条的普通对象。词条是字符串，或者按复数类别给出几种形式的对象（见[复数](#复数)）。
- 键是 `<插件>.<区域>.<含义>`，小驼峰。第一段必须等于调用 `register` 的插件名，后面至少还有一段。插件名是 `this.ctx.fiber.name`：`@deepseek-ai/cordis` 4.1.0 的类型声明把它定义为拥有调用方上下文的 fiber 的显示名；它等于插件导出的 `name`，这一点实际运行过（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。`i18n` 自己读它，不由调用方传入，所以一个插件没法往别人的名下注册。
- 一个插件可以对同一种语言调用多次，只要键不重复。
- 检查是整体的：有一个键不合格，整个词典都不注册。
- 每个插件在 `apply` 里先注册词典，再注册命令和插槽。Cordis 按注册的逆序清理，所以卸载时组件先消失，词典后撤销。

失败是同步抛出的 `SokamiError`；在 `apply` 里抛出就是这个插件加载失败。

| `code` | 条件 | `details` |
|---|---|---|
| `i18n.foreign_key` | 某个键的第一段不是调用方的插件名，或者第一段之后没有内容 | `{ key, plugin }` |
| `i18n.duplicate_key` | 某个键在这种语言下已经注册过 | `{ key, locale, plugin }` |

第一段的规则已经使两个插件不可能注册同一个键；`i18n.duplicate_key` 出现在同一个插件把一个键注册了两次的时候。词条的类型（是不是字符串、复数对象有没有 `other`）由 `Dictionary` 的类型保证，不在运行时重复检查。

### 类型登记

`Messages` 登记每个插件的词典类型：键是插件名，值是这个插件的词典的类型。`MessageKey` 是全部已登记词典的键的并集，所以 `t("写错的键")` 在类型检查时报错。登记写在词典文件里。

```ts
// 示意：plugins/desktop/projects/src/locales/zh-CN.ts
import type { Dictionary } from "@sokami/desktop-i18n";

export const zhCN = {
  "projects.sidebar.label": "项目",
  "projects.sidebar.add": "添加项目",
  "projects.remove.title": "移除项目“{name}”？",
  "projects.command.add": "添加项目",
} satisfies Dictionary<"projects">;

declare module "@sokami/desktop-i18n" {
  interface Messages {
    projects: typeof zhCN;
  }
}
```

```ts
// 示意：plugins/desktop/projects/src/index.ts
import { zhCN } from "./locales/zh-CN";

export function apply(ctx: Context): void {
  ctx.i18n.register("zh-CN", zhCN);
  // 之后才注册命令和插槽
}
```

- `satisfies Dictionary<"projects">` 检查每个键都以 `projects.` 开头、每个值都是词条，同时保留键的字面量类型供 `typeof zhCN` 使用。
- 桌面的全部源码是同一个 TypeScript 程序，所以一个插件能在类型上用到别的插件的键（设置页的目录标题、命令的标题都是这样传递的）。类型上有这个键不代表运行时注册了它：那个插件不在组合里时按[缺词](#缺词与缺参数)处理。
- 增加第二种语言时，新词典标注成 `typeof zhCN`，使两种语言的键保持一致。
- 声明合并一律写 `declare module "@sokami/desktop-i18n"`（本包自己的测试写 `"./index.ts"`），不直接指向定义 `Messages` 的 `src/types.ts`。两种写法混用时，TypeScript 7 的结果随文件的检查顺序变化：实际遇到过，按字母排在 `i18n` 之前的插件带上词典后，经 `./types.ts` 合并进去的键不再属于 `MessageKey`。

### t

`ctx.i18n.t(key, params?)` 返回 `key` 在当前语言下的文字。它是同步的，不抛错。

1. 在当前语言的词典里查 `key`。没有：按[缺词](#缺词与缺参数)返回。
2. 词条是复数对象时，按[复数](#复数)选出一个字符串。
3. 把字符串里的每个 `{name}` 换成 `params.name`，规则见[插值](#插值)。

组件拿到的 `t` 是 [`slots`](../slots/README.md#条目的渲染) 的渲染器给的 prop，行为与 `ctx.i18n.t` 相同；当前语言变化时渲染器换一个新的函数引用，使组件重新渲染。

### 插值

- 占位符写成 `{name}`，`name` 以字母开头，只含字母和数字（`[A-Za-z][A-Za-z0-9]*`）。不符合这个形状的花括号原样保留，没有转义的写法。
- 参数是字符串时原样插入。
- 参数是数字时按 `formatNumber` 插入，所以 `12345` 显示成 `12,345`。不想要千位分隔符的数字（端口、年份）由调用方先转成字符串。
- 多给的参数被忽略。
- 同一个占位符可以出现多次。

### 复数

词条写成对象时，按 `new Intl.PluralRules(当前语言).select(params.count)` 得到的类别取对应的形式；对象里没有这个类别时取 `other`。选出来的字符串再做插值，`{count}` 也在其中。

```ts
// 示意：英文词典里的写法
"models.list.count": { one: "{count} model", other: "{count} models" },
```

- `other` 必填，其余类别（`zero`、`one`、`two`、`few`、`many`）按语言需要给出。
- `params.count` 不是数字时取 `other`，并按缺参数处理 `count`。
- `zh-CN` 的类别永远是 `other`（测试里确认 `select(1)` 是 `other`）。中文词典因此直接写字符串，量词写在词条里：`"{count} 个模型"`。数量为 0 时要换说法的，由调用方换一个键。

### 缺词与缺参数

| 情况 | 返回 | 日志 |
|---|---|---|
| 当前语言的词典里没有这个键 | 键本身 | `ctx.logger.warn("missing message", { key, locale })` |
| 字符串里有占位符而 `params` 里没有对应的参数 | 占位符原样留在文字里，例如 `移除“{name}”？` | `ctx.logger.warn("missing message parameter", { key, name })` |

每个键的缺词只记一次，每个键的每个参数名的缺参数只记一次，直到 `i18n` 卸载。没有回退到别的语言的查找。

### locale

`ctx.i18n.locale` 是当前语言的源。v0.1 的快照恒为 `"zh-CN"`，没有改变它的方法，也不读系统语言。取词、复数和格式化都按它查，不写死 `"zh-CN"`；`slots` 的渲染器和 `commands` 的状态源已经订阅它，所以以后加上切换语言时这两处不用改。

### 格式化

五个函数实现[文案](../../../docs/design/copy.md)里“时间”“数量”两节的规则。它们都按当前语言和本机时区工作；`Intl` 的格式化对象按语言创建一次并缓存。组件经注入得到它们，渲染器不为它们另给 prop：

```ts
// 示意：注册者把用得上的函数放进 inject
inject: () => ({
  formatRelativeTime: ctx.i18n.formatRelativeTime,
  sources: { sessions: model.listSource },
}),
```

时间戳是整数毫秒的 Unix 时间戳，时长是毫秒，与[协议](../../../docs/subsystems/protocol.md)里的 `At`、`Ms` 字段一致。

`formatRelativeTime(timestamp, now = Date.now())`：用在列表和消息旁。按顺序判断，取第一个成立的：

| 条件 | 结果 | 怎样得到 |
|---|---|---|
| `now - timestamp < 60_000`（包括 `timestamp` 晚于 `now`） | `刚刚` | 词典 `i18n.time.justNow` |
| 与 `now` 在同一个本地日历日 | `14:20` | `Intl.DateTimeFormat(语言, { hour: "2-digit", minute: "2-digit", hourCycle: "h23" })` |
| 在 `now` 的前一个本地日历日 | `昨天` | 词典 `i18n.time.yesterday` |
| 与 `now` 在同一个本地日历年 | `11月15日` | `Intl.DateTimeFormat(语言, { month: "long", day: "numeric" })` |
| 其余 | `2025年11月15日` | `Intl.DateTimeFormat(语言, { year: "numeric", month: "long", day: "numeric" })` |

- 日历日的边界用本地时间算：`new Date(年, 月, 日)` 是今天的开始，`new Date(年, 月, 日 - 1)` 是昨天的开始。不按相差的小时数。
- 它不自己刷新：调用时算一次，所在的列表重新渲染时再算。`now` 参数给测试用。
- `month` 必须是 `"long"`：`"numeric"` 在 `zh-CN` 下给出的是 `11/15`。

`formatDateTime(timestamp)`：完整的日期和时间，用在悬停提示和详情。`Intl.DateTimeFormat(语言, { year: "numeric", month: "long", day: "numeric", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })`，结果如 `2026年11月15日 14:20`。

`formatDuration(ms)`：时长。先取整秒 `s = Math.floor(ms / 1000)`，负数当作 0。

| 条件 | 结果 | 词典 |
|---|---|---|
| `ms < 1000` | `不到 1 秒` | `i18n.duration.underSecond` |
| `s < 60` | `12 秒` | `i18n.duration.seconds` |
| `s < 3600`，秒为 0 | `3 分` | `i18n.duration.minutes` |
| `s < 3600`，秒不为 0 | `2 分 5 秒` | `i18n.duration.minutesSeconds` |
| `s >= 3600`，分为 0 | `2 小时` | `i18n.duration.hours` |
| `s >= 3600`，分不为 0 | `1 小时 20 分` | `i18n.duration.hoursMinutes` |

- 一小时以上不显示秒，分取 `Math.floor(s / 60) % 60`。没有“天”：25 小时显示 `25 小时`。
- 数字与单位的排列写在词典里，不在代码里拼接。不用 `Intl.DurationFormat`：它在 `zh-CN` 下给出的是 `2分钟5秒`，不是文案要求的 `2 分 5 秒`。

`formatCount(n)`：token 数与容量的缩写。`n` 是非负整数。

| 条件 | 结果 | 例 |
|---|---|---|
| `n < 1000` | `formatNumber(n)` | `950` |
| `n / 1000` 四舍五入到一位小数后小于 1000 | 这个数加 ` K`（词典 `i18n.count.thousands`） | `1 K`、`1.5 K`、`128 K`、`999.9 K` |
| 其余 | `n / 1_000_000` 四舍五入到一位小数，加 ` M`（词典 `i18n.count.millions`） | `1 M`（`999_950` 也是）、`1.3 M` |

- 数字部分用 `Intl.NumberFormat(语言, { maximumFractionDigits: 1 })`，小数为 0 时自然省略。`K` 是一千，`M` 是一百万。

`formatNumber(n)`：精确的数字，`Intl.NumberFormat(语言)`，每三位加千位分隔符：`12,345`。`t` 对数字参数用的就是它。

本节各表里的结果都是测试里固定的期望值，包括跨零点的 `刚刚`、1 月 1 日的 `昨天`、`00:05`、`999.9 K` 与 `1 M` 的分界。测试在开发用的 Node 24.22.2（ICU 78.3）和 Electron 45.3.2 内嵌的 Node 上都通过；页面里用的是 Chromium 自带的 ICU，那里的输出在 W04 的界面检查里看。

## 词典

`i18n` 自己的词典只有格式化函数用到的词，放在 `src/locales/zh-CN.ts`，在 `apply` 里用同一个 `register` 注册。

| 键 | 文字 |
|---|---|
| `i18n.time.justNow` | 刚刚 |
| `i18n.time.yesterday` | 昨天 |
| `i18n.duration.underSecond` | 不到 1 秒 |
| `i18n.duration.seconds` | {seconds} 秒 |
| `i18n.duration.minutes` | {minutes} 分 |
| `i18n.duration.minutesSeconds` | {minutes} 分 {seconds} 秒 |
| `i18n.duration.hours` | {hours} 小时 |
| `i18n.duration.hoursMinutes` | {hours} 小时 {minutes} 分 |
| `i18n.count.thousands` | {value} K |
| `i18n.count.millions` | {value} M |

没有公共的词典。别的插件的文字各归各的插件：错误占位的文字在 `slots` 的词典里，“取消”“确定”这类通用的词每个插件用自己的键各写一份。唯一共用的是“详情”组件的四个词（详情、复制、已复制、无法写入剪贴板）：它们由挂载 [`UiProvider`](../../../packages/ui-desktop/README.md#uiprovider) 的 `shell` 从自己的词典给一次。

## 状态

| 状态 | 内容 | 生命周期 |
|---|---|---|
| 词典 | 每种语言一张表：键 → 词条和注册它的插件 | `i18n` 的 `apply` 创建，随 `i18n` 卸载丢弃 |
| 当前语言 | `locale` 的快照 | 同上 |
| 已告警的集合 | 记过缺词的键、记过缺参数的键与参数名 | 同上 |
| 格式化对象的缓存 | 每种语言的 `Intl.PluralRules`、`Intl.NumberFormat`、`Intl.DateTimeFormat` | 同上 |

都只在渲染进程的内存里，不写进 Host 的设置。`i18n` 没有客户端模型，不画任何界面，不声明也不注册插槽，不注册命令。

## 配置

```ts
export const Config = z.strictObject({});
```

没有配置项。`apply` 的第二个参数是这个空对象，不使用。

## 测试

`src/i18n.test.ts`，10 条。本插件是纯逻辑，不依赖 React 和 DOM；前九条直接测 `createCore`，最后一条经真实的插件装配。测试用的词典属于一个叫 `demo` 的插件，它的键登记在测试文件自己的 `Messages` 里。

- 注册：第一段不是本插件的键（包括 `others.x` 这种只是字母开头相同的）、第一段之后没有内容的键、重复的键；失败时整个词典都没有注册；撤销可以重复调用，撤销后可以重新注册，同一个插件的另一份词典不受影响。
- 插值：字符串参数原样（里面的花括号不再被替换）、数字参数带千位分隔符、同一个占位符出现多次、多给的参数、形状不对的花括号原样保留。
- 复数：`zh-CN` 下取 `other`；`count` 不是数字、没给 `count` 时取 `other` 并记一次缺参数。英文的 `one` 没有测：没有第二种语言，`select` 给不出 `one`。
- 缺词与缺参数：返回值，以及同一个键、同一个参数名只记一次。
- `formatRelativeTime`：固定 `now`，五种情况，加上边界：`00:05`、昨天零点整、零点刚过时 40 秒前的时间是 `刚刚`、1 月 1 日的前一天是 `昨天`、再前一天带年份、`timestamp` 晚于 `now`。时间戳用本地时间的构造函数得到，所以测试不依赖机器的时区。
- `formatDateTime`、`formatDuration`（六种情况、负数、一小时以上不显示秒、`25 小时`）、`formatCount`（`950`、`1000`、`1500`、`128000`、`999949`、`999950`、`1250000`）、`formatNumber`。
- 经插件：词典的所有者是调用方的插件名，别的插件注册不了 `i18n.` 的键；`t` 和格式化函数脱离服务对象照常工作；插件卸载后它的词典撤销。

## 限制与后续

- 只有简体中文。没有切换语言的方法，没有回退到别的语言的查找。
- 词条的语法只有 `{name}` 占位符和按 `count` 选的复数形式。没有 ICU MessageFormat 的 `select`、序数和嵌套。
- 参数的名字不做类型检查：占位符与 `params` 对不上要到运行时才由告警发现。
- 文字里不能嵌入组件。一句话中间要放链接或按钮时，拆成几个键由组件拼。
- 没有百分比的格式化函数。需要时加 `formatPercent`，用 `Intl.NumberFormat` 的 `style: "percent"`，它在 `zh-CN` 下给出不带空格的 `80%`。
- 相对时间不自动刷新。
