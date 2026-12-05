# @sokami/store

不依赖 React 的可观察状态原语：一个只读的快照源接口、一个可写的快照存储、带固定写操作的视图 store、浅比较。桌面界面的数据层用它保存状态，渲染机制用它把状态绑定成钩子。

- 使用者：各桌面 GUI 插件的客户端模型与视图 store；桌面插件 [`slots`](../../plugins/desktop/slots/README.md) 的渲染器。
- 依赖：无。不导入 React、DOM 类型、Cordis 和 Node 模块，所以它的测试和使用它的客户端模型的测试都能在 `node --test` 里直接运行。
- 它不认识任何业务对象。数据层与渲染机制的分工见[桌面 GUI](../../docs/subsystems/desktop-gui.md#store-与客户端模型)。

## 接口

```ts
export interface Source<T> {
  getSnapshot(): T;
  subscribe(listener: () => void): () => void;
}

export interface Store<T> extends Source<T> {
  set(next: T): void;
  update(recipe: (current: T) => T): void;
}

export type Notify = "sync" | "microtask" | "frame" | ((flush: () => void) => void);

export interface StoreOptions<T> {
  equal?: (a: T, b: T) => boolean;   // 默认 Object.is
  notify?: Notify;                   // 默认 "sync"
}

export function createStore<T>(initial: T, options?: StoreOptions<T>): Store<T>;

export type Actions<T> = Record<string, (state: T, ...params: never[]) => T>;

export type BoundActions<T, A extends Actions<T>> = {
  [K in keyof A]: A[K] extends (state: T, ...params: infer P) => T ? (...params: P) => void : never;
};

export interface ViewStore<T, A extends Actions<T>> extends Source<T> {
  readonly actions: BoundActions<T, A>;
}

export function defineStore<T, A extends Actions<T>>(definition: { init: () => T; actions: A & Actions<T> }): ViewStore<T, A>;

export function shallowEqual(a: unknown, b: unknown): boolean;

export function watchRemoved<K>(
  source: Source<unknown>,
  getIds: () => Iterable<K>,
  onRemoved: (id: K) => void,
): () => void;
```

### Source

只读的快照源，是数据层交给渲染机制的唯一形式。

- `getSnapshot()` 返回当前快照。两次变化之间返回同一个引用；它没有副作用，可以在任何时候调用。
- `subscribe(listener)` 在快照变化后调用 `listener`，返回取消订阅的函数。`listener` 没有参数，需要新值时自己调用 `getSnapshot()`。取消订阅可以重复调用。
- 快照当作不可变的值：使用者不修改拿到的对象。要改状态就产生一个新的值。

这正是 React 的 `useSyncExternalStore` 要求的形状，渲染器据此生成钩子；组件拿不到 `Source` 本身。

### createStore

- `set(next)`：`equal(当前值, next)` 为真时什么也不做；否则替换快照并按 `notify` 通知订阅者。
- `update(recipe)`：等价于 `set(recipe(getSnapshot()))`。`recipe` 返回原来的引用表示没有变化。`recipe` 是纯函数，不在里面调用同一个 store 的 `set` 或 `update`。
- 写入之后 `getSnapshot()` 立即返回新值，不论通知是否已经发出。延迟的只有通知。
- `equal` 默认是 `Object.is`。状态是对象时，产生新对象就算变化；想让“内容相同的新对象”不触发通知，传 `shallowEqual` 或自己的比较函数。

`notify` 决定什么时候调用订阅者：

| 取值 | 行为 | 用在哪 |
|---|---|---|
| `"sync"` | 每次变化在 `set` 返回之前通知 | 视图 store；用户操作的直接回应 |
| `"microtask"` | 一个微任务之内的多次变化合并成一次通知，在当前微任务结束时发出 | 客户端模型的结构性变化：一条通知引起的几处修改只让界面更新一次 |
| `"frame"` | 一帧之内的多次变化合并成一次通知，经 `requestAnimationFrame` 发出 | 流式增量：每帧至多更新一次 |
| 函数 | 变化后调用它一次并传入 `flush`，由它决定何时调用 `flush`；在 `flush` 被调用之前的后续变化不再重复调用它 | 测试里注入可控的调度 |

- `"frame"` 需要全局的 `requestAnimationFrame`。创建 store 时它不存在就抛错，不退回到别的调度方式；在 Node 里测试按帧合并的逻辑时传入函数形式的 `notify`。
- 合并通知时，如果状态在通知发出之前又变回了上一次通知时的值，这一次不通知。

订阅者的调用规则：

- 通知时先复制订阅者列表再逐个调用，所以订阅者在回调里订阅或取消订阅不影响这一轮。
- 一个订阅者抛错不影响其余订阅者。错误不被吞掉：它在一个微任务里重新抛出，成为未捕获的异常。在渲染进程里它由桌面 `logger` 记录并转给 Host，在测试里它让测试失败。

### defineStore

视图 store：状态加一组固定的写操作。组件只能经这些操作改状态，所以一个 store 的全部写入口都列在它的定义里。

```ts
// 示意：plugins/desktop/projects/src/view-store.ts
import { defineStore } from "@sokami/store";
import type { ProjectId } from "@sokami/host-projects/protocol";

interface ProjectsViewState {
  renamingId: ProjectId | null;
}

export function createProjectsViewStore() {
  return defineStore({
    init: (): ProjectsViewState => ({ renamingId: null }),
    actions: {
      startRename: (state, id: ProjectId) => ({ ...state, renamingId: id }),
      endRename: (state) => ({ ...state, renamingId: null }),
    },
  });
}
```

- `init` 是函数，每次 `defineStore` 都得到一份新的初始状态。
- 每个操作是纯函数 `(state, ...参数) => 新状态`，返回原来的引用表示没有变化。`actions` 里绑定好的版本去掉了第一个参数：`store.actions.startRename(id)`。
- 通知方式固定为 `"sync"`，比较固定为 `Object.is`。
- 状态只放可序列化的普通数据，不放函数、React 节点和类实例。
- 每个插件把 `defineStore` 包在一个导出的工厂函数里，在 `apply` 中调用一次，把得到的句柄交给需要共享它的各次插槽注册。不在模块顶层创建：那样插件重新加载之后旧状态还在。

### shallowEqual

两个值 `Object.is` 相等，或者都是普通对象（或都是数组）且各自的自有可枚举键一一对应、每个键上的值 `Object.is` 相等时返回 `true`。不递归。`Map`、`Set`、类实例只按引用比较。

## 测试

本包是纯逻辑，全部行为有针对性测试（[测试](../../docs/testing.md)）：`equal` 相等时不通知；`"microtask"` 与函数形式的合并；变回原值时不通知；订阅者在回调里取消订阅；一个订阅者抛错时其余订阅者仍被调用且错误被重新抛出（测试截住那个微任务再执行它：`node --test` 会把真正的未捕获异常记成测试失败）；`defineStore` 的操作返回原引用时不通知；`shallowEqual` 的各种输入。

## 限制与后续

- 没有持久化。要在重启后保留的界面状态写进 `view.` 开头的设置键（[存储](../../docs/subsystems/storage.md#设置)），不存浏览器的 `localStorage`。
- 没有派生源（从一个源按选择函数得到另一个源）。按需读取一部分状态由渲染器生成的钩子完成：`useXxx(selector, equal?)`。
- 更新嵌套的状态要手写展开。会话内容的折叠如果因此难以保证“只有变化的对象换了引用”，再评估在本包里引入 Immer，届时 `update` 与操作改为接收草稿。
- 开发时不冻结快照。修改拿到的快照是使用者的错误，本包不检测。
