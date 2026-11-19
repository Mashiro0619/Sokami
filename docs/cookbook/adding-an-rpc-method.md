# 添加一个 RPC 方法

给已有的 Host 插件加一个方法（或通知）并在界面里用上它，按本页六步走：写规格、登记类型、写 schema 与处理函数、发通知、界面调用、写测试。规则见[通信协议](../subsystems/protocol.md)，接口见 Host 的 [`rpc`](../../plugins/host/rpc/README.md) 与桌面的 [`connection`](../../plugins/desktop/connection/README.md)。

改接口就改完两端：下面六步在同一次改动里完成（[变更规则](../subsystems/protocol.md#变更规则)）。例子是给 Host 的 `projects` 加 `project/rename`。

## 1. 写规格

在 Host 插件 README 的“协议”一节加一行：谁调用、参数与限制、成功返回什么、有哪些 `data.code`、引发哪些通知、取消时发生什么。

- 方法名是 `<域>/<动作>`，域属于这个插件。
- 新的通知写出载荷、发给所有连接还是某个 `topic`、带不带 `seq`。
- 跨插件的语义变了，再改对应的 [subsystems](../subsystems/README.md) 页。

检查：README 里这一行的每一栏都填了。

## 2. 登记类型

在插件的 `src/protocol.ts` 用声明合并把方法和通知登记到 `@sokami/contracts`（[类型登记](../../packages/contracts/README.md#协议版本与类型登记)）。这个文件只有类型和常量。

```ts
// 示意：plugins/host/projects/src/protocol.ts
declare module "@sokami/contracts" {
  interface Methods {
    "project/rename": { params: { projectId: ProjectId; name: string }; result: { project: Project } };
  }
  interface Notifications {
    "project/updated": { project: Project };
  }
}
```

新的错误码加进同一个文件的常量对象；联合类型由它推出。长度上限这类两端都要知道的数值做成导出的常量。

检查：`pnpm typecheck` 通过。

## 3. 写 schema 与处理函数

在 `src/rpc.ts` 登记方法。schema 是 `z.strictObject`，标注成登记的参数类型；处理函数拿到校验过的参数，调用服务方法。

```ts
// 示意：plugins/host/projects/src/rpc.ts 的 registerRpc(ctx, service) 里
ctx.rpc.method("project/rename", {
  params: z.strictObject({ projectId: projectIdSchema, name: z.string().trim().min(1).max(100) }),
  handler: ({ projectId, name }) => ({ project: service.rename(projectId, name) }),
});
```

- `service` 是 `apply` 里构造的服务实例，作为参数传进来。插件经 `ctx.projects` 读不到自己提供的服务（[生命周期](../subsystems/plugins.md#生命周期)）。

- 业务规则写在服务方法里，处理函数只做转接。业务上的失败抛 `SokamiError`，不返回带错误字段的成功结果。
- 只读写数据库的处理函数保持同步，响应反映的正是它在消息序列中那个位置的状态。
- 需要查数据才能判断的参数错误（schema 表达不了的），抛 `@sokami/rpc` 的 `RpcError`，`code` 为 `-32602` 并带 `issues`。

检查：`pnpm typecheck` 通过；把方法名或参数字段写错时报类型错误。

## 4. 发通知

状态变了就通知。服务方法在事务提交之后、同一个同步步骤里依次：进程内事件（有监听者时，`ctx.parallel`）→ `ctx.rpc.notify()` 或 `ctx.rpc.notifyTopic()`（[请求与通知](../subsystems/protocol.md#请求与通知)）。

- 通知先于这次请求的响应发出，所以调用方在 `await` 之后看到的客户端模型已经并入了变化。
- 失败的操作不发通知。发起请求的那条连接不被特殊对待，照样收到通知。

检查：从界面调用一次，通知在响应之前到达，载荷与 README 一致。

## 5. 界面调用

桌面插件 `import type` 这个 Host 插件的 `./protocol`，方法名才出现在类型里。请求经客户端模型发出，组件不直接调用 `ctx.host`。

```ts
// 示意：plugins/desktop/projects/src/model.ts
async rename(id: ProjectId, name: string): Promise<void> {
  await host.request("project/rename", { projectId: id, name });
  // 不在这里改镜像：project/updated 已经在响应之前并入
}
```

- 新的通知在 `apply` 里用 `ctx.host.onNotification()` 登记，排在 `onConnected` 之前。
- 失败由发起操作的界面按 `businessCode(error)` 取文案；每个新的 `data.code` 在词典里加一条。`protocol.connection_closed` 不显示成操作的错误。
- 请求期间界面显示进行中的状态，不做乐观更新。连接断开时发起这个操作的控件禁用。
- 在桌面插件 README 的开头“消费的 Host 协议”里加上这个方法，界面一节写出它的每种结果。

检查：在应用里操作一遍成功和每一种失败；结束 Host 进程后这个控件禁用，重新启动后恢复。

## 6. 写测试

- schema：合法参数通过；缺字段、类型错、多余字段、超长字符串按 README 写的方式被拒绝（[必须有测试的逻辑](../testing.md#必须有测试的逻辑)）。
- 服务方法里新的纯逻辑、客户端模型对新通知的处理各有测试。
- 不兼容的变化把 `PROTOCOL_VERSION` 加一；首个公开版本之前不留旧行为。

检查：`pnpm typecheck`、`pnpm lint`、相关测试通过；两份 README 与代码一致。
