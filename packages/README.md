# 库

`packages/` 下是不是插件的库：几个插件或应用都要用、又不属于任何一个插件的代码。库没有生命周期，不进 Cordis 的上下文，不认识任何业务对象。

| 库 | 包名 | 是什么 | 谁用 |
|---|---|---|---|
| [`contracts`](contracts/README.md) | `@sokami/contracts` | Host、GUI 和主进程共同依赖的最小约定：ID、`SokamiError`、协议版本、方法与通知和设置键的类型登记、JSON 值类型、`redact` | 所有 Host 插件、`@sokami/rpc`、两个应用；桌面插件主要用它的类型 |
| [`plugin-sdk`](plugin-sdk/README.md) | `@sokami/plugin-sdk` | 外部与捆绑插件的官方双端类型契约与 `defineHostPlugin` / `defineDesktopPlugin` 辅助函数 | `extensions/*`、外部零构建插件、`host-plugin-manager`、`apps/desktop` 渲染共享表 |
| [`process-tree`](process-tree/README.md) | `@sokami/process-tree` | Win32 Job Object / POSIX 进程组强杀、子进程环境变量清洗与 `.cmd` shim 无 Shell 安全展开 | Host 的 `tool-shell`、`mcp`、`hooks`、`diagnostics`、`plugin-manager` |
| [`rpc`](rpc/README.md) | `@sokami/rpc` | JSON-RPC 2.0 连接：把一条传输包成能发请求、发通知、登记处理函数的连接，错误对象的编解码 | Host 的 `rpc` 与 `platform`、桌面的 `connection`、两个应用 |
| [`store`](store/README.md) | `@sokami/store` | 不依赖 React 的可观察状态：快照源、可写的存储、视图 store、浅比较 | 桌面插件的客户端模型与视图 store、`slots` 的渲染器 |
| [`text-io`](text-io/README.md) | `@sokami/text-io` | UTF-8/BOM/CRLF 编码检测与还原、二进制嗅探、SHA-256、Windows 重试原子写 | Host 的 `tool-files`、`changes`、`workspace` |
| [`ui-desktop`](ui-desktop/README.md) | `@sokami/ui-desktop` | 桌面的视觉系统：设计令牌、基础组件、组件目录与 `DiffView` | 全部有界面的桌面插件、`apps/desktop` 的渲染入口 |

组合（一个应用装配哪些插件）不在这里，在 [`profiles/`](../profiles/README.md)。

## 什么放进库

同时满足下面几条才放进库，否则放在使用它的那个插件里：

- **至少有两个使用者，并且它们不能互相引用。** 插件之间不互相 import 运行时代码，两个插件都要用的纯函数、类型和基础组件只能放在这里。只有一个使用者的代码留在那个插件里，等第二个使用者出现再提。
- **没有状态要归谁管。** 库导出的是类型、纯函数、类和组件，不在模块顶层产生副作用，不持有连接、定时器和文件。需要随插件启动和卸载的东西是插件，不是库。`@sokami/contracts` 的 ID 生成器是唯一的例外，它的模块级状态写在[它的 README](contracts/README.md#id) 里。
- **不认识业务对象。** 会话、项目、模型服务的类型属于拥有它们的 Host 插件，在各自的 `./protocol` 里。库里只有与具体业务无关的约定和机制。

新增一个库之前先确认现有的七个放不下它，并在[架构地图](../docs/architecture.md#仓库布局)、根 `AGENTS.md` 的仓库布局和本页各加一行。

## 依赖的方向

```text
contracts          不依赖任何包
plugin-sdk         依赖 contracts、zod（外部/捆绑插件稳定公开契约）
process-tree       依赖 Node 内置模块与可选 koffi（Win32 Job Object）
rpc                依赖 contracts、vscode-jsonrpc
store              不依赖任何包
text-io            只使用 Node 内置模块（node:crypto、node:fs）
ui-desktop         依赖 React、Tailwind CSS、Base UI、Shiki 等界面依赖；不依赖 rpc
```

- 库不依赖插件、应用和组合。
- 两个 TypeScript 程序（Host 不带 DOM 类型，桌面带）各自包含哪些库：`contracts` 与 `store` 两边都能直接包含；`rpc` 的 `"."` 两边都能用，`"./node"` 只给 Host 与主进程，`"./browser"` 只给桌面；`ui-desktop` 只在桌面的程序里。
- 库不导入 `electron`。需要 Electron 才有的类型用结构相容的接口代替（[`rpc` 的 `PortLike`](rpc/README.md#传输)）。

## 源码优先

内部包不单独构建：`package.json` 的 `exports` 直接指向 `src/` 下的 `.ts` 文件，由使用它的应用的构建一起打包，测试由 Node 直接运行源码。理由与限制见[内部包直接使用源码](../.agents/notes/implemented/process/2026-11-16-source-first-packages.md)，写法上的要求（只用可擦除的 TypeScript 语法、相对导入带 `.ts` 扩展名）见[代码规范](../docs/conventions.md#typescript)。

## 测试

库里的纯逻辑有针对性测试（[测试](../docs/testing.md)）：`contracts` 的 ID 与脱敏、`rpc` 的连接行为与错误编解码、`store` 的全部接口。`ui-desktop` 的组件靠界面检查，不写快照测试。

## 文档

每个库一份 `README.md`：开头（是什么、谁用、依赖）→ 接口 → 各部分的规则 → 测试 → 限制与后续。只有 `README.md`、没有 `package.json` 的目录是尚未实现的规格（[文档规范](../docs/AGENTS.md#还没有代码的单元)）。
