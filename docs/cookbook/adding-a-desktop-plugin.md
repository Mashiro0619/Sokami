# 添加一个桌面插件

新增一块界面按本页八步走：写规格、建包、登记词典、写客户端模型、写 store、注册组件、注册命令、进组合并人工检查。模型见[桌面 GUI](../subsystems/desktop-gui.md)，规则见[桌面插件规则](../../plugins/desktop/AGENTS.md)，界面的判断标准见 [sokami-ui-design](../../.agents/skills/sokami-ui-design/SKILL.md)。

开始之前确认它该是一个新插件（[新行为放在哪](../architecture.md#新行为放在哪)）：往已有插件声明的插槽里加一项内容，不一定需要新插件。下面用一个虚构的 `notes` 插件作例子，它在侧栏加一个分组，数据来自 Host 的 `notes` 插件。

## 1. 写 README

在 `plugins/desktop/notes/README.md` 里按[桌面插件的章节顺序](../AGENTS.md#readme-的结构)写出规格。界面一节写全每个状态：空、加载、加载失败、首次使用、与 Host 的连接断开、窄窗，以及每个操作的结果和失败时的文案。

- 在[桌面插件的清单](../../plugins/desktop/README.md)、[架构地图](../architecture.md)的插件表、[v0.1 的插槽表](../subsystems/desktop-gui.md#v01-的插槽)和[命令总表](../../plugins/desktop/commands/README.md)里各加上它的行。
- 用到的基础组件先在 [`@sokami/ui-desktop` 的组件目录](../../packages/ui-desktop/README.md#基础组件)里查；没有的按那里的步骤加进 UI 包，不在插件里直接用 `@base-ui/react`。

检查：[链接检查](../development.md#链接检查)通过；界面一节的每个状态都写了显示什么。

## 2. 建包

目录与文件按[文件组织](../conventions.md#文件组织)。

```json
{
  "name": "@sokami/desktop-notes",
  "private": true,
  "type": "module",
  "exports": { ".": "./src/index.ts" }
}
```

- 对 Host 插件只 `import type` 它的 `./protocol`，写进 `devDependencies`。对别的桌面插件只 `import type`。
- 新建的包不用改 CSS：应用入口的 `@source` 指向整个 `plugins/desktop` 目录（[样式入口](../../packages/ui-desktop/README.md#样式入口)）。

检查：`pnpm install` 之后 `pnpm typecheck` 通过。

## 3. 登记词典

界面文字都走词典，键是 `notes.<区域>.<含义>`。词典在 `src/locales/zh-CN.ts`，类型用声明合并登记到 `Messages`，`apply` 里第一件事是注册它（[`i18n`](../../plugins/desktop/i18n/README.md)）。

```ts
// 示意：src/index.ts
export function apply(ctx: Context): void {
  ctx.i18n.register("zh-CN", zhCN);
  // 之后才注册命令和插槽
}
```

状态用词按[术语表](../glossary.md#状态用词)，写法按[文案](../design/copy.md)。

检查：把一个键写错，`pnpm typecheck` 报错。

## 4. 写客户端模型

业务数据在界面一侧只有一份镜像，放在 `src/model.ts`：不导入 React，只依赖 `@sokami/store` 与类型（[客户端模型的规则](../subsystems/desktop-gui.md#store-与客户端模型)）。

```ts
// 示意：src/index.ts 的 apply 里
ctx.host.onNotification("note/updated", ({ note }) => model.upsert(note));
ctx.host.onNotification("note/removed", ({ noteId }) => model.remove(noteId));
ctx.host.onConnected(() => model.reload());      // 初次读取与重连后的重读是同一条路径
```

- 先登记通知，再登记 `onConnected`。不做乐观更新：模型只在收到响应或通知后改变。
- 写方法失败时拒绝，错误是 `@sokami/rpc` 的 `RpcError`；`protocol.connection_closed` 不显示成操作的错误（[连接](../../plugins/desktop/connection/README.md)）。
- 要给别的插件用时，另写 `src/service.ts`：一个 `Service` 子类加声明合并，方法转给模型；`apply` 里 `new` 它（[生命周期](../subsystems/plugins.md#生命周期)）。模型自己仍然不导入 Cordis：`ctx.host` 这些依赖由 `apply` 取出来传进去，需要调用方名字的方法由服务类取 `this.ctx.fiber.name` 再传给模型（做法同桌面 [`connection`](../../plugins/desktop/connection/README.md) 的 `client.ts` 与 `service.ts`）。接口写在 README 的“状态”一节。

检查：模型随通知更新的测试通过（`node --test`，用假的 `ctx.host`）。

## 5. 写视图 store

只属于界面的状态（正在编辑哪一项、哪一行展开）放进视图 store：`src/notes-store.ts` 导出工厂函数，在 `apply` 里创建一次（[`@sokami/store`](../../packages/store/README.md#definestore)）。业务数据不进 store。

要跨重启保留的界面状态存成设置键 `view.notes.<名字>`：类型登记到 `SettingValues`，在 `apply` 里用 `ctx.settings.define()` 声明（[桌面的 `settings`](../../plugins/desktop/settings/README.md#声明-view-键)）。

检查：store 的操作有测试并通过。

## 6. 注册组件

组件在 `src/components/` 下，只收 props，不接触 `ctx`。注册项写在 `apply` 里（[注册](../subsystems/desktop-gui.md#注册)）：

```tsx
// 示意
ctx.slots.register(
  {
    name: "workbench.sidebar.section",
    id: "notes",
    order: 30,
    store: view,
    inject: () => ({
      onOpen: (id: NoteId) => void ctx.commands.run("notes.open", { noteId: id }),
      sources: { notes: model.listSource },        // 组件得到 useNotes()
    }),
  },
  NotesSection,
);
```

- 数据只走三条通道：父给的 props、`inject`、声明的 store。props 的类型由注册项推导，不手写。
- 组件自己渲染的插槽写在注册项的 `children` 里，并登记到 `SlotMap`。
- 样式只用语义令牌对应的工具类；中文的层次靠字号和颜色。

检查：`pnpm dev` 里这块界面出现在预期的位置；让组件抛一个错，只有它自己的位置显示错误占位。

## 7. 注册命令

能由键盘触发的操作注册成命令，按钮、菜单项、快捷键调用同一个命令（[`commands`](../../plugins/desktop/commands/README.md)）。参数类型登记到 `CommandMap`；可用条件读的源都放进 `watch`。

- 默认键位先对照[命令总表](../../plugins/desktop/commands/README.md)和保留的按键，不与已有的冲突。
- 按键先归控件、再归命令：输入框里的 `Enter`、`Esc` 由控件自己的 `onKeyDown` 处理。

检查：快捷键、按钮、菜单项三个入口的结果相同；可用条件不成立时三个入口都不可用。

## 8. 进组合并人工检查

在 `profiles/desktop/desktop.ts` 里加一个条目，并把包加进 `@sokami/profile-desktop` 的依赖（[桌面应用的默认组合](../../profiles/desktop/README.md)）。

```ts
// 示意：profiles/desktop/desktop.ts
entry({ id: "notes", plugin: notes }),
```

然后按[界面的人工检查](../testing.md#界面的人工检查)走一遍：每个状态、明暗两个主题、纯键盘、窄窗与最小窗口、结束 Host 进程后的断开与重连。

检查：`pnpm typecheck`、`pnpm lint`、相关测试通过；README 的界面一节与实际的界面逐条一致。
