# 添加一个 Host 插件

新增一项业务能力按本页七步走：定契约、建包、写服务、建表、接 RPC、进组合、写测试。机制见[插件体系](../subsystems/plugins.md)，这一组的约定见 [Host 插件](../../plugins/host/README.md)，规则见[插件规则](../../plugins/AGENTS.md)。

开始之前确认它该是一个新插件（[新行为放在哪](../architecture.md#新行为放在哪)），并且有真实的使用者：一个界面，或另一个 Host 插件。下面用一个虚构的 `notes` 插件作例子。

## 1. 写 README

先写规格，再写代码。在 `plugins/host/notes/README.md` 里按 [Host 插件的章节顺序](../AGENTS.md#readme-的结构)写出：提供什么服务、依赖哪些服务、RPC 方法与通知、错误码、表、配置、模型可见内容。

- 让模型看到新内容的插件，先在[会话](../subsystems/sessions.md)里加会话事件类型。
- 在 [Host 插件的清单](../../plugins/host/README.md#v01-的插件)和[架构地图](../architecture.md)的插件表里各加一行。

检查：[链接检查](../development.md#链接检查)通过；README 里每个方法都写了谁调用、返回什么、有哪些 `data.code`。

## 2. 建包

目录与文件按[文件组织](../conventions.md#文件组织)。`package.json` 的要点：

```json
{
  "name": "@sokami/host-notes",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts", "./protocol": "./src/protocol.ts" }
}
```

- `exports` 指向源码（[内部包直接使用源码](../../.agents/notes/implemented/process/2026-11-16-source-first-packages.md)）。没有 RPC 方法的插件没有 `./protocol`。
- 依赖写精确版本；用到的内部包写 `workspace:*`。
- 把 `plugins/host/notes` 的源码纳入 `tsconfig.host.json`（它按目录通配时不用改）。

检查：`pnpm install` 之后 `pnpm typecheck` 通过。

## 3. 写插件入口与服务

`src/index.ts` 导出 Cordis 装配需要的四样，并做对 `Context` 的声明合并；服务类在 `src/service.ts`。

```ts
// 示意：src/index.ts
import type { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
import { NotesService } from "./service.ts";
import { registerRpc } from "./rpc.ts";

export const name = "notes";
export const inject = ["storage", "rpc"];
export const Config = z.strictObject({ maxTitleLength: z.number().int().min(1).default(100) });

declare module "@deepseek-ai/cordis" {
  interface Context {
    notes: NotesService;
  }
}

export function apply(ctx: Context, config: z.output<typeof Config>): void {
  ctx.storage.migrate("notes", migrations);
  const service = new NotesService(ctx, config);
  registerRpc(ctx, service);
}
```

- `apply` 的顺序固定：会失败的准备（迁移）→ 构造服务 → 登记 RPC 与监听。服务在 `apply` 返回之后才对别的插件可见；任何一步抛错，插件启动失败，服务不出现（[生命周期](../subsystems/plugins.md#生命周期)）。
- 服务类直接构造，不用 `ctx.plugin()` 挂载。自己的代码用 `service` 这个实例：插件经 `ctx.notes` 读不到自己提供的服务。

- `name` 等于目录名，也是组合里的 `id`。`inject` 列全用到的服务；`ctx.logger` 是 Cordis 自带的，不写进 `inject`。
- 注册都是可撤销的副作用：`ctx.effect()`、`ctx.on()`，或返回清理函数的注册接口。模块顶层不注册、不开连接、不起定时器。
- 共享状态挂在服务实例或 `apply` 的闭包里。收尾写在清理函数里。
- 只读写数据库的服务方法是同步的。失败抛 `SokamiError(code, message, { details })`，错误码是 `src/protocol.ts` 里的常量对象加同名的联合类型（写法见 [Host 的 `rpc`](../../plugins/host/rpc/README.md#协议)）。

检查：`pnpm typecheck` 通过；别的插件 `inject: ["notes"]` 之后 `ctx.notes` 有类型。

## 4. 建表

有持久数据时，表名是 `notes_<单数名词>`，迁移是 `src/migrations/0001-initial.ts` 起的模块，一个版本一个文件，只增不改（[迁移](../subsystems/storage.md#迁移)）。

```ts
// 示意：src/index.ts 的 apply 里，构造服务之前
ctx.storage.migrate("notes", migrations);        // 使用自己的表之前调用一次

// 示意：src/service.ts 的构造函数里
this.insert = ctx.storage.prepare("INSERT INTO notes_note (id, title, created_at) VALUES (?, ?, ?)");
```

- `migrate` 在 `apply` 里、构造服务之前调用；语句在服务的构造函数里编译一次，之后反复使用。多条写入放进 `ctx.storage.transaction()`。
- 不读写别的插件的表；要用别人的数据经它的服务。
- 在 README 的“数据”一节写出 `CREATE TABLE`。

检查：迁移的测试通过，在一个空的数据库（临时目录里的真实文件）上执行后，表、列、索引与 README 一致。

## 5. 接 RPC

每个方法按[添加一个 RPC 方法](adding-an-rpc-method.md)做：在 `src/protocol.ts` 登记类型，在 `src/rpc.ts` 写 schema 与处理函数。

一次变更的顺序固定：提交 → 进程内事件（有监听者时，用 `ctx.parallel`）→ `ctx.rpc.notify()`，在同一个同步步骤里（[事件](../subsystems/plugins.md#事件)）。失败的操作不发通知。

检查：方法的 schema 测试通过；从界面调用一次，响应与通知的内容符合 README。

## 6. 进组合

在[桌面应用的默认组合](../../profiles/desktop/README.md)的 Host 清单 `profiles/desktop/host.ts` 里加一个条目，并把包加进 `@sokami/profile-desktop` 的依赖。

```ts
// 示意：profiles/desktop/host.ts
entry({ id: "notes", plugin: notes }),
```

- 条目的先后不影响装配：顺序只由 `inject` 决定。
- 用户补丁可以停用这个条目或覆盖它的配置；依赖它的插件会因此停在等待，装配以失败告终（[装配的结果](../subsystems/plugins.md#装配的结果)）。

检查：`pnpm dev` 启动后，握手返回的 `plugins` 里有 `notes`；Host 的日志里没有新的 `error`、`warn`。把它的一个依赖从清单里拿掉再启动，启动失败视图指出 `notes` 在等哪个服务。

## 7. 写测试并对文档

- 纯逻辑按[必须有测试的逻辑](../testing.md#必须有测试的逻辑)带上测试：schema、迁移、折叠或规范化这类函数。测试文件紧邻被测文件，直接导入相对路径。
- 通读 README 与代码，逐项对上：方法、通知、错误码、表、配置的默认值。不一致时以实现为准改 README，或以 README 为准改实现。
- 给界面用的错误码，在消费它的桌面插件的词典里加文案。

检查：`pnpm typecheck`、`pnpm lint`、相关测试通过；[文档的检查](../AGENTS.md#检查)做完。
