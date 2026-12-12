# 子系统

每个子系统一页参考文档：跨插件的模型、语义和不变量。按查找组织，不带教学顺序；分步做法在 [cookbook](../cookbook/README.md)，全局的位置关系在[架构地图](../architecture.md)。

| 页面 | 讲什么 | 涉及的单元 |
|---|---|---|
| [插件体系](plugins.md) | Cordis 的概念；Host 插件与 GUI 插件的划分；生命周期；服务；进程内事件及其分发方式；配置；组合与 `profile.patch.json`；装配的成败怎么判定；外部插件的信任模型 | 全部插件；`profiles/`；`apps/host`、`apps/desktop` 的装配 |
| [通信协议](protocol.md) | GUI 连接与平台连接；握手；命名；请求与通知；订阅；错误；并发修改；取消；传输 | `packages/contracts`、`packages/rpc`；Host `rpc`、`platform`；桌面 `connection`；`apps/desktop` 的主进程 |
| [存储](storage.md) | 数据目录；SQLite 连接与 `ctx.storage`；表的归属与命名；迁移；会话事件表；凭据文件；设置键；窗口状态；备份 | Host `storage`、`settings`、`credentials`，以及每个拥有表的 Host 插件 |
| [会话](sessions.md) | 会话、轮次、步骤、条目；会话事件及其字段；发送、停止、失败与重试、退出与重开；事务边界；订阅与通知的时序；上下文的构成；自动标题；草稿 | Host `sessions`；桌面 `sessions`、`conversation`、`composer` |
| [模型层](models.md) | 模型服务与模型；思考强度；请求入口与流事件；适配器；助手输出与 `replay`；历史与换模型；错误分类；超时与重试；连接检查；用量 | Host `models`、`model-pi-ai`；桌面 `models` |
| [桌面 GUI](desktop-gui.md) | 界面的三层；插槽；组件拿数据的通道；store 与客户端模型；命令与快捷键；词典；v0.1 的插槽表 | 全部桌面 GUI 插件；`packages/store`、`packages/ui-desktop` |
| [安全](security.md) | [各执行入口的权限与隔离](security.md#执行入口与隔离)、渲染进程、IPC、凭据与网络 | `apps/desktop`、`apps/host`、Host `permissions`、`sandbox`、`credentials`、`plugin-manager` |

## 什么写在这里，什么写在插件的 README

| 内容 | 归属 |
|---|---|
| 两个以上的单元共同遵守的模型：对象及其关系、状态机、事件的类型与含义、时序、不变量、命名规则 | 子系统页 |
| 一条规则适用于所有插件（例如“通知在事务提交之后发出”） | 子系统页；[插件规则](../../plugins/AGENTS.md)里留一句话并链接过来 |
| 一个单元自己的契约：服务方法的签名、RPC 方法与通知的参数和载荷、`data.code`、`CREATE TABLE`、设置键、配置字段与默认值 | 该单元的 README |
| 一块界面有什么、各状态显示什么、文案、快捷键 | 所属 GUI 插件的 README |
| 为什么这样设计、比较过哪些方案 | [Agent Notes](../../.agents/notes/README.md) |
| 精确的类型、字段、默认值 | 源码 |

判断方法：这条内容改了之后，要跟着改的是一个单元还是几个单元。只动一个单元的写进它的 README；要几个单元一起改的写在这里，各 README 链接过来，不各抄一份。

子系统页不列每个插件的方法表、数据表和界面规格。需要举例时只取说明模型所必需的那一小段，并标明示意。

## 什么时候改

- 新增、改名、删除方法、通知、事件、插槽、表：先改所属插件的 README；跨插件的语义也变了，再改这里对应的页。
- 改了跨插件的机制或规则：改这里对应的页；地图跟着变的，同时改[架构地图](../architecture.md)。
- 新增一个子系统页：在上面的表里加一行，并在架构地图的“子系统页”一节加一行。

完整的更新规则在[文档规范](../AGENTS.md#什么时候更新)。
