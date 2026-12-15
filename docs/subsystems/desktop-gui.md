# 桌面 GUI

桌面界面是渲染进程里的一个 Cordis 上下文加一棵 React 树。本页说明它的组成：三层、插槽、组件拿数据的通道、store 与客户端模型、命令与快捷键、词典以及工作台插槽表。模型取自 DSH 的 Web Client（`.references/dsh/docs/subsystems/web-client.zh.md`）与 Slots（`.references/dsh/docs/subsystems/slots.zh.md`，见[参考项目](../references.md)）。

- 插件怎么划分、生命周期与服务见[插件体系](plugins.md)；与 Host 的连接见[通信协议](protocol.md)。
- 各服务的精确接口在所属插件的 README：[slots](../../plugins/desktop/slots/README.md)、[commands](../../plugins/desktop/commands/README.md)、[i18n](../../plugins/desktop/i18n/README.md)、[connection](../../plugins/desktop/connection/README.md)。
- 写桌面插件时必须遵守的规则，每条一句话的版本在[桌面插件规则](../../plugins/desktop/AGENTS.md)。颜色、字号、基础组件在[桌面视觉系统](../../packages/ui-desktop/README.md)。

## 三层

依赖是单向的，下层不知道上层。

| 层 | 放什么 | 在哪 |
|---|---|---|
| 数据层 | 与 Host 的连接；各插件的客户端模型（Host 状态在界面一侧的镜像）；视图 store；命令注册表、词典、设置镜像这些服务 | 各桌面插件的 `src/model.ts`、`src/index.ts`；可观察的原语在 [`@sokami/store`](../../packages/store/README.md) |
| 渲染机制 | 插槽注册表与渲染器：把数据层的可观察对象绑定成钩子，按插槽把组件拼成一棵树，渲染 `root` | 桌面插件 [`slots`](../../plugins/desktop/slots/README.md) |
| 展示组件 | 纯 props 的 React 组件 | 各桌面插件的 `src/components/` |

三条红线：

- 数据层不导入 React。客户端模型和 store 可以在 `node --test` 里直接测试。
- 组件不接触 `ctx`。`ctx` 只在 `apply` 和它闭包里的函数中使用；组件不调用任何能拿到 `ctx` 的钩子，不 import 服务类，不读 React context。组件需要的一切经 props 到达。
- 订阅边界清晰：普通插槽组件经 `ctx.slots` 渲染机制把源转换为钩子注入，组件内不手写订阅；挂载在 `ctx.panel` 的动态多标签工作台组件通过 `panel.registerKind({ component, deps })` 由面板壳注入当次 `apply()` 的只读 `deps`（严禁使用模块级可变单例保存依赖，组件保持模块顶层声明），同样不接触 `ctx`，并在插件卸载时随清理函数自动撤销。

业务数据以 Host 为准，在客户端模型里有一份只读的镜像；store 只放视图与交互状态。展示组件可以整块重写而不动数据层。

## 插槽

插槽是界面的扩展点：一个组件声明“我在这个位置渲染别人注册进来的东西”，别的插件往这个位置注册组件。插件之间不传 React 节点，也不 import 对方的组件；要把界面放进别人的区域，就往它的插槽注册。

### 父声明，子注册

- 一个组件能渲染哪些插槽，写在它注册时的 `children` 里。声明同时是授权：组件只能渲染自己声明的插槽。
- 每个插槽只有一个声明者。声明别人已经声明的插槽，`register` 抛错，这个插件加载失败。
- `root` 是唯一内建的插槽，由 `slots` 的渲染器自己渲染；往 `root` 注册的是 `shell`。其余每个插槽都由声明它的组件渲染。
- 注册是可撤销的副作用。插件卸载时，它注册的组件从界面上消失，它声明的插槽连同里面的内容一起消失；插件重新加载后恢复。
- 往还没有声明者的插槽注册是允许的：条目处于等待，声明者出现后才渲染。桌面插件的启动顺序只由依赖决定，注册者可能先于声明者启动。装配[有了结果](plugins.md#装配的结果)之后，渲染入口让 `slots` 检查一次：仍然没有声明者的条目各记一条警告，写明插槽名和注册它的插件。
- 没有注册者的插槽渲染为空，或渲染声明者给的后备内容。

### 基数

| 基数 | 含义 | 注册时给出 | 冲突 |
|---|---|---|---|
| 单个（`single`） | 至多一个注册者 | — | 第二个注册者 `register` 抛错。要换实现就改组合，停用原来的那个 |
| 有序列表（`list`） | 多个注册者，全部渲染 | `id`（必填，在这个插槽内唯一）和 `order`（数字，默认 0） | `id` 重复时抛错 |
| 按键选一（`keyed`） | 多个注册者，声明者每次按一个键渲染其中一个 | `key`（必填，在这个插槽内唯一）和 `order`（可选，默认 0，只决定声明者读到的条目顺序） | `key` 重复时抛错 |

- 列表按 `order` 升序排列，`order` 相同的按 `id` 的字典序。不按注册的先后：先后取决于插件的启动时机，不稳定。
- `order` 取 10 的倍数，给以后插入留出位置。
- 按键选一时，声明者渲染一个没有注册者的键，得到它给的后备内容。
- 注册可以带一份普通数据 `meta`（不放函数和 React 节点），声明者经 `ctx.slots.entries(插槽名)` 读到自己插槽里全部条目的 `id` 或 `key`、`order` 和 `meta`。`settings.page` 用它生成目录：每个设置页的 `meta` 是标题的词典键和图标名，顺序用 `order`。

### 命名

`<拥有区域的域>.<位置>[.<子位置>]`，小驼峰，例如 `workbench.sidebar.section`、`composer.controls`、`settings.page`。域是声明者拥有的那块区域的名字，不一定等于插件名：`workbench.*` 由 `shell` 声明。新增插槽时，在声明者的 README 和[下面的表](#工作台插槽)里各加一行。

### 类型

每个插槽在类型上登记三样东西：基数、声明者给注册者的数据（父给的 props）、可选的 `meta`。声明者用声明合并把它登记到 `slots` 的 `SlotMap` 上；注册者的组件从 `SlotMap` 推导 props，不自己再抄一遍。

```ts
// 示意：plugins/desktop/projects/src/slots.ts
import type { ProjectId } from "@sokami/host-projects/protocol";

declare module "@sokami/desktop-slots" {
  interface SlotMap {
    "projects.group.sessions": { kind: "single"; props: { projectId: ProjectId; dismissSidebar: () => void } };
  }
}
```

桌面的全部源码是同一个 TypeScript 程序，所以注册者不需要为了看到这条声明去 import 声明者；需要引用声明者导出的具名类型时用 `import type`。

### 出错时的隔离

每个注册进来的组件各自包在一个错误边界里。一个组件渲染时抛错：

- 只有它自己的位置换成错误占位（一行“这部分界面出错了”，带“详情”和“重试”），同一插槽里的其他条目和它的父组件照常显示。
- 错误经 `ctx.logger` 记为 `error`，带插槽名、条目的 `id` 或 `key` 和注册它的插件。
- “重试”重新挂载这个组件。
- `root` 的注册者抛错时没有可以保留的界面，由 [`apps/desktop`](../../apps/desktop/README.md) 的渲染入口显示出错视图。

## 组件拿数据的通道

组件的 props 由渲染器在绑定处组装。数据只经三条通道到达，选哪条看这份数据归谁。

| 数据 | 通道 | 例 |
|---|---|---|
| 父组件在这一次渲染时就知道的 | 父给的 props：声明者渲染插槽时传入，类型登记在 `SlotMap` | 项目分组把 `projectId` 传给 `projects.group.sessions` |
| 只有注册者自己知道的：服务的方法、客户端模型的数据 | 注入：注册时给一个在 `apply` 里运行的函数，它返回普通数据、回调和可观察的源 | 回调 `onAdd`；源 `projects` 变成钩子 `useProjects` |
| 要在几个组件之间共享、或要在重新挂载后保留的视图状态 | 声明的 store：注册时给出，组件得到 `useStore` 和 `actions` | 哪个项目正在重命名 |

另有两样由渲染器直接给的东西：取词函数 `t`，以及声明了子插槽的组件得到的 `renderSlot`。

- 注入的函数闭包捕获 `apply` 里的 `ctx`，只返回组件用得上的东西：普通数据、回调、放在保留字段 `sources` 里的源。不返回整个服务对象，不返回 React 节点，不返回自己写的钩子。
- 源是 `@sokami/store` 的 `Source<T>`：`getSnapshot()` 加 `subscribe(listener)`。渲染器把 `sources` 里名为 `projects` 的源变成组件的 prop `useProjects(selector?)`；组件拿不到源本身。按键区分的源写成一个函数 `(key) => Source`，对应的钩子是 `useItem(key, selector?)`，同一个键在源存活期间返回同一个源对象。
- 源要保持两个引用稳定：源对象自己不变；`getSnapshot()` 在两次变化之间返回同一个引用。
- 由别的数据算出来的值不单独订阅，在组件里对钩子给的数据做纯函数计算。
- 组件里只为不订阅任何外部东西的内部行为写钩子（例如测量自身尺寸）。局部的界面状态（输入框的内容、一个弹层开没开）用组件自己的状态。
- 组件执行操作一律调用注入的回调。回调里做什么（执行一个命令、调用客户端模型的写方法）由 `apply` 决定。

## 注册

`ctx.slots.register(注册项, 组件)` 返回撤销函数，撤销也挂在调用它的插件上，插件卸载时自动执行。下面是一个声明者和一个注册者，两段都是示意，精确的签名和 props 的推导类型见 [`slots` 的 README](../../plugins/desktop/slots/README.md)。

```tsx
// 示意：plugins/desktop/projects/src/index.ts —— 往侧栏注册项目分组，并声明它下面的会话列表插槽
export const name = "projects";
export const inject = ["slots", "host", "native", "commands", "i18n", "settings"];

export function apply(ctx: Context): void {
  const model = createProjectsModel({ host: ctx.host, native: ctx.native });   // 客户端模型：不导入 Cordis，依赖从参数进来
  const view = createProjectsViewStore();          // 视图 store：折叠、正在重命名的项目、行下方的错误
  const service = new ProjectsService(ctx, model, view);                       // 把两者接成桌面的 ctx.projects

  ctx.slots.register(
    {
      name: "workbench.sidebar.section",           // 注册到 shell 声明的插槽
      id: "projects",
      order: 10,
      children: { "projects.group.sessions": "single" },   // 本组件渲染的插槽
      store: view,
      inject: () => ({
        onAdd: () => void ctx.commands.run("projects.add"),
        onRename: (id: ProjectId, name: string) => service.rename(id, name),
        sources: { projects: model.listSource },   // 组件得到 useProjects()
      }),
    },
    ProjectsSection,
  );
}
```

```tsx
// 示意：plugins/desktop/projects/src/components/projects-section.tsx —— 纯 props，不接触 ctx
export function ProjectsSection({ useProjects, useStore, actions, onAdd, dismissSidebar, renderSlot, t }: ProjectsSectionProps) {
  const projects = useProjects();
  const renamingId = useStore((state) => state.renamingId);
  return (
    <section aria-label={t("projects.sidebar.label")}>
      {projects.map((project) => (
        <ProjectGroup key={project.id} project={project} renaming={project.id === renamingId} onStartRename={actions.startRename}>
          {renderSlot("projects.group.sessions", { projectId: project.id, dismissSidebar })}
        </ProjectGroup>
      ))}
      <AddProjectRow label={t("projects.sidebar.add")} onClick={onAdd} />
    </section>
  );
}
```

`ProjectsSectionProps` 不手写：它由注册项推导（`EntryProps<…>`），父给的 props、注入的回调与钩子、`useStore`、`renderSlot`、`t` 都在里面，做法见 [`slots` 的 README](../../plugins/desktop/slots/README.md)。`dismissSidebar` 是 `shell` 给侧栏各插槽的注册者的 props：侧栏是浮层时调用它把浮层收回，`projects` 把它转给自己声明的插槽。

```tsx
// 示意：plugins/desktop/sessions/src/index.ts —— 往 projects 声明的插槽注册
ctx.slots.register(
  {
    name: "projects.group.sessions",
    inject: () => ({
      onOpen: (id: SessionId) => model.open(id),   // 自己的客户端模型，不绕道命令
      sources: { sessions: model.listSource, current: model.currentSource },
    }),
  },
  SessionList,   // props：{ projectId, dismissSidebar }（父给的）加 useSessions、useCurrent、onOpen、t
);
```

## store 与客户端模型

两者都在数据层，都不依赖 React，放的东西不同。

| | 客户端模型 | 视图 store |
|---|---|---|
| 放什么 | Host 业务数据的只读镜像：项目、会话摘要、当前会话的轮次与条目、模型配置、设置 | 视图与交互状态：选中项、展开折叠、正在重命名的对象、行下方的错误、滚动位置 |
| 以谁为准 | Host | 界面自己 |
| 谁能改 | 只在收到 Host 的响应或通知时改变 | 组件经 `actions` 改 |
| 重启后 | 重新从 Host 取 | 丢失。要保留的写进 `view.` 开头的设置键 |
| 谁能用 | 作为服务（`ctx.projects`、`ctx.sessions`、`ctx.models`、`ctx.settings`）给别的桌面插件用 | 只在本插件的注册之间共享 |

业务数据不放进 store：会话、项目、模型配置只在客户端模型里有一份，不抄第二份。

客户端模型随 Host 更新的规则：

1. 取初始数据写在 [`ctx.host.onConnected()`](../../plugins/desktop/connection/README.md#onconnected) 的监听里：调用一次读取方法（`project/list`、`session/list`、`modelProvider/list`、`settings/get`）。登记时连接已经建立，监听立刻被调用一次；之后每次重新握手成功再调用一次。
2. 之后靠通知保持同步：按 ID 新增、替换或删除。
3. 不做乐观更新。写方法发出请求后，模型在收到响应或通知时才改变；响应里带回的对象按与通知相同的方式并入，所以两者先后到达不会产生重复。
4. 写方法返回 Promise，失败时以带 `data.code` 的 RPC 错误拒绝，由发起操作的界面显示。模型不保存操作级的错误。
5. 快照不可变：每次变化产生新的数组或对象，没有变化的成员保持同一个引用，所以只读其中一项的组件不会因为别的项变化而重新渲染。
6. 发布变化：结构性的变化（增删、状态变化）在当前微任务结束时通知一次；流式增量引起的内容变化按帧合并，每帧每个条目至多通知一次。
7. 与 Host 重新连上后重新读取，不假设断开期间的通知还会补发。重读与初次读取是第 1 条的同一个监听；`session/subscribe` 这类按连接计的订阅也在这个监听里重发。通知的登记（`ctx.host.onNotification()`）跨连接保留，不用重新登记。
8. 连接是否可用读 `ctx.host.connection` 这个源（`connected`、`reconnecting`、`disconnected`）。断开期间模型保留断开前的内容，依赖 Host 的操作在界面上禁用；这期间发出的请求立即以 `protocol.connection_closed` 失败。

视图 store 的规则：

- 写成一个导出的工厂函数 `createXxxStore()`，在 `apply` 里创建一次，把同一个句柄交给需要共享它的各次注册。不在模块顶层创建。
- 组件经 `useStore(selector)` 读，经 `actions` 写；`actions` 是 store 声明的全部写操作。
- 不放函数、React 节点、类实例，只放可序列化的普通数据。

## 命令与快捷键

命令是一个有 ID 的操作。按钮、菜单项、快捷键调用的是同一个命令，所以它们的可用条件和行为不会各走各的。

- 命令的 ID 是 `<插件>.<动作>`，小驼峰，例如 `sessions.new`、`composer.send`。注册时给出：标题（词典的键）、处理函数、可用条件、默认键位。注册是可撤销的副作用。
- 执行：`ctx.commands.run(id, args?)`。命令没有注册、或可用条件不满足时不执行，并把这一点告诉调用方，不抛错。所以一个插件可以执行别的插件注册的命令而不依赖它：对方没有装，这个操作就不存在。
- 组件不直接执行命令，调用注入的回调。需要按“命令是否存在、是否可用”显示或禁用控件时，经注入的源读取。
- 快捷键绑定到命令，不绑定到组件。按键时，`commands` 找出绑定到这个键位的命令，执行其中可用的那一个。
- 几个命令可以共用一个键位，条件是它们的可用条件互斥，例如 `F2` 同时是“重命名项目”和“重命名会话”，取决于焦点在哪一行。
- 让路：按键先归控件，再归命令。已经被控件处理的按键（事件的 `defaultPrevented` 为真）不再分发：就地重命名的输入框处理了 `Esc` 和 `Enter`，打开着的浮层处理了 `Esc`，它们就不会再触发命令。输入法正在组字时不分发任何键位。焦点在可编辑的控件里时，不带 `Ctrl`、`Alt` 的普通键（字符、方向键、`Enter`、`Delete`、`Backspace`、`Home`、`End`）留给控件；`Esc`、功能键和带修饰键的组合照常分发。模态对话框打开期间不分发任何键位。
- 处理函数自己负责预期之内的失败并给出界面反馈。处理函数抛出的意外错误由 `commands` 记为 `error`。

接口、冲突与让路的细则、命令与默认键位在 [`commands` 的 README](../../plugins/desktop/commands/README.md)。各命令的行为在注册它的插件的 README 里。

## 词典

界面上的文字不写在组件里，全部来自词典。

- 每个桌面插件有自己的词典 `src/locales/zh-CN.ts`，在 `apply` 里经 `ctx.i18n` 注册。键是 `<插件>.<区域>.<含义>`，小驼峰，例如 `sessions.sidebar.newSession`；键的第一段是拥有它的插件：第一段不是注册者自己的插件名时，这个插件加载失败。
- 取词：`t(key, params?)`。组件拿到的 `t` 是渲染器给的 prop；`apply` 里的代码（命令的处理函数、toast 的文字）用 `ctx.i18n.t`。
- 插值写成 `{name}`。数量有关的词条按 `Intl.PluralRules` 的类别给出几种形式，由参数 `count` 选择。
- 当前语言缺词时查另一种语言。两种语言都未注册该键时显示键名并记录警告。
- 支持简体中文和英语。切换后插槽与命令同步更新，具体行为见 [i18n](../../plugins/desktop/i18n/README.md#locale)。
- 状态用词以[术语表](../glossary.md#状态用词)为准，文案的写法在[文案](../design/copy.md)。

接口在 [`i18n` 的 README](../../plugins/desktop/i18n/README.md)。

## 工作台插槽

| 插槽 | 声明者 | 基数 | 内容 | 注册者 |
|---|---|---|---|---|
| `root` | `slots` | 单个 | 整个应用 | `shell` |
| `shell.view` | `shell` | 按键选一 | 顶层视图，键是 `workbench` | `shell`（`workbench`） |
| `shell.overlay` | `shell` | 有序列表 | 盖在工作台之上的全局模态浮层 | `settings`、`context`（上下文检查器） |
| `shell.titlebar.start`、`shell.titlebar.end` | `shell` | 有序列表 | 标题栏两侧的控件 | `shell` |
| `workbench.sidebar.top` | `shell` | 有序列表 | 侧栏顶部的操作 | `sessions` |
| `workbench.sidebar.section` | `shell` | 有序列表 | 侧栏的各个分组 | `projects`、`sessions` |
| `workbench.sidebar.bottom` | `shell` | 有序列表 | 侧栏底部的入口 | `settings` |
| `workbench.main` | `shell` | 单个 | 主区的内容 | `conversation` |
| `workbench.main.actions` | `shell` | 有序列表 | 主区顶部右侧的操作按钮组 | `panel`（外部 IDE「打开」按钮、实时悬浮总览卡片）、`shell`（终端抽屉与工作台开关） |
| `workbench.aside` | `shell` | 单个 | 主区右侧可调宽工作台面板 | `panel` |
| `workbench.bottom` | `shell` | 单个 | 主区底部可调高抽屉面板 | `terminal` |
| `projects.group.sessions` | `projects` | 单个 | 一个项目分组下的会话列表 | `sessions` |
| `conversation.item` | `conversation` | 按键选一，键是条目类型 | 一个条目的渲染 | `conversation`（`userMessage`、`assistantMessage`、`executorMessage`、`executorActivity`）、`tools`（`toolCall`）、`permissions`（`planProposal`） |
| `conversation.turn.footer` | `conversation` | 有序列表 | 每轮对话结束后的页脚卡片 | `changes`（轮次改动摘要卡） |
| `conversation.new.attention` | `conversation` | 有序列表 | 新会话中的待处理请求入口 | `permissions` |
| `conversation.composer` | `conversation` | 单个 | 输入区 | `composer` |
| `composer.header` | `composer` | 有序列表 | 输入区顶部附着内凹托盘（单行左右自适应排布，为空隐藏） | `conversation`（全会话性能与用量条）、`subagents`（运行中子 Agent 胶囊与 Worktree 抽屉） |
| `composer.controls` | `composer` | 有序列表 | 输入区的控件行 | `models`（模型/协议/思考强度）、`permissions`（5 档权限模式）、`computer-use`（会话级桌面操控开关）、`context`（微缩上下文环） |
| `composer.notice` | `composer` | 有序列表 | 输入区上方的提示条 | `models`、`permissions`（底部停靠审批与澄清问答条）、`subagents`（子 Agent 等待审批横幅）、`terminal`（运行中后台任务） |
| `settings.page` | `settings` | 按键选一，带目录项 | 一个设置页 | `theme`（外观）、`notifications`（通知与提示音）、`palette`（快捷键）、`shell`（关于）、`conversation`（对话）、`models`（模型）、`context`（提示词与规则）、`memory`（透明记忆）、`sessions`（归档会话）、`panel`（工作台）、`skills`（技能）、`mcp`（MCP 与网页工具）、`permissions`（权限与安全）、`computer-use`（桌面操控）、`remote`（远程访问）、`hooks`（生命周期 Hooks）、`plugin-manager`（插件）以及外部扩展页（`ext.*`） |
| `settings.chat.section` | `conversation` | 有序列表 | 设置「对话」页里的设置分组 | `composer`（输入）、`context`（自动标题/自动压缩/辅助模型） |
| `settings.workbench.section` | `panel` | 有序列表 | 设置「工作台」页里的设置分组 | `changes`（改动审查）、`terminal`（内置终端）、`diagnostics`（代码诊断与 LSP） |
| `about.section` | `shell` | 有序列表 | 设置「关于」页里的扩展分区 | `updates`（应用更新） |

每个插槽给注册者的数据、条目的 `order` 和 `meta` 写在声明者的 README 的“插槽”一节。启动视图与启动失败视图不在插槽里：它们属于 `apps/desktop` 的渲染入口，插件体系起不来时也要能显示。

## 从 DSH 采用了什么

采用的：

- 父声明、子注册；声明即授权；一个插槽一个声明者；冲突在加载时失败。
- 组件不接触 `ctx`；数据只经父给的 props、注入、声明的 store 三条通道；钩子只由渲染机制生成。
- 数据层不依赖 React；业务数据在客户端模型，store 只放视图状态。
- 单个、有序列表、按键选一三种基数；插槽的名字跟着组合路径。
- 功能插件之间不运行时 import，行为经服务，界面经插槽。

没有采用的，每项一行：

- `chain` 与 `hoc` 基数。插槽按单个、有序列表或按键选一声明。
- 会话作用域与 `SessionProvider`。各分栏由父组件传入当前会话与焦点状态。
- Component Factory 与局部插槽：没有需要在多处复用的装配。
- `ctx.slots.inject()`（按声明的生命周期回调）：改为允许先注册、等声明者出现。
- 插槽级的注入面（声明者给全部注册者同一种能力）：用父给的 props 表达。
- `priority` 遮蔽与替换：单个插槽不允许第二个注册者，换实现改组合。
- 全局标准 props 的扩展（`provideRoot`）：渲染器给的只有 `t` 和 `renderSlot`。
- store 的浏览器本地持久化：要保留的界面状态写进 Host 的设置。
