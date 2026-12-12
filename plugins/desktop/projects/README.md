# @sokami/desktop-projects

侧栏里的项目分组：列出项目、添加项目、项目菜单、文件夹丢失时的警告，并提供项目的客户端模型 `ctx.projects`。项目下面的会话列表不归它管，由 [sessions](../sessions/README.md) 注册到它声明的插槽里。

- 依赖的服务：`host`（[connection](../connection/README.md)）、`slots`、`i18n`、`commands`、`native`、`settings`。
- 消费的 Host 协议：[`@sokami/host-projects`](../../host/projects/README.md) 的 `project/list`、`project/add`、`project/rename`、`project/relocate`、`project/remove`，通知 `project/updated`、`project/removed`。只 `import type` 它的 `./protocol`。
- 项目是什么见[术语表](../../../docs/glossary.md)；侧栏容器的尺寸与滚动见 [shell](../shell/README.md)；交互与文案的通用规则见[交互](../../../docs/design/interaction.md)和[文案](../../../docs/design/copy.md)。

## 界面

项目分组是侧栏 `workbench.sidebar.section` 里的第一个分组（`order: 10`），没有分组标题。每个项目一组，最后一行是“添加项目”。

```text
▾ sokami                 ＋ ⋯     ← 项目行（悬停或聚焦时行尾出现两个按钮）
    （projects.group.sessions：这个项目的会话）
▸ notes  ⚠                        ← 折叠；文件夹丢失
＋ 添加项目
```

### 项目行

| 部分 | 内容 |
|---|---|
| 展开箭头 | 16px 图标，展开时朝下，折叠时朝右 |
| 名称 | 项目的显示名，单行，超出截断。Tooltip 显示文件夹的完整路径（同名项目靠它区分） |
| 警告图标 | 仅文件夹丢失时显示，`--warning`，紧跟名称，始终可见 |
| 行尾按钮 | “在此项目新建会话”（加号）、“更多”（省略号）。两个都是 `ghost` 的图标 Button，带 Tooltip 和可访问名称 |

- 行高 32px，与会话行一致。项目行没有“选中”状态，只有悬停、按下、键盘焦点。
- 行尾按钮在这些情况下显示：指针悬停在行上、键盘焦点在行内、该行的菜单开着、设备不支持悬停。显示与否不改变行的宽度和名称的截断位置（按钮区域始终占位）。
- 项目按添加时间升序排列，新添加的在最后，紧挨“添加项目”。v0.1 不支持手动排序。

| 操作 | 结果 |
|---|---|
| 点项目行（按钮以外的位置） | 折叠或展开该组，立即生效，不等 Host（[折叠状态](#折叠状态)）。展开时渲染 `projects.group.sessions`，折叠时不渲染 |
| 点“在此项目新建会话” | 执行命令 `sessions.new`，参数 `{ projectId }`。该命令没有注册时不显示这个按钮 |
| 点“更多”、在项目行上右键、聚焦时按 `Shift+F10` 或菜单键 | 打开项目菜单。三个入口的菜单项相同（DropdownMenu 与 ContextMenu 共用一份菜单项定义） |
| 聚焦时按 `F2`，或从项目菜单选“重命名” | 就地重命名 |

折叠状态按项目保存在设置键 `view.projects.collapsed`（见[折叠状态](#折叠状态)），重启后保持。新添加的项目是展开的。

项目行不用双击进入重命名：单击已经是折叠与展开，双击会先让这一组折叠再展开，然后才进入编辑。

### 项目菜单

| 菜单项 | 命令 | 结果 |
|---|---|---|
| 在此项目新建会话 | `sessions.new` | 同行尾按钮 |
| 重命名（右侧显示 `F2`） | `projects.rename` | 就地重命名 |
| 在文件管理器中显示 | `projects.reveal` | 调用 `ctx.native.shell.showItemInFolder(path)`，在系统的文件管理器里显示这个文件夹；文件管理器的窗口出现在前台，Sokami 里没有别的变化。文件夹丢失时禁用。调用被拒绝时，在项目行下方显示“无法在文件管理器中显示这个文件夹。”（带关闭按钮的 `RowError`）。调用之后模型重新读一次项目列表：文件夹刚被移走而状态还没刷新时，系统不会打开任何窗口，这次读取让项目行随即出现警告图标 |
| 重新定位… | `projects.relocate` | 选择新的文件夹，把项目指向它 |
| ——（Separator） | | |
| 移除项目（危险项） | `projects.remove` | 弹窗确认后移除 |

菜单关闭后焦点回到项目行，不论它是从哪个入口打开、怎样关上的。被选中的菜单项在菜单完全关闭之后才执行：重命名的 Input 和移除的确认弹窗要自己拿焦点，菜单还在关闭时执行，焦点会被菜单归还的那一下抢走（实测过：Input 一出现就失焦并退出）。

### 添加项目

点“添加项目”行执行命令 `projects.add`，它调用 `ctx.projects.pickAndAdd()`：

1. 调用 `ctx.native.dialog.pickFolder({ title })` 打开系统的选择文件夹对话框（接口见 [native](../native/README.md)），对话框标题“选择项目文件夹”。用户取消（结果是 `null`）时什么也不发生。
2. 用选定的路径调用 `project/add`。请求超过 300ms 时，“添加项目”行的图标换成 Spinner，行不可再次触发。Host 对路径的检查有时限（[Host projects](../../host/projects/README.md#配置) 的 `folderCheckTimeoutMs`，默认 3 秒）：文件夹在一个不响应的网络盘上时，请求到时以 `project.path_inaccessible` 失败，不会一直等下去。
3. 成功：项目出现在列表末尾并展开，滚动到可见，键盘焦点移到它的项目行。

别的插件（[conversation](../conversation/README.md#新会话视图) 的项目选择器）直接调用 `ctx.projects.pickAndAdd()`：侧栏同样展开并滚动到新项目，但焦点留在调用方，失败由调用方显示，文件夹已经是项目时也不由本插件提示。下面三条说的是经命令 `projects.add` 发起的情况。

- 选的文件夹已经是一个项目：Host 返回已有的那个项目（响应里 `created` 为 `false`），不重复添加。界面展开它、滚动到可见、把焦点移到它的项目行，并用 `toast`（`@sokami/ui-desktop/components/sonner`）提示“这个文件夹已经添加过。”。同一个文件夹的判定（大小写、末尾分隔符、符号链接）在 [Host projects](../../host/projects/README.md)。
- 之前移除过的文件夹可以再次添加：得到的是一个新项目，原来那个项目的会话留在[“会话”分组](../sessions/README.md#会话列表)，不回到它名下。
- 失败：在“添加项目”行下方显示一行错误（带关闭按钮的 `RowError`：给它 `onDismiss`），保留到用户关闭或下一次添加成功。焦点留在“添加项目”行，可以直接再试。文案按 `data.code` 取：

| `data.code` | 文案 |
|---|---|
| `project.path_not_found`、`project.path_not_directory` | “无法添加：找不到这个文件夹。” |
| `project.path_inaccessible`（没有权限、其他系统错误，或检查超时） | “无法添加：无法访问这个文件夹。”加“详情” |
| 其他（包括 `project.path_invalid`） | “无法添加项目。”加“详情”（可展开、可复制的原始错误） |

Host 的 `project.*` 错误码以 [Host projects](../../host/projects/README.md) 的协议一节为准；本文各表里没有单独文案的码都走“其他”。`protocol.connection_closed` 不走“其他”，它在各个操作里的处理见[列表的状态](#列表的状态)。行下方的错误是 `@sokami/ui-desktop/composed/row-error` 的 `RowError`，“详情”是 `@sokami/ui-desktop/composed/details` 的 `Details`，排在错误文字的下方，`text` 是原始错误文本。

### 重命名

项目名默认是文件夹名。改名只改显示名，不动磁盘上的文件夹。

- 进入：名称变成 Input，内容是当前名称并全选。Input 的 `maxLength` 是 100，即 Host `projects` 的 `ProjectLimits.nameMaxLength`；本插件只能 `import type`，所以写一个用 `ProjectLimits["nameMaxLength"]` 标注类型的字面量，两端不一致时类型检查报错。
- `Enter` 确认，`Esc` 取消，失焦确认。输入法组字时 `Enter` 交给输入法，不确认。
- 确认时去掉首尾空白。结果为空或与原名相同：直接退出，不发请求。
- 确认后调用 `ctx.projects.rename()`（`project/rename`）。请求返回前 Input 只读；成功后名称以 `project/updated` 带来的值为准。
- 失败：Input 保持打开、内容保留，描边变 `--destructive`，行下方一行错误（`RowError`，有原始错误时下方加 `Details`）。此时失焦不再自动确认，`Esc` 放弃。请求中与失败是项目行组件自己的状态，不进 store。文案按 `data.code` 取：

| `data.code` | 文案 |
|---|---|
| `project.not_found` | “这个项目已不存在。”；`project/removed` 到达后随项目行一起消失 |
| 其他 | “无法重命名项目。”加“详情” |

改名不带修订号：两处同时改名时后到的生效，结果随 `project/updated` 显示（[并发修改](../../../docs/subsystems/protocol.md#并发修改)）。

### 文件夹丢失

文件夹被移动、删除或所在磁盘不可用时，Host 把项目的 `folderStatus` 报告为 `"missing"`（随 `project/list` 与 `project/updated` 给出，界面不自己探测文件系统）。

- 项目行在名称后显示警告图标，Tooltip 与可访问名称为“找不到文件夹：<路径>”。
- 这个项目的会话照常显示，可以打开、继续对话、新建会话。
- “在文件管理器中显示”禁用。“重新定位…”可用，文件夹没有丢失时它同样可用。
- 窗口重新获得焦点时，模型重新调用一次 `project/list`（[间隔的规则](#客户端模型-ctxprojects)），让在别处移回或移走的文件夹及时反映出来。

重新定位把项目指向另一个文件夹，名称和会话不变：

1. 调用 `ctx.native.dialog.pickFolder({ title })` 打开选择文件夹对话框，标题“选择项目“<名称>”的新位置”。用户取消时什么也不发生。
2. 用选定的路径调用 `ctx.projects.relocate()`（`project/relocate`）。请求超过 300ms 时，项目行的警告图标位置显示 Spinner。路径检查的时限同添加。
3. 成功：`folderStatus` 变为 `"available"`，警告消失，焦点回到项目行。

重新定位的失败显示在项目行下方（与添加失败相同的带关闭按钮的 `RowError`），保留到用户关闭或下一次重新定位成功。一个项目行下方同一时刻只有一条错误：新的一条（重新定位或“在文件管理器中显示”的失败）替换旧的。

| `data.code` | 文案 |
|---|---|
| `project.path_in_use` | “这个文件夹已经是项目“<名称>”。”，名称取自 `details.projectId` 指的项目；镜像里找不到它时是“这个文件夹已经是另一个项目。” |
| `project.path_not_found`、`project.path_not_directory`、`project.path_inaccessible`、`project.path_invalid` | “无法使用这个文件夹。”加“详情” |
| `project.not_found` | “这个项目已不存在。” |
| 其他 | “无法重新定位项目。”加“详情” |

### 移除项目

移除只取消项目在 Sokami 里的登记：不动磁盘上的任何文件，它的会话全部保留。

AlertDialog 确认，默认焦点在“取消”。

| 部分 | 文案 |
|---|---|
| 标题 | “移除项目“<名称>”？” |
| 正文 | “只从 Sokami 中移除，不会删除磁盘上的文件。这个项目的会话会移到“会话”分组。” |
| 按钮 | “取消”“移除项目”（`destructive`） |

- 移除项目前检查所有桌面窗口中受影响的未保存文件。取消、保存冲突或窗口未确认时 `remove` 返回 `false`，不向 Host 发送删除请求。
- 确认后调用 `ctx.projects.remove()`（`project/remove`）。请求期间“移除项目”按钮显示 Spinner，两个按钮都不可点，`Esc` 和点遮罩不关闭弹窗。对哪个项目开着弹窗记在视图 store 的 `removingId`；请求中与失败是弹窗组件自己的状态。
- 成功：弹窗关闭，项目组从侧栏消失，焦点移到下一个项目行；它是最后一个时移到上一个项目行；一个项目也不剩时移到“添加项目”行。
- 取消（“取消”按钮或 `Esc`）：弹窗关闭，焦点回到这个项目的项目行。
- 它的会话移到[“会话”分组](../sessions/README.md#会话列表)，由 [sessions](../sessions/README.md) 随 `session/updated` 完成。Host 先发每个受影响会话的 `session/updated`（带 `removedProject`），再发 `project/removed`，两者都在 `project/remove` 的响应之前，[sessions](../sessions/README.md#会话列表) 在项目还在本插件的列表里时仍把这些会话画在它下面，项目从列表里消失的那一次更新里才把它们画进“会话”分组：侧栏只变一次，中间没有会话哪里都不在、或者项目下面空着的一帧。打开其中的会话时，[会话标题栏](../conversation/README.md#会话标题栏)在原来显示项目名的位置显示旧路径和“已移除”。正在运行的轮次不受影响。
- 当前位置是这个项目的“新会话”时，sessions 把它改成不使用项目；输入区里没发送的文字怎么处理见 [composer 的草稿](../composer/README.md#草稿)。
- 这个项目的折叠状态从 `view.projects.collapsed` 里去掉。
- 失败：弹窗保持打开，正文下方显示“无法移除项目。”加“详情”，按钮恢复可点。`data.code` 是 `project.not_found` 时当作成功处理：项目已经被移除。
- 移除不能撤销，但可以把同一个文件夹再添加回来：得到的是一个新项目，原来的会话不回到它名下。

### 列表的状态

| 状态 | 显示 |
|---|---|
| 加载中：`ctx.projects.status` 是 `"loading"`，或保存的折叠状态还没有到（视图 store 的 `collapsedLoaded` 为 `false`） | 300ms 内不显示任何东西；之后在分组位置显示一行 Spinner 加“正在加载项目…”。两样到齐之后才画项目组，所以不会出现先全部展开、随即折叠的一下 |
| 加载失败 | 一行“无法加载项目。”加“重试”按钮（重新调用 `project/list`）和“详情” |
| 没有项目 | 只有“添加项目”行，下方一行说明（12px，`--muted-foreground`）：“把一个文件夹添加为项目，相关的会话会归在它下面。” |
| 有项目 | 项目组加“添加项目”行，不显示说明 |
| 与 Host 的连接断开（`ctx.host.connection` 的 `state` 不是 `connected`） | 列表保留断开前的内容，折叠、展开照常（这期间的折叠状态留在内存里，下一次改动时再保存）；发起写操作的控件禁用：“添加项目”行，菜单里的“重命名”“重新定位…”“移除项目”，以及 `F2`。“添加项目”行悬停或聚焦时提示“与后台进程的连接已断开”；菜单项不另加说明，原因由 [shell](../shell/README.md) 的断开提示条给出。“在文件管理器中显示”不受影响；“在此项目新建会话”随 `sessions.new` 的可用条件。重连后 `onConnected` 的监听重新调用 `project/list` |

请求途中连接断开时，请求以 `protocol.connection_closed` 拒绝。这个错误码不显示各节表里的错误文案（全局的断开提示条归 [shell](../shell/README.md)），只结束进行中的状态：“添加项目”行与项目行的 Spinner 消失；重命名的 Input 保持打开、内容保留、不标红；移除的弹窗保持打开，“移除项目”按钮禁用到重连。请求不重发，这次操作是否生效以重连后 `project/list` 读到的为准：项目已经不在列表里时，它的行与开着的弹窗一起消失。

某个项目下没有会话时的“还没有会话”由 [sessions](../sessions/README.md#列表的状态) 在插槽里显示。

### 键盘

项目分组是一个 Tab 停靠点，语义是树（`role="tree"`）：项目行是带 `aria-expanded` 的 `treeitem`，插槽内容是 `group`，里面的会话行也是 `treeitem`。方向键处理挂在树的容器上，按 DOM 顺序在可见的 `treeitem` 之间移动焦点，所以不需要知道插槽里是谁渲染的。树的可访问名称是“项目”。

树与插槽里的行之间有三条约定，项目行和 [sessions](../sessions/README.md#键盘) 的会话行都照做：

- 每个 `treeitem` 自己写 `tabindex="-1"`，不参与 Tab 顺序；树的容器是 Tab 停靠点（`tabindex="0"`）。
- 容器获得焦点时立即把焦点转给目标行：带 `aria-current="true"` 的 `treeitem`，没有就是第一个项目行。焦点在树内期间容器的 `tabindex` 是 `-1`，所以 `Shift+Tab` 能离开这棵树；焦点离开后恢复成 `0`。
- 当前会话的会话行带 `aria-current="true"`，由 sessions 设置；项目行不带。树不认识会话，只认这个属性。

| 键 | 焦点在项目行 | 焦点在会话行 |
|---|---|---|
| `Tab` 进入 | 落在当前会话所在的行；当前会话不在任何项目里时落在第一个项目行 | — |
| `↑` `↓` | 上一个、下一个可见的行（跨项目行与会话行） | 同左 |
| `→` | 折叠时展开；已展开时移到第一个会话行 | — |
| `←` | 展开时折叠 | 移到所属的项目行 |
| `Home` `End` | 第一个、最后一个可见的行 | 同左 |
| `Enter` `Space` | 折叠或展开 | 由 sessions 处理（打开会话） |
| `F2` | 重命名 | 由 sessions 处理 |
| `Shift+F10`、菜单键 | 打开项目菜单 | 由 sessions 处理 |

行尾的“更多”按钮不是 Tab 停靠点（`tabindex="-1"`）：键盘用 `Shift+F10` 打开同一份菜单。“添加项目”行在树之后，是独立的 Tab 停靠点，`Enter` 或 `Space` 触发。移除项目没有快捷键，只能从项目菜单进入。

### 窄窗

侧栏的宽度、收起和窄窗（窗口宽度不足 900px）下变成浮层的规则在 [shell](../shell/README.md)。本插件在自己的区域内：

- 项目行不换行：名称在行内截断，警告图标和行尾两个按钮的位置不收缩。
- 行下方的错误（添加、重命名、重新定位）按侧栏宽度折行，不截断。
- 侧栏以浮层显示时，点“在此项目新建会话”之后调用 `workbench.sidebar.section` 给的 `dismissSidebar()`，浮层收回（同[会话行](../sessions/README.md#窄窗)）；折叠展开、打开项目菜单、重命名、选择文件夹不收回浮层。本插件不读 `ctx.shell`，也不自己判断窄窗：侧栏不是打开着的浮层时 `dismissSidebar()` 什么也不做。
- 最小窗口 720×480 下，项目分组连同“添加项目”行在侧栏的滚动区域里一起滚动。

### 文案

词典在 `src/locales/zh-CN.ts`，在 `apply` 的开头注册。“详情”“复制”不在这里：它们由 [`UiProvider`](../../../packages/ui-desktop/README.md#uiprovider) 给。

| 键 | 文案 | 用在哪 |
|---|---|---|
| `projects.sidebar.label` | 项目 | 树的可访问名称 |
| `projects.sidebar.add` | 添加项目 | “添加项目”行 |
| `projects.sidebar.emptyHint` | 把一个文件夹添加为项目，相关的会话会归在它下面。 | 没有项目时的说明 |
| `projects.sidebar.loading` | 正在加载项目… | 加载中 |
| `projects.sidebar.loadFailed` | 无法加载项目。 | 加载失败 |
| `projects.sidebar.retry` | 重试 | 加载失败时的按钮 |
| `projects.sidebar.disconnected` | 与后台进程的连接已断开 | 断开时“添加项目”行的提示 |
| `projects.row.newSession` | 在此项目新建会话 | 行尾按钮的提示与可访问名称；菜单项 |
| `projects.row.more` | 更多操作 | “更多”按钮的提示与可访问名称 |
| `projects.row.folderMissing` | 找不到文件夹：{path} | 警告图标的提示与可访问名称 |
| `projects.row.dismissError` | 关闭 | 行下方错误的关闭按钮 |
| `projects.menu.rename` | 重命名 | 菜单项 |
| `projects.menu.reveal` | 在文件管理器中显示 | 菜单项 |
| `projects.menu.relocate` | 重新定位… | 菜单项 |
| `projects.menu.remove` | 移除项目 | 菜单项 |
| `projects.command.add` | 添加项目 | 命令的标题 |
| `projects.command.rename` | 重命名项目 | 命令的标题 |
| `projects.command.reveal` | 在文件管理器中显示 | 命令的标题 |
| `projects.command.relocate` | 重新定位项目 | 命令的标题 |
| `projects.command.remove` | 移除项目 | 命令的标题 |
| `projects.add.dialogTitle` | 选择项目文件夹 | 选择文件夹对话框的标题 |
| `projects.add.exists` | 这个文件夹已经添加过。 | toast |
| `projects.add.notFound` | 无法添加：找不到这个文件夹。 | 添加失败 |
| `projects.add.inaccessible` | 无法添加：无法访问这个文件夹。 | 添加失败 |
| `projects.add.failed` | 无法添加项目。 | 添加失败 |
| `projects.rename.label` | 项目名称 | 重命名 Input 的可访问名称 |
| `projects.rename.failed` | 无法重命名项目。 | 重命名失败 |
| `projects.relocate.dialogTitle` | 选择项目“{name}”的新位置 | 选择文件夹对话框的标题 |
| `projects.relocate.inUse` | 这个文件夹已经是项目“{name}”。 | 重新定位失败 |
| `projects.relocate.inUseUnknown` | 这个文件夹已经是另一个项目。 | 重新定位失败 |
| `projects.relocate.pathFailed` | 无法使用这个文件夹。 | 重新定位失败 |
| `projects.relocate.failed` | 无法重新定位项目。 | 重新定位失败 |
| `projects.reveal.failed` | 无法在文件管理器中显示这个文件夹。 | “在文件管理器中显示”失败 |
| `projects.remove.title` | 移除项目“{name}”？ | 确认弹窗的标题 |
| `projects.remove.body` | 只从 Sokami 中移除，不会删除磁盘上的文件。这个项目的会话会移到“会话”分组。 | 确认弹窗的正文 |
| `projects.remove.cancel` | 取消 | 确认弹窗的按钮 |
| `projects.remove.confirm` | 移除项目 | 确认弹窗的按钮 |
| `projects.remove.failed` | 无法移除项目。 | 移除失败 |
| `projects.error.notFound` | 这个项目已不存在。 | 重命名、重新定位时项目已被移除 |

## 插槽

声明：

| 插槽 | 基数 | 位置 | 给子项的数据 |
|---|---|---|---|
| `projects.group.sessions` | 单个 | 每个展开的项目行下方 | `{ projectId: ProjectId; dismissSidebar: () => void }` |

它写在项目分组注册项的 `children` 里，类型登记在 `SlotMap`。`dismissSidebar` 是本插件从 `workbench.sidebar.section` 收到的那个函数，原样传下去：侧栏是浮层时，注册者在用户选定一项（打开会话）之后调用它。没有注册者时项目行下方什么也不渲染，折叠与展开照常工作。

注册：

| 插槽 | 内容 | 注册项 |
|---|---|---|
| `workbench.sidebar.section` | 项目分组（全部项目组加“添加项目”行） | `id: "projects"`，`order: 10` |

插槽的模型见[桌面 GUI](../../../docs/subsystems/desktop-gui.md)。

## 命令与快捷键

| 命令 | 标题 | 参数 | 默认快捷键 | 可用条件 | 动作 |
|---|---|---|---|---|---|
| `projects.add` | 添加项目 | — | 无 | 已连接 Host，且没有添加正在进行 | 选择文件夹并添加 |
| `projects.rename` | 重命名项目 | `{ projectId? }` | `F2` | 已连接 Host；不带参数时还要求键盘焦点在项目行上（视图 store 的 `focusedProjectId` 不是 `null`），并作用于那一行 | 进入就地重命名 |
| `projects.reveal` | 在文件管理器中显示 | `{ projectId }` | 无 | 文件夹没有丢失 | 在文件管理器中显示 |
| `projects.relocate` | 重新定位项目 | `{ projectId }` | 无 | 已连接 Host | 选择文件夹并重新定位 |
| `projects.remove` | 移除项目 | `{ projectId }` | 无 | 已连接 Host | 打开移除确认 |

- “已连接 Host”即 `ctx.host.connection` 的快照里 `state` 是 `"connected"`。
- 参数类型用声明合并登记在 [commands](../commands/README.md#commandmap) 的 `CommandMap`，写在本插件的 `src/commands.ts`；`projects.rename` 的参数可以省略，所以能带 `keys: ["F2"]`。
- `F2` 同时绑定到 [sessions](../sessions/README.md#命令与快捷键) 的 `sessions.rename`，两者的可用条件互斥（焦点在项目行还是会话行）。两个插件用同一种判断：各自的视图 store 里记着键盘焦点所在的行（本插件是 `focusedProjectId`），行在 `focus` 与 `blur` 时写它，命令的 `watch` 里有这个 store。
- 命令的处理函数在 React 之外，它要界面做的事都经视图 store 传过去（[视图 store](#视图-store)）：进入重命名、打开移除确认、行下方的错误、滚动与焦点。
- 标题是命令的全称；项目菜单里的菜单项用[项目菜单](#项目菜单)表里的短写法。
- 本插件执行但不注册的命令：`sessions.new`（sessions）。它的参数类型登记在桌面 `sessions` 的 `src/commands.ts`。本插件读 `ctx.commands.state("sessions.new")` 的 `registered`：组合里没有 sessions 时，“在此项目新建会话”的行尾按钮和菜单项都不出现。命令与快捷键的总表在 [commands](../commands/README.md)。

## 状态

数据层的文件都不导入 React：`src/model.ts` 是客户端模型，也不导入 Cordis，`host`、`native` 从参数进来；`src/view-store.ts` 是视图 store；`src/settings.ts` 是折叠状态的保存；`src/commands.ts` 是五个命令的可用条件和处理函数，以及项目行与移除弹窗各自等待的那两次请求（`submitRename`、`confirmRemove`）；`src/errors.ts` 把失败的请求映射成文案。`src/service.ts` 的服务类把模型和视图 store 接成 `ctx.projects`（[客户端模型怎样做成服务](../../../docs/cookbook/adding-a-desktop-plugin.md)）。

### 客户端模型 `ctx.projects`

项目列表在界面一侧的镜像。数据以 Host 为准：模型不做乐观更新，只在收到响应或通知后改变。

```ts
// 示意
interface ProjectsClient {
  readonly status: "loading" | "ready" | "error";
  readonly error: RpcError | null;                 // status 为 error 时
  readonly adding: boolean;                        // pickAndAdd() 进行中
  list(): readonly Project[];                      // 按 createdAt 升序
  get(id: ProjectId): Project | undefined;
  readonly listSource: Source<readonly Project[]>; // list() 的可观察形式
  readonly stateSource: Source<{ status: "loading" | "ready" | "error"; error: RpcError | null; adding: boolean }>;

  reload(): Promise<void>;                         // project/list；自己接住失败，不拒绝
  add(path: string): Promise<{ project: Project; created: boolean }>;
  pickAndAdd(): Promise<{ project: Project; created: boolean } | null>;  // 选文件夹再 add；用户取消时为 null
  rename(id: ProjectId, name: string): Promise<void>;
  relocate(id: ProjectId, path: string): Promise<void>;
  remove(id: ProjectId): Promise<boolean>;
  showInSidebar(id: ProjectId, options?: { focus?: boolean }): void;     // 展开它并滚动到可见；由服务类实现，写视图 store
}
```

- `Project` 是 Host 协议里的类型。界面用到它的 `id`、`name`、`path`、`folderStatus`（`"available"` 或 `"missing"`）、`createdAt`。
- `listSource`、`stateSource` 是 [`@sokami/store`](../../../packages/store/README.md) 的 `Source`。注册组件时经 `inject` 的 `sources` 交给渲染器，组件得到对应的钩子；`apply` 里的代码和别的插件直接读属性与方法（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。
- 镜像里只有在册的项目：`project/list` 不返回已移除的项目，本模型的 `get()` 对已移除的项目返回 `undefined`。已移除项目的名称和路径由会话摘要的 `removedProject` 带给界面，不经本模型。
- `apply` 里先用 `ctx.host.onNotification` 登记 `project/updated`、`project/removed`，再登记 `ctx.host.onConnected(listener)`；监听里调用 `project/list`（即 `reload()`），初次读取和每次重连之后的重读是同一条路径（[onConnected](../connection/README.md#onconnected)）。之后靠通知保持同步：`project/updated` 按 `id` 新增或替换，`project/removed` 按 `id` 删除。方法的响应里带回的项目也按同样的方式并入，所以 `add()` 返回时新项目已经在 `list()` 里；响应和通知先后到达不会产生重复。
- `add()` 的 `created` 取自 `project/add` 的响应：`false` 表示这个文件夹已经是项目，返回的是已有的那个。
- `rename()`、`relocate()` 是单一取值的修改，不带修订号，后到的覆盖先到的。
- 写方法失败时拒绝，错误是 `@sokami/rpc` 的 `RpcError`，由发起操作的界面用 `businessCode(error)` 取 `data.code` 后显示；模型自身不保存操作级的错误。请求不排队、不重发：连接不可用时立即以 `protocol.connection_closed` 拒绝。
- `pickAndAdd()` 进行期间再次调用，返回同一个进行中的结果，不打开第二个对话框。“添加是否进行中”是模型的状态（`adding`），侧栏的 Spinner 读它。模型的 `pickAndAdd()` 兑现出一个项目时（不论 `created`），服务类接着调用 `showInSidebar(project.id)`，不带 `focus`：侧栏展开并滚动到这个项目，焦点留在调用方。
- `showInSidebar()` 不属于模型，由服务类实现，写的是视图 store：把这个项目从 `collapsed` 里去掉，并记下一次待办的滚动（`pendingReveal`）。它不打开收起的侧栏，也不切换顶层视图。调用方是命令 `projects.add`（带 `focus`）、`pickAndAdd()`，以及 [sessions](../sessions/README.md#命令与快捷键) 在对一个折叠着的项目里的会话执行重命名之前。
- 快照不可变：每次变化产生新的数组，没变的项目对象保持同一个引用。
- 通知的订阅、`onConnected` 的监听和窗口焦点的监听经 `ctx.effect()` 或返回撤销函数的登记接口注册，插件卸载时撤销。

`status` 的变化：

| 时刻 | `status` |
|---|---|
| 插件启动 | `"loading"` |
| 一次 `project/list` 成功 | `"ready"`，此后不再离开 |
| 还没有成功过时，一次 `project/list` 失败，原因不是连接结束 | `"error"`，`error` 是这次的 `RpcError` |
| 还没有成功过时，重新读取开始（“重试”，或重新连上） | `"loading"` |

- `reload()` 自己接住失败，返回的 Promise 不拒绝。原因是 `protocol.connection_closed` 时什么也不改，等下一次重新连上。
- 已经 `"ready"` 之后的重读（重新连上、窗口重新获得焦点、“在文件管理器中显示”之后）不改 `status`，列表在请求期间保持原样，所以切回窗口时列表不闪。这种重读失败时保留原有的列表，记一条 `warn`（`project list reload failed`，带错误码）。
- 同一时刻只采用最近一次读取的结果：较早发出的读取后到时丢弃。
- 窗口重新获得焦点时的重读：`apply` 里在 `window` 上监听 `focus` 事件（经 `ctx.effect()`），监听里调用模型的 `reloadIfStale(now)`。距上一次发出 `project/list` 不到 5000 毫秒（常量 `FOCUS_RELOAD_MIN_INTERVAL_MS`）时它不发请求；连接不是 `connected` 时也不发，等 `onConnected` 的监听。`now` 由调用方传入（`performance.now()`），测试里传数字。

别的插件经 `ctx.projects` 使用项目：[conversation](../conversation/README.md) 的新会话视图用它列出可选的项目并添加项目，会话标题栏用它取项目名；[sessions](../sessions/README.md) 用它在“新会话”位置的项目被移除时把位置改成不使用项目（判断依据是 `status` 为 `"ready"` 而 `get()` 没有结果）。

### 视图 store

`src/view-store.ts` 的 `createProjectsViewStore()` 用 `defineStore` 建立，在 `apply` 里创建一次，交给项目分组的那次注册；命令的处理函数直接调用它的操作。只在内存里，重启后回到初值。

| 字段 | 类型 | 初值 | 写它的操作 | 谁调用 |
|---|---|---|---|---|
| `collapsed` | `readonly ProjectId[]`：折叠着的项目 | `[]` | `setCollapsed(id, collapsed)`、`replaceCollapsed(ids)`、`dropProject(id)` | 项目行的点击与方向键；保存的初值到达时；项目被移除时 |
| `collapsedLoaded` | 布尔：保存的折叠状态是否已经应用 | `false` | `replaceCollapsed(ids)`、`markCollapsedLoaded()` 把它置为 `true` | 见[折叠状态](#折叠状态) |
| `focusedProjectId` | `ProjectId` 或 `null`：键盘焦点所在的项目行 | `null` | `setFocusedProject(id)` | 项目行的 `focus` 与 `blur` |
| `renamingId` | `ProjectId` 或 `null` | `null` | `startRename(id)`、`endRename()` | 命令 `projects.rename`；项目行在确认成功或放弃时 |
| `removingId` | `ProjectId` 或 `null`：移除确认对它开着 | `null` | `askRemove(id)`、`closeRemove()` | 命令 `projects.remove`；弹窗在成功或取消时 |
| `relocatingId` | `ProjectId` 或 `null`：重新定位的请求在途 | `null` | `setRelocating(id)` | 命令 `projects.relocate` 的处理函数 |
| `rowErrors` | 以位置为键的对象，值是 `{ message: MessageKey; params?: Record<string, string>; details: string \| null }`。键是项目 ID，或 `"add"`（“添加项目”行） | `{}` | `setRowError(target, error)`、`clearRowError(target)` | 命令 `projects.add`、`projects.relocate`、`projects.reveal` 的处理函数在失败和成功时；关闭按钮 |
| `pendingReveal` | `{ target: ProjectId \| "add"; focus: boolean }` 或 `null`：等界面执行的一次滚动与聚焦 | `null` | `requestReveal(target, focus)`、`consumeReveal()` | `showInSidebar()`；重新定位成功（原项目行，带焦点）；移除成功（下一个项目行，没有则 `"add"`，带焦点）。项目分组在目标行渲染出来之后滚动到它、按 `focus` 聚焦，然后 `consumeReveal()` |

- 每个操作在值没有变化时返回原来的状态，不通知。
- 一个位置只留一条行下方的错误，新的替换旧的。一个项目从镜像里消失时（不论是这个窗口移除的，还是 `project/removed` 或重新读取带来的）`apply` 里对 `listSource` 的监听调用 `dropProject(id)`，同时去掉它的 `collapsed`、`rowErrors` 和指向它的 `renamingId`、`removingId`、`relocatingId`、`focusedProjectId`。
- 不进 store 的：重命名的请求中与失败（项目行组件自己的状态）、移除弹窗的请求中与失败（弹窗组件自己的状态）、“添加是否进行中”（模型的 `adding`）。

### 折叠状态

运行期间以视图 store 的 `collapsed` 为准，设置键 `view.projects.collapsed` 只是给下次启动用的保存：点击之后界面先变，再写设置。做法与 [shell 保存侧栏状态](../shell/README.md#状态)相同。

```ts
// 示意：plugins/desktop/projects/src/settings.ts
declare module "@sokami/contracts" {
  interface SettingValues {
    "view.projects.collapsed": ProjectId[];
  }
}

export const collapsedSchema = z.array(z.custom<ProjectId>((value) => isId("prj", value))).max(1000);
```

1. 声明：`apply` 里 `ctx.settings.define("view.projects.collapsed", { schema: collapsedSchema, default: [] })`。
2. 取初值：这个键的源第一次给出不是 `undefined` 的值时，用户还没有动过折叠就 `replaceCollapsed(值)`；已经动过（设置先前读取失败、后来才读到）就保留用户的并写回去。此后这个键再变化不再应用到界面。
3. 设置读不到时：`ctx.settings.status` 变成 `"failed"` 时调用 `markCollapsedLoaded()`，项目全部按展开显示；之后设置读到了，按第 2 步处理。
4. 保存：`collapsed` 变化后调用一次 `ctx.settings.set()`，写入的是 `collapsed` 里仍在册的项目 ID（`ctx.projects.status` 是 `"ready"` 时才过滤）。第 2 步自己引起的变化不写。

- `set()` 被拒绝时界面不回退，也不提示：原因是 `protocol.connection_closed` 的忽略，其余记一条 `warn`（`project collapse state not saved`，带错误码）。被拒绝的那次不重试，下一次改动时再写。
- 保存的值通不过 schema 时 `ctx.settings` 给出默认值（全部展开）并记 `warn`，本插件不另外校验。
- 项目分组在 `collapsedLoaded` 为 `true` 之前按加载中显示（[列表的状态](#列表的状态)）。

### 什么存在哪

| 状态 | 位置 |
|---|---|
| 项目的名称、路径 | Host（`projects_project` 表），界面只读镜像 |
| 文件夹是否还在 | Host 内存里最近一次检查的结果，随 `project/list` 与 `project/updated` 到达 |
| 各项目是否折叠 | 视图 store 的 `collapsed`；保存在设置键 `view.projects.collapsed` |
| 添加是否进行中 | `ctx.projects.adding`，仅内存 |
| 正在重命名的项目、开着的移除确认、行下方的错误、键盘焦点所在的项目行 | 视图 store，仅内存 |

## 配置

无。

## 验证过的行为

数据层有测试（见[测试](#测试)，24 条）。在构建后的应用里经调试协议操作过的（v0.1.0 W05；选择文件夹的系统对话框由一个脚本用窗口消息填入路径并确认）：

- 添加路径含中文和空格的文件夹：项目出现并展开，焦点在它的项目行；再选同一个文件夹（末尾多一个分隔符）：没有第二个项目，出现“这个文件夹已经添加过。”；取消对话框：什么也不变。
- 重命名：`F2` 进入，Input 里是当前名称；`Enter` 确认；`Esc` 只取消重命名；从菜单进入；点别处失焦确认。重启后名称还在。
- 项目菜单：“更多”按钮、右键、`Shift+F10` 三个入口的菜单项相同；`Esc` 关闭后焦点在项目行。
- 移除：确认弹窗的默认焦点在“取消”；`Esc` 与“取消”关闭后焦点回到项目行；确认后项目消失，磁盘上的文件夹还在，焦点落在相邻的项目行或“添加项目”行；再添加同一个文件夹，名称回到文件夹名。
- 文件夹被改名后窗口重新获得焦点（脚本派发 `focus` 事件，距上次读取超过 5 秒）：出现警告图标，可访问名称是“找不到文件夹：<路径>”，“在文件管理器中显示”禁用；重新定位到另一个项目的文件夹：行下方“这个文件夹已经是项目“gamma”。”；重新定位到新位置：警告与错误消失，焦点回到项目行。
- “在文件管理器中显示”：系统的文件管理器打开了上一级文件夹的窗口。
- 键盘：`Tab` 进入树落在第一个项目行，`↑` `↓` `Home` `End` 移动，`←` 折叠、`→` 展开，`Enter` 与 `Space` 折叠或展开；`Tab` 离开树到“添加项目”行，`Shift+Tab` 回到树里刚才的行，再按一次向上离开。
- 折叠全部项目后重启：从第一个项目行出现起，观察到的状态只有“全部折叠”一种，没有先展开再折叠。
- “在此项目新建会话”（v0.1.0 W07，接本机的替身模型服务）：指针移到项目行上时行尾出现加号按钮，平时不可见；点它之后主区是新会话视图，项目选择器显示这个项目，焦点在文本区；发出消息后会话出现在这个项目下面。右键菜单的第一项是同一个动作。
- 从“更多”菜单里选一项不折叠这个项目（v0.1.0 W07，逐次记录侧栏的 DOM 变化）：选“移除项目”时项目下面的会话列表没有被卸载再挂载。
- 从外部结束 Host：列表保留，折叠与展开照常，“添加项目”行禁用，菜单里“重命名”“重新定位…”“移除项目”禁用、“在文件管理器中显示”可用，`F2` 不进入重命名；重新启动 Host 后恢复。断开期间改的折叠状态没有保存，再次重启后是断开之前保存的值，与[列表的状态](#列表的状态)写的一致。

没有检查的：

- 添加失败的三种文案、重命名失败、加载失败与“重试”、各处超过 300ms 的 Spinner：应用里没有制造出这些情况，只由测试覆盖文案的映射和状态的变化。
- 输入法组字时 `Enter` 不确认；窗口宽度不足 900px 时的各项；Tooltip 的内容；`→` 进入会话行、`←` 回到项目行。
- 观感：行高、悬停时按钮的出现、警告图标的颜色，要人看着窗口确认。

## 测试

数据层不导入 React 与 Cordis，在 `node --test` 里测（`src/projects.test.ts`），`host`、`native`、`settings` 用假的（[替身](../../../docs/testing.md#替身)）。

| 测什么 | 断言 |
|---|---|
| 读取 | `status` 的四种变化；`"ready"` 之后的重读失败保留列表并记 `warn`；`protocol.connection_closed` 什么也不改；较早发出的读取后到时被丢弃 |
| 通知 | `project/updated` 新增与替换，`project/removed` 删除；响应与通知先后到达不产生重复；没变的项目对象是同一个引用 |
| `pickAndAdd()` | 用户取消时返回 `null`、不发请求；进行中再次调用只开一个对话框并共用结果；`adding` 的变化 |
| 写方法 | 失败时以原来的错误拒绝，列表不变；连接不可用时立即拒绝 |
| `reloadIfStale` | 5000 毫秒内不重发；连接不是 `connected` 时不发 |
| 视图 store | 每个操作的结果；值没变时不通知；`dropProject` 清掉的各项 |
| 折叠状态的保存 | 初值应用一次；用户动过之后才到的初值不覆盖并被写回；写入去掉不在册的 ID；`set()` 被拒绝时 store 保留，`protocol.connection_closed` 不记日志 |
| 命令 | 五个命令的可用条件；`projects.add` 的三种结果（新项目、已存在、失败）写进 store 的内容；重新定位与移除成功后的 `pendingReveal` |
| 错误文案的映射 | 添加、重命名、重新定位三张表的每一行：`data.code` 得到的词典键与是否带“详情” |

界面靠实际操作检查（[界面的人工检查](../../../docs/testing.md#界面的人工检查)）：

- 添加一个路径含中文和空格的文件夹；再选同一个文件夹，看到“这个文件夹已经添加过。”，没有第二个项目。
- 把项目的文件夹改名：切回窗口后出现警告图标；“重新定位…”指向新位置后警告消失。
- 重命名：`F2`、`Enter`、`Esc`、失焦；输入法组字时 `Enter` 不确认。
- 移除：确认弹窗的默认焦点在“取消”；移除后焦点落在下一个项目行。
- 只用键盘走完树：方向键、`Home`、`End`、`Shift+F10`；`Tab` 进出这棵树。
- 折叠几个项目后重启，折叠状态保持，启动时没有先展开再折叠的一下。
- 在任务管理器里结束 Host：写操作禁用，折叠与展开照常；重新启动后恢复。
- 窗口宽度不足 900px：侧栏是浮层时各操作照常；行下方的错误按宽度折行。

## 限制与后续

- 项目不能手动排序、不能置顶、不能嵌套显示。
- 一个项目对应一个文件夹；同一个文件夹同一时刻只能登记为一个项目，判定规则在 [Host projects](../../host/projects/README.md)。
- 文件夹是否丢失只在加载列表、窗口重新获得焦点和“在文件管理器中显示”之后刷新，不监听文件系统。
- 移除项目的确认里不写会话数：`projects` 不依赖 `sessions`，拿不到这个数。

### v0.2 起

- 工具需要工作目录。文件夹丢失的项目里能否发起轮次，由那时的 [sessions](../../host/sessions/README.md) 规格决定；项目行的警告文案随之补上后果说明。
