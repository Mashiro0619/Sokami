# AGENTS.md — 桌面 GUI 插件

对 `plugins/desktop/` 下的插件成立的规则，补充[全部插件的规则](../AGENTS.md)。模型与理由在[桌面 GUI](../../docs/subsystems/desktop-gui.md)，取自 DSH 的 Web 客户端规则（`.references/dsh/packages/client/AGENTS.md`，见[参考项目](../../docs/references.md)）中对 Sokami v0.1 成立的部分。界面改动另按 [sokami-ui-design](../../.agents/skills/sokami-ui-design/SKILL.md)。

## 三层的红线

- **数据层不导入 React。** `src/model.ts` 和 store 只依赖 [`@sokami/store`](../../packages/store/README.md) 与类型，能在 `node --test` 里直接测试。
- **组件不接触 `ctx`。** `src/components/` 下的 `.tsx` 只收 props：不调用能拿到 `ctx` 的钩子，不 import 服务类，不读 React context。`ctx` 只在 `apply` 和它闭包里的函数中使用。
- **订阅只在渲染机制里。** 组件里没有 `useSyncExternalStore`，没有手写的订阅，不把外部快照抄进本地状态或第二个 store。
- **业务数据不进 store。** 项目、会话、模型配置、设置以 Host 为准，只在客户端模型里有一份镜像；store 只放视图与交互状态。
- **不做乐观更新。** 客户端模型在收到 Host 的响应或通知后才改变；界面在请求期间显示进行中的状态。

## 插槽与 props

- **父声明，子注册。** 组件渲染的插槽就是它注册时 `children` 里写的那些。不渲染没声明的插槽，不声明别人已经声明的插槽。
- **数据只走三条通道。** 父在这一次渲染时知道的走父给的 props；只有注册者知道的走 `inject`；要共享或要在重新挂载后保留的视图状态走声明的 store。
- **`inject` 只返回普通数据、回调和 `sources` 里的源。** 不返回整个服务对象、React 节点、自己写的钩子。
- **钩子只由渲染器生成。** 组件里只为不订阅任何外部东西的内部行为写钩子。由别的数据算出来的值在组件里做纯函数计算，不单独订阅。
- **props 的类型从 `SlotMap` 和注册项推导。** 不在组件里重抄一遍。
- **store 是导出的工厂函数**，在 `apply` 里创建一次，把句柄交给需要共享它的注册。不在模块顶层创建。组件经 `useStore` 读、经 `actions` 写。
- **`key` 表示身份。** 列表项的 `key` 用它代表的对象的 ID，不用下标，不为了消除警告随手写一个。
- **不用 effect 同步状态。** 能在渲染时算出来的不放进 `useEffect`；不在 effect 里经 props 的回调把数据推回父组件。

## 导出与依赖

- **包只导出 Cordis 装配需要的**（`name`、`inject`、`Config`、`apply`）和供别的插件 `import type` 的类型。组件、辅助函数、store 句柄不导出。
- **不 import 别的功能插件的运行时代码。** 行为经对方的服务或命令，界面经插槽，类型用 `import type`。两个插件都要用的运行时代码放 `packages/`。
- **Host 插件只 `import type` 它的 `./protocol`。** 运行时经 `ctx.host`。
- **测试直接导入包内文件的相对路径。** 不为了让测试能导入而扩大导出。

## 界面

- **优先官方 shadcn，先查再造。** 新增或改造控件前先查 [`@sokami/ui-desktop` 的组件目录](../../packages/ui-desktop/README.md) 与官方 `@shadcn` 注册表（`base-rhea`）；有适合的官方组件时一律引入或扩展变体，不手写同类原生控件、非 Portal 浮层、遮罩抽屉或拖拽分栏。基础组件只从 `@sokami/ui-desktop` 引入，插件里不直接使用 `@base-ui/react`。
- **样式只用语义令牌。** 颜色、圆角、阴影来自 `@sokami/ui-desktop` 的变量和对应的 Tailwind 工具类，不写颜色字面量。中文的层次靠字号和颜色，不靠 500 与 600 的字重差别。
- **文案走词典。** 组件里没有写死的界面文字；用渲染器给的 `t`，键是 `<插件>.<区域>.<含义>`。状态用词按[术语表](../../docs/glossary.md#状态用词)，写法按[文案](../../docs/design/copy.md)。
- **按钮、菜单项、快捷键调用同一个命令。** 能由键盘触发的操作注册成命令，组件调用注入的回调，不各写一份逻辑。
- **每块界面写全状态**：空、加载、错误、首次使用，以及它自己的运行状态。规格先写进插件的 README，再写组件。
- **系统能力经 `ctx.native`。** 窗口控制、选择文件夹、打开外部链接不直接调用 preload 暴露的对象。

## 生命周期

- 订阅通知、监听窗口事件、定时器都经 `ctx.effect()` 或 `ctx.on()` 注册，插件卸载时撤销。
- 取初始数据写在 `ctx.host.onConnected()` 的监听里：初次读取和重新连上后的重读是同一条路径，不假设断开期间的通知会补发（[客户端模型的规则](../../docs/subsystems/desktop-gui.md#store-与客户端模型)）。
- 一个注册者的组件抛错只影响它自己的位置；不靠这一点省略对预期之内的失败的处理。
