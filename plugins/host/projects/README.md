# @sokami/host-projects

项目登记：一个项目是一个本地文件夹在 Sokami 里的记录（名称、路径、文件夹是否还在）。桌面的 [`projects`](../../desktop/projects/README.md) 插件用它画侧栏的项目分组，[`sessions`](../sessions/README.md) 用它把会话归到项目下并把项目名和路径写进系统提示词。

依赖的服务：`storage`、`rpc`。

项目不拥有文件夹里的任何东西：添加、改名、移除都不读写文件夹的内容。选择文件夹的对话框由 GUI 自己打开（桌面上是 `ctx.native`），Host 只接收路径并校验。

## 服务

`ctx.projects`。读方法同步，涉及文件系统的方法异步。失败抛 `SokamiError`，`code` 与下文协议一节的 `data.code` 相同。

```ts
interface Project {                       // 在册的项目；协议里出现的只有它
  id: ProjectId;                          // prj_ 开头
  name: string;                           // 显示名
  path: string;                           // 绝对路径，见“路径的规范化”
  folderStatus: "available" | "missing";  // 最近一次检查的结果，不落库
  createdAt: number;
  updatedAt: number;                      // 最近一次改名或重新定位的时间
}

interface RemovedProject {                // 已移除的项目；只由 get() 返回，不进协议
  id: ProjectId;
  name: string;                           // 移除前的名称
  path: string;                           // 移除前的路径
  createdAt: number;
  updatedAt: number;
  removedAt: number;                      // 移除的时间
}

interface ProjectService {
  list(): Project[];
  get(id: ProjectId): Project | RemovedProject | undefined;
  add(input: { path: string }): Promise<{ project: Project; created: boolean }>;
  rename(id: ProjectId, name: string): Project;
  relocate(id: ProjectId, path: string): Promise<Project>;
  remove(id: ProjectId): void;
  refresh(): Promise<Project[]>;
}
```

| 方法 | 语义 |
|---|---|
| `list()` | 全部在册的项目（`removed_at` 为 `NULL`），按 `createdAt` 升序，同一毫秒内按 `id`。`folderStatus` 是内存里最近一次检查的值，不触发检查；还没有检查过的项目是 `available`。 |
| `get(id)` | ID 没有登记过时返回 `undefined`。在册的项目返回 `Project`。已移除的项目返回 `RemovedProject`：带 `removedAt` 以及移除前的 `name` 与 `path`，没有 `folderStatus`。调用方用 `"removedAt" in project` 区分两者。`sessions` 用它判断会话记录的项目是否还在册，并取已移除项目的名称和路径。 |
| `add({ path })` | 规范化并校验路径，算出去重键。键属于一个在册的项目时返回它，`created: false`，不写库、不发通知。否则插入一行，`name` 取文件夹名，`folderStatus` 为 `available`，通知 `project/updated`。已移除的项目不参与去重：重新添加同一个文件夹得到一个新 ID 的项目。 |
| `rename(id, name)` | `name` 去掉首尾空白后必须是 1–100 个字符。与当前名称相同则原样返回，不写库。否则更新 `name`、`updated_at`，通知 `project/updated`。只改显示名，不动文件夹。 |
| `relocate(id, path)` | 把项目指向另一个文件夹。路径校验同 `add`。新路径的去重键属于另一个在册的项目时失败（`project.path_in_use`）。成功后更新 `path`、`path_key`、`updated_at`，`folderStatus` 置为 `available`；若路径确有变化则先分发进程内事件 `projects/relocated(projectId, previousPath, nextPath)`，再通知 `project/updated`。`name` 不变。 |
| `remove(id)` | 软移除：把这一行的 `removed_at` 置为当前时间，不删行，不碰磁盘上的文件夹，丢弃内存里它的 `folderStatus`。提交之后分发进程内事件 `projects/removed`，再通知 `project/removed`，顺序见[事件](#事件)。会话的处理见“移除项目时的会话”。 |
| `refresh()` | 重新检查每个在册项目的文件夹，更新内存里的 `folderStatus`，对状态变了的项目各通知一次 `project/updated`，返回全部在册的项目。检查期间被移除或被重新定位的项目不更新、不通知：这次检查的结果说的已经不是它现在的文件夹。并发调用共用同一轮检查。 |

- `rename`、`relocate`、`remove` 的 `id` 没有登记过或已被移除时抛 `project.not_found`。`relocate` 在碰文件系统之前先查一次，所以对一个不存在的项目不会等到时限。
- `rename` 的 `name` 不合长度时抛普通的 `Error`：经 RPC 来的名称已经由参数 schema 挡下，走到这里是调用方的代码写错了。
- `rename` 与 `relocate` 不带修订号，后写的生效（[并发修改](../../../docs/subsystems/protocol.md#并发修改)）。
- `add` 与 `relocate` 等到文件系统的结果之后，在同一个事务里先查后写：`relocate` 的项目这时已被移除，抛 `project.not_found`；去重键这时已属于另一个在册的项目，`add` 返回那个项目（`created: false`），`relocate` 抛 `project.path_in_use`。
- `Project` 在 `src/protocol.ts`。`RemovedProject` 不进协议，与 `ProjectService` 一起从包根导出，`sessions` 用 `import type` 引用。
- RPC 通知由服务方法在变化生效之后直接调用 `ctx.rpc.notify` 发出：写库的在事务提交之后，`folderStatus` 的在内存更新之后，中间不让出事件循环。

没有可取消的操作：每个方法要么完成，要么失败且不留下部分状态。

### 路径的规范化

`add` 与 `relocate` 收到路径后依次：

1. 校验：是字符串、不含 NUL、`path.isAbsolute()` 为真；否则 `project.path_invalid`。
2. `path.resolve()`：消去 `.` 与 `..`，统一分隔符，去掉末尾分隔符（盘符根目录 `C:\` 保留）。结果存为 `path`，界面显示和以后交给工具的都是它。
3. `fs.promises.stat()`：`ENOENT`、`ENOTDIR` → `project.path_not_found`；存在但不是目录 → `project.path_not_directory`；其他错误（`EACCES`、`EPERM` 等）→ `project.path_inaccessible`，`details.errno` 带系统错误码。
4. `fs.promises.realpath()`：解析符号链接、目录联接和 `subst` 盘符，并得到磁盘上的真实大小写。Windows 上再对结果 `toLowerCase()`。结果存为 `path_key`，只用于判断重复。

第 3、4 步合起来受 `folderCheckTimeoutMs` 的时限约束：到时以 `project.path_inaccessible` 失败，`details.errno` 是 `"ETIMEDOUT"`，迟到的文件系统结果丢弃。所以 `add` 与 `relocate` 最迟在这个时限之后返回，路径在一个不响应的网络盘上时界面不会一直等。

`path` 不用 `realpath` 的结果，因为它会把映射的网络盘符换成 UNC 路径，而 `cmd.exe` 不能以 UNC 路径为工作目录。

两个路径的 `path_key` 相同即同一个项目。所以 `D:\Work\Sokami`、`d:\work\sokami\`、指向它的联接点，添加的是同一个项目。`path_key` 只在 `add` 和 `relocate` 时计算，之后链接目标变了不会重算。判断重复只看在册的项目。

### 文件夹是否还在

`folderStatus` 描述磁盘，不是业务数据，只放内存；Host 启动后、第一次检查之前，每个项目都是 `available`。检查一个项目：`fs.promises.stat(path)` 成功且是目录为 `available`，其余（包括出错和超时）为 `missing`。文件夹不在（`ENOENT`、`ENOTDIR`，或者那里是一个文件）是正常的结果，不记日志；别的系统错误和超时各记一条 `warn` 级的 `project folder check failed`，带 `projectId` 和 `errno`（超时是 `"ETIMEDOUT"`）。单个检查超过 `folderCheckTimeoutMs` 按超时处理。`refresh()` 把各项目的检查同时发出，等它们全部有结果，所以一轮检查最长就是一个时限，一个不响应的网络盘不会拖住整个列表。

检查发生在：

- 插件激活后的第一次 `project/list`，以及之后的每一次 `project/list`（它先 `refresh()` 再返回）。GUI 在握手后和窗口重新获得焦点时调用它。
- `add` 和 `relocate` 对目标路径的校验（[路径的规范化](#路径的规范化)的第 3、4 步，时限相同，到时的结果是失败而不是 `missing`）。

项目处于 `missing` 时：仍然出现在列表里，它的会话可以打开、可以继续对话；`rename`、`remove`、`relocate` 都可用。Host 不监视文件系统，状态在下一次检查时才更新。

### 移除项目时的会话

移除项目只取消登记，不删除任何会话。该项目的会话变成不属于任何在册的项目，界面把它们移到“会话”分组并标明原项目已移除；正在运行的轮次不受影响。规则见[项目被移除](../../../docs/subsystems/sessions.md#项目被移除)。

- `sessions` 的会话事件和摘要表里记录的项目 ID 不改写。`sessions` 在读出摘要时用 `ctx.projects.get()` 解析：记录带 `removedAt` 时，`SessionSummary.projectId` 是 `null`，`removedProject` 是这条记录的 `id`、`name` 与 `path`。因此移除不需要跨插件的事务，中途崩溃也不会留下不一致。
- 已移除的行一直保留：`removedProject` 要从它读出名称和路径。
- `sessions` 监听 `projects/removed`，为受影响的会话各发一次 `session/updated`，并删除该项目“新会话”位置的草稿。
- 之后再添加同一个文件夹会得到新的项目 ID，原来的会话不会回到它名下。

## 协议

类型与错误码常量在 `src/protocol.ts`，参数 schema 在 `src/rpc.ts`。通用规则见[通信协议](../../../docs/subsystems/protocol.md)。参数不符合 schema 时返回 `-32602`，下表只列业务错误（`-32000`）的 `data.code`。通知发给所有已握手的连接，不需要订阅，并且先于对应请求的响应发出。

### 方法

| 方法 | 调用方 | 参数 | 返回 | `data.code` | 引发的通知 |
|---|---|---|---|---|---|
| `project/list` | 桌面 `projects`：握手后、窗口重新获得焦点时 | `{}` | `{ projects: Project[] }`，只有在册的项目 | — | 状态变了的项目各一条 `project/updated` |
| `project/add` | 桌面 `projects`：用户在对话框里选定文件夹后 | `{ path: string }` | `{ project: Project, created: boolean }` | `project.path_invalid`、`project.path_not_found`、`project.path_not_directory`、`project.path_inaccessible` | `created` 为真时 `project/updated` |
| `project/rename` | 桌面 `projects`：项目菜单的“重命名” | `{ projectId, name: string }` | `{ project: Project }` | `project.not_found` | 名称变了时 `project/updated` |
| `project/relocate` | 桌面 `projects`：项目菜单的“重新定位…” | `{ projectId, path: string }` | `{ project: Project }` | `project.not_found`、`project.path_in_use`，以及 `project/add` 的四个路径错误 | `project/updated` |
| `project/remove` | 桌面 `projects`：项目菜单的“移除项目”，确认之后 | `{ projectId }` | `{}` | `project.not_found` | `sessions` 先为受影响的会话各发一条 `session/updated`，然后是 `project/removed` |

参数 schema：`path` 是 1–32767 个字符的字符串；`name` 去掉首尾空白后 1–100 个字符（schema 只检查，不改写，去空白由服务做）；`projectId` 是 `z.custom<ProjectId>((value) => isId("prj", value))`。

`project/list` 的处理函数等 `refresh()` 结束之后读出列表并返回，读出与返回之间没有别的等待，所以响应与它之前发出的 `project/updated` 一致。已移除的项目不出现在任何方法的返回值和通知里。

### 错误码

```ts
// src/protocol.ts
export const ProjectErrorCode = {
  notFound: "project.not_found",
  pathInvalid: "project.path_invalid",
  pathNotFound: "project.path_not_found",
  pathNotDirectory: "project.path_not_directory",
  pathInaccessible: "project.path_inaccessible",
  pathInUse: "project.path_in_use",
} as const;
export type ProjectErrorCode = (typeof ProjectErrorCode)[keyof typeof ProjectErrorCode];

export const ProjectLimits = { nameMaxLength: 100 } as const;
export type ProjectLimits = typeof ProjectLimits;
```

`ProjectLimits` 给界面一侧对齐输入框的长度上限：桌面 `projects` 只能 `import type`，用 `ProjectLimits["nameMaxLength"]` 标注它自己的字面量。

| `data.code` | 含义 | `details` |
|---|---|---|
| `project.not_found` | 项目 ID 没有登记过，或项目已被移除 | `{ projectId }` |
| `project.path_invalid` | 不是绝对路径，或含 NUL | `{ path }` |
| `project.path_not_found` | 路径不存在 | `{ path }` |
| `project.path_not_directory` | 路径存在但不是文件夹 | `{ path }` |
| `project.path_inaccessible` | 没有权限、其他系统错误，或检查超时 | `{ path, errno }`；超时的 `errno` 是 `"ETIMEDOUT"` |
| `project.path_in_use` | 重新定位的目标已经是另一个在册的项目 | `{ projectId }`：占用它的项目 |

### 通知

| 通知 | 载荷 | 何时 |
|---|---|---|
| `project/updated` | `{ project: Project }` | 新增、改名、重新定位、`folderStatus` 变化 |
| `project/removed` | `{ projectId: ProjectId }` | 移除 |

`project/updated` 既表示新增也表示修改：GUI 按 `project.id` 插入或替换。

## 事件

进程内事件只有一个，用 `ctx.parallel` 分发（[事件](../../../docs/subsystems/plugins.md#事件)）。

| 事件 | 签名 | 何时 | 监听者 |
|---|---|---|---|
| `projects/removed` | `(projectId: ProjectId) => void` | `remove()` 的写库提交之后 | [`sessions`](../sessions/README.md#事件)：为受影响的会话发 `session/updated`，删除该项目“新会话”位置的草稿 |

- `remove()` 的顺序固定：提交 → `ctx.parallel("projects/removed", id)` → `ctx.rpc.notify("project/removed", { projectId: id })`，三步在同一个同步步骤里。`sessions` 的监听者是同步的，在 `parallel` 返回之前执行完，所以受影响会话的 `session/updated` 先于 `project/removed` 到达 GUI：界面先看到这些会话移到“会话”分组，再看到项目分组消失。
- `ctx.parallel` 返回的 Promise 不等待。它被拒绝时记一条 `error` 日志，带事件名和各监听者的错误；移除的结果不变，`project/removed` 照常发出。
- 新增、改名、重新定位、`folderStatus` 的变化没有进程内事件：没有 Host 插件监听它们。这些变化只发 RPC 通知 `project/updated`。

## 数据

迁移文件在 `src/migrations/`，激活时经 `ctx.storage.migrate("projects", …)` 执行。

```sql
CREATE TABLE projects_project (
  id         TEXT PRIMARY KEY,       -- prj_<ULID>
  name       TEXT NOT NULL,
  path       TEXT NOT NULL,          -- path.resolve() 的结果
  path_key   TEXT NOT NULL,          -- realpath 的结果，Windows 上转小写
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,       -- 最近一次改名或重新定位的时间
  removed_at INTEGER                 -- 移除的时间；NULL 表示在册
) STRICT;

CREATE UNIQUE INDEX projects_project_path_key_idx ON projects_project (path_key) WHERE removed_at IS NULL;
```

- `path_key` 的唯一约束只对在册的行成立，所以用部分唯一索引（[表的归属与命名](../../../docs/subsystems/storage.md#表的归属与命名)）。同一个文件夹可以有多条已移除的记录和至多一条在册的记录。
- 行不删除。移除只写 `removed_at`，不改 `updated_at`。
- 新项目的 `name` 是 `path.basename(path)`；盘符根目录的 basename 为空，这时用路径本身（`C:\`）。
- `folderStatus` 在内存的 `Map<ProjectId, "available" | "missing">` 里，只有在册的项目，随插件卸载丢弃。
- 没有设置键、资源、常驻的进程或连接。文件夹检查的超时定时器在检查结束时清除；插件卸载时未完成的检查结果被丢弃。

## 配置

| 字段 | 默认值 | 含义 |
|---|---|---|
| `folderCheckTimeoutMs` | `3000` | 检查一个文件夹的最长等待，1 到 60000 的整数。`refresh()` 里到时按 `missing` 处理；`add`、`relocate` 里到时以 `project.path_inaccessible` 失败 |

## 模型可见内容

本插件不直接向模型请求写入任何内容。项目的 `name` 和 `path` 由 `sessions` 写进系统提示词，见 [sessions 的模型可见内容](../sessions/README.md#模型可见内容)。

## 测试

有针对性测试（`src/projects.test.ts`，17 条），在临时目录里用真实的数据库和真实的文件夹，`ctx.rpc` 记下发出的通知（[测试](../../../docs/testing.md)）。登记表在 `src/registry.ts`（`createRegistry`），`stat` 与 `realpath` 是它的一个参数，插件传入 `node:fs/promises` 的实现；测超时、测“等文件系统期间发生了别的事”、测别的系统错误的几条在同一张表上另建一个登记表，换成不兑现、受控放行或直接拒绝的假实现。

- 路径的规范化与比较：盘符大小写、整条路径的大小写、末尾分隔符、正反斜杠、含空格与中文的路径、`..`、指向同一个文件夹的目录联接；同一个目录不会登记成两个项目；盘符根目录的名称是路径本身；相对路径与含 NUL 的路径是 `project.path_invalid`；不存在、不是目录各自的错误码。
- 超时：`add`、`relocate` 到时以 `project.path_inaccessible`（`ETIMEDOUT`）失败，不写库；`refresh()` 到时的项目是 `missing`，其余项目不受影响，整轮用时不超过一个时限。
- 先查后写：两个并发的 `add` 指向同一个文件夹，只产生一个项目，后一个得到 `created: false`；等文件系统期间项目被移除，`relocate` 是 `project.not_found`。
- 移除：`list()` 不再返回它，`get()` 返回带 `removedAt` 的记录；对它改名、重新定位、再次移除是 `project.not_found`；再次添加同一个文件夹得到新的项目 ID；`projects/removed` 先于 `project/removed`。
- `refresh()`：状态变了的项目各通知一次，没变的不通知；并发调用共用同一轮检查；文件夹不在时不记日志，别的错误与超时记 `warn`；检查期间被移除的项目不更新、不通知。
- `projects/removed` 的监听者抛错：记一条 `error`，`project/removed` 照常发出。
- 重新建一个登记表（相当于插件重启）之后项目都在，`folderStatus` 从 `available` 重新开始。
- `rename`：与当前名称相同时不写库、不通知。
- 参数 schema：五个方法各自的合法参数通过；缺字段、类型错、多余字段、超长的 `path` 与 `name` 是 `-32602`。
- 迁移文件：在空的数据库上执行后，`projects_project` 的列与索引同[数据](#数据)一节。

## 限制与后续

- 不监视文件系统：文件夹被移走后，要到下一次 `project/list` 才显示为丢失。
- 会话创建后不能改属另一个项目；移除项目后它的会话不能重新归入任何项目。
- 已移除的项目的行不清理，也没有恢复已移除项目的方法。
- 不识别“一个项目在另一个项目里面”的嵌套关系，两者是互不相关的项目。
- 项目没有排序字段，顺序固定为添加的先后。

### v0.2 起

项目的文件夹成为工具的工作目录，届时轮次开始前要确认文件夹存在，并引入项目规则文件。不设工作区信任；项目被移除时它名下的权限规则随之删除。设计见[工具与 Agent 循环](../../../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)和[确认与权限](../../../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md)。
