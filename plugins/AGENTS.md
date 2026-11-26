# AGENTS.md — 插件

对 `plugins/` 下全部插件成立的规则。机制的说明在[插件体系](../docs/subsystems/plugins.md)，分包的理由在 [Host 插件与 GUI 插件分包](../.agents/notes/implemented/architecture/2026-11-16-host-and-gui-plugins.md)。桌面 GUI 插件另有[自己的规则](desktop/AGENTS.md)。

## 边界

- **Host 插件不碰 Electron、DOM、React。** `plugins/host/` 下的包只用 Node API，与桌面渲染层彻底解耦。平台相关的行为按 `process.platform` 分支写明，路径用 `node:path` 处理。
- **GUI 插件只 `import type` Host 插件的 `./protocol`。** 运行时经 `ctx.host` 发请求、收通知；不引用 Host 插件的包根，不做值导入。
- **`src/protocol.ts` 只有类型和常量。** 没有函数体，不值导入 `zod`、Cordis 和 Node 模块，也不包含对 Cordis `Context` 的声明合并（那一段在 `src/index.ts`）。
- **插件之间不互相值导入包根运行时代码**，同组和跨组都一样。行为经服务和事件，界面经插槽，类型用 `import type`（依赖写在 `devDependencies`），共享的运行时代码放 `packages/`。Host 插件之间允许值导入对方 `./protocol` 里的零副作用常量（如错误码、协议列表与限制常量），也可以用 `import type` + `satisfies` 约束字面量；但绝不允许值导入对方包根。上述导入与 `package.json` 依赖归类由 `pnpm lint`（Biome + `scripts/check-boundaries.ts`）机械检查。
- **不碰别的插件的数据。** 别的插件的表、设置键、文件只经它的服务访问。

## 生命周期

- **注册都是可撤销的副作用。** 用 `ctx.on()`、`ctx.effect()`，或返回清理函数的注册接口。模块顶层不注册、不开连接、不起定时器。
- **`inject` 列全。** 用到的每个服务都声明；没有声明的服务不访问。
- **服务类在 `apply` 里直接构造。** 不用 `ctx.plugin()` 挂载它：必须成功的启动步骤都在条目自己的 `apply` 里，失败才记在这个条目上。插件自己的代码用构造出来的实例，不经 `ctx.<自己的键>` 读（[生命周期](../docs/subsystems/plugins.md#生命周期)）。
- **状态有所有者。** 共享状态挂在服务实例或 `apply` 的闭包里，不放模块级变量、单例、`globalThis`。
- **有顺序要求的拆除放进同一个清理函数。** Cordis 按注册的逆序启动清理，异步清理并发执行。
- **只在提交点发布状态。** 通知和进程内事件在操作成功、事务提交之后发出；失败的操作不留下部分状态，也不发通知。停止、释放这类动作真正完成后才报告完成。

## 契约

- **改接口就改完两端。** 方法、通知、事件、插槽、表变了，在同一次改动里改 `protocol.ts`、Host 的处理函数与 schema、所有 GUI 调用方和两边的 README（[变更规则](../docs/subsystems/protocol.md#变更规则)）。
- **在边界校验一次。** RPC 的参数在 Host 插件的 `src/rpc.ts` 用 Zod 校验，schema 标注成对应的协议类型；进了服务方法之后信任类型（[代码规范](../docs/conventions.md#信任类型在边界校验)）。
- **失败用 `SokamiError` 加 `data.code`。** 业务结果不是错误；不吞错，不默认成功（[错误处理](../docs/conventions.md#错误处理)）。
- **模型能看到的，一定有记录。** 让模型看到一种新的输入之前，先加会话事件类型（[会话](../docs/subsystems/sessions.md)）。
- **持久数据归拥有它的 Host 插件。** 表名 `<插件>_<单数名词>`，迁移在 `src/migrations/`，只增不改（[存储](../docs/subsystems/storage.md#迁移)）。

## 文档与组合

- **每个插件一份 README**，结构按[文档规范](../docs/AGENTS.md#readme-的结构)，与代码在同一次改动里更新。只有 `README.md`、没有 `package.json` 的目录是尚未实现的规格。
- **新插件进组合并有真实的使用者。** 不为将来可能的用途先建插件、服务或扩展点。步骤见[添加 Host 插件](../docs/cookbook/adding-a-host-plugin.md)和[添加桌面插件](../docs/cookbook/adding-a-desktop-plugin.md)。
- **提到插件时带上“Host”或“桌面”。** 两组里有同名的插件和同名的服务键（`ctx.sessions`、`ctx.models`、`ctx.settings`、`ctx.projects`、`ctx.logger`）。
