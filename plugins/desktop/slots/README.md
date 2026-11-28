# @sokami/desktop-slots

桌面 GUI 插件 `slots` 提供服务 `ctx.slots`：插槽注册表和渲染器。它是[三层](../../../docs/subsystems/desktop-gui.md#三层)里的渲染机制层，也是唯一同时接触 `ctx` 与 React 运行时的地方：创建 React 根并渲染 `root` 插槽，按插槽把注册进来的组件拼成一棵树，把数据层的源绑定成钩子，给每个组件组装 props 并包上错误边界。

- 依赖的服务：[`i18n`](../i18n/README.md)（组件拿到的 `t`、错误占位的文案）。不依赖 `connection`，不消费任何 Host 协议。
- 依赖的库：[`@sokami/store`](../../../packages/store/README.md)（`Source`、`ViewStore`、`createStore`）、[`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)（错误占位里的按钮与浮层）、`@sokami/contracts`（`SokamiError`）、`react`、`react-dom`。
- 使用者：往界面上放组件的每个桌面插件；[`apps/desktop`](../../../apps/desktop/README.md) 的渲染入口。
- 插槽的模型（父声明子注册、三种基数的含义、命名、三条数据通道）在[桌面 GUI](../../../docs/subsystems/desktop-gui.md#插槽)。本页只写接口、类型、失败与边界。
- 别的插件对本包只做两件事：`import type`，以及用声明合并扩充 `SlotMap`。本包没有供别的插件调用的运行时导出。

## 服务

```ts
export interface Slots {
  register<
    N extends SlotName,
    const C extends SlotChildren = {},
    S extends ViewStore<any, any> | undefined = undefined,
    I extends object = {},
  >(
    entry: SlotEntry<N, C, S, I>,
    component: ComponentType<NoInfer<SlotComponentProps<N, C, S, I>>>,
  ): () => void;

  createRenderer<const C extends SlotChildren>(children: C): RenderSlot<keyof C & SlotName>;

  entries<N extends SlotName>(name: N): Source<readonly SlotEntryInfo<N>[]>;

  reportUndeclared(): readonly UndeclaredEntry[];

  readonly rootStatus: Source<RootStatus>;
}
```

四个成员都只在 `apply` 和它闭包里的函数中使用，组件拿不到 `ctx.slots`。类型的定义见[类型](#类型)。`src/index.ts` 用声明合并把 `slots: Slots` 加到 `@deepseek-ai/cordis` 的 `Context` 上；服务怎样挂载、方法里的 `this.ctx` 是谁，见[插件体系](../../../docs/subsystems/plugins.md)。

### register

`ctx.slots.register(entry, component)` 把一个组件注册到一个插槽，同时声明这个组件自己要渲染的插槽。它返回撤销函数；撤销同时挂在调用它的插件上（`return this.ctx.effect(() => 撤销)`），插件卸载时自动执行。

注册项 `entry` 的字段：

| 字段 | 类型 | 是否必填 | 默认值 | 含义与约束 |
|---|---|---|---|---|
| `name` | `SlotName` | 必填 | — | 注册到哪个插槽，必须是 `SlotMap` 的键。此刻这个插槽可以还没有声明者（见[等待中的条目](#等待中的条目)） |
| `id` | `string` | 有序列表必填；另两种基数不能给 | — | 条目在这个插槽里的身份：排序的第二关键字、React 的 `key`、日志里的条目名。在这个插槽内唯一。写成小写加短横线，例如 `new-session` |
| `order` | `number` | 可选；单个基数不能给 | `0` | 有序列表里是渲染顺序；按键选一里不影响渲染，只决定 `entries()` 返回的顺序。取 10 的倍数 |
| `key` | `string` | 按键选一必填；另两种基数不能给 | — | 声明者按它从条目里选一个渲染。在这个插槽内唯一。只用于按键选一 |
| `meta` | `SlotMeta<N>` | `SlotMap[N]` 登记了 `meta` 时必填；没登记时不能给 | — | 给声明者读的普通数据，声明者经 [`entries()`](#entries) 读到。不放函数、React 节点、类实例。注册之后不再变化；要改就撤销后重新注册 |
| `children` | `{ [插槽名]: 基数 }` | 可选 | `{}` | 这个组件声明并渲染的插槽。键是 `SlotMap` 的键，值是 `"single"`、`"list"` 或 `"keyed"`，必须与 `SlotMap` 里登记的 `kind` 相同。声明在 `register` 返回之前生效，持续到这次注册被撤销，与组件此刻有没有被渲染无关 |
| `store` | `ViewStore<T, A>` | 可选 | 无 | `@sokami/store` 的 `defineStore` 得到的句柄。给了它，组件得到 `useStore` 和 `actions`。渲染器只读它的 `getSnapshot`、`subscribe`、`actions`，不创建、不重置、不销毁它。同一个句柄可以交给多次注册，它们看到同一份状态 |
| `inject` | `() => I` | 可选 | 无 | 注入函数，见下 |

`inject` 的规则：

- `register` 在全部冲突检查通过之后、条目进入注册表之前同步调用它一次。之后不再调用：这次注册的每一处挂载、每一次渲染共用这一次的返回值。
- 返回值是一个普通对象。`sources` 是保留字段；其余每个自有可枚举属性原样成为组件的同名 prop。`register` 在返回前把这些属性浅拷贝一份，之后修改返回的对象不影响 props。会变化的数据放进 `sources`。
- 因为只调用一次，回调和数据的引用在整个注册期间不变，注册者可以用 `memo` 包自己的组件。
- 它在 `register` 里运行，所以它读到的变量必须在调用 `register` 之前已经初始化。它不接收参数，不知道自己被挂载在哪：每处挂载不同的数据走父给的 props，回调把 ID 作为参数接收。
- `inject` 抛错时 `register` 把这个错误原样抛出，条目没有注册，`children` 里的插槽也没有声明。

`sources` 的规则：

- 值是 `Source<T>`，或者按键区分的源 `(key: K) => Source<T>`。渲染器按值的类型区分两者：`typeof` 是 `"function"` 的是后一种。
- 名字是小驼峰的标识符。钩子的名字是 `use` 加上首字母大写的名字，其余字符不变：`projects` → `useProjects`，`current` → `useCurrent`，`sessionList` → `useSessionList`，`item` → `useItem`。
- 钩子在 `register` 里生成一次，引用在注册期间不变。它们的行为见[钩子](#钩子)。
- 按键区分的源，函数对同一个键必须返回同一个源对象；渲染器每次渲染都调用它，不替它缓存。

`register` 的失败都是同步抛出的 `SokamiError`，抛出时注册表没有任何变化。在 `apply` 里抛出就是这个插件加载失败。

| `code` | 条件 | `details` |
|---|---|---|
| `slots.already_declared` | `children` 里的某个插槽已经有声明者。`root` 由渲染器声明，所以任何注册项声明 `root` 都是这个错误。同一个插件的两次注册声明同一个插槽也算 | `{ slot, declaredBy, plugin }` |
| `slots.single_occupied` | 单个基数的插槽里已经有一个条目 | `{ slot, occupiedBy, plugin }` |
| `slots.duplicate_id` | 有序列表里已经有同一个 `id` 的条目 | `{ slot, id, registeredBy, plugin }` |
| `slots.duplicate_key` | 按键选一的插槽里已经有同一个 `key` 的条目 | `{ slot, key, registeredBy, plugin }` |
| `slots.kind_mismatch` | 条目的形状与插槽的基数不一致：目标插槽已声明的基数、目标插槽里已有条目的形状、`children` 里声明的基数与那个插槽里等待着的条目的形状，三者任何一处对不上 | `{ slot, expected, actual, plugin }` |
| `slots.reserved_prop` | `inject` 返回的对象里有保留的属性名：`t`、`renderSlot`、`useStore`、`actions`，或者与 `sources` 生成的钩子同名 | `{ slot, prop, plugin }` |
| `slots.invalid_source` | `sources` 里的某个值既不是函数，也不是带 `getSnapshot` 与 `subscribe` 两个函数的对象 | `{ slot, source, plugin }` |

- `details` 里的 `plugin` 是调用 `register` 的插件名，`declaredBy`、`occupiedBy`、`registeredBy` 是已有的那一方的插件名。插件名是 `this.ctx.fiber.name`：`@deepseek-ai/cordis` 4.1.0 的类型声明把 `ctx.fiber` 定义为拥有这个上下文的 fiber，`name` 是它的显示名。它等于插件导出的 `name`，这一点实际运行过（[生命周期](../../../docs/subsystems/plugins.md#生命周期)）。
- 条目的形状指：带 `key` 的是按键选一，带 `id` 的是有序列表，两者都不带的是单个。`SlotEntry` 的类型已经按 `SlotMap` 限定了形状，所以 `slots.kind_mismatch` 只在绕过类型检查时出现。靠形状判断基数，使冲突检查不依赖声明者是否已经启动：两个插件往同一个还没声明的单个插槽注册，第二个在自己的 `register` 里就失败。
- 检查分三步：先 `children`（`slots.already_declared`，以及声明一侧的 `slots.kind_mismatch`），再目标插槽（注册一侧的 `slots.kind_mismatch`、`slots.single_occupied`、`slots.duplicate_id`、`slots.duplicate_key`），最后调用 `inject` 并检查它的返回值。
- 字段的类型（`id` 是不是字符串、`order` 是不是有限数）不在运行时重复检查，由类型保证。

撤销函数做三件事，可以重复调用：从目标插槽移除这个条目；移除它声明的全部插槽，这些插槽里别的条目保留并回到等待；发出注册表的变化通知。撤销之后到组件卸载之前可能还有一次渲染，这一次里它的 `renderSlot` 渲染为空，钩子照常读源，所以插件在清理函数里不让源的 `getSnapshot()` 抛错。

### 等待中的条目

注册到还没有声明者的插槽是允许的。条目进入注册表并参与全部冲突检查，但不渲染；声明者注册之后，下一次注册表通知时它开始渲染。声明者撤销之后，它的插槽里的条目回到等待，声明者重新注册后恢复。

等待不产生日志。检查由 `reportUndeclared()` 完成。

### entries

`ctx.slots.entries(name)` 返回一个源，快照是注册到 `name` 的全部条目的摘要。声明者用它读自己插槽里的 `id` 或 `key`、`order` 和 `meta`：设置视图用它生成目录，也用它判断一个插槽是不是空的。

```ts
export type SlotEntryInfo<N extends SlotName = SlotName> = {
  readonly order: number;        // 单个基数恒为 0
  readonly meta: SlotMeta<N>;    // 插槽没有登记 meta 时是 undefined
  readonly plugin: string;       // 注册它的插件名
} & (SlotMap[N]["kind"] extends "list" ? { readonly id: string }
  : SlotMap[N]["kind"] extends "keyed" ? { readonly key: string }
  : {});
```

- 快照按 `order` 升序排列，`order` 相同的按 `id`（有序列表）或 `key`（按键选一）排。字符串的比较是逐个 UTF-16 码元比较（`a < b`），不用 `localeCompare`。
- 快照包含等待中的条目：它不区分插槽此刻有没有声明者。
- 同一个 `name` 每次返回同一个源对象。这个插槽的条目没有变化时快照是同一个数组引用；一个条目没有变化时它的摘要是同一个对象引用。
- 通知与注册表一致：一个微任务之内的多次注册与撤销合并成一次。
- 按约定只有声明者读自己的插槽；`slots` 不检查调用者是谁。
- 组件经注入用它，渲染器不另给一个 prop：

```ts
// 示意：plugins/desktop/settings/src/index.ts —— 目录组件得到 usePages()
inject: () => ({
  sources: { pages: ctx.slots.entries("settings.page") },
}),
```

### reportUndeclared

`ctx.slots.reportUndeclared()` 找出此刻仍在等待的条目，每个记一条 `warn`，并把它们返回。调用者是 `apps/desktop` 的渲染入口：装配[有了结果](../../../docs/subsystems/plugins.md#装配的结果)并且成功之后调用一次。

```ts
export interface UndeclaredEntry {
  readonly slot: string;
  readonly entry: string | null;   // 条目的 id 或 key；单个基数是 null
  readonly plugin: string;
}
```

- 日志：`ctx.logger.warn("slot entry has no declarer", { slot, entry, plugin })`，每个条目一条。
- 它没有状态：每次调用都重新检查，返回值按 `slot`、再按 `entry` 排序。没有等待中的条目时返回空数组，不记日志。
- 它不移除条目。之后声明者出现（例如它所在的插件重新加载），这些条目照常渲染。
- `slots` 自己不在别的时机做这项检查。

### rootStatus

`ctx.slots.rootStatus` 是一个源，说明 `root` 插槽此刻的情况。渲染入口靠它决定什么时候撤下启动视图、什么时候显示出错视图。

```ts
export type RootStatus =
  | { readonly state: "empty" }                            // root 没有注册者
  | { readonly state: "pending" }                          // 有注册者，它的组件还没有第一次提交到 DOM
  | { readonly state: "mounted" }                          // 注册者的组件已经提交到 DOM
  | { readonly state: "failed"; readonly error: unknown }; // 注册者渲染时抛错，容器里没有内容
```

| 变化 | 触发 |
|---|---|
| `empty` → `pending` | 有条目注册到 `root` |
| `pending` → `mounted` | 这个条目的组件第一次提交。在 layout effect 里发布，所以早于这一帧的绘制 |
| `pending` 或 `mounted` → `failed` | `root` 条目的错误边界接到错误，或者渲染器自己的组件抛错（见 [React 根](#react-根)） |
| 任意 → `empty` | `root` 的条目被撤销 |

- 通知是同步的。`state` 没有变化时快照是同一个引用。
- 渲染入口的用法：装配成功后先调用 `reportUndeclared()`，再读 `rootStatus`。`mounted` 时撤下启动视图；`pending` 时订阅并等待；`empty` 或 `failed` 时显示出错视图。此后继续订阅，变成 `failed` 时显示出错视图。

## 类型

本节的类型全部从包根导出，供别的插件 `import type`。

本节的定义和[组件的 props](#组件的-props)里的三段用法在 TypeScript 7.0.2 的 `strict` 下做过类型检查，包括这些反例都报错：有序列表缺 `id`、单个基数带 `id`、按键选一缺 `key`、缺 `meta` 或多给 `meta`、字段名写错、`children` 的基数写错、组件索要注册项没有提供的 prop、渲染 `children` 里没有的插槽。注册表与渲染器的运行时行为是设计上的规定。

### SlotMap

`SlotMap` 是插槽的登记表：键是插槽名，值登记基数、父给的 props、可选的 `meta`。声明者用声明合并往里加自己的插槽。

```ts
export interface SlotMap {
  root: { kind: "single"; props: {} };
}

export type SlotKind = "single" | "list" | "keyed";
export type SlotName = keyof SlotMap;
export type SlotProps<N extends SlotName> = SlotMap[N]["props"];
export type SlotMeta<N extends SlotName> = SlotMap[N] extends { meta: infer M } ? M : undefined;
export type SlotChildren = { readonly [N in SlotName]?: SlotMap[N]["kind"] };
```

每个值的形状是 `{ kind: SlotKind; props: object; meta?: 普通数据 }`：

- `kind`：基数。
- `props`：声明者调用 `renderSlot` 时传给注册者的数据，可以带回调（`shell` 给侧栏插槽的 `dismissSidebar`）。没有数据写 `{}`。不使用 `t`、`renderSlot`、`useStore`、`actions` 这四个名字，也不使用 `use` 开头的名字。
- `meta`：写了它，往这个插槽注册的每个条目都必须带这个类型的 `meta`；不写，条目不能带 `meta`。

声明的写法，放在声明者的 `src/slots.ts`：

```ts
// 示意：plugins/desktop/settings/src/slots.ts —— 字段以 settings 的 README 为准
import type { MessageKey } from "@sokami/desktop-i18n";

export type SettingsPageProps = {};   // 框架不给页面数据

export interface SettingsPageMeta {
  title: MessageKey;   // 目录项的标题：词典的键
  icon: SettingsPageIcon;   // 图标的名字，封闭的联合类型
}

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "settings.page": { kind: "keyed"; props: SettingsPageProps; meta: SettingsPageMeta };
  }
}
```

- 这个文件必须是模块（有 `import` 或 `export`），声明合并才生效。
- 桌面的全部源码是同一个 TypeScript 程序，注册者不需要 import 声明者就能看到这条声明；要引用 `SettingsPageProps` 这样的具名类型时用 `import type`。
- 两个插件登记同一个键而值不同，TypeScript 报“后续属性声明必须属于同一类型”。运行时的对应检查是 `slots.already_declared`。

### 注册项

```ts
type KindFields<K> =
  K extends "list" ? { readonly id: string; readonly order?: number; readonly key?: never }
  : K extends "keyed" ? { readonly key: string; readonly order?: number; readonly id?: never }
  : { readonly id?: never; readonly order?: never; readonly key?: never };

type MetaField<N extends SlotName> =
  SlotMap[N] extends { meta: infer M } ? { readonly meta: M } : { readonly meta?: never };

export type SlotEntry<
  N extends SlotName = SlotName,
  C extends SlotChildren = SlotChildren,
  S extends ViewStore<any, any> | undefined = ViewStore<any, any> | undefined,
  I extends object = object,
> = {
  readonly name: N;
  readonly children?: C;
  readonly store?: S;
  readonly inject?: () => I;
} & KindFields<SlotMap[N]["kind"]> & MetaField<N>;
```

`register` 从注册项推导四个类型参数：`N` 来自 `name`，`C` 来自 `children`，`S` 来自 `store`，`I` 来自 `inject` 的返回值。没给的字段取默认：`C` 是 `{}`，`S` 是 `undefined`，`I` 是 `{}`。

### 组件的 props

组件的 props 由五部分拼成，每一部分的类型都从 `SlotMap` 或注册项推导。

| 部分 | 类型 | 来自 | 什么时候有 |
|---|---|---|---|
| 父给的 props | `SlotProps<N>` | 声明者调用 `renderSlot(name, props)` 时传的 `props` | 总是有 |
| 注入 | `InjectedProps<I>`：`inject()` 的返回值去掉 `sources`，加上 `sources` 生成的钩子 | 注册项的 `inject` | 给了 `inject` |
| store | `StoreProps<S>`：`useStore` 与 `actions` | 注册项的 `store` | 给了 `store` |
| 子插槽 | `ChildProps<C>`：`renderSlot` | 注册项的 `children` | `children` 不为空 |
| 取词 | `{ t: Translate }` | [`ctx.i18n`](../i18n/README.md) | 总是有 |

```ts
export interface SourceHook<T> {
  (): T;
  <R>(selector: (snapshot: T) => R, equal?: (a: R, b: R) => boolean): R;
}

export interface KeyedSourceHook<K, T> {
  (key: K): T;
  <R>(key: K, selector: (snapshot: T) => R, equal?: (a: R, b: R) => boolean): R;
}

type HookOf<V> =
  V extends Source<infer T> ? SourceHook<T>
  : V extends (key: infer K) => Source<infer T> ? KeyedSourceHook<K, T>
  : never;

export type SourceHooks<M> = {
  readonly [K in keyof M & string as `use${Capitalize<K>}`]: HookOf<M[K]>;
};

export type InjectedProps<I> =
  Omit<I, "sources"> & (I extends { readonly sources: infer M } ? SourceHooks<M> : {});

export type StoreProps<S> = S extends ViewStore<any, any>
  ? { readonly useStore: SourceHook<ReturnType<S["getSnapshot"]>>; readonly actions: S["actions"] }
  : {};

export interface RenderSlotOptions {
  readonly fallback?: ReactNode;
}

type RenderSlotArgs<N extends SlotName> =
  SlotMap[N]["kind"] extends "keyed"
    ? [props: SlotProps<N>, options: RenderSlotOptions & { readonly key: string }]
    : {} extends SlotProps<N>
      ? [props?: SlotProps<N>, options?: RenderSlotOptions]
      : [props: SlotProps<N>, options?: RenderSlotOptions];

export type RenderSlot<C extends SlotName> = <N extends C>(name: N, ...args: RenderSlotArgs<N>) => ReactNode;

export type ChildProps<C> = [keyof C & SlotName] extends [never]
  ? {}
  : { readonly renderSlot: RenderSlot<keyof C & SlotName> };

export type SlotComponentProps<N extends SlotName, C = {}, S = undefined, I = {}> =
  SlotProps<N> & InjectedProps<I> & StoreProps<S> & ChildProps<C> & { readonly t: Translate };

export type EntryProps<E> = E extends { readonly name: infer N extends SlotName }
  ? SlotComponentProps<
      N,
      E extends { readonly children: infer C } ? C : {},
      E extends { readonly store: infer S } ? S : undefined,
      E extends { readonly inject: () => infer I } ? I : {}
    >
  : never;
```

- `Translate` 是 `ctx.i18n.t` 的类型，定义在 [`i18n`](../i18n/README.md)。
- `register` 的第二个参数是 `ComponentType<NoInfer<SlotComponentProps<N, C, S, I>>>`：组件声明的 props 必须能由拼出来的 props 满足。组件要一个注册项没有提供的 prop，或者要渲染一个 `children` 里没有的插槽，在 `register` 这一行报类型错误。组件只用其中一部分是允许的。`NoInfer` 使类型参数只从注册项推导，不从组件反推。
- 拼接的顺序就是运行时合并的顺序：父给的 props、注入的值、钩子、`useStore` 与 `actions`、`renderSlot`、`t`，同名时后者覆盖前者。注入与保留名的冲突在 `register` 时已经失败；父给的 props 靠 `SlotMap` 的命名约定避开。

让组件的 props 不手写的做法：把注册项写成数据层里的一个工厂函数，props 的类型是 `EntryProps<ReturnType<typeof 工厂>>`。

```ts
// 示意：plugins/desktop/projects/src/slots.ts —— 数据层，不导入 React
import type { Context } from "@deepseek-ai/cordis";
import type { EntryProps, SlotEntry } from "@sokami/desktop-slots";
import type { ProjectId } from "@sokami/host-projects/protocol";
import type { ProjectsModel } from "./model";
import type { ProjectsViewStore } from "./view-store";

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "projects.group.sessions": { kind: "single"; props: { projectId: ProjectId; dismissSidebar: () => void } };
  }
}

export function sidebarSectionEntry(ctx: Context, model: ProjectsModel, view: ProjectsViewStore) {
  return {
    name: "workbench.sidebar.section",
    id: "projects",
    order: 10,
    children: { "projects.group.sessions": "single" },
    store: view,
    inject: () => ({
      onAdd: () => void ctx.commands.run("projects.add"),
      onRename: (id: ProjectId, name: string) => model.rename(id, name),
      sources: { projects: model.listSource },
    }),
  } satisfies SlotEntry<"workbench.sidebar.section">;
}

export type ProjectsSectionProps = EntryProps<ReturnType<typeof sidebarSectionEntry>>;
// = 父给的 props（shell 登记的）
//   & { onAdd; onRename; useProjects }
//   & { useStore; actions }
//   & { renderSlot: RenderSlot<"projects.group.sessions"> }
//   & { t }
```

```tsx
// 示意：plugins/desktop/projects/src/components/projects-section.tsx
import type { ProjectsSectionProps } from "../slots";

export function ProjectsSection({ useProjects, useStore, actions, onAdd, renderSlot, t }: ProjectsSectionProps) {
  const projects = useProjects();
  const renamingId = useStore((state) => state.renamingId);
  // ……
}
```

```ts
// 示意：plugins/desktop/projects/src/index.ts
ctx.slots.register(sidebarSectionEntry(ctx, model, view), ProjectsSection);
```

- `satisfies SlotEntry<"…">` 让字面量在工厂里就按这个插槽的规则检查（缺 `id`、多写字段、`children` 的基数写错），同时保留 `name` 与 `children` 的字面量类型。不写它，`name` 会被推成 `string`，`EntryProps` 得到 `never`。
- `src/slots.ts` 只 `import type`，组件文件只从它 `import type`，`src/index.ts` 导入两者，没有运行时的循环依赖。
- 注册项直接写在 `register` 的调用里也能通过类型检查；那样组件的 props 类型没有名字可引用，只适合 props 很少、组件自己写得出类型的情况。

## 渲染器

渲染器是 `slots` 里依赖 React 的那一半：React 根、插槽出口、条目的 props 组装、钩子、错误边界。

### React 根

- `slots` 的 `apply` 做四件事，顺序固定：注册自己的词典；创建注册表（`root` 已预先声明为单个基数）；提供 `ctx.slots`；创建 React 根。
- 容器是 `document.getElementById(config.container)`。找不到时 `apply` 抛 `SokamiError("slots.container_missing", …, { details: { container } })`，`slots` 加载失败。
- 根用 `react-dom/client` 的 `createRoot(容器)` 创建，立即渲染 `<StrictMode>` 包着的 `root` 出口。创建和卸载写在同一个 `ctx.effect()` 里，清理函数调用 `root.unmount()`。
- `StrictMode` 始终开启。开发构建里组件渲染两次、effect 执行两次；`inject` 不在渲染里调用，不受影响。
- `createRoot` 的选项：`onCaughtError` 传一个空函数，因为错误边界已经记了日志；`onUncaughtError` 记 `ctx.logger.error("renderer failed", { error, componentStack })` 并把 `rootStatus` 置为 `failed`。每个条目都有错误边界，所以走到 `onUncaughtError` 的只有渲染器自己的组件抛出的错误。React 19 在缺省这两个选项时往控制台输出什么，实现时确认。
- 根创建时 `root` 还没有注册者，容器里是空的。启动视图不在这个容器里：它是渲染入口在另一个容器（`id="boot"`）上自己建的 React 根，盖在本容器上面，由入口在 `rootStatus` 变成 `mounted` 之后撤下（[启动视图](../../../apps/desktop/README.md#启动视图与启动失败视图)）。
- `root` 没有注册者时渲染器什么都不画，`rootStatus` 是 `empty`。装配成功之后仍是 `empty` 说明组合里没有往 `root` 注册的插件，显示什么由渲染入口决定。
- `slots` 卸载时，清理按注册的逆序进行：先 `root.unmount()`，整棵树卸载，各组件自己的 effect 清理照常运行；再撤下 `ctx.slots`，依赖它的插件按[插件体系](../../../docs/subsystems/plugins.md)的规则停下并撤销各自的注册。

### renderSlot

声明了 `children` 的组件得到 `renderSlot(name, props?, options?)`。它返回一个 React 元素（渲染器内部的出口组件），可以直接放进 JSX。

- `name` 只能是这次注册的 `children` 里的键。别的名字在类型检查时报错；绕过类型传进来时，`renderSlot` 抛 `SokamiError("slots.not_declared", …, { details: { slot, plugin } })`，由这个组件自己的错误边界接住。
- `props` 是父给的 props，类型是 `SlotProps<name>`。`SlotMap` 里登记为 `{}` 的可以省略。
- `options.fallback` 是没有可渲染的条目时的后备内容，默认什么都不渲染。
- `options.key` 只用于按键选一，并且必填。
- 同一次注册的全部挂载、全部渲染里，`renderSlot` 是同一个函数。

出口在三种基数下渲染什么：

| 基数 | 有条目时 | 没有条目时 |
|---|---|---|
| 单个 | 那一个条目的组件 | `fallback`，没给则为空 |
| 有序列表 | 全部条目的组件，作为相邻的兄弟节点，按 `order` 升序、`order` 相同按 `id` 的码元序；每个的 React `key` 是它的 `id` | `fallback`，没给则为空 |
| 按键选一 | `key` 等于 `options.key` 的那个条目的组件，React `key` 是这个键，所以换键会重新挂载 | 没有条目的 `key` 等于 `options.key` 时：`fallback`，没给则为空 |

- 返回值永远是一个元素，不能用它判断插槽是不是空的。要按“有没有条目”改变布局，读 `ctx.slots.entries(name)`。
- 声明者在循环里渲染同一个插槽时，自己在外层给出 React `key`：`<Fragment key={item.id}>{renderSlot("conversation.item", props, { key: item.type, fallback })}</Fragment>`。
- 出口订阅注册表。注册表是 `createStore(…, { notify: "microtask" })` 得到的一个 `Source`，快照是不可变的；每次注册或撤销产生新快照，没有变化的插槽保持同一个引用。出口用 `useSyncExternalStore` 只读自己那个插槽的部分，所以一次注册只让它所在的插槽重新渲染，一个微任务之内的多次注册只引起一次渲染。

### 条目的渲染

出口为每个要渲染的条目渲染一个内部的宿主组件，宿主按[组件的 props](#组件的-props)的顺序组装 props，再在错误边界里渲染注册的组件。

- 父给的 props 每次渲染由声明者传入；其余部分在注册期间引用不变。`t` 在当前语言变化时换成新的函数，使用了 `memo` 的组件因此重新渲染；宿主经 `useSyncExternalStore` 订阅 `ctx.i18n.locale`。
- 渲染器不替组件加 `memo`，也不比较父给的 props。
- 宿主的 React `key` 是条目的 `id`（或 `key`）加上这次注册的序号：撤销后用同一个 `id` 再注册，是一个新挂载的组件，不沿用旧组件的状态。
- 渲染器自己的组件（出口、宿主、错误边界）定义在模块顶层，每次激活的注册表、根状态和翻译函数作为一个 props 传下去，不在工厂函数里定义组件。
- 同一个条目可以同时挂载在多处（每个项目分组下各有一个会话列表）。各处的组件状态互相独立，注入的值、钩子、store 是同一份。

### 钩子

`sources` 生成的钩子和 `useStore` 是同一种东西：对一个源的 `useSyncExternalStore` 订阅。`useStore` 的源就是注册项的 `store`。

- `useProjects()` 返回源的当前快照；快照的引用变化时组件重新渲染。
- `useProjects(selector, equal?)` 返回 `selector(快照)`。`equal` 默认是 `Object.is`。快照变化后重新计算；新结果与上一次的结果 `equal` 时返回上一次的引用，组件不重新渲染。selector 返回新建的对象或数组时传 `@sokami/store` 的 `shallowEqual`。
- selector 是纯函数，可以每次渲染都传一个新的函数。
- 按键区分的源：`useItem(key, selector?, equal?)`。每次渲染调用 `sources.item(key)` 取源；`key` 变了就改为订阅新的源。
- 实现：`useSyncExternalStore(source.subscribe, getSelection)`，不传服务端快照。`getSelection` 记住上一次的快照、selector 和结果：快照与 selector 都没变时直接返回上一次的结果；否则重新计算，并在新旧结果 `equal` 时仍返回旧引用。这保证了 `useSyncExternalStore` 要求的“快照没变时返回同一个引用”。
- 它们是真正的 React 钩子：只在组件顶层调用，不放进条件和循环。组件可以把钩子作为 props 传给自己的子组件。

## 界面

`slots` 自己画的界面只有错误占位。

### 错误占位

每个条目的组件各自包在一个错误边界里（模型见[出错时的隔离](../../../docs/subsystems/desktop-gui.md#出错时的隔离)）。组件在渲染、生命周期或 effect 里抛错时：

- 这个条目的位置换成错误占位；同一插槽里的其他条目、它的父组件照常显示。
- 记一条日志：`ctx.logger.error("slot component failed", { slot, entry, plugin, error, componentStack })`。`entry` 是条目的 `id` 或 `key`，单个基数是 `null`；`componentStack` 来自 `componentDidCatch` 的第二个参数。每次抛错记一条，重试后再次抛错再记一条。
- `root` 的条目例外：它的错误边界不画占位，容器里什么都不渲染，`rootStatus` 变成 `failed`，出错视图由渲染入口显示。

占位的样子：

- 一行，高 28px，左右内边距 8px，元素间距 8px，字号 12px，文字用次要文字色，没有底色和边框。宽度跟随所在位置，文字单行截断，两个按钮不被挤掉。高度与 `composer.controls` 的控件相同，放进控件行不会撑高它。
- 内容从左到右：文字“这部分界面出错了”；`ghost` 按钮“详情”；`ghost` 按钮“重试”。
- “详情”打开一个浮层，里面是两行：错误的 `name` 与 `message` 原文（等宽字体，可选中，不翻译）；来源“插件 {plugin}，插槽 {slot}，条目 {entry}”，单个基数没有“条目”这一段。浮层按 `Esc` 或点击外部关闭。
- “重试”重新挂载这个组件：错误边界清掉错误并换一个 React `key`。组件再次抛错就再次显示占位。
- 占位有 `role="alert"`。按钮与浮层用 `@sokami/ui-desktop` 的组件，颜色用它的语义令牌；具体的组件名与令牌名实现时按[桌面视觉系统](../../../packages/ui-desktop/README.md)确认。

事件处理函数和异步回调里抛出的错误不经过错误边界，它们是未捕获的异常，由桌面 `logger` 记录。

文案在 `slots` 自己的词典 `src/locales/zh-CN.ts`：

| 键 | 文字 |
|---|---|
| `slots.error.title` | 这部分界面出错了 |
| `slots.error.details` | 详情 |
| `slots.error.retry` | 重试 |
| `slots.error.source` | 插件 {plugin}，插槽 {slot} |
| `slots.error.sourceWithEntry` | 插件 {plugin}，插槽 {slot}，条目 {entry} |

## 插槽

`slots` 声明 `root`：单个基数，父给的 props 是 `{}`。它是唯一不由某个注册项的 `children` 声明的插槽，由渲染器自己渲染。`slots` 不往任何插槽注册。全部插槽的表在[桌面 GUI](../../../docs/subsystems/desktop-gui.md#v01-的插槽)。

## 状态

| 状态 | 内容 | 生命周期 |
|---|---|---|
| 注册表 | 每个插槽的声明者与基数、注册到它的条目（含等待中的） | `slots` 的 `apply` 创建，随 `slots` 卸载丢弃 |
| `rootStatus` | `root` 的情况 | 同上 |
| 错误边界 | 每处挂载各自的“是否出错、第几次重试” | 随组件卸载丢弃 |

三者都只在渲染进程的内存里，不写进 Host 的设置，重启后不保留。`slots` 没有客户端模型。

## 配置

```ts
export const Config = z.strictObject({
  container: z.string().min(1).default("root"),
});
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `container` | `"root"` | React 根挂载到的 DOM 元素的 `id`。这个元素由 `apps/desktop` 的渲染入口页面提供 |

## 测试

注册表是纯逻辑，放在不导入 React 的 `src/registry.ts`，组件在它眼里是不透明的值。它有针对性测试（[测试](../../../docs/testing.md)）：

- 有序列表的排序：`order` 升序，相同时按 `id` 的码元序，与注册的先后无关。
- 三种基数的冲突：单个的第二个注册者、重复的 `id`、重复的 `key`，以及抛错之后注册表没有变化。
- 声明冲突：声明已有声明者的插槽、声明 `root`。
- 形状与基数不一致的三种情况。
- 等待：先注册后声明时条目在声明后变为可渲染；声明者撤销后条目回到等待；`reportUndeclared()` 的返回值。
- 撤销：条目与声明一起移除，重复调用无效果。
- `inject`：只调用一次；抛错时什么都没有注册；保留名与无效的源。
- `entries()`：排序、引用稳定、同名返回同一个源。
- 通知：一个微任务之内的多次变化只通知一次。

钩子的选择缓存（`getSelection`）写成不依赖 React 的函数并单独测试：同一快照同一 selector 返回同一引用；结果 `equal` 时保留旧引用。React 根、出口、错误占位依赖 DOM，人工操作检查。

## 限制与后续

- v0.1 没有采用的插槽机制（`chain` 与 `hoc` 基数、会话作用域、Component Factory、`priority` 遮蔽、全局 props 的扩展、运行时加载与热重载）列在[桌面 GUI](../../../docs/subsystems/desktop-gui.md#从-dsh-采用了什么)。
- 有序列表的条目作为相邻的兄弟节点渲染，声明者不能给每个条目单独加一层包装。
- 注册项没有“是否显示”的条件字段。组件不想显示时自己返回 `null`；它仍然算在 `entries()` 里。
- `inject` 每次注册只调用一次，不能按挂载的位置给出不同的值。
- 等待中的条目只在 `reportUndeclared()` 被调用时检查，之后才出现的等待不产生日志。
