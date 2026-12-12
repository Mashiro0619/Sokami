# 插件体系

Sokami 的“万物皆插件”取自 DSH，底座也是同一个框架 Cordis（`@deepseek-ai/cordis`，精确锁定 4.1.0）。本页说明 Sokami 怎样用它：插件怎么划分、生命周期、服务、事件、配置、组合、装配的成败怎么判定、外部插件的信任模型。

- Cordis 本身的概念，DSH 的入门（`.references/dsh/docs/cordis-primer.zh.md`）和七章教程（`.references/dsh/docs/cordis-tutorial/index.zh.md`，见[参考项目](../references.md)）讲得最清楚，写第一个插件之前先读完。它们描述的是 DSH 仓库里的版本，可能领先于 4.1.0；行为以装进来的包自带的 `src/` 和本页为准。
- 选用 Cordis 的理由和实测结果在[插件底座采用 Cordis](../../.agents/notes/implemented/architecture/2026-11-16-cordis-plugin-base.md)，分包的理由在 [Host 插件与 GUI 插件分包](../../.agents/notes/implemented/architecture/2026-11-16-host-and-gui-plugins.md)。
- 桌面界面特有的机制（插槽、store、命令、词典）在[桌面 GUI](desktop-gui.md)。每条规则的一句话版本在[插件规则](../../plugins/AGENTS.md)。

## 五个概念

1. 插件是一个导出 `apply(ctx, config)` 的模块。它可以再导出 `name`（诊断用）、`inject`（依赖的服务名）、`Config`（配置的 schema）。
2. 上下文是服务的容器。一个服务占一个 `ctx.<key>`；使用者按名字取服务，不 import 提供者。
3. 依赖用 `inject` 声明。列出的服务全部就绪之前，插件停在等待状态；启动顺序由依赖决定，与清单里的位置无关。
4. 事件是类型化的。事件名和签名用声明合并登记，分发方式是事件契约的一部分。
5. 注册是可撤销的副作用。`ctx.on()`、`ctx.plugin()`、服务的注册在插件卸载时自动撤销；Cordis 不管理的资源（定时器、连接、进程、文件句柄）包在 `ctx.effect(() => 清理函数)` 里。

```ts
// plugins/host/projects/src/index.ts（示意）
import { type Context, Service } from "@deepseek-ai/cordis";
import type { Project, ProjectId } from "./protocol.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    projects: ProjectService;
  }
  interface Events {
    "projects/updated"(project: Project): void;
    "projects/removed"(projectId: ProjectId): void;
  }
}

export class ProjectService extends Service {
  constructor(ctx: Context) {
    super(ctx, "projects");
  }
  // list()、add()、rename() ……
}

export const name = "projects";
export const inject = ["storage", "rpc"];

export function apply(ctx: Context): void {
  ctx.storage.migrate("projects", migrations);   // 会失败的准备步骤在前
  const service = new ProjectService(ctx);       // 服务在 apply 成功返回之后才对别的插件可见
  registerRpc(ctx, service);                     // 自己的服务用这个实例，不经 ctx.projects
}
```

`apply` 的顺序固定：先做会失败的准备（迁移、读文件、校验），再构造服务，最后登记 RPC 方法、事件监听和别的注册。其中任何一步抛错，这个插件就是 `FAILED`，它的服务不会出现（理由见[生命周期](#生命周期)）。

## 插件的划分

Host 插件和 GUI 插件是分开的包，按运行位置分组。

| 组 | 目录与包名 | 运行在 | 能用什么 |
|---|---|---|---|
| Host 插件 | `plugins/host/<name>`，`@sokami/host-<name>` | Host 进程的 Cordis 上下文 | Node API。不碰 Electron、DOM、React |
| 桌面 GUI 插件 | `plugins/desktop/<name>`，`@sokami/desktop-<name>` | 渲染进程的 Cordis 上下文 | 浏览器 API 和 React |
| Android 的界面 | `plugins/android/` | Android 应用 | Kotlin 与 Jetpack Compose，不在 Cordis 里 |

- 两个上下文互不相通，只经 [GUI 连接](protocol.md)上的 RPC 交流。同一个功能的 Host 插件和桌面插件之间没有共享的运行时代码。
- Host 插件的 `exports` 有两项：`"."` 指向 `src/index.ts`（Cordis 插件），`"./protocol"` 指向 `src/protocol.ts`。桌面插件只有 `"."`。
- `src/protocol.ts` 是 Host 插件对 GUI 的全部契约：RPC 方法、通知、数据类型、错误码常量。它只有类型和常量，经声明合并登记到 `@sokami/contracts` 的 `Methods` 与 `Notifications`。它不包含对 Cordis `Context` 的声明合并：那一段在 `src/index.ts`，所以 GUI 一侧 `import type` 协议文件时看不到 Host 的服务。
- 参数的运行时 schema（Zod）在 Host 一侧的 `src/rpc.ts`，不进 `protocol.ts`。
- 桌面插件对 Host 插件只有一种引用：`import type … from "@sokami/host-<name>/protocol"`。运行时经 `ctx.host` 发请求、收通知。
- Host 与桌面是两个 TypeScript 程序（`tsconfig.host.json` 不带 `DOM` 库，`tsconfig.desktop.json` 带）。两边各有一个服务键的命名空间，可以同名：Host 的 `ctx.sessions` 是会话服务，桌面的 `ctx.sessions` 是会话的客户端模型。
- 插件之间不互相 import 运行时代码，同组和跨组都一样。行为经服务和事件，界面经插槽，类型用 `import type`，共享的运行时代码放 `packages/`。

目录里各文件放什么见[代码规范](../conventions.md#文件组织)，一个功能由哪些插件组成的例子见[插件总览](../../plugins/README.md)。

## 生命周期

每次 `ctx.plugin()` 产生一个 fiber，即这个插件实例的运行时句柄。它的状态：

| 状态 | 数值 | 含义 |
|---|---|---|
| `PENDING` | 0 | 已挂载，`inject` 里有服务还不存在 |
| `LOADING` | 1 | `apply` 正在运行（异步的 `apply` 在结束之前一直是这个状态） |
| `ACTIVE` | 2 | `apply` 完成 |
| `FAILED` | 3 | `apply` 抛错，或配置没有通过 `Config` 的校验 |
| `DISPOSED` | 4 | 已拆除 |
| `UNLOADING` | 5 | 清理函数正在运行 |

`FiberState` 在 4.1.0 的发布包里是 `declare const enum`，没有运行时导出，在 `verbatimModuleSyntax` 下也不能作为值 import。代码里用数值常量比较，并注明含义。

下面的行为都在 4.1.0 上实际运行过：

- 没有写进 `inject` 的服务不能经 `ctx.<key>` 访问，访问时抛 `cannot get property "<key>" without inject`。
- 依赖在加载之后继续被跟踪。提供者卸载时，依赖它的插件随之卸载（清理函数被调用）并回到 `PENDING`；提供者重新挂载后它们自动重新 `apply`。所以插件不保存别的服务在上一次 `apply` 里给出的对象。
- 在 `apply` 里直接构造 `Service` 子类（`new ProjectService(ctx)`）：服务登记在这个插件自己的 fiber 上，不产生子 fiber。它在这个 fiber 变成 `ACTIVE` 的那一刻才对别的插件可见，也就是 `apply` 返回（异步的 `apply` 兑现）之后；依赖它的插件随后才启动。构造函数抛错、同名服务已经存在、或构造之后 `apply` 里别的步骤抛错，结果都是这个 fiber `FAILED`、服务不出现。插件卸载时服务随之撤销，依赖它的插件回到 `PENDING`。
- 插件不能经 `ctx.<自己的服务>` 读到自己提供的服务（抛 `cannot get property "<key>" without inject`，而把自己写进 `inject` 会一直等待）。自己的代码用构造时得到的实例。
- 用 `ctx.plugin(<Service 子类>)` 挂载服务会产生一个子 fiber，父插件声明的 `inject` 对它同样有效。但子 fiber 失败时父插件仍是 `ACTIVE`（除非父插件 `await` 了它），服务要到子 fiber `ACTIVE` 才出现，晚于父插件的 `apply` 返回。Sokami 的插件因此不用这种写法提供服务。
- 子插件（在 `apply` 里用 `ctx.plugin({ name, inject, apply })` 挂载的另一个 fiber）启动失败时，父插件不受影响，`ctx.plugin()` 返回的那个对象之外也读不到它的错误（`ctx.registry` 里的 fiber 只有状态，`await` 它不拒绝）。
- 服务方法里的 `this.ctx` 是调用方的上下文：插件 A 调用 `ctx.registry.register()`，方法里 `this.ctx.effect()` 注册的清理属于 A，A 卸载时运行；`this.ctx.fiber.name` 是 A 导出的 `name`。
- `apply` 抛错或配置不合法只让这一个 fiber 进入 `FAILED`，其他插件不受影响；依赖它所提供服务的插件停在 `PENDING`。
- 同一个服务名只能有一个提供者。第二个注册同名服务的插件失败：`service "<name>" has been registered at <…>`。
- 清理函数按注册的逆序启动，异步的清理并发执行，不互相等待；`fiber.dispose()` 等全部清理结束才完成。必须有先后的拆除步骤放进同一个清理函数里依次等待。
- 清理函数抛错或拒绝时，Cordis 接住这个错误并用该插件的 `ctx.logger.error(错误)` 记下，其余清理照常运行，`fiber.dispose()` 照常兑现，不拒绝。卸载的调用方因此看不到清理的失败，它只在日志里。
- 提供者被卸载时，它自己的清理函数要等依赖它的插件全部清理完才开始；依赖方在清理期间仍然可以调用它的服务。
- `ctx.logger` 是 Cordis 自带的，每个上下文一开始就有。它不是“被提供的服务”：把 `logger` 写进 `inject` 的插件会一直停在 `PENDING`。每条记录都进它自带的缓冲区（只留最近 1000 条，不收 `debug`），不论有没有别的输出端。
- 没有导出 `Config` 的插件，`apply` 收到的配置就是挂载时传入的那个对象，不经复制和校验。
- `fiber.dispose()` 对没有启动成功的插件同样可用：`FAILED` 的和停在 `PENDING` 的 fiber 直接变成 `DISPOSED`；`apply` 还没有返回的（`LOADING`）要等 `apply` 结束、清理函数跑完才完成；对已经 `DISPOSED` 的 fiber 再调用一次没有效果。`apply` 在抛错之前登记的清理函数会被运行一次。
- 两个插件互相要用对方的服务时，不能都写进 `inject`（两边都停在 `PENDING`）。做法是一方的 `inject` 里不写对方，把用到对方的那一部分放进它在 `apply` 里挂载的子插件：`ctx.plugin({ name: "<自己的 name>", inject: ["<对方>"], apply })`。子插件在对方出现之后才运行，它调用服务时 `this.ctx.fiber.name` 是它自己的 `name`，对方卸载时只有子插件回到 `PENDING`。子插件的失败不计入[装配的结果](#装配的结果)，所以它只放“对方出现之后才做的那一部分”，它的 `apply` 自己接住错误并记一条 `error`，写明哪一部分没有生效。桌面的 `shell` 这样使用 `settings`（`settings` 的 `inject` 里有 `shell`）。`ctx.inject(["<对方>"], 回调)` 的效果相同。
- 要逐个卸载插件时，用的是 `ctx.plugin()` 返回的那个 fiber。`ctx.registry.get(plugin).fibers` 里的对象与它不是同一个，不拿来代替。

由此得出的规则：

- 模块顶层不产生副作用：不注册、不开连接、不起定时器。一切从 `apply` 开始。
- 提供服务的插件在 `apply` 里直接构造服务类，不用 `ctx.plugin()` 挂载它。必须成功的启动步骤都在条目自己的 `apply` 里，这样失败记在这个条目上，启动失败视图能指出是哪个插件、什么原因。
- 每个插件导出 `name`，值与它的目录名、它在组合里的 `id` 相同（`model-pi-ai` 这样的短横线形式）。按调用方归属的检查都靠它：Host `settings` 只让插件声明自己名下的设置键，桌面 `i18n` 只让插件注册自己名下的词典键，`slots` 与 `commands` 在报错里指出是哪个插件，日志记录的名字也取自它。
- 用到的服务全部写进 `inject`，`ctx.logger` 除外：它直接可用，不写进 `inject`。服务不存在时也能工作的可选依赖不写进 `inject`，在使用处用 `ctx.get("<key>")` 探测，它在服务不存在时返回 `undefined`。
- 收尾写在清理函数里。Host 退出时入口按挂载的逆序逐个卸载插件，没有另一套“退出时的回调”：`sessions` 在清理函数里结束运行中的轮次，`storage` 在清理函数里做检查点并关闭数据库（[`apps/host`](../../apps/host/README.md)）。
- 每一项注册都有对应的撤销：`ctx.on()`、`ctx.effect()`，或返回清理函数的注册接口（`ctx.rpc`、`ctx.slots`、`ctx.commands` 等的注册方法都把清理挂在调用它的插件上）。
- 共享的状态挂在服务实例或 `apply` 的闭包里，不放模块级变量。插件被卸载再加载之后，旧实例的状态不应该还在。
- 停止、释放这类动作等真正完成才报告完成：清理函数里等进程退出、等连接关闭，不是发出信号就返回。

## 服务

- 一个服务一个名字。Host 和桌面各是一个扁平的命名空间，第一方服务用简单的名词：`storage`、`sessions`、`models`。
- 提供服务的插件写一个 `Service` 子类，构造函数里 `super(ctx, "<key>")`，在 `apply` 里构造它，并在 `src/index.ts` 里用声明合并把它登记到 `Context`。
- 服务是提供者对使用者的承诺。每个公开方法在插件的 README 里写清：参数、返回、会失败的情况、副作用、取消时发生什么。
- 服务方法信任调用方传来的类型，不重复校验；校验发生在边界（RPC 入口、配置、磁盘、模型与工具的 JSON），见[代码规范](../conventions.md#信任类型在边界校验)。
- 别的插件的表、设置键、文件只经它的服务访问。
- 带注册接口的服务把撤销挂在调用方身上。服务方法里的 `this.ctx` 是调用它的那个插件的上下文，所以在注册方法里写 `return this.ctx.effect(() => 清理函数)`：调用方卸载时这项注册自动撤销，调用方也可以用返回的函数提前撤销。`ctx.rpc`、`ctx.settings`、`ctx.models` 的适配器注册表和桌面的 `ctx.slots`、`ctx.commands`、`ctx.i18n` 都按这个方式实现。

```ts
// 示意：一个注册表服务
export class CommandService extends Service {
  private readonly commands = new Map<string, Command>();

  register(command: Command): () => void {
    this.commands.set(command.id, command);
    return this.ctx.effect(() => () => {
      this.commands.delete(command.id);
    });
  }
}
```


可替换的能力按“定义、提供者、使用者”三个角色设计。v0.1 里这样做的是模型请求：Host `models` 定义请求入口 `ctx.models` 和适配器注册表，Host `model-pi-ai` 是提供者（向注册表注册三种模型协议的适配器），Host `sessions` 是使用者。接入新的协议是再写一个提供者，定义和使用者不动（[模型层](models.md)）。其他能力只有一个实现，定义与提供者在同一个插件里；出现第二个实现时再把定义拆出来。

## 事件

- 进程内事件命名为 `域/动作`，小写加短横线，例如 `projects/removed`。签名用声明合并登记在所属插件的 `src/index.ts` 里。
- 事件只在一个进程之内，给别的 Host 插件用。跨进程的变化通知是 RPC 通知（[通信协议](protocol.md#请求与通知)），由拥有该对象的 Host 插件自己经 `ctx.rpc` 发出，不靠监听自己的事件来转发。
- 一次改动的顺序是：提交 → 进程内事件 → 自己的 RPC 通知，三步在同一个同步步骤里。事件在前，别的插件由此引起的通知就先到达界面：移除项目时，受影响会话的 `session/updated` 先于 `project/removed`，界面不会看到“项目没了、会话还挂在它下面”的中间状态。
- 一个事件至少有一个监听者才存在。没有别的插件需要知道的变化只发 RPC 通知：v0.1 里 Host 的 `models` 没有进程内事件。
- 重开之后仍然要成立的事实不是事件，是[会话事件](sessions.md)或数据库里的记录。
- 事件在状态提交之后发出：数据库事务已经提交，内存里的状态已经更新。操作失败时不发事件。
- 分发方式是事件契约的一部分，写在所属插件 README 的“事件”一节。

| 分发方式 | 行为 | 用在哪 |
|---|---|---|
| `ctx.parallel` | 调用全部监听者；同步的监听者在调用返回之前按注册顺序执行完；返回的 promise 在全部监听者结束后完成，有监听者失败时以 `AggregateError` 拒绝 | 通知：告知一件已经发生并提交的事 |
| `ctx.waterfall` | 监听者收到 `(...参数, next)`，调用 `next()` 得到下游的结果，不调用就短路；分发时的最后一个参数是最内层的默认行为 | 拦截：让监听者否决或改写。v0.1 没有这类事件 |
| `ctx.serial` | 按注册顺序逐个等待，遇到第一个不是 `undefined`、`null`、`false` 的返回值就停 | v0.1 不用 |
| `ctx.bail` | 同步版本的 `serial` | v0.1 不用 |
| `ctx.emit` | 同步调用监听者，不看返回值；第一个监听者抛错时中断，后面的监听者收不到事件，错误抛回发出方 | 不用于通知，见下 |

通知用 `parallel` 而不是 `emit`：发出通知时操作已经提交，一个监听者出错不应该让后面的监听者收不到事件，也不应该让已经完成的操作报告失败。

```ts
// 示意：Host projects 的服务方法里，事务提交之后
void this.ctx.parallel("projects/removed", projectId).catch((error: unknown) => {
  this.ctx.logger.error("event listeners failed", { event: "projects/removed", error });
});
```

- 发出方不等待通知的 promise，接住拒绝并记一条 `error` 日志。监听者失败不改变已提交操作的结果。
- 监听者只做自己的事：更新自己的派生状态，发出自己的 RPC 通知。同步完成的监听者在发出方的调用返回之前就已经执行完，所以发出方紧接着发的 RPC 通知和响应排在这些通知之后。

### 需要共同成功的操作

同一业务操作的校验、互斥、持久化和最终回执归一个领域服务负责。调用方需要结果时直接等待该服务，不依赖事件监听顺序。涉及文件、远程服务等跨事务副作用时，先持久化操作身份和进度，失败后由同一所有者恢复或明确报告待确认。

例如定时任务先占用唯一执行槽，再由会话服务启动轮次。完成通知可能早于启动调用返回，调度器先登记等待项，再核对返回的轮次 ID。重启时凭记录核对会话终态。渠道接收同样先持久化收件记录，再推进接收进度。插件边界保留各领域的所有权。

## 配置与设置

插件有两种可调的值，归属不同：

| | 配置 | 设置 |
|---|---|---|
| 是什么 | 装配时交给插件的参数 | 用户在应用里改的选项和界面状态 |
| 定义在 | 插件导出的 `Config`（Zod schema） | 所有者声明的设置键 |
| 取值来自 | 组合里的条目，叠加用户的 `profile.patch.json` | 数据库的 `settings_entry` 表，经 `ctx.settings` 读写 |
| 改了之后 | 重启应用才生效 | 立即生效并通知各窗口 |
| 例 | 日志保留天数、模型请求的超时 | 主题模式、侧栏宽度、默认模型 |

设置的规则在[存储](storage.md#设置)。配置的规则：

- 插件导出 `Config`。Cordis 接受任何 Standard Schema，Sokami 用 Zod 的 `z.strictObject`：写了不存在的字段会报错，不会被悄悄忽略。`apply(ctx, config)` 收到的是校验过、补齐默认值的完整配置，参数类型写 `z.output<typeof Config>`。清单里的 `config` 是另一个类型：`entry()` 取 `Config` 的输入类型（`z.input`），有默认值的字段可以省略。直接调用 `ctx.plugin(插件, 配置)` 的地方（测试）没有这层转换，Cordis 按 `apply` 的参数类型要求写全每个字段：测试里传 `Config.parse({ … })` 的结果。
- 默认值只在 schema 里写一次。`apply` 及其下游拿到的就是确定的值，不再写 `?? 默认值`。
- 配置不合法时插件不进入 `apply`，fiber 进入 `FAILED`，错误指出字段，例如 `invalid config: - Too small: expected number to be >=1 (at count)`。应用不以默认值静默继续。
- 会随部署变化的值做成配置字段。协议常量和安全不变量不做成配置；用户会在界面上改的值是设置，不是配置。
- 每个字段、默认值和含义写在插件 README 的“配置”一节。

```ts
// 示意
import { z } from "zod";

export const Config = z.strictObject({
  retentionDays: z.number().int().min(1).default(14),
});

export function apply(ctx: Context, config: z.output<typeof Config>): void {
  // config.retentionDays 是 number，不是 number | undefined
}
```

## 组合

组合是一份插件清单：一个应用装配哪些插件、各自用什么配置。桌面应用的默认组合是包 `@sokami/profile-desktop`：`./host` 导出 Host 插件的清单，由 `apps/host` 装配；`./desktop` 导出桌面 GUI 插件的清单，由 `apps/desktop` 的渲染入口装配。清单的内容见[桌面应用的默认组合](../../profiles/desktop/README.md)，机制的接口见[组合](../../profiles/README.md)。

```ts
// profiles/desktop/host.ts（示意）
import * as logger from "@sokami/host-logger";
import * as sessions from "@sokami/host-sessions";
import { defineProfile, entry } from "./src/profile.ts";

export default defineProfile([
  entry({ id: "logger", plugin: logger }),
  entry({ id: "sessions", plugin: sessions, config: { autoTitle: true } }),
]);
```

- 每个条目有稳定的 `id`（一份清单内唯一，默认与插件目录同名），可带 `config` 和 `disabled`。`config` 的类型取自该插件 `Config` 的输入类型：有默认值的字段可以省略，字段名或类型写错在编译时报错。
- 清单的顺序不承载依赖关系。调换任意两项，启动结果不变。
- 第一方插件随应用一起构建，所以清单是静态 `import`：打包器能把插件收进产物，类型检查能覆盖到配置的形状。不使用 Cordis 的 YAML loader。
- 换一个实现或停用一块功能，改组合里的条目，不改使用者。

四个插件不在清单里，由入口固定挂载：Host 的 `platform`、`rpc`，桌面的 `native`、`connection`。

- 它们是进程与外界的接口，需要入口交来的运行时对象：连接的传输、启动参数、preload 桥。这些对象不是 JSON，进不了清单的 `config`；停用它们也没有意义。
- 入口把运行时对象作为配置直接传给它们（这四个插件不导出 `Config`），并把它们排在清单的条目之前一起交给 `assemble`，所以装配的结果、握手里的插件列表覆盖全部插件。
- 用户补丁里写这四个 `id`，按“条目不在清单里”报错。
- 两个入口各自交出什么，见 [`apps/host`](../../apps/host/README.md) 与 [`apps/desktop`](../../apps/desktop/README.md)。

用户的修改放在应用数据根目录的 `profile.patch.json`，启动时叠在默认组合上；没有这个文件就是没有修改。

```json
{
  "host": { "sessions": { "config": { "autoTitle": false } } },
  "desktop": { "theme": { "disabled": true } }
}
```

- 顶层只有 `host`、`desktop` 两个键，各自按条目的 `id` 给出 `disabled` 或 `config`。`config` 按顶层字段覆盖清单里的默认配置，合并后的结果由插件自己的 `Config` 校验。
- 这个文件只由平台的应用读取。桌面上是主进程在建窗口之前读一次，把 `host` 一段放进启动 Host 的参数，把 `desktop` 一段经 preload 交给渲染入口。
- 写错了就启动失败，不跳过：不是合法的 JSON、有多余的键、`id` 不在清单里、`config` 没有通过校验，都显示启动失败视图，原因写明文件和字段路径，例如 `profile.patch.json: host.sessions.config.autoTitle`。
- 改了之后重启应用才生效。v0.1 没有编辑它的界面。

## 装配的结果

Host 入口和桌面的渲染入口都要回答同一个问题：插件装配完了没有，成功还是失败。握手和[启动失败视图](../architecture.md#启动顺序)都依赖这个答案。

`await ctx.plugin(...)` 回答不了它：对停在 `PENDING` 的插件，这个等待立刻完成。判定的做法是：

1. 把清单里没有停用的条目逐个 `ctx.plugin()`，留下每个条目的 fiber。
2. 监听 Cordis 的 `internal/status` 事件。fiber 的状态每次变化都会发出它，每次变化之后检查一次。
3. 装配有了结果，是指第 1 步留下的这些 fiber 同时满足两条（只看它们，不看上下文里别的 fiber；插件提供的服务登记在条目自己的 fiber 上，所以这样看是完整的，例外只有[子插件](#生命周期)）：没有 fiber 处于 `LOADING` 或 `UNLOADING`；没有“所需服务已经全部存在、却还在 `PENDING`”的 fiber。`apply` 抛错的插件依次经过 `LOADING`、`UNLOADING`、`FAILED`，所以 `UNLOADING` 也算进行中。
4. 清单里的条目全部 `ACTIVE` 即成功。否则失败，并给出两张表：`FAILED` 的条目和它的错误；仍在 `PENDING` 的条目和它缺的服务。

| 结果 | 报告什么 |
|---|---|
| 某个条目 `FAILED` | 它的 `id` 和错误。原因取自 `await fiber` 的拒绝原因：迁移失败、配置的哪个字段不合法、数据库版本比应用新等 |
| 某个条目停在 `PENDING` | 它的 `id` 和缺的服务名：对 `fiber.inject` 的每个键用 `ctx.get()` 检查 |
| 两者都有 | 先说失败的那个。一个插件失败通常会让依赖它的插件停在等待，等待的作为连带结果列出 |

`apply` 是异步函数且一直不结束时，装配一直没有结果。兜底是握手的时限：GUI 在时限内收不到答复，就显示启动失败视图，原因是后台进程没有响应。

判定函数是 `@sokami/profile-desktop` 导出的 `assemble(ctx, entries)`，两个入口共用，有针对性测试。它返回装配的结果和每个条目的卸载入口（`mounted`），见[组合](../../profiles/README.md#接口)。各入口怎样把结果报告出去，见 [`apps/host`](../../apps/host/README.md) 与 [`apps/desktop`](../../apps/desktop/README.md)。

## 外部插件与信任

外部插件服务于项目所有者与 Agent 自身的低摩擦扩展（不做陌生第三方 npm 插件商店与发行体系），按 2026-12-05 [方向重校准](../../.agents/notes/implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md) 固化如下：

- 外部插件与第一方插件是同一种 Cordis 插件，统一托管在全局 `<根目录>/plugins/`，不自动扫描项目仓库内的 `.sokami/plugins/`。装进来之后，其 Host 部分在 Host 进程内运行，拥有应用的全部权限，没有运行时沙箱。
- 支持本地目录、Git 仓库、压缩包与 Agent 现场自写插件；直接支持 TS/TSX 零构建加载与双端热重载（原生模块占用或达到热加载预算时提示重启）；依赖按需调用本机 `pnpm`/`npm` 与 `git`，默认禁用生命周期脚本并保留 `allowBuilds` 逐包批准（预打包路径禁止 `.node`/`.dll`/`.exe`，经 `allowBuilds` 显式批准的 `.node` 不硬拦但不承诺 Electron ABI 兼容）。
- 信任在安装或热加载时给出：`sokami.permissions` 为可选自述能力标签，界面醒目提示同进程完全信任（非硬隔离）；Agent 触发加载、重载、卸载或批准构建脚本时复用 5 档权限并强制高风险审批（展示 Diff 摘要，仅 `full_access` 自动放行）。
- Rolldown 预检只验证打包。插件作者另行运行 TypeScript 类型检查，并实际调用所需的运行时 API。热重载按部署代次排序，所有参与窗口确认后才提交。失败时用更高代次恢复旧修订。适用范围和恢复失败的处理见[热重载与恢复](../../plugins/host/plugin-manager/README.md#热重载与恢复)。
- 外部插件在第一方插件装配成功之后单独执行第二阶段 `assemble()`。单个插件失败不让应用启动失败，用户总能在安全模式（`--disable-plugins` / `--safe-mode`、连续启动崩溃自动降级或致命恢复对话框）下进入应用。

详细分发与外部插件提案见[分发与外部插件](../../.agents/notes/proposed/feature/2026-11-16-distribution-and-external-plugins.md)（以 [方向重校准与终态直达路线图](../../.agents/notes/implemented/product/2026-12-05-direction-recalibration-and-end-state-roadmap.md) 为准）。

## 没有采用的 Cordis 与 DSH 机制

| 机制 | 不用的原因 |
|---|---|
| YAML loader 与 `cordis.yml` | 第一方插件静态打包，外部插件用 `package.json` `sokami` 清单 |
| Cordis 内置 HMR 插件 | 第一方开发由 Vite 处理；外部插件由 `host-plugin-manager` 协调 Rolldown 编译、窗口确认与失败恢复 |
| 分组与 `isolate`（给一组插件独立的服务实例） | 没有同一服务要并存两个实例的需要 |
| Schemastery 与可热更新的配置字段 | 配置用 Zod，改配置需要重启 |
| `@Inject` 装饰器 | 装饰器不是可擦除的语法，`node --test` 直接运行源码时不支持 |
| 一项能力拆成定义、提供者、控制器多个包 | 见“服务”：出现第二个实现时再拆 |

## 写插件之前

- 分步做法：[添加 Host 插件](../cookbook/adding-a-host-plugin.md)、[添加桌面插件](../cookbook/adding-a-desktop-plugin.md)、[添加 RPC 方法](../cookbook/adding-an-rpc-method.md)。
- 新行为该放在哪个扩展点：[新行为放在哪](../architecture.md#新行为放在哪)。
- README 的固定结构：[文档规范](../AGENTS.md#readme-的结构)。
