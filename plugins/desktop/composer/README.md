# @sokami/desktop-composer

输入区：写消息、发送、停止、保存草稿。它把一个组件注册到 [conversation](../conversation/README.md) 的 `conversation.composer`，并声明 `composer.controls` 与 `composer.notice` 两个插槽；模型选择器、思考强度、没有模型时的引导由 [models](../models/README.md) 注册进来。

- 依赖的服务：`host`（[connection](../connection/README.md)）、`sessions`（[会话的客户端模型](../sessions/README.md)）、`models`（[模型配置的客户端模型](../models/README.md)，只读）、`shell`（[shell](../shell/README.md)：只读 `view`）、`slots`、`commands`、`i18n`。
- 消费的 Host 协议：[`@sokami/host-sessions`](../../host/sessions/README.md) 的 `session/create`、`turn/start`、`turn/interrupt`、`draft/get`、`draft/set`。只 `import type` 它的 `./protocol`。轮次的状态不由本插件订阅，从 `ctx.sessions` 读取。
- 发送、停止的语义见[会话](../../../docs/subsystems/sessions.md)；输入法与反馈的通用规则见[交互](../../../docs/design/interaction.md)。
- 颜色、字号、圆角、基础组件见 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)。文中的界面文案是初稿，实现时写进词典，写法按[文案](../../../docs/design/copy.md)。

## 界面

### 结构

```text
  [composer.notice 的各个提示条]                     ← 输入区上方，自上而下
  [本插件自己的发送、停止错误]

┌────────────────────────────────────────────┐
│ 输入消息…                                   │   ← 文本区，自动增高
│                                            │
│ 回复结束后才能发送       模型名 ▾  思考 ▾  (↑) │   ← 控件行
└────────────────────────────────────────────┘
```

- 宽度占满 conversation 给的内容列。位置由 conversation 决定：会话视图里固定在主区底部（`layout` 为 `"docked"`），新会话视图里在欢迎语下方（`layout` 为 `"hero"`）。
- 容器：`--card` 底色，`--border` 描边，`rounded-2xl`，内边距 12px。文本区聚焦时容器的描边换成 `--foreground` 的 20% 不透明度，不显示强调色的焦点环：整个大框发亮会抢过对话内容。
- 点容器里的空白处，焦点进入文本区。
- 控件行在文本区下方，间距 8px。左边是状态提示（平时为空），右边从左到右是 `composer.controls` 的各项和发送按钮，间距 4px。
- 提示条在容器上方，彼此间距 8px，最下面一条与容器间距 8px。注册者不渲染内容时不占位。

本插件收到的位置（`target`）有两种：一个会话，或“新会话”位置（带一个工程 ID，不使用工程时为空）。下文的“位置”都指它。类型是 [sessions](../sessions/README.md#客户端模型-ctxsessions) 的 `Target`。

### 文本区

- 用 `@sokami/ui-desktop` 的 Textarea，去掉它自己的边框、底色和焦点环。文字 15px／26px（`text-prose`）。占位文字“输入消息…”。可访问名称“消息”。
- `maxLength` 是 1048576，即 Host `sessions` 的 `SessionLimits.inputTextMaxLength`。桌面插件只能 `import type`，所以本插件写一个用 `SessionLimits["inputTextMaxLength"]` 标注类型的字面量，两端不一致时类型检查报错（[参数的限制](../../host/sessions/README.md#参数的限制)）。粘贴的内容超出时被文本区截断，用 `toast` 提示“内容太长，超出的部分没有粘贴进来。”。
- 自动增高用 CSS 的 `field-sizing: content`，不用脚本量高度。`layout` 为 `"docked"` 时最少 1 行，`"hero"` 时最少 3 行；最多 12 行（312px），并且不超过窗口高度的 40%（`max-height: min(312px, 40vh)`），超过后文本区内部滚动。窗口高 480px 时上限是 192px，约 7 行。
- 只接收纯文本。粘贴带格式的内容时取纯文本。粘贴或拖入文件、图片时不接收，用 `toast`（`@sokami/ui-desktop/components/sonner`）提示“现在还不能发送文件和图片。”。
- 关闭拼写检查（`spellCheck={false}`）。`Tab` 移动焦点，不插入制表符。撤销与重做用文本区原生的行为。
- 进入一个位置时（挂载、位置变化）焦点进入文本区，光标在文字末尾。发送被接受后焦点留在文本区。
- 轮次运行中文本区照常可以输入，用来准备下一条。只有发送请求在途时文本区是只读的（见[发送](#发送)）。

### 发送按钮

控件行最右边的圆形图标按钮，直径 32px，Button 的 `default` 变体。它同时是停止按钮，按下面的顺序取第一个成立的情况：

| 情况 | 按钮 | 悬停或聚焦时的提示 |
|---|---|---|
| 与 Host 的连接已断开（`ctx.host.connection` 的 `state` 不是 `connected`） | 发送，不可用 | “与后台进程的连接已断开” |
| 正在停止（已按停止，轮次还没结束） | Spinner，不可再按，可访问名称“正在停止…” | “正在停止…” |
| 轮次运行中 | 停止（方块图标） | “停止” 加键位 `Esc` |
| 发送请求在途 | 发送图标；超过 300ms 后换成 Spinner，不可再按 | “正在发送…” |
| 会话内容还在加载 | 发送，不可用 | 无 |
| 模型配置还在加载（`ctx.models.status` 是 `"loading"`） | 发送，不可用 | 无 |
| 模型配置加载失败（`status` 是 `"error"`） | 发送，不可用 | “无法加载模型配置” |
| 没有任何模型（`"none"`） | 发送，不可用 | “先添加一个模型” |
| 这个位置选定的模型不存在（`"model_missing"`） | 发送，不可用 | “先选择一个模型” |
| 选定的模型不支持记录的思考强度（`"reasoning_unsupported"`） | 发送，不可用 | “先重新选择思考强度” |
| 文本区为空或只有空白 | 发送，不可用 | 无 |
| 其余 | 发送（向上箭头），可用 | “发送” 加键位 `Enter` |

- 不可用且有原因的按钮用 `aria-disabled`，保持可聚焦，这样悬停和键盘聚焦都能看到原因；没有原因的用 `disabled`。
- 状态切换不改变按钮的尺寸和位置。
- 轮次运行中且文本区有内容时，控件行左边显示一行 12px、`--muted-foreground` 的“回复结束后才能发送。”；条件不成立时消失。
- 括号里的四个值是 `ctx.models.selectionFor(target).state`：这个位置的模型与思考强度能不能用，由 [models](../models/README.md#一个位置的选择) 判断，本插件只读结果。选择本身由 models 注册的模型选择器和思考强度负责。

### 键盘

| 按键 | 条件 | 结果 |
|---|---|---|
| `Enter` | 焦点在文本区，发送按钮可用 | 发送 |
| `Enter` | 焦点在文本区，发送按钮不可用（为空、运行中、模型不可用、在途） | 不做任何事，也不插入换行 |
| `Shift+Enter` | 焦点在文本区 | 插入换行 |
| 带 `Ctrl`、`Alt` 或 `Win` 的 `Enter` | 焦点在文本区 | 文本区不处理，留给命令系统 |
| `Esc` | 已连接 Host，工作台视图里（`ctx.shell.view` 是 `"workbench"`），当前会话有运行中的轮次，没有打开的浮层，焦点不在处理了 `Esc` 的其他输入框里 | 停止 |
| `Ctrl+L` | 工作台视图 | 焦点进入文本区 |

- 按住 `Enter` 不放产生的重复按键（`event.repeat`）不发送。
- `Esc` 的优先级从内到外：先关最上层的浮层，再停止轮次。没有运行中的轮次、或与 Host 的连接断开时，本插件不消费 `Esc`。设置视图里的 `Esc` 是返回工作台（[settings](../settings/README.md)），不停止轮次。

### 中文输入法

- 输入法正在组字时，文本区的 `Enter` 和 `Esc` 都交给输入法（确认或取消候选），不发送、不停止。判断条件是按键事件的 `isComposing` 为真或 `keyCode` 为 229，两个都查：部分输入法确认候选的那一次按键只带后者。
- 组字结束之后的下一次 `Enter` 才发送。
- 组字过程中不保存草稿；组字结束时才开始草稿的防抖计时，避免把没确认的拼音存下来。

### 发送

发送按钮和 `Enter` 执行同一个命令 `composer.send`。发送的文本是文本区的内容去掉开头和结尾的空行、以及末尾的空白；中间的换行和缩进原样保留。

会话位置：

1. 文本区变成只读，取消还没发出的草稿保存。
2. 调用 `turn/start`，参数是 `sessionId` 和 `input: { text }`。
3. 请求返回 `{ turnId }`：清空文本区，把这个位置的草稿置空（`draft/set` 传空文本），清掉上一次的发送错误。这时新轮次已经在 `ctx.sessions` 里：它的通知先于响应到达。
4. 请求失败：文本区恢复可编辑，内容原样保留，并作为草稿保存；在输入区上方显示错误。

“新会话”位置：

1. 文本区变成只读。
2. 调用 `session/create`，参数是 `projectId`（不使用工程时为 `null`），以及 `ctx.models.defaultSelection()` 给出的 `modelId` 与 `reasoning`。
3. 创建成功，返回 `{ session }`：当前位置仍是发出这次发送的那个“新会话”位置时，调用 `ctx.sessions.open()` 把新会话设为当前位置。主区切到会话视图；输入区不重新挂载，位置换成新会话，这次位置变化不触发草稿的装载。用户已经换到别的位置时不调用 `open()`，见下面的“在途时换了位置”。
4. 对新会话执行会话位置的第 2 到第 4 步。`turn/start` 被接受后，把原“新会话”位置的草稿置空。
5. `session/create` 失败：留在新会话视图，文本区恢复可编辑，内容保留，显示错误。
6. `session/create` 成功而 `turn/start` 失败：会话已经存在，主区停在这个没有消息的会话上；文本保留在文本区并存为这个会话的草稿，原“新会话”位置的草稿置空，显示错误。再按发送只调用 `turn/start`。

发送请求在途时用户换了位置，不把他拉回来，消息照样发出：

| 在途的请求 | 结果 |
|---|---|
| 会话位置的 `turn/start` | 结果记在发出它的那个会话上。被接受：清掉那个位置的文本与草稿。失败：文本留作那个位置的草稿，错误记在那个位置上 |
| “新会话”位置的 `session/create`，成功 | 不调用 `open()`，用户留在他现在的位置。仍然对新会话调用 `turn/start`：新会话出现在侧栏里，回复在后台完成时那一行显示“有新回复”（[会话行](../sessions/README.md#会话行)）。原“新会话”位置的文本与草稿置空。新会话的位置在视图 store 里算作已经装载过草稿，之后打开它不再 `draft/get` |
| 同上，随后的 `turn/start` 失败 | 文本成为新会话的草稿（内存里的那份，并 `draft/set`），错误记在新会话的位置上；原“新会话”位置的文本与草稿置空。用户打开侧栏里的那个会话时看到文本和错误，再按发送只调用 `turn/start` |
| “新会话”位置的 `session/create`，失败 | 文本留作原“新会话”位置的草稿，错误记在那个位置上 |

`session/create` 已经成功、`open()` 已经调用之后，当前位置就是新会话，此后再换位置按第一行处理。

发送错误显示成 `destructive` 变体的 Alert，在输入区上方、`composer.notice` 各项的下面，带“详情”（`@sokami/ui-desktop/composed/details` 的 `Details`，`text` 是原始错误文本）和关闭按钮。它记在产生它的位置上，只在那个位置显示，保留到那个位置的下一次发送、被关闭，或用户离开那个位置：离开一个位置时清掉它的错误。用户离开之后才产生的错误（上表）留到他回到那个位置时显示，再离开时清掉。文案按 `data.code` 取：

| `data.code` 或情况 | 文案 |
|---|---|
| `turn.already_running` | “上一条回复还在进行。等它结束，或先停止它。” |
| `session.not_found` | “这个会话已不存在。” |
| `project.not_found`（`session/create`） | “这个工程已不存在。换一个工程，或不使用工程。” |
| `turn.model_unavailable`（`turn/start`）、`model.not_found`（`session/create`） | “选定的模型已不存在。重新选择一个模型。” |
| `turn.reasoning_unsupported` | “这个模型不支持当前的思考强度。重新选择思考强度。” |
| 参数被拒绝（JSON-RPC `-32602`） | “这条消息无法发送。原因见详情。” |
| 其他 | “无法发送。原因见详情。” |

- `protocol.connection_closed` 不显示错误：文本区恢复可编辑、内容保留，发送按钮按[发送按钮](#发送按钮)的第一行不可用，全局的断开提示条归 [shell](../shell/README.md)。请求不重发。Host 可能已经接受了这条消息，见[限制与后续](#限制与后续)。
- 两种模型不可用的情况，发送按钮在发送之前就已经拦住（见[发送按钮](#发送按钮)）；这里的文案用于按下发送之后配置才变化的情况。
- 请求没有超时（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）：`turn/start` 在用户消息落库后就返回，等不到响应只会是连接断开。
- 方法的校验顺序与错误码见[发送](../../../docs/subsystems/sessions.md#发送)和[新建与修改](../../../docs/subsystems/sessions.md#新建与修改)。

### 停止

停止按钮和 `Esc` 执行同一个命令 `composer.stop`。

1. 调用 `turn/interrupt`，参数是 `sessionId` 和运行中的轮次的 `turnId`。这个请求要等轮次真正结束才返回（[停止](../../../docs/subsystems/sessions.md#停止)）。
2. 按钮立即变成 Spinner，可访问名称“正在停止…”，不能再按。
3. `ctx.sessions` 里这个轮次变为已结束（`turn/completed` 到达）后，按钮回到发送。对话记录里那个轮次这时才显示“已停止”。按钮的状态只看 `ctx.sessions`，不看 `turn/interrupt` 的响应。
4. 停止请求到达时回复已经自己结束：Host 返回 `turn.not_running`；两者几乎同时发生时照常返回。两种情况都不提示，界面按 `ctx.sessions` 里轮次的实际结果显示（已完成或失败，不是“已停止”）。
5. `turn/interrupt` 因其他原因失败：按钮回到停止，输入区上方显示错误“无法停止这次回复。”，带“详情”；可以再按。`data.code` 是 `protocol.connection_closed` 时不显示这条错误，连接断开由发送按钮的状态表达。

停止不清空文本区，不影响草稿。

### 草稿

每个位置有一份草稿：没发送的文本。草稿存在 Host，重启应用后还在。`draft/get` 的参数是 `{ target }`，返回 `{ text }`，没有草稿时 `text` 是空串；`draft/set` 的参数是 `{ target, text }`。`target` 与位置同形。语义见[草稿](../../../docs/subsystems/sessions.md#草稿)，表见 [Host 的 sessions 插件](../../host/sessions/README.md)。

| 时机 | 动作 |
|---|---|
| 本次运行内第一次进入一个位置 | `draft/get`；返回的文本放进文本区，光标在末尾 |
| 再次进入一个位置 | 用内存里的那份，不再请求 |
| 文本变化 | 更新内存里的那份；500ms 内没有新的变化后 `draft/set` |
| 离开一个位置、文本区失焦、窗口隐藏或关闭（`pagehide`） | 有没保存的变化就立即 `draft/set`，不等防抖 |
| 发送被接受 | 取消等待中的保存，`draft/set` 传空文本 |
| 文本被删空 | `draft/set` 传空文本，Host 删除这份草稿 |
| 会话被删除（`ctx.sessions` 报告移除） | 丢掉内存里的那份；Host 一侧的草稿随会话删除 |
| “新会话”位置的工程被移除 | [sessions](../sessions/README.md#当前位置) 把位置换成不使用工程，本插件按下面换位置的规则处理：不使用工程的位置没有草稿时，文本区里的文字跟着走；它有草稿时显示那份草稿，被移除工程那个位置的文字不再保留。Host 随工程移除删除那个位置的草稿，本插件丢掉内存里的那份 |

- 保存的只有文本，不含光标位置和滚动位置。
- `draft/get` 返回之前文本区就可以输入；返回时用户已经打了字，就把取回的草稿放在已输入文字的前面，两者都不丢。
- 同一个位置的 `draft/set` 串行发出：上一次还没返回时只记下最新的文本，返回后再发，保证 Host 里留下的是最后一次的内容。
- `draft/set` 失败不打断输入，也不弹提示：记 `ctx.logger.warn("draft save failed", { target, error })`，文本留在内存里，下一次变化或离开时再试。`draft/get` 失败时文本区从空开始，记 `ctx.logger.warn("draft load failed", { target, error })`，这个位置算作没有装载过。
- 失败原因是 `protocol.connection_closed` 时不记日志。本插件登记 `ctx.host.onConnected(listener)`：每次连上，把内存里有没保存变化的草稿各发一次 `draft/set`；当前位置的草稿没有装载过时（`draft/get` 在断开期间失败）重新 `draft/get`，取回的文本按上面的规则放在已输入文字的前面。初次连接时内存里没有草稿，监听没有可做的。
- `draft/set` 返回 `session.not_found` 或 `project.not_found`（这个位置的会话已被删除，或工程已被移除）时不再重试，丢掉内存里的那份。
- 应用被强行结束时，最多丢失最后 500ms 内的输入。
- 实现时确认：正常关窗时，`pagehide` 里发出的 `draft/set` 能不能在 Host 开始拒绝新请求之前被处理。`draft/set` 走 GUI 连接，主进程的 `host/shutdown` 走平台连接（[退出](../../../apps/desktop/README.md#退出)），两条连接之间的先后从文档和参考源码得不出结论，也没有实际运行过。v0.1.0 W07 的完成标准 8 实测：打完字半秒之内关窗再重开。草稿还在，就把这一条改成事实；不在，就让主进程在关窗之前先通知界面保存并等它回应，做法写进这里和 [`apps/desktop`](../../../apps/desktop/README.md#退出)。确认之前，正常关窗也按“最多丢失最后 500ms 内的输入”看待。

“新会话”位置的草稿按工程区分：每个工程一份，不使用工程一份。从一个“新会话”位置换到另一个（在新会话视图里换工程）时：

| 文本区 | 目标位置的草稿 | 结果 |
|---|---|---|
| 有内容 | 空 | 文字跟着走：存为目标位置的草稿，原位置的草稿置空 |
| 有内容 | 不空 | 显示目标位置的草稿；原来的文字留在原位置，换回去还在 |
| 空 | 任意 | 显示目标位置的草稿 |

### 窄窗与最小窗口

输入区的宽度跟随 [conversation](../conversation/README.md#窄窗与最小窗口) 的内容列，v0.1 里最窄 432px。

- 控件行不换行。空间不够时依次让出宽度：左边的状态提示在末尾截断；`composer.controls` 的各项截断自己的文字（模型选择器的做法见 [models](../models/README.md#窄窗)）；发送按钮不收缩。最窄 432px 时全部控件放得下，不需要把控件收成图标。
- 提示条和错误的文字按输入区的宽度折行，按钮不换行。
- 文本区的高度上限随窗口高度变化（见[文本区](#文本区)）：最小窗口 720×480 下最多约 7 行。这个尺寸下提示条、发送错误和 7 行文本同时出现时，对话记录只剩几行高；输入区和提示条保持完整，不出现第二个滚动条。
- `layout` 为 `"hero"` 时文本区最少 3 行不变；主区高度不够时由 conversation 把整组上移。

### 各状态一览

| 状态 | 文本区 | 发送按钮 | 其他 |
|---|---|---|---|
| 首次使用，没有任何模型 | 可输入，草稿照常保存 | 不可用，“先添加一个模型” | models 注册的引导显示在输入区上方 |
| 模型配置加载中 | 可输入 | 不可用 | — |
| 模型配置加载失败 | 可输入 | 不可用，“无法加载模型配置” | models 注册的提示条里有“重试” |
| 选定的模型已被删除 | 可输入 | 不可用，“先选择一个模型” | 模型选择器的警告样式由 models 负责 |
| 选定的模型不支持记录的思考强度 | 可输入 | 不可用，“先重新选择思考强度” | 思考强度的警告样式由 models 负责 |
| 空闲，没有内容 | 可输入 | 不可用 | — |
| 空闲，有内容 | 可输入 | 发送 | — |
| 发送请求在途 | 只读 | Spinner（300ms 后） | — |
| 轮次运行中 | 可输入 | 停止 | 有内容时显示“回复结束后才能发送。” |
| 正在停止 | 可输入 | Spinner | — |
| 轮次已停止、失败或已中断 | 可输入 | 按内容决定 | 重试在对话记录的状态行里，不在输入区 |
| 会话内容加载中 | 可输入 | 不可用 | — |
| 会话加载失败 | — | — | conversation 不渲染输入区 |
| 与 Host 的连接断开 | 可输入，草稿留在内存里 | 不可用，“与后台进程的连接已断开” | 停止按钮同样不可用；重连后 `onConnected` 的监听保存草稿 |

## 插槽

声明：

| 插槽 | 基数 | 位置 | 给注册者的数据 |
|---|---|---|---|
| `composer.controls` | 有序列表 | 控件行，发送按钮左边，按 `order` 从左到右 | 位置 |
| `composer.notice` | 有序列表 | 容器上方，按 `order` 自上而下 | 位置 |

两个插槽写在输入区组件注册项的 `children` 里，类型登记在 `SlotMap`。列表按 `order` 升序，`order` 相同的按 `id` 排。给注册者的 props（示意）：

```ts
// 示意，精确类型以源码为准。Target 是 sessions 的位置类型（import type）
interface ComposerControlProps { target: Target }
interface ComposerNoticeProps { target: Target }
```

- `composer.controls` 的项是高 28px 的 `ghost` 控件，文字可以截断，不撑高控件行。它们的浮层向上弹出。
- `composer.notice` 的项渲染一个 Alert，或者什么都不渲染。提示条不遮挡文本区，也不阻止输入。
- v0.1 的注册者是 [models](../models/README.md#插槽)：`composer.controls` 里的模型选择器（`order: 10`）和思考强度（`order: 20`），`composer.notice` 里没有模型时的引导。
- 没有注册者时控件行里只有发送按钮，容器上方没有提示条。

注册：

| 插槽 | 声明者 | 注册的内容 |
|---|---|---|
| `conversation.composer` | [conversation](../conversation/README.md#插槽) | 整个输入区（单个）。收到的 props 是位置和 `layout`（`"hero"` 或 `"docked"`） |

插槽的模型、注册项的字段和组件拿数据的三条通道见[桌面 GUI](../../../docs/subsystems/desktop-gui.md)。

## 命令与快捷键

| 命令 | 标题 | 默认快捷键 | 可用条件 | 作用 |
|---|---|---|---|---|
| `composer.send` | 发送 | 无（`Enter` 是文本区的[固定条目](../commands/README.md#固定条目)） | 发送按钮可用 | 发送文本区的内容 |
| `composer.stop` | 停止 | `Esc` | 已连接 Host（`ctx.host.connection` 的 `state` 是 `connected`）；工作台视图里，当前会话有运行中的轮次，且不在“正在停止” | 停止当前轮次 |
| `composer.focus` | 聚焦输入区 | `Ctrl+L` | 工作台视图里有输入区 | 焦点进入文本区 |

- 三个命令都没有参数，作用于当前位置的输入区。类型用声明合并登记在 [commands](../commands/README.md#commandmap) 的 `CommandMap`，写在本插件的 `src/commands.ts`。
- 可用条件读的源都放进命令的 `watch`：`ctx.host.connection`、`ctx.shell.view`、`ctx.sessions.currentSource`、`ctx.models` 的状态源，以及本插件的视图 store。
- 连接断开时 `composer.send` 与 `composer.stop` 都不可用，与[发送按钮](#发送按钮)的第一行一致：这时发出的 `turn/interrupt` 只会以 `protocol.connection_closed` 失败，还会让输入区停在“正在停止”。
- `composer.send` 注册时不带 `keys`。`Enter` 不经 `commands` 的键位分发：按键先归控件、再归命令（[让路规则](../../../docs/subsystems/desktop-gui.md#命令与快捷键)），焦点在可编辑控件里时 `Enter` 留给控件。文本区自己的 `onKeyDown` 在判断过组字之后执行这个命令。`Shift+Enter` 是文本区原生的换行，不是命令。两者在键位表里作为固定条目列出。
- `composer.stop` 的 `Esc` 经 `commands` 分发。它与浮层、就地重命名的输入框、设置视图的返回之间的先后（见[键盘](#键盘)）由 [commands](../commands/README.md) 的规则裁决，本插件不另立规则。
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

发送、停止与草稿的流程是不导入 React 和 Cordis 的函数（`src/send.ts`、`src/draft.ts`），`host`、`sessions`、`models`、视图 store 和计时器从参数进来；命令的处理函数调用它们，组件只调用命令。发送按钮显示哪种状态是 `src/send-state.ts` 里的一个纯函数。

## 配置

无。草稿保存的防抖时间（500ms）是源码里的常量。

## 测试

流程函数、视图 store 与按钮状态的纯函数在 `node --test` 里测，`host`、`sessions`、`models`、`shell` 用假的，防抖用 `mock.timers`（[替身](../../../docs/testing.md#替身)）。

| 测什么 | 断言 |
|---|---|
| 发送的文本 | 去掉开头和结尾的空行与末尾的空白；中间的换行与缩进不变；只有空白时不能发送 |
| 会话位置的发送 | 被接受后清空文本、草稿置空、清掉上一次的错误；失败时文本保留并存为草稿、记下错误；`protocol.connection_closed` 不记错误 |
| “新会话”位置的发送 | `session/create` 带上工程与默认的模型选择；成功后 `open()` 新会话再 `turn/start`；`session/create` 失败时留在原位置；`session/create` 成功而 `turn/start` 失败时文本成为新会话的草稿、原位置的草稿置空，再发送只调用 `turn/start` |
| 在途时换了位置 | [那张表](#发送)的四行：会话位置的结果记在发出它的会话上；`session/create` 在途时换了位置，成功后不 `open()`、仍然 `turn/start`，新会话的位置算作已装载；随后 `turn/start` 失败时文本与错误记在新会话上；`session/create` 失败时记在原位置上 |
| 发送错误的保留 | 只在产生它的位置显示；这个位置的下一次发送、关闭、离开这个位置时清掉；离开之后才产生的留到回来，再离开时清掉 |
| 停止 | 按下后是“正在停止”，不能再发第二次；轮次结束（来自 `ctx.sessions`）后回到空闲，不看 `turn/interrupt` 的响应；`turn.not_running` 不记错误；其他失败回到可停止并记下错误 |
| 草稿的装载 | 第一次进入一个位置时 `draft/get`，再次进入不请求；返回时已有输入，取回的文本放在前面；失败后这个位置算作没有装载过 |
| 草稿的保存 | 500ms 防抖；离开位置、失焦、`pagehide` 时立即保存；同一个位置的保存串行，只发最后一次的内容；删空时传空文本；失败后下一次变化再试；`session.not_found`、`project.not_found` 之后不再重试 |
| 重新连上 | 有没保存变化的草稿各发一次 `draft/set`；当前位置没有装载过时重新 `draft/get` |
| 换“新会话”位置 | [草稿](#草稿)一节末尾那张表的三行；工程被移除时的处理 |
| 发送按钮的状态 | [发送按钮](#发送按钮)那张表的每一行，以及先后：几行的条件同时成立时取排在前面的（连接断开先于其余各行；正在停止先于轮次运行中；轮次运行中先于发送请求在途、模型不可用和文本为空） |
| 命令 | 三个命令的可用条件；连接断开时 `composer.send` 与 `composer.stop` 都不可用 |
| 错误文案的映射 | 发送错误那张表的每一行 |

界面靠实际操作检查（[界面的人工检查](../../../docs/testing.md#界面的人工检查)）：

- `Enter` 发送、`Shift+Enter` 换行；微软拼音组字时 `Enter` 不发送，`Esc` 取消组字而不停止轮次。
- 文本区随内容增高到上限后内部滚动；窗口变矮时上限随之变小。
- 运行中发送按钮变成停止；按下后是 Spinner，轮次结束后回到发送。
- 草稿：切换会话、换工程、重启应用后各看一次；在任务管理器里结束应用后重开，最多少最后半秒的输入；打完字半秒之内正常关窗再重开，记下草稿在不在（[草稿](#草稿)里“实现时确认”的一条）。
- 新会话视图里发送第一条消息：视图切到会话，输入区没有重新挂载，焦点还在文本区。
- 没有模型、模型被删除、思考强度不被支持时发送按钮的提示。
- 在任务管理器里结束 Host：文本区可以继续输入，发送不可用；重新启动后草稿被保存。
- 最窄 432px 时控件行不换行。

## 限制与后续

- 文本区是普通的 Textarea，不是富文本编辑器：没有附件、图片、`@` 引用和斜杠命令。
- 轮次运行中不能发送，也没有队列。
- 不能用方向键调出发过的消息。
- 草稿按“只有一个窗口在写”设计：内存里的那份在本次运行内不再与 Host 对账。
- 移除工程时，它的“新会话”位置和不使用工程的位置如果都有没发送的文字，前者被丢弃。
- 发送请求还没得到响应时连接断开，文字保留在输入区。Host 可能已经接受了这条消息：恢复连接后它会出现在对话记录里，输入区里保留的文字与它重复，由用户自己删掉。
- 消息长度的上限是 1048576 个 UTF-16 码元，由文本区的 `maxLength` 执行；它是传输与存储上的上限，不是模型容量。

### v0.2 起

- 轮次运行中按 `Enter` 把消息加入队列，可编辑、可移除，见[工具与 Agent 循环](../../../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)。
- 确认面板和确认方式控件由桌面 `permissions` 注册到 `composer.notice` 与 `composer.controls`，本插件不为它们增加插槽。等待确认时输入区照常可用，见[确认与权限](../../../.agents/notes/proposed/feature/2026-11-16-approvals-and-permissions.md#界面与流程)。
