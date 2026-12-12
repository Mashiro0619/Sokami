# @sokami/desktop-settings

桌面插件 `settings` 提供 `ctx.settings` 与设置弹窗，依赖 `host`、`slots`、`commands`、`i18n`。设置值由 [Host settings](../../host/settings/README.md) 保存。各页面由对应的桌面插件注册。

## 界面

### 入口

侧栏底部的“设置”、命令面板、`Ctrl+,` 和输入区的 `/settings` 都调用 `settings.open`。设置以 [Dialog](src/components/settings-view.tsx) 出现在工作台上方，原工作台保持挂载，进行中的轮次继续执行。打开前请求收起命令面板与全局搜索。已有不能切换的业务弹窗时不叠加设置。

### 目录

[目录](src/directory.ts)按应用与外观、对话与模型、开发工具、权限与连接、自动化与扩展分组。额外注册的页面在最后一组保留插槽顺序。搜索匹配当前语言的标题、页面键、注册关键词和组名，按空格或 `+` 分开的词都需命中，完整页面名优先。

输入搜索词时只过滤目录，右侧保留当前页面。选定结果后先检查切页守卫，允许进入才清空搜索。页面挂载后按可见分组名、行标题和说明定位并聚焦最匹配的行或分组，找不到对应项时回到页首。搜索不读取表单输入值。窄窗选定结果后收起目录。

### 键盘与焦点

打开时焦点进入弹窗，关闭时优先还给原控件。非编辑区域按 `/` 展开目录并聚焦搜索框。搜索框内用 `↑`、`↓` 循环选择，按 `Enter` 打开高亮结果，有查询时按 `Esc` 先清空查询。输入法组字时不处理这些按键。关闭按钮、遮罩和弹窗的 `Esc` 均检查未保存状态。

### 设置页的规则

- 宿主负责目录、标题与页面滚动。页面内容使用 [`SettingGroup`、`SettingRow` 和 `RowError`](../../../packages/ui-desktop/README.md)，复杂对象可使用独立编辑表单。
- 普通设置直接提交，显示 Host 确认的值。写入失败在对应行显示原因。离线时禁用需要写入的控件。
- 页面切换和关闭会卸载页面。需要保护表单时登记 `ctx.settings.registerPageGuard(pageKey, { isDirty, discard })`。切页或关闭触发确认，取消时保留表单，确认放弃才对有修改的守卫调用 `discard`。同一页面可独立注册和撤销多个守卫。需要跨开关周期保留的输入由页面所有者管理。

## 插槽

### settings.page

[插槽契约](src/slots.ts)按 `key` 选取页面。`key` 在插槽内唯一，也是打开命令的 `page` 参数。`meta.title` 和可选的 `meta.keywords` 为注册插件的词典键，`meta.icon` 使用[图标表](src/icons.ts)中的名称。页面所需数据和回调由注册者注入。宿主没有为页面约定其他参数。

### 注册到的插槽

`settings` 经 `shell.overlay` 注册弹窗，经 `workbench.sidebar.bottom` 注册侧栏入口。窄窗点击入口时先调用 `dismissSidebar` 收起浮层。详见[装配与注入](src/index.ts)。

## 命令与快捷键

| 命令 | 行为 |
|---|---|
| `settings.open` | 可省略参数或传 `{ page }`。未指定页面时，从关闭状态打开显示第一页，已经打开则保留当前页。未知页记警告并选择第一页。跨页时先检查未保存表单 |
| `settings.close` | 仅弹窗打开时可用。关闭前检查未保存表单。弹窗本身处理 `Esc`，命令不另占全局快捷键 |

## 状态

### ctx.settings

[服务类型](src/types.ts)约定同步读取、异步提交与可撤销的页面守卫。[客户端模型](src/model.ts)保存本次连接读到的设置镜像，按键提供 `Source`。设置页面按打开的窗口管理，Host 上的设置可以跨窗口同步。

| 成员 | 语义 | 失败 |
|---|---|---|
| `status` | 源：初始值是否已经取回。`"loading"` 是还没有取回过；`"ready"` 是取回过；`"failed"` 是还没有取回过并且最近一次读取失败 | — |
| `define(key, { schema, default })` | 声明一个 `view.` 键的 schema 与默认值。返回撤销函数；声明挂在调用它的插件上，插件卸载时自动撤销 | 同步抛 `Error`，调用它的插件加载失败。错误条件见[声明 view. 键](#声明-view-键) |
| `get(key)` | 这个键的当前值，取自内存，不发请求。规则见[读取](#读取) | `view.` 键没有声明：抛 `Error` |
| `set(key, value)` | 发一次 `settings/set`。Promise 在响应到达时兑现。规则见[写入](#写入) | `view.` 键没有声明：同步抛 `Error`。请求失败：Promise 以 `RpcError` 拒绝 |
| `source(key)` | 这个键的源，快照就是 `get(key)` 的结果。同一个键每次返回同一个源对象 | `view.` 键没有声明：抛 `Error` |
| `registerPageGuard(pageKey, guard)` | 为 `settings.page` 注册未保存改动拦截器；切换设置页或关闭设置弹窗前询问确认，确认后调用 `discard()`。插件卸载时自动撤销 | — |

### 读取

`get(key)` 与 `source(key)` 的快照给出同一个值。

| 情况 | 结果 |
|---|---|
| `status` 不是 `"ready"` | `undefined`，对任何键都是 |
| Host 的键，Host 给出了它 | Host 给的值。它已经由 Host 校验过，没有保存过时是 Host 一侧声明的默认值；界面不再校验，也不写第二份默认值 |
| Host 的键，Host 没有给出它 | `undefined`：声明这个键的 Host 插件没有在运行 |
| `view.` 键，保存过并且通过 `schema` | `schema` 解析之后的值 |
| `view.` 键，没有保存过，或者保存的值通不过 `schema` | `define` 时给的默认值 |

- `undefined` 只表示“现在没有这个值”，它不是任何设置的合法取值（设置的值是 JSON）。读到 `undefined` 的插件按“还不知道”处理，不拿自己的默认值顶上：[`theme`](../theme/README.md#启动) 在读到值之前保持启动时的明暗，[`sessions`](../sessions/README.md#上次打开的会话) 在读到值之前不恢复会话。
- 保存的值通不过 `schema` 时记一条 `warn`（`stored view setting is invalid`，带键和 Zod 给出的原因，不带值）。Host 里的那一行不动，所有者下一次写入把它覆盖。
- 校验只在原始值变化时做一次：`define` 时镜像里已经有这个键，或者 `settings/get` 的响应、`settings/changed` 带来了不同的值。结果缓存到下一次变化，所以两次变化之间 `get` 与快照返回同一个引用。
- 读出的值不要修改。要改就构造新值再 `set`。
- 源在这个键的值变化时通知，通知方式是 `"microtask"`（[`createStore`](../../../packages/store/README.md#createstore)）。别的键变化时它不通知，快照保持同一个引用。
- 组件经注入读一个键：`sources: { mode: ctx.settings.source("view.theme.mode") }`，组件得到 `useMode()`（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。`apply` 里的代码要在变化时做事，就订阅同一个源：`ctx.effect(() => ctx.settings.source(key).subscribe(listener))`。

### 声明 view. 键

`view.` 键的值 Host 不解读、不校验，所以由拥有它的桌面插件在界面一侧声明 schema 与默认值。

```ts
// 示意：plugins/desktop/theme/src/settings.ts
import { z } from "zod";
import type { ThemeMode } from "./index.ts";

declare module "@sokami/contracts" {
  interface SettingValues {
    "view.theme.mode": ThemeMode;
  }
}

export const themeModeSchema = z.enum(["system", "light", "dark"]);

// 示意：plugins/desktop/theme/src/index.ts 的 apply 里
ctx.settings.define("view.theme.mode", { schema: themeModeSchema, default: "system" });
```

- 键是 `view.<桌面插件名>.<名字>`，整体匹配 `^view\.[a-z][a-z0-9-]*\.[a-z][a-zA-Z0-9]*$`，不超过 128 个字符。中间一段必须等于调用 `define` 的插件的名字；本插件取 `this.ctx.fiber.name` 来比对，所以一个插件声明不了别人的键。
- 先声明，后使用：拥有 `view.` 键的插件把 `settings` 写进 `inject`，在 `apply` 里、第一次读写之前声明自己的全部键。

- 键只由声明它的插件读写。其他插件通过所有者公开的服务使用这份状态。
- 声明可以早于设置读取。调用者名称不匹配、重复声明或默认值校验失败时同步抛错。撤销后原订阅读到 `undefined`，新读写会报告该键尚未声明。
- Host 设置的 schema 和默认值由 Host 所有者提供。桌面不重复声明。

### 写入

单个普通设置经 `settings/set` 写入。由 Host 插件整体管理的组合设置经该插件的专用方法写入。镜像不做乐观更新：它只在 `settings/get` 的响应和 `settings/changed` 到达时改变。

1. `key` 是没有声明的 `view.` 键：同步抛 `Error`。
2. 发 `settings/set`，参数 `{ key, value }`。`value` 不在界面一侧校验：调用方是带类型的同进程代码。
3. 值变了时，Host 先发 `settings/changed` 再回响应，所以 Promise 兑现时 `get(key)` 已经是新值。Host 的键保存的是 Host 的 schema 解析之后的值，镜像里也是它。
4. 值与 Host 保存的相同时，Host 不写、不通知，Promise 照常兑现。

失败时 Promise 以 `ctx.host.request` 给的 `RpcError` 拒绝，镜像不变，界面上的值仍是失败之前的值。调用方用 `@sokami/rpc` 的 `businessCode(error)` 取出 `data.code`：

| `data.code` | 什么时候 | 调用方怎么办 |
|---|---|---|
| `protocol.connection_closed` | 连接状态不是 `connected`（请求没有发出），或等待响应时连接结束 | 设置页禁用了控件，通常到不了这里；后台的写入不提示 |
| `settings.unknown_key` | Host 的键没有声明者：它的 Host 插件没有在运行 | 在这一行下方显示错误 |
| `settings.invalid_value` | Host 的键的值通不过 Host 的 schema | 在这一行下方显示错误；这是界面的缺陷，记 `error` |

- 连接断开时的写入不排队，重新连上之后也不重发。重新连上之后镜像重新读取，界面显示的是 Host 保存的值；要让那次修改生效，用户再操作一次，或者由拥有这个键的插件在下一次动作结束时再写一次。
- 等待响应时连接结束的那次写入，Host 可能已经保存也可能没有。重新连上后的重读给出实际结果。
- `set` 返回的 Promise 必须有人处理。设置页把失败显示在控件所在的行下方；后台的写入（记住侧栏宽度、记住上次打开的会话）失败时，原因是 `protocol.connection_closed` 就忽略，其余记 `warn`，都不提示用户。
- 高频变化的界面状态不逐帧写设置。拖动侧栏时的宽度这类连续变化的值，动作进行中只放在拥有它的插件的视图 store 里，动作结束时（松开指针）调用一次 `set`。`ctx.settings` 不做节流、去抖和合并：一次 `set` 就是一次请求、一次写库和一条发给所有窗口的通知。

### 与 Host 同步

镜像按[客户端模型的规则](../../../docs/subsystems/desktop-gui.md#store-与客户端模型)随 Host 更新。初次读取和重新连上后的重读是同一条路径。

```ts
// 示意：plugins/desktop/settings/src/index.ts 的 apply 里
ctx.host.onNotification("settings/changed", ({ values }) => model.applyChanges(values));
ctx.host.onConnected(() => model.load());
```

- 先登记通知，再登记 [`ctx.host.onConnected()`](../connection/README.md#onconnected)。登记时连接已经建立，监听立刻被调用一次；之后每次重新握手成功再调用一次。
- `load()` 发一次 `settings/get`，响应到达时用 `values` 整体替换镜像里的原始值。Host 的处理函数是同步的，响应反映的是它在消息序列中那个位置的状态，此后的变化由 `settings/changed` 逐条带来（[`settings/get`](../../host/settings/README.md#settingsget)），所以替换之后不需要再合并。
- 替换时逐个键比较新旧原始值（`JSON.stringify` 的文本）：没有变的键保持原来的引用、它的源不通知；变了的、新出现的、消失的键各通知一次。
- `settings/changed` 携带一次提交的 `{ values }`。先合入本次变更的全部键，再更新受影响的订阅。`status` 不是 `"ready"` 时收到的通知也照常记下，随后被 `settings/get` 的响应覆盖。
- `load()` 自己接住失败，返回的 Promise 不拒绝：原因是 `protocol.connection_closed` 时什么也不改，等下一次重新连上；其余原因记一条 `error`（`settings load failed`，带异常），还没有取回过时把 `status` 改成 `"failed"`，已经取回过时保留原有的值。
- 同一时刻只采用最近一次读取的结果：较早发出的读取后到时丢弃。
- 连接断开期间镜像保留断开前的内容，`status` 不变。

### 视图 store

[`createSettingsViewStore`](src/view-store.ts) 保存 `open`、请求的 `page` 与 `pendingLeave`。后者记录待确认的切页或关闭意图。[命令处理器](src/commands.ts)与弹窗共用该状态，不跨启动持久化。关闭弹窗时清空搜索条件。

## 配置

`Config` 为 `z.strictObject({})`。本插件不声明独立设置键。

## 测试

`node --test plugins/desktop/settings/src/settings.test.ts` 覆盖镜像读取与重连、声明与撤销、写入失败、组合设置通知顺序、弹窗开关、任务分组、多词搜索、行定位、切页和守卫。

人工验证应覆盖侧栏和命令入口、窄窗目录、搜索与组字、嵌套弹窗的 `Esc`、未保存表单的取消和放弃、关闭后焦点恢复，以及断线重连。见[界面的人工检查](../../../docs/testing.md#界面的人工检查)。
