# 插件

Sokami 的能力和界面都是插件。这个目录按运行位置分成三组：

| 组 | 是什么 | 包名 | 运行在 |
|---|---|---|---|
| [`host/`](host/README.md) | Host 插件：业务能力，各平台共用 | `@sokami/host-<name>` | Host 进程的 Cordis 上下文，只用 Node API |
| [`desktop/`](desktop/README.md) | 桌面 GUI 插件：React 界面 | `@sokami/desktop-<name>` | Electron 渲染进程的 Cordis 上下文，沙箱内 |
| [`android/`](android/README.md) | Android 的界面：Kotlin 与 Jetpack Compose | — | Android 应用内，不在 Cordis 里 |

每组有哪些插件见各组的 README；应用装配哪些插件由[组合](../profiles/README.md)决定。规则在 [AGENTS.md](AGENTS.md)，机制在[插件体系](../docs/subsystems/plugins.md)，全局的位置关系在[架构地图](../docs/architecture.md)。

## 一个功能由哪些插件组成

一个同时有业务和界面的功能，通常是一个 Host 插件加每个平台各一个 GUI 插件，目录同名。以模型配置为例：

```text
plugins/host/models/            @sokami/host-models
  README.md                     契约：服务、协议、数据、配置
  src/index.ts                  Cordis 插件，提供 ctx.models
  src/protocol.ts               modelProvider/*、model/* 的方法、通知、数据类型、错误码
  src/rpc.ts                    参数 schema 与处理函数
  src/migrations/               models_provider、models_model 两张表

plugins/host/model-pi-ai/       @sokami/host-model-pi-ai
  src/index.ts                  向 ctx.models 注册三种模型协议的适配器，没有界面

plugins/desktop/models/         @sokami/desktop-models
  README.md                     界面规格：状态、操作、文案、插槽
  src/index.ts                  Cordis 插件，提供桌面的 ctx.models，往插槽注册
  src/model.ts                  客户端模型，不导入 React
  src/components/               设置的模型页、输入区的模型选择器
```

- 桌面的 `models` 只 `import type` Host `models` 的 `./protocol`，运行时经 `ctx.host` 调用 `modelProvider/list` 等方法并订阅通知。两边没有共享的运行时代码。
- 两个 `ctx.models` 不是同一个东西：Host 的是模型服务，桌面的是它的客户端模型。Host 与桌面是两个 TypeScript 程序，各有自己的服务键。
- 到了 Android，同一个 Host `models` 原样复用，界面在 `plugins/android/` 里另写，消费同一份协议。

两组不要求一一对应。只有业务的能力没有 GUI 插件，例如 Host 的 `storage`、`credentials`、`platform`、`model-pi-ai`；只有界面的部分没有同名的 Host 插件，例如桌面的 `shell`、`slots`、`commands`，以及消费 Host `sessions` 协议的 `conversation` 与 `composer`。

## 新增插件

先回答四个问题：它提供什么能力、谁在用、拥有什么数据、依赖哪些服务。然后按 cookbook 做：[添加 Host 插件](../docs/cookbook/adding-a-host-plugin.md)、[添加桌面插件](../docs/cookbook/adding-a-desktop-plugin.md)、[添加 RPC 方法](../docs/cookbook/adding-an-rpc-method.md)。新行为该放进哪个插件见[新行为放在哪](../docs/architecture.md#新行为放在哪)。
