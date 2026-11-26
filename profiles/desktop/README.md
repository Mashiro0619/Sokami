# @sokami/profile-desktop

桌面应用的默认组合：8 个 Host 插件和 12 个桌面 GUI 插件的清单。另有四个插件由入口固定挂载，不在清单里：Host 的 `platform`、`rpc`，桌面的 `native`、`connection`（[组合](../../docs/subsystems/plugins.md#组合)）。[`apps/host`](../../apps/host/README.md) 装配 `./host` 的清单，[`apps/desktop`](../../apps/desktop/README.md) 的渲染入口装配 `./desktop` 的清单。清单的写法、用户补丁 `profile.patch.json` 和 `"."` 导出的接口见[组合](../README.md)。

- 两份清单里的条目都不带 `config`：每个插件的默认值写在它自己的 `Config` 里，这个组合不覆盖任何一个。字段与默认值见各插件 README 的“配置”一节。
- 没有停用的条目。
- 条目的 `id` 与插件的目录同名。两份清单各自是一个命名空间，所以 `logger`、`settings`、`projects`、`sessions`、`models` 在两边各出现一次；补丁里用 `host`、`desktop` 两段区分它们。
- 装配顺序只由各插件的 `inject` 决定，与下面两张表的顺序无关。

## Host 插件（`./host`）

| `id` | 包 | 提供 |
|---|---|---|
| `logger` | [`@sokami/host-logger`](../../plugins/host/logger/README.md) | 日志的落盘输出端；`log/write` |
| `storage` | [`@sokami/host-storage`](../../plugins/host/storage/README.md) | `ctx.storage` |
| `settings` | [`@sokami/host-settings`](../../plugins/host/settings/README.md) | `ctx.settings` |
| `credentials` | [`@sokami/host-credentials`](../../plugins/host/credentials/README.md) | `ctx.credentials` |
| `projects` | [`@sokami/host-projects`](../../plugins/host/projects/README.md) | `ctx.projects` |
| `models` | [`@sokami/host-models`](../../plugins/host/models/README.md) | `ctx.models` |
| `model-pi-ai` | [`@sokami/host-model-pi-ai`](../../plugins/host/model-pi-ai/README.md) | 向 `ctx.models` 注册三种模型协议的适配器 |
| `sessions` | [`@sokami/host-sessions`](../../plugins/host/sessions/README.md) | `ctx.sessions` |

由 [`apps/host`](../../apps/host/README.md) 固定挂载、不在这份清单里的两个：[`platform`](../../plugins/host/platform/README.md)（`ctx.platform`）、[`rpc`](../../plugins/host/rpc/README.md)（`ctx.rpc`）。各插件之间的依赖关系见 [Host 插件](../../plugins/host/README.md)。

`logger` 排在第一位是有意的：Host 退出时入口按这份清单的逆序卸载，它最后卸载，其他插件收尾时记下的日志才写得进文件。清单的顺序只在这一点上有影响；启动顺序与它无关。

## 桌面 GUI 插件（`./desktop`）

| `id` | 包 | 提供 |
|---|---|---|
| `logger` | [`@sokami/desktop-logger`](../../plugins/desktop/logger/README.md) | 日志的控制台输出端；警告和错误转给 Host |
| `slots` | [`@sokami/desktop-slots`](../../plugins/desktop/slots/README.md) | `ctx.slots`，渲染 `root` |
| `i18n` | [`@sokami/desktop-i18n`](../../plugins/desktop/i18n/README.md) | `ctx.i18n` |
| `commands` | [`@sokami/desktop-commands`](../../plugins/desktop/commands/README.md) | `ctx.commands` |
| `settings` | [`@sokami/desktop-settings`](../../plugins/desktop/settings/README.md) | `ctx.settings`；设置视图的框架 |
| `theme` | [`@sokami/desktop-theme`](../../plugins/desktop/theme/README.md) | 明暗的切换；外观页（不提供服务） |
| `shell` | [`@sokami/desktop-shell`](../../plugins/desktop/shell/README.md) | `ctx.shell`；窗口框架；关于页 |
| `projects` | [`@sokami/desktop-projects`](../../plugins/desktop/projects/README.md) | `ctx.projects`；侧栏的项目分组 |
| `sessions` | [`@sokami/desktop-sessions`](../../plugins/desktop/sessions/README.md) | `ctx.sessions`；侧栏的会话列表 |
| `conversation` | [`@sokami/desktop-conversation`](../../plugins/desktop/conversation/README.md) | 主区 |
| `composer` | [`@sokami/desktop-composer`](../../plugins/desktop/composer/README.md) | 输入区 |
| `models` | [`@sokami/desktop-models`](../../plugins/desktop/models/README.md) | `ctx.models`；模型页；输入区的模型选择器 |

由 [`apps/desktop`](../../apps/desktop/README.md) 的渲染入口固定挂载、不在这份清单里的两个：[`native`](../../plugins/desktop/native/README.md)（`ctx.native`）、[`connection`](../../plugins/desktop/connection/README.md)（`ctx.host`）。各插件之间的依赖关系见[桌面 GUI 插件](../../plugins/desktop/README.md)，各插槽由谁声明、谁注册见[桌面 GUI](../../docs/subsystems/desktop-gui.md#v01-的插槽)。

## 停用一个条目会怎样

停用靠用户补丁完成，例如 `{ "desktop": { "theme": { "disabled": true } } }`。结果取决于有没有别的插件依赖它提供的服务：

- 没有别的插件依赖它：应用照常启动，只是少了它贡献的那一块。停用桌面的 `theme`，外观页不出现，界面保持启动时的明暗；停用桌面的 `composer`，会话只能查看。
- 有别的插件在 `inject` 里依赖它：那些插件停在等待，装配的结果是失败，启动失败视图指出哪个插件在等哪个服务。停用 Host 的 `storage` 或桌面的 `slots` 都属于这种情况。

这个组合不保证任意的停用都能得到可用的应用，它保证的是失败时说清原因。

## 检查

改这个包之后：

- Host 清单有针对性测试：`id` 没有重复；每个条目的 `id` 等于它的插件导出的 `name`；`resolveProfile` 在没有补丁时原样返回全部条目。不断言条目的个数：清单随 v0.1.0 的工作项逐步填满，做完时是本页两张表的 8 行和 12 行。
- 桌面清单没有测试文件：它导入的桌面插件带 `.tsx`，Node 加载不了（[测试](../../docs/testing.md)）。`id` 没有重复、`id` 等于插件导出的 `name` 由 `defineProfile()` 在清单加载时检查，两份清单都一样；桌面清单靠类型检查和启动应用确认。
- 类型检查能发现写错的 `config` 字段。
- 启动应用，确认装配成功；调换清单里任意两项再启动一次，结果相同。

## 限制与后续

- v0.1 只有这一个组合。Android 应用的组合在那个阶段建立：Host 插件的清单与这里相同，界面不在 Cordis 里（[Android](../../.agents/notes/proposed/architecture/2026-11-16-android.md)）。
