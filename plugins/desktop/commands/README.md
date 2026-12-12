# @sokami/desktop-commands

桌面 GUI 插件 `commands` 提供服务 `ctx.commands`：命令注册表、命令的执行、给界面读的命令状态，以及把按键分发成命令。按钮、菜单项、快捷键调用的是同一个命令，可用条件只写一处。

- 依赖的服务：[`i18n`](../i18n/README.md)（把命令标题的词典键变成文字）。不消费任何 Host 协议。
- 依赖的库：[`@sokami/store`](../../../packages/store/README.md)（`Source`）、`@sokami/contracts`（`SokamiError`）与 `@sokami/ui-desktop/lib/keyboard` 的纯键位函数。不导入 React。
- 使用者：注册或执行命令的每个桌面插件。
- 命令的模型（命令是什么、为什么经它而不直接调用、让路的原则）在[桌面 GUI](../../../docs/subsystems/desktop-gui.md#命令与快捷键)。本页写接口、键位的写法、分发的步骤、v0.1 的命令总表。各命令做什么，在注册它的插件的 README。
- 别的插件对本包只做两件事：`import type`，以及用声明合并扩充 `CommandMap`。

## 服务

```ts
import type { Source } from "@sokami/store";
import type { MessageKey } from "@sokami/desktop-i18n";

export interface CommandMap {}

export type CommandId = keyof CommandMap & string;

type ArgsOf<K extends CommandId> = undefined extends CommandMap[K] ? [args?: CommandMap[K]] : [args: CommandMap[K]];

export interface Command<K extends CommandId = CommandId> {
  readonly id: K;
  readonly title: MessageKey;
  readonly run: (args: CommandMap[K]) => void | Promise<void>;
  readonly enabled?: (args: CommandMap[K]) => boolean;
  readonly watch?: readonly Source<unknown>[];
  readonly keys?: undefined extends CommandMap[K] ? readonly string[] : never;
  readonly allowInModal?: boolean;
}

export type CommandResult = "done" | "missing" | "disabled" | "failed";

export interface CommandState {
  readonly registered: boolean;
  readonly enabled: boolean;
  readonly title: string | null;
  readonly keys: readonly string[];
}

export interface Commands {
  register<K extends CommandId>(command: Command<K>): () => void;
  run<K extends CommandId>(id: K, ...args: ArgsOf<K>): Promise<CommandResult>;
  state<K extends CommandId>(id: K, ...args: ArgsOf<K>): Source<CommandState>;
}
```

`src/index.ts` 用声明合并把 `commands: Commands` 加到 `@deepseek-ai/cordis` 的 `Context` 上。三个方法只在 `apply` 和它闭包里的函数中使用；组件执行命令靠注入的回调，读命令状态靠注入的源。

上面的类型和下面 `CommandMap` 的用法在 TypeScript 7.0.2 的 `strict` 下做过类型检查，包括这些反例都报错：没有登记的 ID、参数类型不对、必填的参数没给、参数不能省略的命令带 `keys`、不存在的标题键。

### CommandMap

`CommandMap` 登记每个命令的参数类型：键是命令 ID，值是处理函数收到的参数。注册者用声明合并登记自己的命令，放在自己的 `src/commands.ts`。

```ts
// 示意：plugins/desktop/sessions/src/commands.ts
import type { ProjectId } from "@sokami/host-projects/protocol";
import type { SessionId } from "@sokami/host-sessions/protocol";

declare module "@sokami/desktop-commands" {
  interface CommandMap {
    "sessions.new": { projectId?: ProjectId | null } | undefined;   // 参数可以不给
    "sessions.open": { sessionId: SessionId };                      // 参数必须给
    "sessions.rename": { sessionId?: SessionId } | undefined;
    "sessions.delete": { sessionId?: SessionId } | undefined;
  }
}
```

- 没有参数的命令写 `undefined`。参数可以整个省略的写成 `{ … } | undefined`：键位触发时处理函数收到的就是 `undefined`。
- 桌面的全部源码是同一个 TypeScript 程序，执行别人的命令不需要 import 注册者：`ctx.commands.run("sessions.new", { projectId })` 的 ID 与参数直接按这张表检查，ID 写错、参数类型不对都是类型错误。
- 类型上有这个 ID 不代表运行时注册了它：注册者不在组合里时 `run` 返回 `"missing"`。
- 因为调用都经过类型检查，处理函数信任收到的参数，不再校验。
- ID 是 `<插件>.<动作>`，小驼峰，第一段是注册它的插件。这是约定，`register` 不检查。

### register

`ctx.commands.register(command)` 注册一个命令，返回撤销函数。撤销同时挂在调用它的插件上（`return this.ctx.effect(() => 撤销)`），插件卸载时自动执行；重复调用没有效果。

| 字段 | 类型 | 是否必填 | 含义与约束 |
|---|---|---|---|
| `id` | `CommandId` | 必填 | 命令 ID，在全部已注册的命令里唯一 |
| `title` | `MessageKey` | 必填 | 标题的词典键，写成 `<插件>.command.<动作>`，例如 `sessions.command.new`。标题是命令的全称，界面经 `state()` 读到译好的文字 |
| `run` | `(args) => void \| Promise<void>` | 必填 | 处理函数。预期之内的失败由它自己处理并给出界面反馈，然后正常返回；它抛错或返回的 Promise 被拒绝表示出了意外 |
| `enabled` | `(args) => boolean` | 可选 | 可用条件，不给表示始终可用。同步、没有副作用、足够便宜：它在每次按键、每次执行、每次状态重算时被调用。它读插件自己的状态：源的 `getSnapshot()`、`document.activeElement` |
| `watch` | `readonly Source<unknown>[]` | 可选 | `enabled` 依赖的源。其中任何一个通知时，`commands` 重新求这个命令的状态并通知读它的界面。只影响 `state()`；`run` 与键位分发每次都现算 |
| `keys` | `readonly string[]` | 可选 | 默认键位，每个都是[规范形式](#键位)。几个命令可以共用一个键位，条件是它们的可用条件互斥。参数不能省略的命令不能带 `keys`（类型上就不允许） |
| `allowInModal` | `boolean` | 可选 | 设为 `true` 时，即使页面存在 `[data-sokami-modal]` 模态对话框，仍允许通过快捷键分发（用于 `palette.open`、`search.open` 等全局切换命令） |

`register` 的失败是同步抛出的 `SokamiError`，抛出时注册表没有变化；在 `apply` 里抛出就是这个插件加载失败。

| `code` | 条件 | `details` |
|---|---|---|
| `commands.duplicate_id` | 这个 `id` 已经注册 | `{ id, registeredBy, plugin }` |
| `commands.invalid_key` | `keys` 里有不是规范形式的键位，或同一个键位写了两次 | `{ id, key }` |
| `commands.reserved_key` | `keys` 里有[保留的键位](#保留的键位) | `{ id, key }` |

`plugin` 是调用 `register` 的插件名，`registeredBy` 是已经注册的那一方的插件名，都取自 `this.ctx.fiber.name`。

```ts
// 示意：plugins/desktop/sessions/src/index.ts
ctx.commands.register({
  id: "sessions.new",
  title: "sessions.command.new",
  keys: ["Ctrl+N"],
  run: (args) => model.startNew(args?.projectId ?? null),
});

ctx.commands.register({
  id: "sessions.delete",
  title: "sessions.command.delete",
  keys: ["Delete"],
  enabled: (args) => connected.getSnapshot() && (args?.sessionId !== undefined || view.getSnapshot().focusedSessionId !== null),
  watch: [connected, view],
  run: (args) => confirmDelete(args?.sessionId ?? view.getSnapshot().focusedSessionId),
});
```

### run

`ctx.commands.run(id, args?)` 执行一个命令。它返回的 Promise 永远不会被拒绝，所以调用方可以写 `void ctx.commands.run(…)`。

| 结果 | 含义 | 日志 |
|---|---|---|
| `"done"` | 处理函数执行完了：它正常返回，或它返回的 Promise 已经兑现。这不等于操作成功，预期之内的失败由处理函数自己显示 | 无 |
| `"missing"` | 这个 `id` 没有注册 | 无 |
| `"disabled"` | `enabled(args)` 返回 `false`，处理函数没有被调用 | 无 |
| `"failed"` | `enabled` 抛错，或者处理函数抛错、返回的 Promise 被拒绝 | `ctx.logger.error("command failed", { command, phase, error })`，`phase` 是 `"enabled"` 或 `"run"` |

- 查找、`enabled(args)` 和对处理函数的调用都在 `run` 返回之前同步完成。处理函数因此运行在触发它的那次点击或按键的调用栈里。
- 返回的 Promise 在处理函数返回的 Promise 落定之后落定。调用方不关心结果时不用等它。
- `"missing"` 与 `"disabled"` 不是错误也不记日志：一个插件可以执行另一个插件的命令而不依赖它，对方没装，这个操作就不存在。
- 处理函数可以执行别的命令。同一个命令在上一次还没结束时可以再次执行；要互斥就写进 `enabled`。
- 没有取消：`run` 不接收 `AbortSignal`。

### state

`ctx.commands.state(id, args?)` 返回一个源，给界面读这个命令此刻的状态：按钮据它显示、禁用、标出快捷键。

| 字段 | 含义 | 命令没有注册时 |
|---|---|---|
| `registered` | 这个 `id` 此刻有没有注册 | `false` |
| `enabled` | `enabled(args)` 的结果；没有 `enabled` 的命令是 `true`；`enabled` 抛错时是 `false` 并按 `run` 的方式记一条 `error` | `false` |
| `title` | `ctx.i18n.t(command.title)` | `null` |
| `keys` | 这个命令的键位，规范形式，按注册时的顺序。第一个用作按钮上的提示 | 空数组 |

- 每次调用返回一个新的源对象。它带着调用时给的 `args`：同一个命令在不同参数下的可用情况不同（`sessions.delete` 带 `sessionId` 时不要求焦点在会话行上）。
- 重新求值的时机：这个 `id` 被注册或撤销；命令的 `watch` 里任何一个源通知；[`ctx.i18n.locale`](../i18n/README.md) 通知。四个字段都没有变化时快照保持同一个引用，不通知。
- 源在有订阅者期间才订阅上面这些来源，最后一个订阅者离开时全部退订。没有订阅者时 `getSnapshot()` 每次现算，结果与上一次相同时仍返回同一个引用。
- `enabled` 读了没有列进 `watch` 的状态时，按钮不会随它更新；按键和 `run` 不受影响。
- 命令撤销后重新注册（插件重新加载），同一个源继续有效。

```ts
// 示意：组件得到 useNewSession()，返回 { registered, enabled, title, keys }
inject: () => ({
  onNewSession: () => void ctx.commands.run("sessions.new"),
  sources: { newSession: ctx.commands.state("sessions.new") },
}),
```

- 参数随行变化的状态（每个会话一个“删除”）写成按键区分的源 `(sessionId) => Source`。[`slots`](../slots/README.md#register) 要求同一个键返回同一个源对象，所以由调用方按键缓存 `state()` 的结果。
- 只需要“这个命令在不在”的界面读 `registered`：[conversation](../conversation/README.md#命令与快捷键) 的按钮在对应的命令没有注册时不显示。

## 键位

注册、冲突检测与持久化统一使用规范形式。`Ctrl` 代表平台主修饰键，Windows 与 Linux 使用 Control，macOS 使用 Command。`CommandState.keys` 提供当前平台的显示标签，macOS 显示 `Cmd` 和 `Option`。`list()` 返回的 `CommandDescriptor.keys` 保持规范形式，显示时经 `shortcutLabel` 转换。

```text
键位 = ["Ctrl+"] ["Alt+"] ["Shift+"] 键名
```

- 修饰键的顺序固定为 `Ctrl`、`Alt`、`Shift`。Windows 键的组合留给系统。macOS 的物理 Control 键留给系统、输入控件和终端。
- 键名区分大小写，只有下表这些。

| 键名 | 键 |
|---|---|
| `A`–`Z` | 字母键，大写 |
| `0`–`9` | 主键盘区的数字键 |
| `F1`–`F12` | 功能键 |
| `Esc`、`Enter`、`Tab`、`Space`、`Backspace`、`Delete`、`Insert` | 同名的键 |
| `Home`、`End`、`PageUp`、`PageDown`、`Up`、`Down`、`Left`、`Right` | 导航键与方向键 |
| `,` `.` `/` `;` `'` `[` `]` `\` `-` `=` `` ` `` | 美式键位上这些符号所在的键 |
| `Numpad0`–`Numpad9`、`NumpadAdd`、`NumpadSubtract`、`NumpadMultiply`、`NumpadDivide`、`NumpadDecimal` | 小键盘数字与运算符（NumLock 开启时按 `event.code` 识别） |

- 例：`Ctrl+N`、`Ctrl+Shift+C`、`F2`、`Esc`、`Delete`、`Ctrl+,`。
- `register` 只接受规范形式：`ctrl+n`、`Shift+Ctrl+C`、`Escape`、`Ctrl+<` 都是 `commands.invalid_key`。不做大小写、顺序、别名的转换。
- `+` 不是键名；它所在的键写 `=`，要加 Shift 就写 `Ctrl+Shift+=`。

### 从键盘事件得到键位

`keyFromEvent(event)` 把一次 `keydown` 变成规范形式的键位，得不到时返回 `null`。

1. Windows、Linux 遇到 `event.metaKey`，macOS 遇到 `event.ctrlKey`，或者任意平台遇到 AltGr，均返回 `null`。
2. 求键名。先看 `event.key`：它在“命名键”表里就用表里的名字。否则看 `event.code`：它在“字符键”表里就用表里的名字。两张表里都没有（修饰键自身、死键、多媒体键）：返回 `null`。
3. 按平台主修饰键、`event.altKey`、`event.shiftKey` 依次加上 `Ctrl+`、`Alt+`、`Shift+`。

| 命名键：`event.key` | 键名 |
|---|---|
| `Escape` | `Esc` |
| `ArrowUp`、`ArrowDown`、`ArrowLeft`、`ArrowRight` | `Up`、`Down`、`Left`、`Right` |
| `Enter`、`Tab`、`Backspace`、`Delete`、`Insert`、`Home`、`End`、`PageUp`、`PageDown`、`F1`–`F12` | 与 `event.key` 相同 |

| 字符键：`event.code` | 键名 |
|---|---|
| `KeyA`–`KeyZ` | `A`–`Z` |
| `Digit0`–`Digit9` | `0`–`9` |
| `Space` | `Space` |
| `Comma`、`Period`、`Slash`、`Semicolon`、`Quote` | `,` `.` `/` `;` `'` |
| `BracketLeft`、`BracketRight`、`Backslash`、`Minus`、`Equal`、`Backquote` | `[` `]` `\` `-` `=` `` ` `` |
| `Numpad0`–`Numpad9`、`NumpadAdd`、`NumpadSubtract`、`NumpadMultiply`、`NumpadDivide`、`NumpadDecimal` | 与 `event.code` 相同（NumLock 关闭时 `Home`/`Delete` 等先命中命名键表） |

为什么字符键用 `event.code`、命名键用 `event.key`：

- `event.key` 是这次按键产生的字符，随 Shift 和键盘布局变化：`,` 加 Shift 是 `<`，字母加 Shift 是大写，俄文布局下字母键给出的不是拉丁字母。`event.code` 是物理键位，不受这些影响，所以字符键用它，`Ctrl+Shift+C` 与 `Ctrl+,` 在任何输入状态下都是同一个结果。
- 命名键与布局无关，而小键盘在 NumLock 关闭时的 `Home`、`Delete` 和小键盘上的回车只有 `event.key` 给出正确的名字，所以命名键用它。
- 输入法正在组字的按键在[分发](#分发)的第 2 步就结束了，不会走到这里。中文输入法开着但没有组字时，带 `Ctrl` 的标点键的 `event.key` 是什么没有逐个输入法核对；因为字符键不读 `event.key`，这不影响结果。
- 代价：在非美式的拉丁布局（AZERTY、Dvorak）上，字符键的快捷键按物理位置生效，界面上的提示与键帽不一致。

### 保留的键位

下面这些不能注册给命令，`register` 抛 `commands.reserved_key`。

| 键位 | 归谁 |
|---|---|
| 不带 `Ctrl`、`Alt` 的 `Tab`、`Enter`、`Space`、`Up`、`Down`、`Left`、`Right`，带不带 `Shift` 都算 | 浏览器与控件：移动焦点、激活按钮、列表与菜单里的导航 |
| `Ctrl+Z`、`Ctrl+Y`、`Ctrl+Shift+Z`、`Ctrl+X`、`Ctrl+C`、`Ctrl+V`、`Ctrl+A` | 编辑操作，由 [`apps/desktop`](../../../apps/desktop/README.md) 的应用菜单提供 |
| `Alt+F4` | 系统：关闭窗口 |
| `Ctrl+R`、`Ctrl+Shift+R`、`Ctrl+Shift+I`、`F12` | 重新加载与开发者工具，由 `apps/desktop` 的应用菜单提供。菜单项只在未打包运行时存在，键位在打包后同样保留，免得一个命令只在开发时失效 |

## 分发

`commands` 的 `apply` 在 `window` 上监听 `keydown` 的冒泡阶段（`ctx.effect()` 里 `addEventListener`，清理函数里 `removeEventListener`）。原则是按键先归控件、再归命令（[让路](../../../docs/subsystems/desktop-gui.md#命令与快捷键)）。每个事件按下面的步骤处理；“结束”指不调用 `preventDefault()`，也不执行任何命令。

1. `event.defaultPrevented` 为真：结束。已经有控件处理了这次按键。
2. `event.isComposing` 为真，或者 `event.keyCode === 229`：结束。输入法正在组字。
3. `keyFromEvent(event)` 返回 `null`：结束。
4. 事件目标是可编辑控件，并且这是普通键：结束，留给控件。
5. 取出 `keys` 里有这个键位的全部命令，按注册的先后排列。一个都没有：结束。
6. 对每个候选调用 `enabled(undefined)`，没有 `enabled` 的算可用，`enabled` 抛错的算不可用并记 `error`；若页面上有打开着的模态对话框（`document.querySelector("[data-sokami-modal]")` 不为空），仅保留声明了 `allowInModal: true` 的可用候选。一个都没有：结束。
7. 调用 `event.preventDefault()`。
8. `event.repeat` 为真：到此为止，不执行。按住不放只触发一次。
9. 可用的不止一个时记 `ctx.logger.warn("multiple commands enabled for one key", { key, commands, ran })`。执行可用的命令里最先注册的那个，参数是 `undefined`，过程与 `run` 相同。

第 4 步用到的两个判断：

- 可编辑控件：事件目标是 `input`（任何 `type`）、`textarea`，或者它的 `isContentEditable` 为真，或者它自己或某个祖先带 `role="textbox"`。
- 普通键：不带 `Ctrl` 也不带 `Alt`，并且键名不是 `Esc`、不是 `F1`–`F12`。字符、数字、`Backspace`、`Delete`、`Home`、`End` 等都是普通键，带不带 `Shift` 一样。所以在输入框里按 `Delete` 删的是字符，按 `Esc`、`F2`、`Ctrl+N` 照常分发。

同一个键位上有两个可用的命令是程序错误，说明它们的可用条件没有互斥。第 9 步的 `warn` 就是为了发现它。

### 控件的义务

处理了一个按键的控件必须对这个事件调用 `preventDefault()`，否则这次按键还会被分发成命令。

- 就地重命名的输入框处理 `Enter`（确认）与 `Esc`（取消）。
- 打开着的浮层（菜单、选择器、浮动面板、对话框）处理 `Esc`（关闭自己）。
- 列表与菜单处理方向键。
- React 的 `onKeyDown` 先于 `window` 上的冒泡监听运行，在里面调用 `event.preventDefault()` 即可。
- Base UI 的浮层处理 `Esc` 时既调用 `preventDefault()` 也调用 `stopPropagation()`，`window` 上的冒泡监听收不到这次按键（界面栈探针实测，见 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md#模态与键盘)）。功能插件不各自处理。
- 模态对话框（确认框这类挡住其余界面的对话框）打开期间，它的弹出层元素带 `data-sokami-modal` 属性，由 `@sokami/ui-desktop` 的对话框封装给出。Base UI 1.9.0 的对话框弹出层不带 `aria-modal`（在它的构建产物里查过），所以用自己的标记。这样即使对话框没有对 `Esc` 调用 `preventDefault()`，关闭它的那次按键也不会再触发 `composer.stop`。

`Esc` 因此有固定的先后：打开着的浮层 → 处理了它的控件 → 命令。到命令这一层，`settings.close` 只在设置视图里可用，`composer.stop` 只在工作台视图且有运行中的轮次时可用，两者互斥；都不可用时这次 `Esc` 不被拦截。

## 命令与快捷键

`commands` 自己不注册任何命令。下面是 v0.1 的全部命令，每条的行为与参数在注册者的 README。

| 命令 | 标题 | 默认键位 | 可用条件 | 注册者 |
|---|---|---|---|---|
| `projects.add` | 添加项目 | 无 | 已连接 Host，且没有添加正在进行 | [projects](../projects/README.md#命令与快捷键) |
| `projects.rename` | 重命名项目 | `F2` | 已连接 Host；不带参数时还要求键盘焦点在项目行上 | projects |
| `projects.reveal` | 在文件管理器中显示 | 无 | 文件夹没有丢失 | projects |
| `projects.relocate` | 重新定位项目 | 无 | 已连接 Host | projects |
| `projects.remove` | 移除项目 | 无 | 已连接 Host | projects |
| `sessions.new` | 新会话 | `Ctrl+N` | 始终 | [sessions](../sessions/README.md#命令与快捷键) |
| `sessions.open` | 打开会话 | 无 | 会话在列表里 | sessions |
| `sessions.rename` | 重命名会话 | `F2` | 已连接 Host，且侧栏可见；不带参数时还要求键盘焦点在会话行上 | sessions |
| `sessions.delete` | 删除会话 | `Delete` | 已连接 Host；不带参数时还要求键盘焦点在会话行上 | sessions |
| `conversation.copyLastReply` | 复制最后一条回复 | `Ctrl+Shift+C` | 工作台视图里，当前会话有带正文的、未被取代的助手消息 | [conversation](../conversation/README.md#命令与快捷键) |
| `composer.send` | 发送 | 无，见[固定条目](#固定条目) | 发送按钮可用 | [composer](../composer/README.md#命令与快捷键) |
| `composer.stop` | 停止 | `Esc` | 工作台视图里，当前会话有运行中的轮次，且不在“正在停止” | composer |
| `composer.focus` | 聚焦输入区 | `Ctrl+L` | 工作台视图里有输入区 | composer |
| `models.openSettings` | 打开模型设置 | 无 | 始终 | [models](../models/README.md#命令与快捷键) |
| `models.addProvider` | 添加模型服务 | 无 | 已连接 Host | models |
| `settings.open` | 打开设置 | `Ctrl+,` | 始终 | [settings](../settings/README.md) |
| `settings.close` | 返回工作台 | `Esc` | 当前是设置视图 | settings |
| `shell.toggleSidebar` | 切换侧栏 | `Ctrl+B` | 当前是工作台视图 | [shell](../shell/README.md) |

- 共用的键位：`F2`（`projects.rename` 与 `sessions.rename`，按焦点在项目行还是会话行区分）；`Esc`（`composer.stop` 与 `settings.close`，按顶层视图区分）。
- `settings.open` 的参数是 `{ page? }`：给了就打开那一页。
- 新增命令时，在注册者的 README 和这张表里各加一行。

### 固定条目

这些按键有固定的作用，不是命令的键位，不经过分发。

| 按键 | 在哪 | 作用 | 谁处理 |
|---|---|---|---|
| `Enter` | 输入区的文本区 | 发送：文本区在确认没有组字之后执行 `composer.send` | [composer](../composer/README.md#命令与快捷键) |
| `Shift+Enter` | 输入区的文本区 | 换行 | 文本区的原生行为 |
| `Enter`、`Esc` | 就地重命名的输入框 | 确认、取消 | 重命名的输入框 |
| `Esc` | 打开着的浮层 | 关闭浮层 | 浮层 |
| 方向键 | 列表、菜单 | 移动焦点或选中项 | 列表与菜单 |
| `Tab`、`Shift+Tab` | 任何地方 | 在控件之间移动焦点 | 浏览器 |
| `Enter`、`Space` | 按钮、菜单项 | 激活 | 浏览器 |

`composer.send` 是命令但没有键位：`Enter` 是保留的键位，而且焦点在文本区时它本来就留给控件。发送按钮上的按键提示由 composer 自己给出。

### 与系统和 Electron 的关系

- 撤销、重做、剪切、复制、粘贴、全选由 `apps/desktop` 的应用菜单提供（菜单栏不显示，加速键有效），见 [`apps/desktop`](../../../apps/desktop/README.md)。`commands` 不注册它们，对应的键位是保留的。
- `Alt+F4` 与窗口的最小化、最大化、关闭均由操作系统原生标题栏处理，不作为命令或渲染进程 IPC 暴露。
- 没有全局快捷键：窗口没有焦点时不响应任何按键。

## 状态

| 状态 | 内容 | 生命周期 |
|---|---|---|
| 命令注册表 | 每个命令的注册项、注册它的插件、注册的先后 | `commands` 的 `apply` 创建，随 `commands` 卸载丢弃 |
| `state()` 返回的源 | 上一次的快照与对各来源的订阅 | 有订阅者期间 |

都只在渲染进程的内存里。键位不持久化：每次启动都是各插件注册时给的默认键位。`commands` 没有客户端模型。

## 配置

```ts
export const Config = z.strictObject({});
```

没有配置项。

## 测试

下面这些是纯逻辑，放在不接触 DOM 的文件里，有针对性测试（[测试](../../../docs/testing.md)）：

- 键位的校验：规范形式通过；修饰键顺序不对、大小写不对、未知的键名、重复的修饰键、保留的键位各自失败。
- `keyFromEvent`：输入是只带 `key`、`code`、四个修饰键标志和 `getModifierState` 的普通对象。覆盖 Shift 改变 `event.key` 的字符键、小键盘的 `Enter` 与导航键、修饰键自身、`Meta`、AltGr。
- 分发的判定：写成一个纯函数，输入是 `defaultPrevented`、是否在组字、是否有打开着的模态对话框、是否在可编辑控件里、`repeat`、键位、各候选是否可用，输出是“结束”“只拦截”“执行哪个命令、是否有冲突”。十个步骤每步至少一例。
- `run` 的四种结果，包括处理函数同步抛错与异步拒绝；`run` 在返回前已经调用了处理函数。
- `state()`：`watch` 通知后重新求值；值没变时引用不变；没有订阅者时不订阅来源；命令撤销与重新注册。
- `register`：重复的 `id`；撤销后同一个 `id` 可以再注册。

`window` 上的监听与“可编辑控件”“模态对话框”的判断依赖 DOM，人工操作检查。

源码的分工：`src/keys.ts`（键位的解析、保留的键位、`keyFromEvent`）、`src/dispatch.ts`（分发的判定）、`src/core.ts`（注册表、`run`、`state()`），三者都不接触 DOM；`src/index.ts` 是服务和 `window` 上的监听。

## 限制与后续

- 没有自定义键位的界面，键位不持久化，也没有“显示全部快捷键”的列表。
- 没有命令面板。
- 键位是单次按键，没有连续按键的组合（`Ctrl+K Ctrl+S` 这类）。
- 字符键按物理位置匹配，非美式的拉丁布局下提示与键帽不一致。
- `state()` 不替调用方缓存按参数区分的源。
- 模态对话框打开时全部命令不响应按键；没有“某个命令在对话框里也可用”的写法。
