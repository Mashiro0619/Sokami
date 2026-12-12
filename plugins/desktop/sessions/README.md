# @sokami/desktop-sessions

会话在界面一侧的模型和侧栏里的会话：提供客户端模型 `ctx.sessions`（会话列表、当前位置、订阅、把通知折叠成界面状态），并渲染侧栏的“新会话”入口、各项目下的会话列表和不属于任何项目的“会话”分组。主区的对话记录属于 [conversation](../conversation/README.md)，输入区属于 [composer](../composer/README.md)，它们从 `ctx.sessions` 读状态。

- 依赖的服务：`host`（[connection](../connection/README.md)）、`slots`、`i18n`、`commands`、`settings`、`shell`（[shell](../shell/README.md)：`showView` 与 `sidebarVisible`）、`projects`（[项目的客户端模型](../projects/README.md)）。
- 消费的 Host 协议：[`@sokami/host-sessions`](../../host/sessions/README.md) 的 `session/list`、`session/rename`、`session/delete`、`session/fork`、`session/subscribe`、`session/unsubscribe`，以及全部通知：`session/updated`、`session/removed`、`session/compactionUpdated`、`session/markersUpdated`、`session/statsUpdated`、`turn/started`、`turn/completed`、`item/started`、`item/delta`、`item/completed`。只 `import type` 它的 `./protocol`。
- 会话、轮次、条目的模型，轮次的状态，订阅与通知的时序见[会话](../../../docs/subsystems/sessions.md)；状态用词见[术语表](../../../docs/glossary.md)。

`session/create`、`turn/start`、`turn/interrupt`、`draft/get`、`draft/set` 由 [composer](../composer/README.md) 调用，`turn/retry` 由 [conversation](../conversation/README.md) 调用，`session/setModel` 由 [models](../models/README.md) 调用。它们对会话的影响都以通知的形式回到 `ctx.sessions`，所以这些插件不需要互相知道对方。`session/rename`、`session/delete` 与 `session/fork` 只由本插件调用，别的插件经 `ctx.sessions.rename()`、命令 `sessions.delete` 和 `ctx.sessions.fork()` 使用。

## 界面

```text
[＋ 新会话]                        ← workbench.sidebar.top

▾ sokami                           ← 项目行（projects 插件）
    修复启动时的闪烁                 ← 会话行（当前会话）
    梳理存储迁移              ◌     ← 运行中
    调研 Cordis 配置           !    ← 失败
    显示全部（还有 7 个）
＋ 添加项目

会话                               ← workbench.sidebar.section：不属于任何项目的会话
    闲聊：命名
```

### 新会话入口

侧栏顶部一个整行的 Button（`ghost`，左侧加号图标，文字“新会话”）。悬停或键盘聚焦时行尾显示键位 Kbd（取自命令的当前绑定，默认 `Ctrl` `N`）。

- 点击执行命令 `sessions.new`：把当前位置换成“新会话”位置，主区显示新会话视图，焦点进入输入区（执行 `composer.focus`，该命令没有注册时跳过）。
- 项目的取法：命令带 `projectId` 参数时用它（项目行上的“在此项目新建会话”）；不带时，当前位置是一个会话就用它摘要里的 `projectId`（不属于项目、或项目已被移除的会话是 `null`，即不使用项目），当前位置已经是“新会话”就保持它的项目不变。
- 当前位置是“新会话”时按钮显示选中样式（`--sidebar-accent`），此时侧栏里没有选中的会话行。
- 这里不创建会话。第一条消息发出时会话才创建并出现在列表里，过程见 [composer](../composer/README.md#发送)。

### 会话列表

同一个列表组件出现在两处，数据只差一个筛选条件：

| 位置 | 内容 |
|---|---|
| 每个展开的项目行下方（`projects.group.sessions`） | 摘要的 `projectId` 等于该项目的会话 |
| “会话”分组（`workbench.sidebar.section`） | 摘要的 `projectId` 为 `null` 的会话：从来不属于项目的，以及所属项目已被移除的。分组标题“会话”，12px、`--muted-foreground`，不可折叠 |

- 排序：按会话摘要的最后活动时间倒序。改名、切换模型不改变顺序。
- 每个列表默认最多显示 5 行。另外，当前会话、运行中的会话和正在重命名的会话即使排在第 5 行之后也显示（按它们在排序里的位置）。还有没显示的会话时，列表末尾有一行“显示全部（还有 N 个）”；点开后显示全部，末尾变成“收起”。是否展开按列表记在内存里，重启后回到默认。
- 项目被移除后，它的会话全部保留并移到“会话”分组：Host 为每个受影响的会话发一次 `session/updated`，摘要的 `projectId` 变为 `null`，`removedProject` 带上项目的 ID 和移除前的名称、路径。这些 `session/updated` 先于 `project/removed` 到达（两者都在 `project/remove` 的响应之前），是两次处理。为了让侧栏只变一次，模型按本地的项目列表解析摘要（[列表](#列表)）：项目还在 `ctx.projects` 里时会话仍在它下面，`project/removed` 把项目从列表里拿掉的那一次更新里，会话到“会话”分组、项目行消失，在同一次渲染里。这些会话按最后活动时间与分组里原有的会话排在一起，会话行不另加标记；旧路径和“已移除”显示在[会话标题栏](../conversation/README.md#会话标题栏)。
- 移除之后再添加同一个文件夹，得到的是一个新项目；原来的会话留在“会话”分组。

### 会话行

行高 32px，左右内边距 8px，在项目下面时左侧多缩进 16px。

| 部分 | 内容 |
|---|---|
| 标题 | 会话摘要的标题，单行，超出截断；被截断时 Tooltip 显示完整标题。标题为空时显示“新会话” |
| 行尾 | 状态图标，或“更多”按钮（见下） |

- 当前会话的行是选中样式：`--sidebar-accent` 填充，文字 `font-medium text-sidebar-accent-foreground`。其余行文字是 `text-sidebar-foreground`（与侧栏新建/总览/搜索/设置按钮保持同一明度），悬停 `hover:bg-muted`。
- 行尾在这些情况下显示“更多”按钮（`ghost` 的图标 Button，可访问名称“更多操作”）并隐藏状态图标：指针悬停在行上、键盘焦点在行内、该行的菜单开着。两者占同一个 20px 的位置，切换时标题的截断位置不变。
- 设备不支持悬停时，“更多”按钮常显，状态图标排在它左边。

行尾的状态取摘要里最后一个轮次（`lastTurn`）的状态，按下表从上到下取第一个成立的：

| 情况 | 图标 | Tooltip 与可访问名称 |
|---|---|---|
| 最后一个轮次运行中 | Spinner，14px | “运行中” |
| 最后一个轮次失败 | 圆圈感叹号，`--destructive` | “失败” |
| 最后一个轮次已中断（`interrupted`，中断原因不是 `user`：`host_shutdown` 或 `host_restarted`） | 三角感叹号，`--warning` | “已中断” |
| 回复在后台完成，还没查看 | 6px 实心圆点，`--primary` | “有新回复” |
| 其余（没有轮次、已完成、用户停止） | 无 | — |

- “已停止”是用户自己的操作，不在侧栏提示；打开会话后在轮次的状态行里能看到。
- “有新回复”：一个不是当前位置的会话，最后一个轮次从运行中变为已完成时标上；打开这个会话时清除。这个标记只在内存里，重启后不保留。
- 失败和已中断是会话的状态，不是提醒：它们保留到这个轮次被重试或会话里开始了新的轮次。

| 操作 | 结果 |
|---|---|
| 点会话行，或聚焦时按 `Enter` | 把它设为当前位置（`ctx.sessions.open`）。已经是当前位置时只把焦点移到输入区 |
| 点“更多”、在行上右键、聚焦时按 `Shift+F10` 或菜单键 | 打开会话菜单。三个入口的菜单项相同 |
| 双击标题，或聚焦时按 `F2` | 就地重命名 |
| 聚焦时按 `Delete` | 打开删除确认 |

### 会话菜单

| 菜单项 | 命令 | 结果 |
|---|---|---|
| 重命名（右侧显示 `F2`） | `sessions.rename` | 就地重命名 |
| ——（Separator） | | |
| 删除会话（危险项，右侧显示 `Delete`） | `sessions.delete` | 弹窗确认后删除 |

菜单关闭后焦点回到会话行。

### 重命名

- 进入：标题变成 Input，内容是当前标题并全选。
- `Enter` 确认，`Esc` 取消，失焦确认。输入法组字时 `Enter` 交给输入法，不确认。
- 确认时去掉首尾空白。结果为空或与原标题相同：直接退出，不发请求。
- Input 的 `maxLength` 是 100，即 Host `sessions` 的 `SessionLimits.titleMaxLength`。桌面插件只能 `import type`，所以本插件写一个用 `SessionLimits["titleMaxLength"]` 标注类型的字面量，两端不一致时类型检查报错（[参数的限制](../../host/sessions/README.md#参数的限制)）。
- 确认后调用 `ctx.sessions.rename()`（`session/rename`）。标题以 `session/updated` 带来的值为准，请求返回前行里继续显示 Input 的内容。手动改过名的会话不再被自动标题覆盖（[自动标题](../../../docs/subsystems/sessions.md#自动标题)）。
- 编辑期间自动标题到达（`session/updated`）：不改 Input 里的内容。
- 失败：Input 保持打开、内容保留，描边变 `--destructive`，行下方一行错误“无法重命名会话。”加“详情”。此时失焦不再自动确认，`Esc` 放弃。`data.code` 是 `session.not_found` 时文案为“这个会话已不存在。”，并在 `session/removed` 到达后随行一起消失。行下方的错误是 `@sokami/ui-desktop/composed/row-error` 的 `RowError`，“详情”是 `@sokami/ui-desktop/composed/details` 的 `Details`，排在错误文字的下方，`text` 是原始错误文本；删除确认与列表加载失败里的“详情”是同一个组件。

### 删除会话

AlertDialog 确认，默认焦点在“取消”。

| 部分 | 文案 |
|---|---|
| 标题 | “删除会话“<标题>”？” |
| 正文 | “会话的全部内容将被删除，无法恢复。” 会话运行中时加一句：“这个会话正在运行，删除前会先停止。” |
| 按钮 | “取消”“删除会话”（`destructive`） |

- 删除会话前检查所有桌面窗口中受影响的未保存文件。取消、保存冲突或窗口未确认时 `remove` 返回 `false`，不向 Host 发送删除请求。
- 确认后调用 `ctx.sessions.remove()`（`session/delete`）。先停止再删除由 Host 在这一个方法里完成；请求期间“删除会话”按钮显示 Spinner，两个按钮都不可点，`Esc` 和点遮罩不关闭弹窗。
- 成功：弹窗关闭，行从列表里消失，不另外提示。删除是从会话行发起的（打开弹窗时键盘焦点在这一行：`Delete`、行的菜单）时，键盘焦点移到同一个列表里显示着的下一行，没有就上一行，再没有就“新会话”按钮；从别处发起的（会话标题栏的菜单）不移动焦点。取消时同样：从会话行发起的回到那一行。
- 删除的是当前会话：当前位置换成“新会话”位置，项目沿用被删会话摘要里的 `projectId`。
- 失败：弹窗保持打开，正文下方显示“无法删除会话。”加“详情”，按钮恢复可点。`data.code` 是 `session.not_found` 时当作成功：会话已经被删除。

### 列表的状态

| 状态 | 显示 |
|---|---|
| 加载中（`session/list` 未返回） | 300ms 内不显示任何东西；之后“会话”分组里一行 Spinner 加“正在加载会话…”。项目下面的列表在加载期间不渲染任何东西 |
| 加载失败 | “会话”分组里一行“无法加载会话。”加“重试”按钮（重新调用 `session/list`）和“详情”。项目下面的列表不渲染任何东西 |
| 一个会话都没有 | “会话”分组显示标题和一行说明（12px，`--muted-foreground`）：“发出第一条消息后，会话会出现在这里。” |
| 有会话，但没有不属于项目的 | 不渲染“会话”分组（标题也不显示） |
| 某个项目下没有会话 | 项目行下方一行 12px、`--muted-foreground` 的“还没有会话”，与会话行同样缩进，不可聚焦 |
| 与 Host 的连接断开（`ctx.host.connection` 的 `state` 不是 `connected`） | 列表保留断开前的内容并照常显示，包括行尾的状态；打开会话、“新会话”照常可用；发起写操作的控件禁用：重命名（菜单项、`F2`、双击）与删除（菜单项、`Delete`）。重连后 `onConnected` 的监听重新加载列表并重新订阅当前会话，行尾的状态随之更正 |

请求途中连接断开时，请求以 `protocol.connection_closed` 拒绝。这个错误码不显示上面各节的错误文案（全局的断开提示条归 [shell](../shell/README.md)），只结束进行中的状态：重命名的 Input 保持打开、内容保留、不标红；删除的弹窗保持打开，“删除会话”按钮禁用到重连。请求不重发，这次操作是否生效以重连后 `session/list` 读到的为准：会话已经不在列表里时，它的行与开着的弹窗一起消失。

### 键盘

- “新会话”按钮是一个 Tab 停靠点。
- “会话”分组的列表是一个 Tab 停靠点：`Tab` 进入时落在当前会话的行，当前会话不在这个列表里时落在第一行；`↑` `↓` 在行之间移动，`Home` `End` 到首尾。方向键只移动焦点，不切换会话。
- 项目下面的会话行是项目树的一部分：每行是 `tabindex="-1"` 的 `treeitem`，当前会话的那一行带 `aria-current="true"`，树的容器靠它决定 `Tab` 进入时落在哪一行（[树与行之间的约定](../projects/README.md#键盘)）。方向键由 projects 的树容器处理；会话行自己的 `onKeyDown` 处理 `Enter` 与 `Shift+F10`、菜单键，`F2`、`Delete` 是命令 `sessions.rename`、`sessions.delete` 的键位。
- “显示全部”“收起”行也是列表里的一项，`Enter` 或 `Space` 触发。
- `F2` 与 `Delete` 只在键盘焦点位于会话行时生效，焦点在输入区或其他输入框时不触发。

### 窄窗

侧栏的宽度、收起和窄窗（窗口宽度不足 900px）下变成浮层的规则在 [shell](../shell/README.md)。本插件在自己的区域内：

- 会话行不随侧栏宽度换行：标题在行内截断，行尾的 20px 位置不收缩。“新会话”按钮的文字和键位不截断（侧栏最窄 200px 时放得下）。
- 侧栏以浮层显示时，点会话行或“新会话”之后浮层收回；打开会话菜单、重命名、删除确认不收回浮层。收回的做法：本插件在这两个操作之后调用插槽给的 `dismissSidebar()`（`workbench.sidebar.top`、`workbench.sidebar.section` 由 shell 给，`projects.group.sessions` 由 projects 转交）；侧栏不是打开着的浮层时它什么也不做，本插件不自己判断窄窗。
- 最小窗口 720×480 下列表区域的高度由 shell 的侧栏容器决定，列表在其中滚动，“新会话”按钮不随列表滚动。

## 插槽

本插件不声明插槽。注册：

| 插槽 | 声明者 | 内容 | 收到的数据 | 注册项 |
|---|---|---|---|---|
| `workbench.sidebar.top` | [shell](../shell/README.md) | “新会话”按钮 | `{ dismissSidebar }` | `id: "new-session"`，`order: 10` |
| `workbench.sidebar.section` | shell | “会话”分组 | `{ dismissSidebar }` | `id: "sessions"`，`order: 20`（在项目分组之后） |
| `projects.group.sessions` | [projects](../projects/README.md#插槽) | 一个项目的会话列表 | `{ projectId, dismissSidebar }` | 单个，不带 `id` |

插槽的模型见[桌面 GUI](../../../docs/subsystems/desktop-gui.md)。

## 命令与快捷键

| 命令 | 标题 | 参数 | 默认快捷键 | 可用条件 | 动作 |
|---|---|---|---|---|---|
| `sessions.new` | 新会话 | `{ projectId?: ProjectId \| null }` | `Ctrl+N` | 始终 | 换到“新会话”位置并聚焦输入区。在设置视图里执行时先调用 `ctx.shell.showView("workbench")` |
| `sessions.open` | 打开会话 | `{ sessionId }` | 无 | 会话在列表里 | 把它设为当前位置。在设置视图里执行时先调用 `ctx.shell.showView("workbench")` |
| `sessions.openInSplit` | 在分屏中打开会话 | `{ sessionId }` | 无 | 会话在列表里 | 在右侧分屏窗格打开并聚焦该会话 |
| `sessions.closeSplit` | 关闭分屏 | 无 | 无 | 存在右侧分屏 | 关闭右侧分屏窗格并回到主窗格 |
| `sessions.toggleOverview` | 切换多会话总览 | 无 | `Ctrl+Shift+O` | 始终 | 在工作台对话视图与多会话总览视图间切换（从设置页调用时直接进入总览） |
| `sessions.editTags` | 编辑会话标签 | `{ sessionId }` | 无 | 已连接 Host 且会话存在 | 打开会话标签编辑弹窗 |
| `sessions.exportMarkdown` | 导出会话为 Markdown | `{ sessionId }` | 无 | 已连接 Host 且会话存在 | 导出会话为 Markdown 文件或复制到剪贴板 |
| `sessions.toggleArchive` | 归档或恢复会话 | `{ sessionId, archived }` | 无 | 已连接 Host 且会话存在 | 归档（含撤销提示；若位于总览页且归档后台主窗格会话，保持留在总览页）或恢复会话 |
| `sessions.rename` | 重命名会话 | `{ sessionId? }` | `F2` | 已连接 Host，且侧栏可见；不带参数时还要求键盘焦点在会话行上 | 进入就地重命名 |
| `sessions.delete` | 删除会话 | `{ sessionId? }` | `Delete` | 已连接 Host；不带参数时还要求键盘焦点在会话行上 | 打开删除确认 |

- “已连接 Host”即 `ctx.host.connection` 的快照里 `state` 是 `"connected"`；“侧栏可见”即 `ctx.shell.sidebarVisible` 的快照是 `true`，不读设置键判断侧栏是否显示着。两个源都放进命令的 `watch`。
- 参数类型用声明合并登记在 [commands](../commands/README.md#commandmap) 的 `CommandMap`，写在本插件的 `src/commands.ts`。`sessions.open` 的参数必须给，所以不能带 `keys`；其余三个的参数可以省略。
- `sessions.rename` 带参数执行时，先展开该会话所在的项目（`ctx.projects.showInSidebar(projectId)`）和列表（“显示全部”），再进入编辑。
- `F2` 同时绑定到 [projects](../projects/README.md#命令与快捷键) 的 `projects.rename`，两者的可用条件互斥（焦点在会话行还是项目行）。
- `sessions.delete` 带参数的调用方是 [conversation](../conversation/README.md#会话标题栏) 的会话标题栏菜单；`sessions.new` 带 `projectId` 的调用方是 projects 的项目行。
- 本插件执行但不注册的命令：`composer.focus`（[composer](../composer/README.md#命令与快捷键)）。`sessions.new` 与 `sessions.open` 换完位置后执行它，焦点进入输入区；组合里没有 composer 时这个命令不存在，换完位置后焦点不动。
- 回到工作台就是 [shell](../shell/README.md) 的 `ctx.shell.showView("workbench")`；当前已经是工作台时它什么也不做，所以两个命令不先判断视图。命令与快捷键的总表、让路规则在 [commands](../commands/README.md)。

## 状态

### 客户端模型 `ctx.sessions`

数据层对象，在 `src/model.ts`（公开类型在 `src/types.ts`）：不导入 React 和 Cordis，`host`、`settings`、`projects` 与帧的调度从参数进来；`src/service.ts` 的服务类把它接成 `ctx.sessions`（[客户端模型怎样做成服务](../../../docs/cookbook/adding-a-desktop-plugin.md)）。它持有三样东西：会话摘要的列表、当前位置、当前会话的内容。数据以 Host 为准，模型不做乐观更新：只在收到响应或通知后改变。

```ts
// 示意，精确类型以源码为准
type Target =
  | { kind: "session"; sessionId: SessionId }
  | { kind: "new"; projectId: ProjectId | null };

interface SessionsClient {
  // 列表
  readonly listStatus: "loading" | "ready" | "error";
  readonly listError: RpcError | null;
  list(): readonly SessionSummary[];                           // 按最后活动时间倒序
  listByProject(projectId: ProjectId | null): readonly SessionSummary[];
  get(id: SessionId): SessionSummary | undefined;
  hasUnread(id: SessionId): boolean;                           // “有新回复”
  reload(): Promise<void>;                                     // session/list

  // 当前位置
  readonly current: Target | null;                             // 启动恢复完成前是 null
  open(sessionId: SessionId): void;
  openNew(projectId: ProjectId | null): void;
  markRead(sessionId: SessionId): void;                        // 清除单条会话的未读标记
  markAllRead(): void;                                         // 清除全部会话的未读标记

  // 当前会话的内容（current 是会话时）
  readonly view: SessionView | null;
  getItem(sessionId: SessionId, id: ItemId): Item | undefined; // Item 是协议里的条目；条目按会话分开存
  resubscribe(): void;                                         // 订阅失败后的“重试”

  // 写操作
  rename(id: SessionId, title: string): Promise<void>;         // session/rename
  remove(id: SessionId): Promise<boolean>;                        // session/delete
  fork(id: SessionId, turnId: TurnId, cut: "after" | "before"): Promise<SessionId | null>;  // 创建成功返回新会话 ID，取消选择返回 null

  // 可观察的源：@sokami/store 的 Source，三组互不影响
  readonly listSource: Source<readonly SessionSummary[]>;      // 列表
  readonly listStateSource: Source<{ status: "loading" | "ready" | "error"; error: RpcError | null; unread: readonly SessionId[] }>;
  readonly currentSource: Source<{ current: Target | null; view: SessionView | null }>;  // 当前位置与 view 的结构
  itemSource(sessionId: SessionId, id: ItemId): Source<Item | undefined>;  // 一个会话里一个条目的内容；同一对 ID 返回同一个源
}

interface SessionView {
  sessionId: SessionId;
  status: "loading" | "ready" | "error";
  error: RpcError | null;
  seq: number;                        // 内容对应到第几条会话事件
  turns: readonly TurnView[];
  forkedFrom: {                       // 分叉出来的会话：来源、切点，以及前多少个轮次是复制来的
    sessionId: SessionId;
    turnId: TurnId;
    cut: "after" | "before";
    inheritedTurns: number;
  } | null;                           // 不是分叉出来的会话，或内容还没到
  stats: SessionStats | null;         // 全会话性能与用量聚合快照（无活动或未加载时为 null）
}

interface TurnView {                  // 协议里的 Turn，加上界面算出来的两项
  id: TurnId;
  status: "running" | "completed" | "interrupted" | "failed";
  interruptReason?: "user" | "host_shutdown" | "host_restarted";
  retryOf?: TurnId;
  startedAt: number;
  completedAt?: number;
  superseded: boolean;                // 已被之后的重试取代：有另一个轮次的 retryOf 指向它
  itemIds: readonly ItemId[];         // 这个轮次的条目，按产生的先后
}
```

`SessionSummary`、`Turn`、`Item` 是协议里的类型，`RpcError` 是 `@sokami/rpc` 的类型。对象的字段与含义见[会话](../../../docs/subsystems/sessions.md#对象)，精确类型在 [Host sessions](../../host/sessions/README.md) 的协议文件。本插件的界面用到摘要的 `id`、`projectId`、`removedProject`、`title`、`lastActivityAt`、`lastTurn`；`modelId` 与 `reasoning` 由 [models](../models/README.md) 读。

- `projectId`：会话所属的在册项目；会话不属于项目、或它的项目已被移除时为 `null`。
- `removedProject`：`{ id: ProjectId; name: string; path: string } | null`。会话记录的项目已被移除时，是那个项目的 ID 和移除前的名称、路径；其余情况为 `null`。[conversation](../conversation/README.md#会话标题栏) 用它显示旧路径和“已移除”。
- 条目是否还在生成看它有没有 `completedAt`：用户消息一出现就是完整的，助手消息从开始到结束之间没有。模型里不另存一个“正在输出”的标记。
- 各个源是 [`@sokami/store`](../../../packages/store/README.md) 的 `Source`。注册组件时经 `inject` 的 `sources` 交给渲染器，组件得到对应的钩子；`itemSource` 要两个参数，[conversation](../conversation/README.md#状态) 把一个轮次的各个条目合成一个按键取的源再交出去。`apply` 里的代码和别的插件直接读属性与方法（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。
- 条目按会话分开存，读一个条目要给会话 ID 和条目 ID。轮次与条目的 ID 只在一个会话之内唯一：分叉出来的会话带着来源的轮次和条目，ID 与来源的相同（[对象](../../../docs/subsystems/sessions.md#对象)）。两个会话的内容同时在内存里时各有各的一份，放掉其中一个（缓存淘汰、会话被删除、重新连上后清空缓存）不影响另一个。
- `Target` 是位置的类型，由本插件导出，[conversation](../conversation/README.md)、[composer](../composer/README.md)、[models](../models/README.md) 用 `import type` 引用它，不各自再定义一份。

### 列表

- `apply` 里先用 `ctx.host.onNotification` 登记七个通知，再登记 `ctx.host.onConnected(listener)`；监听里调用 `session/list`（即 `reload()`）取回全部会话的摘要，初次读取和每次重连之后的重读是同一条路径（[onConnected](../connection/README.md#onconnected)）。之后靠通知同步：`session/updated` 按 `id` 新增或替换，`session/removed` 按 `id` 删除。
- composer 用 `session/create` 创建会话后调用 `open()`：新会话的摘要已经随 `session/updated` 到达，通知先于那次请求的响应（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）。
- 未读标记：处理 `session/updated` 时，会话不是当前位置、旧摘要的 `lastTurn.status` 是 `running`、新摘要的是 `completed`，就标上；`open()` 时清除。
- 快照不可变：每次变化产生新的数组，没变的摘要保持同一个引用。
- `fork(id, turnId, cut)` 在项目存在工作树会话时打开工作区选择，默认选中来源的当前目录，列出主项目、各工作树的分支与路径和共用会话。分叉使用目标目录当前代码，不复制或重置未提交改动。取消或断线时返回 `null`。只有一个目录时直接分叉。新摘要进入列表后返回会话 ID，由调用方决定是否打开。
- 镜像里的摘要与 Host 发来的只在一种情况下不同：`removedProject` 不为 `null`，而 `ctx.projects.get(removedProject.id)` 还有结果。这时镜像里的摘要是 `projectId` 等于那个 ID、`removedProject` 为 `null`，其余字段照旧；Host 发来的那一份留在模型里。`ctx.projects.listSource` 每次变化时重新判断，项目不在列表里了就换成 Host 发来的那一份。理由：Host 按它的登记解析会话的项目，界面按登记的镜像解析，两者只在 `session/updated` 与 `project/removed` 之间不一致；按镜像解析，列表、当前位置与会话标题栏在这段时间里看到的是同一个状态。`session/list` 的结果、`session/updated` 与 `session/rename` 的响应都走这一步。

### 当前位置

- `current` 是界面上“打开的是什么”的唯一来源：侧栏的选中行、主区显示哪个视图、输入区作用于哪里都读它。
- `open(sessionId)`：设为当前位置，清除它的未读标记，开始订阅；它已经是当前位置时什么也不做。若目标会话是子代理（`kind === "subagent"` 且父会话存在），默认以双栏分屏打开（左侧主窗格展示父会话、右侧分屏窗格展示并聚焦该子代理）；在父子双栏中切到另一条根会话时自动关闭子代理分屏并在主窗格打开目标会话。`openNew(projectId)`：换到“新会话”位置，取消当前的订阅。两者都是同步的：返回时 `current` 已经是新值，`currentSource` 在当前微任务结束时通知一次。
- 当前会话收到 `session/removed`：换到“新会话”位置，项目沿用那个会话摘要里的 `projectId`。
- 当前位置是“新会话”且它的项目被移除：`projectId` 改成 `null`。判断依据是 `ctx.projects` 已加载完（`status` 为 `"ready"`）而 `ctx.projects.get(projectId)` 没有结果；项目列表还在加载时不判断。

### 上次打开的会话

启动时总是恢复上次打开的会话，没有可恢复的会话时显示新会话视图。

恢复在设置（`ctx.settings.status` 为 `"ready"`）和会话列表（`listStatus` 不再是 `"loading"`）都就绪后进行，只做一次，重连之后不再做：

| 条件 | 结果 |
|---|---|
| `view.sessions.lastOpened` 记录的会话还在列表里 | `open()` 它 |
| 没有记录（值为 `null`），或记录的会话已不存在 | `openNew(null)` |
| 会话列表加载失败 | `openNew(null)`，这一次不改写 `view.sessions.lastOpened`；侧栏显示加载失败 |
| 设置读取失败（`ctx.settings.status` 为 `"failed"`） | `openNew(null)`，同样不改写记录 |

- 恢复完成前 `current` 是 `null`，主区不渲染新会话视图也不渲染会话，避免先闪一下新会话视图再跳到上次的会话。
- 恢复完成之后，每次 `current` 变化都把它写进 `view.sessions.lastOpened`：当前位置是会话时写会话 ID，是“新会话”时写 `null`。所以在新会话视图里退出应用，下次启动仍是新会话视图（不使用项目）。
- 列表加载失败时不改写记录：用户点“重试”加载成功后不会自动跳转，但下次启动仍能回到原来的会话。之后用户自己打开一个会话时照常写入。
- 恢复之前用户已经去了别处（列表先到、设置还没到时点了会话行或按了 `Ctrl+N`）：`open()`、`openNew()` 被调用就算恢复已经完成，用户的选择保留并写入记录，设置到达后不再跳转。
- 滚动位置只在本次运行内保持，见 [conversation](../conversation/README.md#滚动与跟随)。

### 订阅

同一时刻只订阅一个会话：当前会话。侧栏里其他会话的状态来自摘要（`session/updated`），不需要订阅。

1. `open()` 时调用 `session/subscribe`，不带 `afterSeq`。本次运行内打开过的会话在内存里留有上一次的 `view`（最多 8 个，按最近打开淘汰）：有的话先显示它（`status` 仍是 `"ready"`）；没有就建立一个 `status: "loading"`、`turns` 为空的 `view`。
2. 响应是 `{ seq, turns: [{ turn, items }], forkedFrom? }`：这个会话到第 `seq` 条事件为止的全部轮次，每个轮次带着它的全部条目，包括正在生成的助手消息条目到此刻为止的内容。用它重建 `view`，整体替换先前显示的那一份，`status` 变为 `"ready"`；`view.forkedFrom` 取响应里的 `forkedFrom`，没有就是 `null`（[分叉](../../../docs/subsystems/sessions.md#分叉)）。通知不改它：一个会话的出处在它建出来时就定了。条目自己不带轮次 ID，它属于哪个轮次由所在的位置给出；`items` 的顺序就是条目产生的先后。
3. 之后的通知按下面的表折叠进 `view`。
4. 离开这个会话（`open()` 别的会话、`openNew()`）时调用 `session/unsubscribe`，不论订阅的响应是否已经返回；`view` 留在内存缓存里。`session/unsubscribe` 失败只记一条警告：`ctx.logger.warn("session unsubscribe failed", { sessionId, error })`；失败原因是 `protocol.connection_closed` 时不记，订阅已经随连接失效。
5. `session/subscribe` 失败：`view.status` 为 `"error"`，`error` 是 `RpcError`；conversation 据此显示加载失败，`resubscribe()` 重新走第 1 步。失败原因是 `protocol.connection_closed` 时不置为 `"error"`：`view` 保持原样，等 `onConnected` 的监听重新订阅。
6. 订阅的响应返回时，发出它的那次 `open()` 已经不是最近一次（当前位置换走过）：丢弃这个响应。同一条连接上的请求按发出的顺序处理，第 4 步的 `session/unsubscribe` 排在它后面，所以 Host 一侧不会留下多余的订阅。

订阅是按连接保存的：Host 重启会建立新的连接，旧订阅随之失效。所以重新订阅写在 `ctx.host.onConnected()` 的同一个监听里，每次连上都执行：`reload()` 列表；当前位置是会话时重新发起 `session/subscribe`（按第 1、2 步，响应整体替换 `view`）；清空内存缓存里其他会话的 `view`。初次连接时 `current` 还是 `null`，后两步没有可做的。断开期间 `open()` 别的会话照常换当前位置，它的 `session/subscribe` 以 `protocol.connection_closed` 失败，按第 5 步等重连。

### 把通知折叠成界面状态

通知按到达顺序逐条处理。会话内容通知在两种情况下直接丢弃：它的会话不是当前会话；当前这次订阅的响应还没有到达，包括正显示着缓存里上一次的 `view` 的时候。Host 保证订阅的响应先于它之后产生的任何通知发出，所以被丢弃的都是响应已经包含的变化。

| 通知 | 对列表 | 对当前会话的 `view` |
|---|---|---|
| `session/updated` | 新增或替换摘要；判断未读标记 | — |
| `session/removed` | 删除摘要、未读标记和缓存的 `view`；是当前会话时换到“新会话”位置 | — |
| `turn/started` | — | 末尾追加通知里的轮次（`running`）。它带 `retryOf` 时，把那个轮次的 `superseded` 置为 `true` |
| `item/started` | — | 在通知的 `turnId` 指的轮次的 `itemIds` 末尾追加条目 ID；通知里的条目进入条目表。用户消息的这条通知带来的已经是完整的条目 |
| `item/delta` | — | 按 `delta.type` 折叠进 `itemId` 指的条目：`text.delta`、`thinking.delta` 把 `text` 追加到第 `index` 个块的末尾，块还不存在时新建一个正文块或思考块；`block.end` 用 `block` 整个替换第 `index` 个块。条目不在表里时丢弃 |
| `item/completed` | — | 用通知里的完整条目替换表里的那一条 |
| `turn/completed` | — | 用通知里的轮次更新 `status`、`interruptReason`、`completedAt` |
| `session/statsUpdated` | — | 更新该会话 `view.stats`（含缓存视图） |

- `turn/started`、`item/started`、`item/completed`、`turn/completed` 带 `seq`：应用之后把 `view.seq` 设为它。不按 `seq` 去重，也不检查它是否连续：一条连接之内订阅的响应与之后的通知恰好衔接，同一条事件引出的几条通知 `seq` 相同（[位置与缺口](../../../docs/subsystems/protocol.md#位置与缺口)）。`item/delta` 不带 `seq`，丢了也不影响最终状态：`item/completed` 带完整内容。
- 不同内容块的增量可能交错到达，按 `index` 归并，不假设顺序。`block.end` 之后这个块不再有增量。
- 重建 `view` 时（订阅的响应），`superseded` 按同样的规则算出：被任何一个轮次的 `retryOf` 指向的轮次是已被取代的。
- 引用稳定：一次折叠只替换发生变化的对象。`item/delta` 只产生那一个条目的新对象，`view`、`turns`、其他条目的引用都不变，所以按条目订阅的组件只有正在输出的那一条重新渲染。
- 发布：结构性变化（轮次或条目的增减、状态变化）在当前微任务结束时经 `currentSource` 通知一次（`notify: "microtask"`）；`item/delta` 引起的条目变化经 `itemSource` 按帧合并（`notify: "frame"`），每帧每个条目最多通知一次。
- 通知的载荷与一次发送的时序见[订阅与通知](../../../docs/subsystems/sessions.md#订阅与通知)。

### 什么存在哪

| 状态 | 位置 |
|---|---|
| 会话的标题、所属项目、模型、轮次与条目 | Host（`sessions_event`、`sessions_summary`），界面只读镜像 |
| 上次打开的会话 | 设置键 `view.sessions.lastOpened`：会话 ID 或 `null`，默认 `null`。本插件在 `apply` 里用 `ctx.settings.define("view.sessions.lastOpened", { schema, default: null })` 声明它，经 `ctx.settings.get()` 读、`ctx.settings.set()` 写 |
| 当前位置、当前会话的 `view`、最近 8 个会话的 `view` 缓存和它们各自的条目、未读标记 | `ctx.sessions`，仅内存 |
| 各列表是否“显示全部”、正在重命名的会话、行下方的错误、删除确认的目标、键盘焦点所在的会话行（`focusedSessionId`，会话行在 `focus` 与 `blur` 时写它，`sessions.rename`、`sessions.delete` 的可用条件读它） | 本插件的视图 store（`@sokami/store` 的 `defineStore`），仅内存 |

通知的登记、`onConnected` 的监听、对 `ctx.projects` 与当前位置的订阅都经 `ctx.effect()` 或返回撤销函数的登记接口注册，插件卸载时撤销，并对当前会话调用 `session/unsubscribe`。

## 配置

无。列表默认显示的行数（5）和 `view` 缓存的个数（8）是源码里的常量。

## 验证过的行为

数据层有测试（见[测试](#测试)，49 条）。在构建后的应用里经调试协议看过的（v0.1.0 W07，空数据库）：

- 启动后侧栏顶部是“新会话”按钮，当前位置是“新会话”，按钮为选中样式（`aria-current="page"`）；键位 `Ctrl` `N` 在按钮获得键盘焦点时显示，平时不显示。
- “会话”分组显示标题和“发出第一条消息后，会话会出现在这里。”；没有项目时不渲染任何项目下的列表。
- `Ctrl+N`、在按钮上按 `Enter`：当前位置不变，没有报错。
- 主进程与 Host 的日志里没有警告和错误，应用正常退出。

有会话之后看过的（同一项；模型服务是本机的替身：一个按 OpenAI chat completions 的格式、每 30 到 100 毫秒流出 6 个字符的本地 HTTP 服务，不是任何真实服务，它证明不了真实服务的回复）：

- 第一条消息发出后，会话出现在它的项目下面（没有项目时在“会话”分组），是选中样式；标题先是消息的开头，自动标题到达后换掉。
- 行尾的状态：回复进行中是“运行中”；失败后是“失败”；应用或 Host 在回复过程中结束、重开后是“已中断”；离开会话后回复在后台完成是“有新回复”，打开后消失。
- 点会话行打开，焦点进入输入区；点“新会话”时用当前会话的项目。
- 重命名：键盘焦点在行上按 `F2` 进入，`Enter` 确认，焦点回到这一行；在会话标题栏改名后，行上的标题随之变化。
- 从标题栏删除当前会话：确认框是“删除会话“<标题>”？”，确认后这一行消失，主区回到新会话视图。
- 重启：上次打开的是会话时回到它；停在新会话视图时仍是新会话视图。
- 移除一个有会话的项目：会话到了“会话”分组，仍是当前会话。逐次记录侧栏的 DOM 变化与每一帧（约 240Hz 的显示器）：侧栏只变一次，项目行消失与会话出现在“会话”分组在同一次 DOM 变化里，会话标题栏的“已移除”在同一帧出现。按本地的项目列表解析摘要（[列表](#列表)）之前，同样的记录里中间有一帧：项目行还在、下面是“还没有会话”，会话已经在“会话”分组里。
- 从外部结束 Host：列表保留，那一行仍是“运行中”；重新启动后列表重新读出，那一行是“已中断”。

没有检查的：

- 超过 5 个会话时的“显示全部”与“收起”；删除运行中的会话；侧栏里的 `Delete`、`Shift+F10`、行菜单与双击重命名；重命名与删除失败的提示；输入法组字时 `Enter` 不确认；窗口宽度不足 900px 时浮层的收回；启动时有没有先闪一下新会话视图（没有逐帧看）；观感。

## 测试

数据层（模型、视图 store、命令的处理函数）在 `node --test` 里测：`src/model.test.ts` 是客户端模型（35 条），`src/sidebar.test.ts` 是列表显示哪些行、视图 store、命令与错误文案（14 条）。`host`、`settings`、`projects`、`shell` 用假的，帧的调度用测试里手动推进的假实现（[替身](../../../docs/testing.md#替身)）。

| 测什么 | 断言 |
|---|---|
| 列表 | 按最后活动时间倒序；`session/updated` 新增与替换，`session/removed` 删除；没变的摘要是同一个引用；`listStatus` 的变化 |
| 项目被移除 | 项目还在项目列表里时，带 `removedProject` 的摘要仍在项目下面，列表不通知；别的字段的变化照常到达；项目离开列表后摘要是 Host 发来的那一份；`session/list` 的结果同样处理；被删除的会话不再被保留 |
| 未读标记 | 三个条件都成立时才标上；`open()` 与 `session/removed` 清除它 |
| 当前位置 | `open()`、`openNew()` 返回时 `current` 已经是新值；对当前会话再次 `open()` 不发请求；当前会话被删除后换到“新会话”位置并沿用它的 `projectId`；“新会话”位置的项目被移除时 `projectId` 变成 `null`，项目列表还在加载时不判断 |
| 上次打开的会话 | [上次打开的会话](#上次打开的会话)那张表的三行；只恢复一次，重连之后不再做；恢复完成之后 `current` 的每次变化写一次设置；列表加载失败时不改写 |
| 订阅 | 响应重建 `view`；有缓存时先显示缓存；离开时发 `session/unsubscribe`；过期的响应被丢弃；失败时 `status` 是 `"error"`，`protocol.connection_closed` 时保持原样；缓存最多 8 个、按最近打开淘汰；重新连上后重新订阅并清空其他会话的缓存；两个会话里 ID 相同的条目各是各的，放掉一个会话的内容不影响另一个；`forkedFrom` 取自响应，自己的轮次到来、从缓存显示、刷新失败时都留着 |
| 通知的折叠 | [折叠表](#把通知折叠成界面状态)的每一行；订阅的响应到达之前、以及不属于当前会话的内容通知被丢弃；交错的增量按 `index` 归并；`block.end` 替换整个块；`superseded` 的计算（通知与重建两条路径结果相同）；`item/delta` 只换那一个条目的对象，`view`、`turns` 与其他条目的引用不变 |
| 发布 | 结构性变化在一个微任务里只通知一次；同一帧里一个条目的多次增量只通知一次 |
| 写操作 | `rename()`、`remove()`、`fork()` 失败时以原来的错误拒绝，镜像不变；`fork()` 在响应到达后才把新会话放进列表，兑现的是它的 ID，当前位置不变，通知先到时响应不再引起变化 |
| 列表的行 | 默认 5 行加上运行中、当前与正在重命名的会话；“显示全部”的数目与“收起”；行尾状态的优先顺序；删除后焦点的去处 |
| 视图 store | 每个操作的结果；值没变时不通知；会话被删除时清掉指向它的各项 |
| 命令 | 四个命令的可用条件；`sessions.new` 取项目的三种情况；在设置视图里执行 `sessions.new`、`sessions.open` 时先回到工作台 |
| 错误文案的映射 | 重命名与删除：`data.code` 得到的词典键与是否带“详情” |

界面靠实际操作检查（[界面的人工检查](../../../docs/testing.md#界面的人工检查)）：

- “新会话”按钮与 `Ctrl+N`；点会话行打开；当前会话的行是选中样式。
- 重命名：`F2`、`Enter`、`Esc`、失焦；输入法组字时 `Enter` 不确认；自动标题在编辑期间到达时 Input 不变。
- 删除：空闲的会话与运行中的会话各一次；删除当前会话后回到新会话视图；焦点落在下一行。
- 超过 5 个会话时的“显示全部”与“收起”；当前会话与运行中的会话即使排在后面也显示。
- 回复在后台完成时出现“有新回复”，打开后消失。
- 重启后回到上次打开的会话；在新会话视图里退出，重启后仍是新会话视图；启动时没有先闪一下新会话视图。
- 只用键盘：“会话”分组里的方向键、`Home`、`End`、`Shift+F10`、`Delete`；项目树里 `Tab` 落在当前会话的行。
- 在任务管理器里结束 Host：列表保留，写操作禁用；重新启动后列表与当前会话重新读出。
- 窗口宽度不足 900px：点会话行或“新会话”后侧栏浮层收回。

## 限制与后续

- 每次打开会话都取完整的内容，不用 `session/subscribe` 的 `afterSeq` 做增量。会话很长时切换会变慢，与[长会话](../conversation/README.md)一起处理。
- 不检测通知的缺失：同一条连接上的消息有序且不丢，连接断开后一律重新订阅。
- 侧栏只展示活跃根会话（支持置顶与标签筛选），不展示归档分组和子智能体子会话；归档会话统一在「设置 → 归档会话」（`settings.page`，`key: "archived"`，`order: 36`）中按归档时间倒序检索、打开查看、恢复到侧栏或永久删除，子智能体通过父会话对话流、总览卡片和右侧工作台「子智能体」标签页查看。侧栏不支持手动排序、会话不能在项目之间移动；分叉出来的会话是普通的一行。
- “有新回复”标记不持久化，也不同步到 Host。
- 只有一个窗口。多个窗口同时打开同一个会话时的当前位置与未读，留到支持多窗口时设计。

### v0.2 起

- 会话行增加“等待确认”状态，优先级在“运行中”之前。它从等待中的确认请求派生，不是会话摘要的字段，见[确认与权限](../../../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md#界面与流程)。
- 新的条目类型（工具调用与结果）沿用同样的折叠规则；队列的状态并入 `view`，见[工具与 Agent 循环](../../../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)。
