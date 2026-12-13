# @sokami/desktop-composer

桌面插件 `composer` 把输入区注册到 [`conversation.composer`](../conversation/README.md#插槽)，负责文本、附件、引用、草稿、发送、插话、排队和停止。其他插件通过 [`ctx.composer`](src/service.ts) 添加引用，注册斜杠命令或提供新会话的权限选择。

- 依赖桌面服务 `host`、`sessions`、`models`、`shell`、`native`、`settings`、`slots`、`commands`、`i18n`。轮次状态读取 [桌面会话镜像](../sessions/README.md)，模型选择读取 [桌面模型服务](../models/README.md)。
- Host [会话插件](../../host/sessions/README.md) 提供发送与回执、队列、停止和草稿接口。文件候选使用 `reference/*`，附件暂存和读取使用 `resource/*`。插件只从 Host 协议导入类型。
- 发送与停止的跨端语义见[会话](../../../docs/subsystems/sessions.md)。输入法、反馈和视觉规则见[交互](../../../docs/design/interaction.md)、[文案](../../../docs/design/copy.md)和 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)。

发送时若 Host 报告 `resource.not_found` 或 `resource.read_failed`，输入区显示出错附件的文件名或资源 ID，保留草稿供恢复或移除附件后重试。

## 界面

### 结构

```text
  [composer.notice 的各个提示条]                     ← 输入区上方，自上而下
  [待发队列]  [草稿冲突]  [发送、停止错误]

 ┌─ 💻 本机  📁 项目 ▾  [composer.header] ────────┐  ← 顶部附着上下文条（为空时自动隐藏）
┌┴────────────────────────────────────────────────┴┐
│ 输入消息…                                         │ ← shadcn InputGroup + InputGroupTextarea
│                                                  │
│ + 模型名 ▾ 协议 ▾ 思考 ▾ 权限 ▾    [插话或排队] (↑/■) │
└──────────────────────────────────────────────────┘
```

- 输入区占满桌面 `conversation` 提供的内容列。首发切入已建会话时复用同一输入组件。
- 容器使用 shadcn `InputGroup` 的 `card` 样式。上方的上下文条显示父组件传入的 `header` 与 `composer.header` 插槽内容，两者均为空时自动隐藏。
- 控件行在文本区下方。左侧依次放置添加附件按钮与 `composer.controls`，右侧是发送或停止按钮。轮次运行中有可提交的输入时，在停止按钮旁显示“立即发送”或“排队发送”。
- 输入框上方依次显示 `composer.notice`、待发队列、草稿冲突和操作错误。没有内容的区域不占位。

本插件收到的位置（`target`）有两种：一个会话，或“新会话”位置（带一个项目 ID，不使用项目时为空）。下文的“位置”都指它。类型是 [sessions](../sessions/README.md#客户端模型-ctxsessions) 的 `Target`。

### 文本区

- 用 `@sokami/ui-desktop` 的 Textarea，去掉它自己的边框、底色和焦点环。文字 15px／26px（`text-prose`）。占位文字“输入消息…”。可访问名称“消息”。
- 输入区按正文、所有引用及分隔换行的实际拼接长度校验发送和排队。超限后可将引用保存为 `references.md` 附件，上传失败或转换期间引用有改动时保留当前引用。排队编辑等待 Host 确认才退出；失败可继续编辑，消息已经离开队列时仍可复制修改。
- `maxLength` 为 1048576 个 UTF-16 码元。[`INPUT_MAX_LENGTH`](src/entries.ts) 用 Host 的 `SessionLimits["inputTextMaxLength"]` 约束字面量。普通粘贴超过剩余空间时提示有内容未粘贴。模型上下文容量另行计算。
- 文本区从一行开始，随内容自动增高。`docked` 最小高度 28px，`hero` 最小高度 36px。最大高度取 240px 和动态视口高度的 28% 中较小的值，超出后在文本区内滚动。
- 从系统对话框、拖放和剪贴板添加文件或图片时，立即显示准备状态，计入每个位置 20 件的上限。准备期间暂停发送、插话和排队，停止运行仍可用。单件失败提示文件名。成功暂存的资源由保存的草稿保护，确认发送后关联到会话历史。移除附件不影响已发送的消息或其他草稿。
- 粘贴内容达到字符数或行数[阈值](#配置)时优先转为附件。断线或附件数已满时，提示后按普通文本粘贴。上传失败时，输入区容得下完整文本就将它追加回原位置。
- 粘贴附件预览前 16 KiB。展开到输入区时按 UTF-8 字节续读全文。只有在附件仍然存在、未开始发送、全文读取完成且能完整放入文本区时才替换附件。
- 缩略图仅在草稿引用图片时保留，每窗口最多 128 张，Data URL 按每字符 2 字节估算共 8 MiB。返回输入区会重新请求被淘汰的图片预览。
- 关闭拼写检查（`spellCheck={false}`）。`Tab` 移动焦点，不插入制表符。撤销与重做用文本区原生的行为。
- 进入一个位置时（挂载、位置变化）焦点进入文本区，光标在文字末尾。发送被接受后焦点留在文本区。
- 用发送按钮发送或停止（指针或键盘）之后，焦点进入文本区：按下之后按钮多半立即变成不可用（没有内容可发、轮次已停止），没有原因可读的不可用按钮留不住焦点。
- 轮次运行中文本区照常可以输入，用来准备下一条。只有发送请求在途时文本区是只读的（见[发送](#发送)）。

### 发送按钮

[`sendState`](src/send-state.ts) 按以下顺序确定右侧主按钮。外部执行器会话跳过本机模型的配置和图片能力检查。

| 情况 | 按钮 | 悬停或聚焦时的提示 |
|---|---|---|
| 与 Host 的连接已断开（`ctx.host.connection` 的 `state` 不是 `connected`） | 发送，不可用 | “与后台进程的连接已断开” |
| 正在停止（已按停止，轮次还没结束） | Spinner，不可再按，可访问名称“正在停止…” | “正在停止…” |
| 轮次运行中 | 停止（方块图标） | “停止”与当前停止快捷键 |
| 发送请求在途 | 发送图标，超过 300ms 后换成 Spinner，不可再按 | “正在发送…” |
| 正文和引用合并后超限 | 发送，不可用 | 缩短正文或将引用作为附件 |
| 附件尚在准备 | 发送，不可用 | “正在准备附件…” |
| 会话内容或草稿尚未加载，或草稿有冲突 | 发送，不可用 | 有冲突时在输入框上方选择要保留的版本 |
| 模型配置还在加载（`ctx.models.status` 是 `"loading"`） | 发送，不可用 | 无 |
| 模型配置加载失败（`status` 是 `"error"`） | 发送，不可用 | “无法加载模型配置” |
| 没有任何模型（`"none"`） | 发送，不可用 | “先添加一个模型” |
| 这个位置选定的模型不存在（`"model_missing"`） | 发送，不可用 | “先选择一个模型” |
| 选定的模型不再支持记录的协议（`"protocol_unsupported"`） | 发送，不可用 | “先重新选择协议” |
| 选定的模型不支持记录的思考强度（`"reasoning_unsupported"`） | 发送，不可用 | “先重新选择思考强度” |
| 图片附件与当前模型不兼容 | 发送，不可用 | “当前模型不支持图片输入” |
| 正文为空或只有空白，且没有附件和引用 | 发送，不可用 | 无 |
| 其余 | 发送（向上箭头），可用 | “发送”与当前发送快捷键 |

- 不可用且有原因的按钮用 `aria-disabled`，保持可聚焦，这样悬停和键盘聚焦都能看到原因；没有原因的用 `disabled`。做法是 Button 的 `disabled` 加 `focusableWhenDisabled`（[控件状态的样式](../../../packages/ui-desktop/README.md#控件状态的样式)），提示的触发器是包住按钮的一个 `span`。
- 状态切换不改变按钮的尺寸和位置。
- 运行中提交由 [`canEnqueue`](src/send-state.ts) 单独判断。正文、附件、引用任一有内容即可提交。未连接、发送在途、附件准备中、草稿未加载或冲突、合并超限、已知图片不兼容时暂停提交。

### 键盘

| 按键 | 条件 | 结果 |
|---|---|---|
| 发送快捷键，默认 `Enter` | 焦点在文本区，未组字且无候选接管 | 空闲时发送，运行时按设置插话或排队 |
| 发送快捷键 | 当前不能提交 | 不插入换行。有内容且主按钮给出禁用原因时显示原因 |
| `Shift+Enter`（以及 `sendKey === "ctrl+enter"` 时的单独 `Enter`） | 焦点在文本区 | 插入换行 |
| 其他未占用的修饰键 + `Enter` | 焦点在文本区 | 文本区不处理，留给命令系统 |
| `Esc` | 已连接 Host，工作台视图里（`ctx.shell.view` 是 `"workbench"`），当前会话有运行中的轮次，没有打开的浮层，焦点不在处理了 `Esc` 的其他输入框里 | 停止 |
| `Ctrl+L` | 工作台视图 | 焦点进入文本区 |

- 在设置弹窗的「对话」页配置[发送快捷键与运行中发送方式](#配置)。主修饰键在 Windows 和 Linux 上是 `Ctrl`，在 macOS 上是 `Cmd`。提示随设置更新。
- 按住 `Enter` 不放产生的重复按键（`event.repeat`）不发送。
- `Esc` 的优先级从内到外：先关最上层的浮层，再停止轮次。没有运行中的轮次、或与 Host 的连接断开时，本插件不消费 `Esc`。`/settings` 调用 `settings.open` 显示[设置弹窗](../settings/README.md)，保留当前工作台。弹窗里的 `Esc` 只请求关闭弹窗，不停止轮次。

### 文件、会话和命令候选

`@` 引用按工作区、输入位置、查询词和下钻目录匹配候选。文件可以先于外部服务返回。索引未完成时显示进度，超时、达到容量限制或部分来源失败时可重试，其他可用候选仍可选择。

输入变化时，`@` 和 `/` 都立即清除上一批候选。上下键选择，Enter 接受当前项，Tab 进入目录或接受其他候选，Shift+Tab 保留向前切换焦点的行为。新候选尚未返回时，Tab 和 Enter 都不会沿用旧选项。Esc 先关闭候选，返回正文。

### 中文输入法

- 输入法正在组字时，文本区的 `Enter` 和 `Esc` 都交给输入法（确认或取消候选），不发送、不停止。判断条件是按键事件的 `isComposing` 为真或 `keyCode` 为 229，两个都查：部分输入法确认候选的那一次按键只带后者。
- 组字结束之后的下一次 `Enter` 才发送。
- 组字过程中不保存草稿；组字结束时才开始草稿的防抖计时，避免把没确认的拼音存下来。

### 发送

[`flow.send`](src/send.ts) 处理发送按钮、文本区快捷键和 `composer.send`。正文去掉开头的空行和末尾空白，保留内部换行和缩进。引用按顺序放在正文之前，块间空一行。

1. 固定本次发送的文本、附件和引用，临时将文本区设为只读，取消尚未触发的草稿保存计时器。
2. 已有会话空闲时调用 `turn/start`，运行中调用 `turn/enqueue`。提交时轮次恰好结束并收到 `turn.not_running` 时，用同一份输入改为启动新轮次。
3. 成功后只清除对应的文本、附件 ID 和引用版本。后加或替换的内容留在原草稿。回执有轮次 ID 时调用 `ctx.sessions.followOwnTurn`，让发出消息的窗口跟随新轮次。
4. 失败时恢复编辑，保留原稿并尝试保存，在输入区上方提示失败原因。

新会话把项目、当前模型和协议、思考强度、权限覆盖与冻结输入一起提交给 `session/start`。权限插件通过 `registerFirstTurnMode` 提供原位置的覆盖值。仅在首发确认后消费该值，并在仍显示原位置的面板打开新会话。若用户已经切换，保持当前面板，侧栏仍能看到新会话。

首发、续发和排队均携带操作 ID。[`delivery.ts`](src/delivery.ts) 用目标位置、文本、附件和引用的 SHA-256 摘要作为本机 `localStorage` 的索引，只保存操作 ID。断线时保留原稿，重连时核对本窗口未确认的操作。再次提交相同输入时，先用 `session/getSendReceipt` 查原操作。

| 回执 | 处理 |
|---|---|
| `succeeded` | 确认原提交，只清理对应输入 |
| `pending` 或回执身份不匹配 | 显示结果未确认，保留原稿 |
| 尚无回执 | 重试相同输入时沿用原 ID |
| `failed` 或 `interrupted` | 释放原 ID，允许重新提交 |

发送或停止错误按位置保存。在该位置再次操作、关闭提示或离开时清除。离开后才返回的错误会保留到用户回来。已知业务错误给出对应建议，包含技术详情的错误可展开阅读。映射见 [`errors.ts`](src/errors.ts)。

| 失败原因 | 用户可采取的操作 |
|---|---|
| 发送结果未确认或 `session.operation_conflict` | 保留草稿，重试时先核对原消息 |
| 轮次已在运行、上下文正在压缩 | 等待当前工作结束，或停止正在运行的轮次 |
| 会话或项目已移除 | 选择已有位置或创建新会话 |
| 模型、协议或思考档位不可用 | 在输入区重新选择 |
| 模型不接受图片 | 移除图片或换用支持图片的模型 |
| 外部执行器不可用 | 启用对应插件或切回原生执行器 |
| 参数错误及其他失败 | 展开详情查看原因 |

### 插话与排队

- “立即发送”使用 `steer`。Host 可打断当前生成，执行工具时可能需要等待活动工具结束。“排队发送”使用 `queue`，等待后续轮次。
- [待发队列](src/components/queue-bar.tsx) 显示内容、附件数量和暂停原因，支持按状态立即发送、编辑和删除。编辑等待 `turn/queueUpdate` 确认后退出，失败时保留修改。Hook 拦截会显示原因并保留消息。
- 只有草稿已加载且为空、没有冲突、没有附件正在准备、没有发送或保存请求在途时，才能把暂停项恢复到草稿。`turn/queueRestoreDraft` 同时核对消息更新时间和草稿修订，失败时提示并刷新队列。
- 切入会话或重连时用 `turn/queueList` 同步，之后接收 `session/queueUpdated` 和 `session/queueBlocked`。

### 停止

停止按钮指定所在会话，`composer.stop` 和 `Esc` 优先作用于获得焦点的会话。

1. 按钮立即显示“正在停止…”并禁用重复操作。调用 `turn/interrupt` 时指定 `sessionId` 和正在运行的 `turnId`。
2. [轮次结束](../../../docs/subsystems/sessions.md#停止)后，按 `ctx.sessions` 的实际终态更新按钮。请求成功本身不能证明轮次已停止。轮次抢先结束而收到 `turn.not_running` 时不额外提示。
3. 停止失败时解除等待，若轮次仍运行可重试。断线由连接状态提示，其他错误显示“无法停止这次回复。”和详情。

停止不清空文本区，不影响草稿。

### 草稿

按[草稿协议](../../../docs/subsystems/sessions.md#草稿)读取文本、附件、代码与诊断引用、批注和修订。引用的增加、移除、清空都会触发保存。`ctx.composer.addQuote` 接受可选的第三个参数，引用被 Host 确认、已发出或已移除后通知调用方释放本机备份。新会话按项目单独保存，切项目不会搬移或清空原稿。文本变化后等待 500 ms，失焦、离开和收到 `pagehide` 时立即尝试提交。每个位置同一时间只发一个写请求，成功后按回执更新修订并比较期间的输入。

初次读取尚未成功时允许输入，暂停发送与保存。收到其他端的更新或重连时重新核对。若本机和同步版本均有变化，输入框保留本机版本，冲突提示列出同步文本、附件和引用原文。选择采用同步版本会替换输入，选择本机版本会用展示过的修订提交，期间再变更仍需处理冲突。

首次读取和写入的竞态由 [`draft.ts`](src/draft.ts) 与 [`view-store.ts`](src/view-store.ts) 处理。保存时收到 `session.not_found` 或 `project.not_found` 会移除对应缓存。失联期间未确认的输入保留在当前窗口，重连后再同步。

### 窄窗与最小窗口

输入区跟随 [对话内容列](../conversation/README.md#窄窗与最小窗口) 的实际可用宽度。顶部信息和底部控件行可换行，模型名称允许截断。右侧发送、停止与插话按钮保持尺寸。窗口变矮时[文本区](#文本区)按动态视口限制高度。

## 插槽

声明：

| 插槽 | 基数 | 位置 | 给注册者的数据 |
|---|---|---|---|
| `composer.header` | 有序列表 | 容器顶部附着内凹托盘（`mx-4.5`，与主体 `rounded-2xl` 圆角切线对齐；左右自适应同行排布，全宽项自动换行分隔，`empty:hidden`），按 `order` 排列 | 位置、布局（`"hero" \| "docked"`） |
| `composer.controls` | 有序列表 | 控件行，发送按钮左边，按 `order` 从左到右 | 位置 |
| `composer.notice` | 有序列表 | 容器上方，按 `order` 自上而下 | 位置 |

三个插槽写在输入区组件注册项的 `children` 里，类型登记在 `SlotMap`。列表按 `order` 升序，`order` 相同的按 `id` 排。给注册者的 props（示意）：

```ts
// 示意，精确类型以源码为准。Target 是 sessions 的位置类型（import type）
interface ComposerHeaderProps { target: Target; layout: "hero" | "docked" }
interface ComposerControlProps { target: Target }
interface ComposerNoticeProps { target: Target; focusInput(): void }
```

- `composer.controls` 的控件允许在窄窗换行。桌面 [models](../models/README.md#插槽) 依次注册模型、协议和思考档位，桌面 [permissions](../permissions/README.md) 在其后注册权限选择器。
- `composer.notice` 显示模型配置提示、审批和澄清请求。提示条里的操作可用 `focusInput()` 把焦点还给文本区。
- `composer.header` 供子 Agent、工作树和会话用量等上下文信息使用。

注册：

| 插槽 | 声明者 | 注册的内容 |
|---|---|---|
| `conversation.composer` | [conversation](../conversation/README.md#插槽) | 整个输入区（单个）。收到的 props 是位置和 `layout`（`"hero"` 或 `"docked"`） |

插槽的模型、注册项的字段和组件拿数据的三条通道见[桌面 GUI](../../../docs/subsystems/desktop-gui.md)。

## 命令与快捷键

| 命令 | 标题 | 默认快捷键 | 可用条件 | 作用 |
|---|---|---|---|---|
| `composer.send` | 发送 | 无 | 可以发送、插话或排队 | 按轮次状态与当前设置提交输入 |
| `composer.stop` | 停止 | `Esc` | 已连接 Host（`ctx.host.connection` 的 `state` 是 `connected`）；工作台视图里，当前会话有运行中的轮次，且不在“正在停止” | 停止当前轮次 |
| `composer.focus` | 聚焦输入区 | `Ctrl+L` | 工作台视图里有输入区 | 焦点进入文本区 |

- 三个命令都没有参数，作用于当前位置的输入区。类型用声明合并登记在 [commands](../commands/README.md#commandmap) 的 `CommandMap`，写在本插件的 `src/commands.ts`。
- 可用条件读的源都放进命令的 `watch`：`ctx.host.connection`、`ctx.shell.view`、`ctx.sessions.currentSource`、`ctx.models` 的状态源，以及本插件的视图 store。
- 连接断开时 `composer.send` 与 `composer.stop` 都不可用，与[发送按钮](#发送按钮)的第一行一致：这时发出的 `turn/interrupt` 只会以 `protocol.connection_closed` 失败，还会让输入区停在“正在停止”。
- 文本区自行处理组字、候选和发送快捷键，调用当前目标的 `flow.send`。命令入口也使用同一流程。`Shift+Enter` 为原生换行。
- `composer.stop` 的 `Esc` 经 [commands](../commands/README.md) 分发，浮层、就地重命名与组字优先。
- `composer.focus` 也被别的插件执行：[sessions](../sessions/README.md#新会话入口) 在换到“新会话”位置之后，[models](../models/README.md#模型选择器) 在选定模型之后。
- 键位的总表、冲突与让路规则见[命令总表](../commands/README.md)。

## 状态

| 数据 | 所有者 | 本插件怎么用 |
|---|---|---|
| 草稿 | Host（`sessions` 插件） | 经 `draft/get`、`draft/set` 读写；内存里的那份是写入前的缓冲 |
| 当前位置、会话摘要、轮次的运行状态、会话内容是否加载完 | Host，经 `ctx.sessions` 镜像 | 只读，决定按钮状态 |
| 模型配置的加载状态、各位置的模型与思考强度能不能用、新会话的默认选择 | Host，经 `ctx.models` 镜像 | 只读，决定能否发送，以及创建会话时带上哪个模型 |
| 与 Host 的连接状态 | `ctx.host.connection` | 只读 |
| 顶层视图 | `ctx.shell.view` | 只读，`composer.stop` 与 `composer.focus` 的可用条件 |

本插件自己的界面状态是一个视图 store（[`@sokami/store`](../../../packages/store/README.md) 的 `defineStore`），只在内存里，按位置分开保存：

| 状态 | 说明 |
|---|---|
| 文本 | 文本区当前的内容，也是待保存的草稿 |
| 草稿的保存状态 | 是否已装载、是否有没保存的变化、是否有保存请求在途 |
| 发送阶段 | 空闲，或请求在途 |
| 停止阶段 | 无，或正在停止（从按下停止到轮次结束） |
| 最近一次发送或停止的错误 | 保留到这个位置的下一次发送、被关闭，或用户离开这个位置；离开之后才产生的，留到回来之后的下一次离开 |

轮次是否在运行不在这个 store 里：它以 `ctx.sessions` 为准，发送被接受后本插件不在本地假设“已经开始”。

[`send.ts`](src/send.ts) 协调提交与停止，[`delivery.ts`](src/delivery.ts) 核对回执，[`draft.ts`](src/draft.ts) 同步草稿。发送按钮与插话、排队的判断集中在 [`send-state.ts`](src/send-state.ts)。

## 配置

插件 `Config` 无字段。桌面设置注册到「对话」页，键名和取值范围见 [`settings.ts`](src/settings.ts)。

| 设置 | 默认值 | 作用 |
|---|---|---|
| `view.composer.sendKey` | `enter` | 选择 `Enter` 或主修饰键加 `Enter` 发送 |
| `view.composer.midTurnSendMode` | `steer` | 选择运行中立即发送或排队发送（`queue`） |
| `view.composer.largePasteChars` | 4000 | 将长粘贴转为附件的字符阈值 |
| `view.composer.largePasteLines` | 100 | 将长粘贴转为附件的行数阈值 |

## 测试

运行 `node --test "plugins/desktop/composer/src/*.test.ts"`。[输入区测试](src/composer.test.ts) 使用替身服务和可控计时器，覆盖以下流程。

- 空输入、纯附件、纯引用、图片不兼容、附件暂存与停止按钮优先级。
- 首发与续发、运行中插话和排队、切换位置后收到回执、断线未确认、后加内容保留。
- 草稿首次读取时用户已输入、不同项目原稿隔离、串行保存、修订冲突、重连与位置删除。
- 键盘发送、候选识别、引用序列化和缩略图回收。命令候选另见[斜杠命令测试](src/slash.test.ts)。

[人工检查](../../../docs/testing.md#界面的人工检查) 还需覆盖真实输入法组字、候选焦点、窄窗换行、长模型名、粘贴与拖入、暂停项恢复失败、延迟回执和强制退出。核对恢复后的实际文本、附件与引用，分别记录正常关窗和异常退出的结果。

## 验证过的行为

历史桌面联调使用本机流式模型替身。输入区在首发切换到已建会话时保留焦点，`Shift+Enter` 换行，就地重命名时 `Esc` 只取消重命名。历史消息分叉后，Host 保存的草稿可继续编辑，重启后仍可读取。调试协议注入组字只能验证按键分支，微软拼音的候选确认和取消仍需实机检查。

## 限制与后续

- 断线、磁盘写入失败或进程被强制结束时，尚未由 Host 确认的草稿可能丢失。500 ms 是输入防抖时间，不能用它估计最多会丢失多少内容。
- 操作 ID 只用于核对提交结果，无法凭 ID 重建未保存的原文。
