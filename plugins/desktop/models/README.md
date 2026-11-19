# @sokami/desktop-models

模型配置在界面一侧的全部内容：客户端模型 `ctx.models`，设置视图里的模型页（模型服务的列表与详情），输入区的模型选择器与思考强度，以及没有模型时的引导。用户在这里填一个接口地址和一个 API Key，添加模型，然后在输入区选用。

- 依赖的服务：`host`（[connection](../connection/README.md)）、`slots`、`i18n`、`commands`、`settings`（[设置的客户端镜像](../settings/README.md)）、`sessions`（[会话的客户端模型](../sessions/README.md)，只读会话摘要）。
- 消费的 Host 协议：[`@sokami/host-models`](../../host/models/README.md) 的全部方法与通知；[`@sokami/host-sessions`](../../host/sessions/README.md) 的 `session/setModel`；设置键 `models.defaultModel`、`models.defaultReasoning`（由 Host 的 `models` 声明，经 `ctx.settings` 读写）。只 `import type` 两个 Host 插件的 `./protocol`。
- 模型服务、模型、思考强度、错误分类的含义见[模型层](../../../docs/subsystems/models.md)；`ModelProvider`、`Model`、`ModelProviderDraft`、`CheckResult`、`RemoteModelsResult`、`ModelError` 的字段见 [Host models 的 README](../../host/models/README.md)，本文直接使用这些名字。
- 颜色、字号、基础组件见 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md)；设置视图的框架（目录、内容列、返回）见 [settings](../settings/README.md)；输入区的结构见 [composer](../composer/README.md)。文中的界面文案是初稿，实现时写进词典，写法按[文案](../../../docs/design/copy.md)。

## 界面

本插件有四块界面，分别注册到三个插槽：

| 界面 | 位置 | 插槽 |
|---|---|---|
| 没有模型时的引导 | 输入区上方 | `composer.notice` |
| 模型选择器 | 输入区控件行 | `composer.controls` |
| 思考强度 | 输入区控件行，模型选择器右边 | `composer.controls` |
| 模型页（列表与模型服务详情） | 设置视图 | `settings.page` |

输入区的三块都收到输入区的位置（`target`）：一个会话，或“新会话”位置。一个位置当前的模型与思考强度由 `ctx.models.selectionFor(target)` 给出（见[一个位置的选择](#一个位置的选择)）：会话位置取会话摘要里记录的，“新会话”位置取[新会话的默认选择](#新会话的默认选择)。下文的“选定的模型”“记录的档位”都指它。

界面上的“模型 ID”指 `Model.modelId`，即发给服务的模型名（例如 `gpt-5-mini`）。`mdl_` 开头的内部 ID 不显示给用户。

### 首次使用

没有任何模型时应用照常进入工作台，不做向导。从引导到能发出第一条消息的路径：

1. 输入区上方显示引导（见下一节），发送按钮不可用；文本区可以打字，草稿照常保存。
2. 点“添加模型服务”：进入设置视图的模型页并直接打开添加模型服务的表单，焦点在“名称”，内容全选。
3. 填写接口地址和 API Key，点“保存”。保存成功后停在这个服务的详情页，并自动打开“从服务获取”弹窗开始获取模型：新服务没有模型就用不了，这是紧接着必做的一步。
4. 勾选模型并添加，或在获取失败时改用“手动添加”。
5. 返回工作台（设置视图的“返回”或 `Esc`，见 [settings](../settings/README.md)）。引导消失，模型选择器显示第一个模型，草稿还在，可以发送。

### 没有模型时的引导

注册到 `composer.notice` 的一个提示条（Alert）。它在任何位置都出现（新会话视图和已有的会话），不遮挡文本区，也不阻止输入。按下表取第一个成立的情况：

| 情况 | 显示 |
|---|---|
| 模型配置还在加载（`ctx.models.status` 是 `"loading"`） | 不渲染 |
| 模型配置加载失败 | `destructive` 变体的 Alert：“无法加载模型配置。”，按钮“重试”（`ctx.models.reload()`），带“详情” |
| 没有任何模型服务 | Alert：“还没有可用的模型。添加一个模型服务后就可以开始对话。”，按钮“添加模型服务”（命令 `models.addProvider`） |
| 有模型服务，但一个模型都没有 | Alert：“模型服务里还没有模型。添加模型后就可以开始对话。”，按钮“添加模型”（命令 `models.openSettings`；只有一个模型服务时带它的 `providerId`，直接进入它的详情页） |
| 至少有一个模型 | 不渲染 |

- 会话选定的模型被删除不在这里提示，由模型选择器的触发器表达（见下一节）。
- 与 Host 的连接断开时按钮禁用，文字不变。

### 模型选择器

控件行里的一个 Combobox：触发器是按钮，搜索框在弹出层里。

触发器是 `ghost`、高 28px 的 Button：模型的显示名加向下箭头。显示名最宽 200px，超出末尾截断。按下表取第一个成立的情况：

| 情况 | 触发器 | 悬停或聚焦时的提示 |
|---|---|---|
| 模型配置还在加载、加载失败，或一个模型都没有（`"none"`） | 不渲染选择器。加载失败和没有模型由输入区上方的提示条说明 | — |
| 会话选定的模型已不存在（`"model_missing"`） | 警告图标加“选择模型”，`--warning` | “这个会话原来使用的模型已被删除。选择一个模型后才能发送。” |
| 其余（`"ok"`、`"reasoning_unsupported"`） | 模型的显示名 | “模型：{模型名} · {模型服务名}” |

- “新会话”位置不会出现“选定的模型已不存在”：默认选择总是落在一个存在的模型上。
- 另一个模型服务下有显示名相同的模型时，触发器上写成“{模型名} · {模型服务名}”，否则只写模型名。
- 可访问名称是“模型：{模型名}”；没有选定模型时是“选择模型”。
- 与 Host 的连接断开时触发器不可点，提示“与后台进程的连接已断开”。
- 轮次运行中可以切换模型：进行中的请求不受影响，下一次请求用新选的模型。

弹出层向上弹出，右边缘与触发器对齐，宽 320px；列表最高 320px，超出滚动。

| 部分 | 内容 |
|---|---|
| 搜索框 | 占位文字“搜索模型…”，打开时获得焦点 |
| 列表 | 按模型服务分组，分组标题是模型服务名（12px，`--muted-foreground`）。只有一个模型服务有模型时不显示分组标题。没有模型的模型服务不出现 |
| 模型项 | 显示名；显示名与模型 ID 不同时，行尾用等宽 12px、`--muted-foreground` 显示模型 ID。这个位置选定的模型行尾有对勾 |
| 底部 | 分隔线下面一个整行的 `ghost` 按钮“管理模型…”：执行 `models.openSettings`。它不是列表里的一项，搜索不影响它 |

- 顺序与模型页一致：模型服务按添加时间升序，服务内的模型按添加时间升序。
- 搜索匹配模型的显示名、模型 ID 和模型服务名，不区分大小写；按空格分开的每个词都要匹配。没有匹配项的分组隐藏；全部不匹配时显示“没有匹配的模型。”。搜索内容变化后高亮第一个结果；重新打开时搜索框为空，高亮当前选定的模型。
- 选一个模型：调用 `ctx.models.select(target, { modelId, reasoning })`。`reasoning` 沿用这个位置记录的档位；新模型不支持这个档位时改为 `off`。
- 请求返回前弹出层保持打开，被选的那一行在超过 300ms 后用 Spinner 代替对勾，其余行不可选。成功后弹出层关闭，焦点进入输入区的文本区（执行 `composer.focus`）。
- 失败：弹出层保持打开，“管理模型…”的上方显示一行 `--destructive` 的错误，保留到下一次选择或弹出层关闭。文案按 `data.code` 取：

| `data.code` | 文案 |
|---|---|
| `session.not_found` | “这个会话已不存在。” |
| `model.not_found` | “这个模型刚被删除，无法选用。”；列表随 `ctx.models` 的更新变化 |
| `protocol.connection_closed` | 不显示错误：弹出层关闭，触发器按断开的状态不可点 |
| 其他 | “无法切换模型。”加“详情” |

- 再选当前已选定的模型：不发请求，直接关闭。

### 思考强度

控件行里模型选择器右边的一个 `ghost`、高 28px 的 Button，文字是“思考：{档位名}”，点开是 DropdownMenu（单选）。

- 渲染条件：`selectionFor(target)` 是 `"ok"` 且模型的 `reasoningLevels` 不为空，或者是 `"reasoning_unsupported"`。模型不支持思考、记录的档位又是 `off` 时不渲染。
- 菜单项：第一项“关闭”（`off`），然后是这个模型支持的档位，从低到高。当前档位有对勾。

| 档位 | 界面用词 |
|---|---|
| `off` | 关闭 |
| `minimal` | 极低 |
| `low` | 低 |
| `medium` | 中 |
| `high` | 高 |
| `xhigh` | 极高 |
| `max` | 最高 |

- 选一个档位：调用 `ctx.models.select(target, { modelId, reasoning })`，`modelId` 是当前选定的模型。请求返回前菜单保持打开、其余项不可选；成功后关闭，焦点进入文本区。失败时菜单保持打开，底部一行 `--destructive` 的错误，文案同模型选择器的失败表，只是“其他”一行是“无法切换思考强度。”。
- `"reasoning_unsupported"`（模型的思考档位在会话选用之后被改过）：按钮文字照常显示记录的档位，加警告图标和 `--warning`，提示“这个模型不支持“{档位名}”。重新选择一个档位。”。菜单里是“关闭”和模型现在支持的档位，没有对勾。此时发送不可用（见 [composer](../composer/README.md#发送按钮)），选一个档位后恢复。
- 可访问名称是“思考强度：{档位名}”。与 Host 的连接断开时不可点。

### 模型页

设置视图里的一页，目录项“模型”，排在“外观”之后、“关于”之前。内容是模型服务的列表；点一个模型服务，或添加模型服务时，同一页的内容换成[模型服务详情](#模型服务详情)，目录和页面标题不变。

```text
模型

模型服务                                    [＋ 添加模型服务]
┌──────────────────────────────────────────────────┐
│ (公) 公司网关                             未保存   │
│      OpenAI Chat Completions · gw.example.com    │
│      3 个模型                              ⋯   ›  │
├──────────────────────────────────────────────────┤
│ (A)  Anthropic                                   │
│      Anthropic Messages · api.anthropic.com      │
│      还没有模型                            ⋯   ›  │
└──────────────────────────────────────────────────┘
```

- 小节标题“模型服务”，右边是“添加模型服务”按钮（`outline`，加号图标），执行 `models.addProvider`。
- 列表是一张 Card，每个模型服务一行（Item），按添加时间升序。

| 部分 | 内容 |
|---|---|
| 头像 | 32px 的圆角方块，`--muted` 底色，里面是名称的第一个字符（按完整的字符取，不拆开由多个码元组成的字符） |
| 第一行 | 模型服务的名称（14px，单行，超出截断）。这个服务有[未保存的修改](#保存与未保存的修改)时，名称后有 Badge“未保存” |
| 第二行 | 协议的显示名、“·”、接口地址里的主机名（含端口）。12px，`--muted-foreground` |
| 第三行 | “{N} 个模型”；没有模型时是“还没有模型”。12px，`--muted-foreground` |
| 行尾 | “更多”图标按钮和向右箭头 |

协议的显示名：

| `protocol` | 显示名 |
|---|---|
| `openai-completions` | OpenAI Chat Completions |
| `openai-responses` | OpenAI Responses |
| `anthropic-messages` | Anthropic Messages |

| 操作 | 结果 |
|---|---|
| 点一行，或聚焦时按 `Enter` | 进入这个模型服务的详情 |
| 点“更多”、在行上右键、聚焦时按 `Shift+F10` 或菜单键 | 菜单两项：“编辑”（进入详情）、“删除模型服务”（危险项，见[删除](#删除)） |

列表的状态：

| 状态 | 显示 |
|---|---|
| 加载中（`modelProvider/list` 未返回） | 300ms 内不显示任何东西；之后 Spinner 加“正在加载模型服务…” |
| 加载失败 | `destructive` 变体的 Alert：“无法加载模型服务。”，按钮“重试”，带“详情” |
| 没有模型服务 | Empty：标题“还没有模型服务”，说明“添加一个模型服务后，就可以在对话里使用它的模型。”，按钮“添加模型服务”。小节标题右边的按钮此时不显示 |
| 与 Host 的连接断开（`ctx.host.connection` 的 `state` 不是 `connected`） | 列表保留断开前的内容，可以进入详情查看；表单里已填的内容保留，可以继续编辑。会发请求的控件禁用并说明原因，见下 |

连接断开期间：

- 禁用的是会发请求的控件：“添加模型服务”（它的命令这时不可用）、行菜单里的“删除模型服务”；详情页的“保存”“检查连接”“从服务获取”、模型行的“删除”、“删除模型服务”；冲突提示里的“覆盖保存”；已经打开的弹窗里的主按钮（“添加 {N} 个模型”“添加”“保存”“删除模型”“删除模型服务”）和“重试”。
- 不发请求的控件照常可用：字段的输入、“取消”“放弃我的修改”“更换”“清除”、返回、“手动添加”与模型行的“编辑”（它们只是打开弹窗）、搜索与勾选。
- 原因写在一处：小节标题“模型服务”的下方（详情页是顶部一行的下方）显示一行 12px、`--muted-foreground` 的“与后台进程的连接已断开，暂时不能修改。”。被禁用的按钮在悬停和键盘聚焦时的提示也是这一句（[禁用的控件说明原因](../../../docs/design/interaction.md#控件状态)）。
- 重新连上后这一行消失，控件恢复，`onConnected` 的监听重新读取列表。

请求途中断开时，请求以 `protocol.connection_closed` 拒绝：不显示各表里的错误文案（全局的断开提示条归 [shell](../shell/README.md)），只结束进行中的状态，请求不重发，这次操作是否生效以重连后读到的为准。添加模型服务的请求被打断时另有一条提示，见[保存与未保存的修改](#保存与未保存的修改)。

### 模型服务详情

顶部一行：“← 全部模型服务”按钮（`ghost`，回到列表）和这一页的小标题。小标题是模型服务的名称；添加时是“添加模型服务”。下面依次是三个小节：

| 小节 | 何时显示 | 内容 |
|---|---|---|
| 连接 | 始终 | [连接表单](#连接表单) |
| 模型 | 模型服务已保存 | [模型列表](#模型列表) |
| 删除模型服务 | 模型服务已保存 | 一句说明“删除这个模型服务、它的全部模型和已保存的 API Key。”和“删除模型服务”按钮（`destructive`） |

- 进入一个已不存在的模型服务的详情（它刚被删除）：回到列表。
- 正在看的模型服务在别处被删除（收到 `modelProvider/removed`，而这里没有对它发出还在途的删除请求）：没有未保存的修改时回到列表；有时表单变成只读，顶部显示 `warning` 变体的 Alert“这个模型服务已被删除。”，按钮“返回模型页”。只读的表单留着，是让用户还能看到和复制自己填过的内容；点“返回模型页”或以任何方式离开这个详情页时，这份内容清除。
- 自己在这里删除它时不走上一条：删除请求在途时到达的 `modelProvider/removed` 不改变界面，响应到达后按[删除](#删除)的“成功”一行处理，未保存的内容一并清除。

### 连接表单

一张 Card，里面是纵向排列的字段（Field）：标签在上，控件在中，说明或错误在下。

| 字段 | 控件 | 规则 |
|---|---|---|
| 名称 | Input | 必填，去掉首尾空白后 1–100 个字符。添加时预填一个随协议变化的默认名，用户改过之后切换协议不再改它 |
| 协议 | Select | 三个选项，用上表的显示名。添加时默认 `openai-completions` |
| 接口地址 | Input | 必填。占位文字和说明随协议变化，切换协议不改已经输入的地址 |
| API Key | 见 [API Key](#api-key) | 选填 |
| 高级 | Collapsible | 默认折叠；已有自定义请求头或兼容设置时默认展开。里面是“自定义请求头”和“兼容设置” |

随协议变化的内容：

| 协议 | 默认名 | 协议的说明 | 接口地址的占位文字 | 接口地址的说明 |
|---|---|---|---|---|
| `openai-completions` | OpenAI 兼容服务 | “大多数兼容 OpenAI 的服务和本地模型用这个协议。” | `https://api.openai.com/v1` | “通常以 /v1 结尾。” |
| `openai-responses` | OpenAI Responses 服务 | “OpenAI 的 Responses 接口。” | `https://api.openai.com/v1` | “通常以 /v1 结尾。” |
| `anthropic-messages` | Anthropic 兼容服务 | “Anthropic 的 Messages 接口，以及兼容它的服务。” | `https://api.anthropic.com` | “通常不带 /v1。” |

接口地址原样保存，不替用户增删路径。字段下方的提示都不阻止保存：

| 情况 | 提示（警告图标，`--warning`） |
|---|---|
| 地址以 `http://` 开头，且主机不是本机（`localhost`、`127.0.0.0/8`、`[::1]`） | “这个地址没有加密，API Key 会以明文传输。” |
| 协议是 OpenAI 的两种之一，地址的路径为空 | “OpenAI 兼容的地址通常以 /v1 结尾，例如 {地址}/v1。” |
| 协议是 `anthropic-messages`，地址以 `/v1` 结尾 | “Anthropic 的地址通常不带 /v1。” |

高级里的两项：

| 项 | 控件 | 规则 |
|---|---|---|
| 自定义请求头 | 每个请求头一行：名称 Input、值 Input、“删除”图标按钮；下面是“添加请求头”按钮 | 最多 32 个，满了之后“添加请求头”禁用。说明：“请求头按普通配置保存，不加密。密钥请填在 API Key 里。” |
| 兼容设置 | Textarea，等宽 13px，6 行 | 留空表示交给适配器自动判断（保存为 `null`）。占位文字 `{ "supportsDeveloperRole": false }`。说明：“JSON 对象，原样交给模型适配器。留空表示自动判断。” |

字段校验在点“保存”或“检查连接”时进行，错误显示在字段下方（`--destructive`，前面有错误图标），焦点移到第一个出错的字段；出错的字段之后在失焦时重新校验。规则与 [Host models](../../host/models/README.md#方法) 的参数 schema 一致，另加一条请求头名称不重复：

| 字段 | 情况 | 文案 |
|---|---|---|
| 名称 | 为空 | “填写名称。” |
| 名称 | 超过 100 个字符 | “名称不能超过 100 个字符。” |
| 接口地址 | 为空 | “填写接口地址。” |
| 接口地址 | 不是 `http:` 或 `https:` 的完整地址 | “需要是以 http:// 或 https:// 开头的完整地址。” |
| 接口地址 | 带查询串或片段 | “地址里不能有“?”或“#”以及它们后面的部分。” |
| 接口地址 | 带用户名或口令（`https://用户:口令@主机` 这种写法） | “地址里不能带用户名和密码。认证信息填在 API Key 或自定义请求头里。” |
| API Key | 去掉首尾空白后含空格、换行或非 ASCII 字符 | “API Key 里有空格或不能使用的字符。检查是否多复制了内容。” |
| 请求头的名称 | 为空，或不符合 HTTP 请求头名称的语法 | “请求头的名称不能为空，也不能有空格、冒号这类符号。” |
| 请求头的名称 | 与另一行重复（不区分大小写） | “这个名称已经用过了。” |
| 请求头的值 | 含换行，或超过 8192 个字符 | “值不能换行，也不能超过 8192 个字符。” |
| 兼容设置 | 不是合法的 JSON | “不是合法的 JSON。” |
| 兼容设置 | 是合法的 JSON 但不是对象，或超过 16 KiB | “需要是一个 JSON 对象，且不超过 16 KiB。” |

表单底部一行：左边“检查连接”（`outline`）和它的结果，右边“取消”（`ghost`）和“保存”（`default`）。

### API Key

明文只在用户输入时出现在界面里，随保存或检查连接的请求进入 Host；任何方法都读不回已保存的明文。显示按 `ModelProvider.apiKey` 取：

| 状态 | 显示 |
|---|---|
| 没有保存过 Key（`apiKey.set` 是 `false`），或正在添加模型服务 | 密码输入框，占位文字“本地服务可以留空”。说明：“保存后无法再查看，只能更换。” |
| 已保存（`apiKey.set` 是 `true`），`hint` 不为空 | 文字“已设置（····{hint}）”，后面两个 `ghost` 按钮“更换”“清除” |
| 已保存，`hint` 为空（Key 不足 16 个字符） | 文字“已设置”，后面“更换”“清除” |
| 点了“更换” | 密码输入框，空，获得焦点；后面一个“取消更换”按钮。说明：“保存后替换原来的 Key。” |
| 点了“清除” | 文字“保存后清除”，后面一个“撤销”按钮 |

- 密码输入框默认隐藏内容，右侧的图标按钮在“显示”与“隐藏”之间切换；内容被清空时回到隐藏。关闭拼写检查和自动填充。
- 输入的 Key 在保存时去掉首尾空白。“更换”后留空就保存，等于没有更换。
- 保存时对应 `ModelProviderPatch.apiKey`：没有动过就不带这个字段；更换是字符串；清除是 `null`。添加时没填就不带。

### 保存与未保存的修改

“保存”在表单与已保存的内容有差别、且没有保存请求在途时可用；添加时始终可用。请求超过 300ms 后按钮显示 Spinner，表单在请求期间只读。

| 情况 | 调用 | 成功之后 |
|---|---|---|
| 添加 | `modelProvider/create`，参数是表单的全部字段 | 页面换成这个模型服务的详情；自动打开[从服务获取](#从服务获取)弹窗 |
| 修改 | `modelProvider/update`，`patch` 只带改过的字段，`revision` 是表单载入时这个模型服务的值 | 留在本页，表单回到“没有修改”的状态；“保存”按钮旁显示“已保存”（12px，`--muted-foreground`），2 秒后消失 |

改了协议或接口地址后保存，已有的模型保留。失败时表单保持可编辑、内容保留，在表单底部一行的上方显示 Alert：

| 情况 | 显示 |
|---|---|
| `model_provider.conflict` | `warning` 变体：“这个模型服务刚在别处被修改。”，下面列出镜像里这个模型服务与表单载入时不同的字段及当前值（API Key 不显示内容，只写“已更换”“已清除”或“已设置”），按钮“覆盖保存”（用镜像里当前的 `revision` 重新提交同一份修改）和“放弃我的修改”（表单载入镜像里当前的内容）。当前内容取自镜像，不取自错误：错误里只有当前的 `revision`，`ctx.models.updateProvider()` 在拒绝之前已经保证镜像是最新的（[客户端模型](#客户端模型-ctxmodels)） |
| `model_provider.not_found` | `warning` 变体：“这个模型服务已被删除。”，按钮“返回模型页” |
| 参数被拒绝（`-32602`） | `destructive` 变体：“无法保存：有字段不被接受。原因见详情。”，“详情”默认展开 |
| 其他，包括 API Key 无法加密保存 | `destructive` 变体：“无法保存模型服务。”，带“详情” |

添加时请求途中连接断开（`protocol.connection_closed`）：这次添加有没有生效，界面不知道。表单保留，并记下这次保存被打断过；重新连上后，在表单底部一行的上方显示 `warning` 变体的 Alert：“保存时连接断开了，这个模型服务可能已经添加。先到列表里确认，避免添加两次。”，按钮“查看列表”（回到列表，表单保留）。它保留到再次点“保存”或“取消”。界面不替用户判断列表里哪一个是它：Host 不查重名，名称与地址都相同的两个模型服务是允许的。修改已有的模型服务没有这个问题：再保存一次会得到 `model_provider.conflict`。

未保存的修改不会因为离开页面而丢失，也不弹窗拦截：

- 表单的内容（包括输入的 API Key）按模型服务保存在本插件的视图 store 里，添加中的那一份单独保存。只在内存里，不写入设置，不进日志。
- 点“← 全部模型服务”、切到别的设置页、返回工作台，都只是离开；回到这个模型服务的详情时表单还是离开时的样子，列表里它的行带“未保存”。添加中的表单没保存就离开，再点“添加模型服务”时回到那份表单。
- “取消”放弃未保存的修改：修改时表单回到已保存的内容并留在本页；添加时清掉表单并回到列表。
- 保存成功、点“取消”、退出应用时，这份内容清除。模型服务被删除时也清除：不在看它的详情时立刻清除；正在看并且有未保存的修改时，等用户离开那张只读的表单再清除（[模型服务详情](#模型服务详情)）。
- 表单打开期间这个模型服务在别处被修改（`modelProvider/updated`）：表单没有修改时跟着更新；有修改时保持不动，保存时由 `model_provider.conflict` 处理。

### 检查连接

用表单里当前的值检查，包括还没保存的修改；不要求先保存。先校验协议、接口地址、API Key 和高级里的两项（名称不参与），不通过就不发请求。

调用 `modelProvider/check`，参数 `ModelProviderDraft` 的取法：

| 字段 | 取值 |
|---|---|
| `providerId` | 已保存的模型服务带上；添加时不带 |
| `protocol`、`baseUrl`、`headers`、`compat` | 表单里的值 |
| `apiKey` | 输入了新的 Key：这个字符串。已保存且没有动过：不带，Host 用已保存的。添加时没填，或点了“清除”：`null` |

- 检查期间按钮显示 Spinner 加“正在检查…”，旁边出现“取消”；点“取消”经 `ctx.host` 取消这次请求，Host 随之中止网络请求，结果区域清空。
- 离开详情页不中止检查，结果留在这个模型服务的表单状态里。Host 一侧有最长等待时间（[Host models](../../host/models/README.md#配置) 的 `checkTimeoutMs`，默认 30 秒），超过后结果是 `model.timeout`。
- 结果显示在按钮右边（`aria-live="polite"`），保留到再次检查，或协议、接口地址、API Key、高级里的任何一项被改动。
- 模型服务已保存且有模型时，Host 用它最早添加的模型发一次最小的请求，消耗极少量 token；其余情况只请求模型列表。按钮的 Tooltip 说明这一点：“向这个服务发一次最小的请求，确认地址和 Key 可用。”下文的 `{检查用的模型}` 指那个模型，即镜像里这个模型服务的第一个模型。

| 结果 | 显示 |
|---|---|
| `type: "ok"`，`via: "request"` | 对勾（`--success`）加“连接正常”，后面 12px、`--muted-foreground` 的“已用 {检查用的模型的显示名} 完成一次请求，{latencyMs} 毫秒” |
| `type: "ok"`，`via: "list"` | 对勾加“连接正常”，后面“已取得模型列表，{latencyMs} 毫秒” |
| `type: "failed"` | 错误图标（`--destructive`）加按 `error.code` 取的一句话，带“详情”（`error.rawMessage`，原始错误文本，可复制；没有时不显示“详情”） |
| RPC 错误 `model_provider.not_found` | 同保存时的“这个模型服务已被删除。” |
| 其他 RPC 错误 | “无法完成检查。”，带“详情” |
| `protocol.connection_closed` | 不显示结果，“检查连接”按钮回到初始状态并随连接状态禁用 |

`type: "failed"` 时的文案（`{host}` 是表单里接口地址的主机名）：

| `error.code` | 文案 |
|---|---|
| `model.unauthorized` | 这次请求带了 Key：“模型服务拒绝了这个 API Key。检查 Key 是否正确、是否有权限。”没有带 Key（没有保存过，这次也没有填）：“这个模型服务需要 API Key。填写后再检查。” |
| `model.credential_unavailable` | “无法读取保存在本机的 API Key。点“更换”重新填写。” |
| `model.not_found` | “服务返回了“找不到”（404）。检查接口地址是否多写或少写了 /v1。”；这次检查用了模型时再加一句：“也可能是模型 ID“{检查用的模型的模型 ID}”不对。” |
| `model.rate_limited` | “服务可以连接，但这次请求被限流。稍后再检查。” |
| `model.quota_exceeded` | “服务可以连接，但账户的额度已用完。” |
| `model.network` | “无法连接到 {host}。检查网络和接口地址。” |
| `model.timeout` | “{host} 长时间没有响应。检查网络和接口地址。” |
| `model.server_error` | “模型服务内部出错。稍后再检查。” |
| `model.invalid_request` | “模型服务不接受这次请求。原因见详情。” |
| `model.unavailable` | “应用里没有启用这种协议的支持，无法检查。” |
| 其他分类码 | “检查没有通过。原因见详情。” |

这张表与对话里的[错误提示](../conversation/README.md#错误提示)是两个插件各自的词典键（没有公共的词典）。同一种情况两处用同样的句子（`model.network`、`model.invalid_request`）；下一步不同的地方各写各的：这里是“再检查”，对话里是“重试”。“从服务获取”失败时用的也是这张表，那里的“这次请求带了 Key”按这个模型服务的 `apiKey.set` 判断。

`model.invalid_request` 和“其他分类码”的“详情”默认展开。分类码的清单与含义见[错误](../../../docs/subsystems/models.md#错误)；这里的 `model.not_found` 是分类码（服务返回了 404），与配置方法的 RPC 错误码 `model.not_found`（模型的 ID 不存在）是两回事。

### 模型列表

详情页的“模型”小节：标题“模型”，右边两个按钮“从服务获取”和“手动添加”（都是 `outline`）；下面一张 Card，每个模型一行（Item），按添加时间升序。

```text
模型                              [从服务获取]  [＋ 手动添加]
┌──────────────────────────────────────────────────┐
│ GPT-5 mini   gpt-5-mini                          │
│ 上下文 400 K · 输出 128 K · 思考：低、中、高   ✎  🗑  │
└──────────────────────────────────────────────────┘
```

| 部分 | 内容 |
|---|---|
| 第一行 | 显示名（14px）；显示名与模型 ID 不同时，后面用等宽 12px、`--muted-foreground` 显示模型 ID |
| 第二行 | “上下文 {容量} · 输出 {容量} · 思考：{档位}”，12px、`--muted-foreground`。不支持思考时最后一段是“不支持思考” |
| 行尾 | “编辑”和“删除”两个图标按钮，常显 |

- 容量的写法：不到 1000 写原数；不到 100 万写成千并带“K”，最多一位小数、去掉末尾的 0（`128000` 是“128 K”，`8192` 是“8.2 K”）；100 万以上同样写成“M”。数字与单位之间有空格。
- 档位按从低到高排列，用[思考强度](#思考强度)的界面用词，以顿号分隔。
- 没有模型时 Card 里是一行说明：“这个服务还没有模型。从服务获取，或手动添加。”
- 连接表单有未保存的修改时，“从服务获取”禁用，旁边一行 12px 的说明“连接设置有未保存的修改，保存后再获取。”：获取用的是已保存的连接设置。

### 从服务获取

一个 Dialog（宽 520px），标题“从 {模型服务名} 获取模型”。打开时调用 `modelProvider/listRemoteModels`，参数只带 `providerId` 和已保存的 `protocol`、`baseUrl`、`headers`、`compat`，不带 `apiKey`。

| 状态 | 弹窗里的内容 |
|---|---|
| 获取中 | Spinner 加“正在从服务获取模型…”，按钮“取消”（关闭弹窗并取消请求） |
| `type: "failed"` | 错误图标加“无法从这个服务获取模型列表。”，下面是按 `error.code` 取的一句话（用[检查连接](#检查连接)的文案表）和“详情”，再下面一行“有些服务不提供模型列表，可以手动添加模型。”。按钮“关闭”“重试”“手动添加” |
| `type: "ok"`，列表为空 | “这个服务没有返回任何模型。可以手动添加。”，按钮“关闭”“手动添加” |
| `type: "ok"` | 可搜索、可多选的列表，见下 |

列表用 Combobox 的多选内嵌形态（`multiple`、`inline`，见 [`@sokami/ui-desktop`](../../../packages/ui-desktop/README.md#基础组件)），直接排在弹窗里，不再套一层浮层：

- 顶部是搜索框（占位文字“搜索模型…”），打开时获得焦点。搜索匹配模型 ID 和显示名，不区分大小写，不清除被隐藏项的勾选。没有匹配项时显示“没有匹配的模型。”
- 搜索框下面一行：左边“已选 {N} 个”，右边“全选”“取消全选”两个文字按钮，只作用于当前可见、且尚未添加的项。
- 每一项：对勾位置、模型 ID（等宽 13px）、显示名（与模型 ID 不同时，`--muted-foreground`）、“上下文 {容量} · 输出 {容量}”（12px）。保持服务返回的顺序。列表最高 360px，超出滚动。
- 已经添加过的项（`added: true`）保持勾选、不可操作，行尾有 Badge“已添加”，不计入“已选”。
- 底部按钮：“取消”和“添加 {N} 个模型”（`default`；没有选中任何项时禁用）。

确认后对勾选的每一项依次调用 `model/create`，按列表顺序，一次一个，参数是 `providerId`、`modelId`、`name` 和列表给出的 `contextWindow`、`maxOutputTokens`；思考档位由 Host 按内置目录补齐。

- 添加期间主按钮显示 Spinner 加“正在添加 {i}／{N}…”，列表不可操作，`Esc` 与点遮罩不关闭弹窗。“取消”换成“停止”：点它之后不再发下一个请求，等在途的那一个返回后按下面“有没添加的项”收尾。
- 一项成功：它变成“已添加”。一项返回 `model.duplicate`：它已经在别处被添加，同样变成“已添加”。
- 一项因其他原因失败：记下它的错误，继续下一项，不停下来。一个每次都会失败的项不会挡住排在它后面的项。
- `model.provider_not_found`：停止，关闭弹窗，按“这个模型服务已被删除”处理。`protocol.connection_closed`：停止，没添加的项保持勾选，不算失败。
- 全部成功：弹窗关闭，新模型出现在列表里，焦点回到“从服务获取”按钮，不另外提示。
- 有没添加的项（失败的，或停止时还没轮到的）：弹窗留着，列表恢复可操作，这些项保持勾选。失败的项行尾显示错误图标和“没有添加”（12px，`--destructive`）。按钮上方显示“{K} 个模型没有添加。”；有失败的项时带“详情”，每个失败的项一行：模型 ID 加它的错误文本。用户可以取消勾选不想再试的项；主按钮回到“添加 {N} 个模型”，再点只添加仍然勾选、还没添加的项。焦点移到第一个失败的项，没有失败的项时移到主按钮。

### 手动添加与编辑模型

添加是一个 Dialog（宽 520px），标题“添加模型”，只有两个字段。容量和思考档位由 Host 在添加时按内置的模型目录填好，目录里没有的模型用保守的默认值；添加之后在列表里可以改。

| 字段 | 控件 | 规则 |
|---|---|---|
| 模型 ID | Input，等宽 | 必填，去掉首尾空白后 1–200 个字符。说明：“发给服务的模型名，例如 gpt-5-mini。” |
| 显示名 | Input | 选填，留空时用模型 ID。最多 200 个字符 |

- 字段下面一行说明：“上下文容量、最大输出和思考档位会按内置的模型目录填写；目录里没有这个模型时用保守的默认值（上下文 128 K、输出 8.2 K、不支持思考），添加后可以修改。”
- 按钮“取消”“添加”。“添加”调用 `model/create`，只带 `providerId`、`modelId` 和填了的 `name`。成功后弹窗关闭，新的一行出现在列表末尾并获得焦点。

编辑是同样大小的 Dialog，标题“编辑模型”，载入这个模型当前的值：

| 字段 | 控件 | 规则 |
|---|---|---|
| 模型 ID | Input，等宽 | 同上 |
| 显示名 | Input | 选填，最多 200 个字符。清空后保存时，界面把模型 ID 作为 `name` 提交 |
| 上下文容量 | Input，只接受数字 | 正整数，单位 token。输入框右边显示换算后的写法（“128 K”） |
| 最大输出 | Input，只接受数字 | 正整数，不大于上下文容量 |
| 思考档位 | ToggleGroup 的多选形态（`multiple`），六段：极低、低、中、高、极高、最高 | 每一段各自开关，可以一个都不选。说明：“这个模型支持的思考强度。一个都不选表示不支持思考。” |

- 按钮“取消”“保存”。“保存”调用 `model/update`，`patch` 只带改过的字段，`revision` 是弹窗打开时这个模型的值；没有改动时“保存”禁用。成功后弹窗关闭，这一行显示新的值，焦点回到它的“编辑”按钮。
- 是否支持图片输入（`input`）不在界面上显示，保存时不带这个字段。
- 两个弹窗都是：`Esc` 和“取消”关闭并放弃输入；有输入时点遮罩不关闭；单行输入框里按 `Enter` 等于点主按钮，输入法组字时除外。
- 请求期间：主按钮在超过 300ms 后显示 Spinner，字段只读，“取消”不可点，`Esc` 与点遮罩不关闭弹窗；请求返回后恢复。

字段错误显示在字段下方，其余显示在按钮上方：

| 情况 | 文案 |
|---|---|
| 模型 ID 为空 | “填写模型 ID。” |
| 模型 ID 或显示名超过 200 个字符 | “不能超过 200 个字符。” |
| 容量不是正整数 | “需要是大于 0 的整数。” |
| 最大输出大于上下文容量 | “最大输出不能大于上下文容量。” |
| `model.invalid_capacity`（另一个容量刚在别处被改过，合起来不满足约束） | 最大输出下方：“最大输出不能大于上下文容量。” |
| `model.duplicate` | 模型 ID 下方：“这个服务下已经有这个模型。” |
| `model.conflict` | `warning` 变体的 Alert：“这个模型刚在别处被修改。”，按钮“覆盖保存”“放弃我的修改”，做法同模型服务 |
| `model.not_found` | “这个模型已被删除。”，只剩“关闭”按钮 |
| `model.provider_not_found` | 关闭弹窗，按“这个模型服务已被删除”处理 |
| 其他 | “无法添加模型。”或“无法保存模型。”，带“详情” |

### 删除

两种删除都用 AlertDialog 确认，默认焦点在“取消”；请求期间确认按钮显示 Spinner，两个按钮都不可点，`Esc` 和点遮罩不关闭弹窗。

| | 删除模型 | 删除模型服务 |
|---|---|---|
| 标题 | “删除模型“{显示名}”？” | “删除模型服务“{名称}”？” |
| 正文 | “使用这个模型的会话需要重新选择模型。” | “将同时删除它的 {N} 个模型和已保存的 API Key。使用这些模型的会话需要重新选择模型。” |
| 按钮 | “取消”“删除模型”（`destructive`） | “取消”“删除模型服务”（`destructive`） |
| 调用 | `model/delete` | `modelProvider/delete` |
| 成功 | 弹窗关闭，行消失；焦点移到下一行，没有就上一行，再没有就“从服务获取” | 弹窗关闭，回到列表；焦点移到原位置的下一行，没有就“添加模型服务” |
| 对象已不存在（`model.not_found`、`model_provider.not_found`） | 当作成功 | 当作成功 |
| 其他失败 | 弹窗保持打开，正文下方“无法删除模型。”加“详情” | 弹窗保持打开，正文下方“无法删除模型服务。”加“详情” |

- 删除模型服务的正文按实际情况取：没有模型时不写“它的 {N} 个模型和”，没有保存 Key 时不写“和已保存的 API Key”，两样都没有时正文是“这个模型服务将从 Sokami 中删除。”。
- 正在被会话使用的模型和模型服务也可以删除。删除后那些会话的模型选择器显示“选择模型”，发送不可用，直到重新选择。
- 被删除的模型是新会话的默认模型时，默认选择改由[新会话的默认选择](#新会话的默认选择)的规则给出，不需要用户处理。

### 键盘

| 位置 | 键盘路径 |
|---|---|
| 模型选择器 | 触发器上 `Enter`、`Space`、`↓` 打开。打开后焦点在搜索框：`↑` `↓` 移动高亮（跨分组），`Enter` 选定高亮项，`Tab` 到“管理模型…”，`Esc` 关闭并把焦点还给触发器。输入法组字时 `Enter` 交给输入法 |
| 思考强度 | 触发器上 `Enter`、`Space`、`↓` 打开；`↑` `↓` 移动，`Enter` 或 `Space` 选定，`Esc` 关闭并把焦点还给触发器 |
| 引导 | 按钮在输入区之前的 Tab 顺序里，`Enter` 或 `Space` 触发 |
| 模型服务列表 | 列表是一个 Tab 停靠点：`↑` `↓` 在行之间移动，`Home` `End` 到首尾，`Enter` 进入详情，`Shift+F10` 或菜单键打开这一行的菜单 |
| 模型服务详情 | Tab 顺序：“← 全部模型服务”、各字段、“高级”、“检查连接”、“取消”、“保存”、“从服务获取”、“手动添加”、各模型行的“编辑”与“删除”、“删除模型服务”。单行输入框里 `Enter` 等于点“保存”，输入法组字时除外；兼容设置的文本框里 `Enter` 换行 |
| 从服务获取 | 焦点在搜索框：`↑` `↓` 移动高亮，`Enter` 勾选或取消勾选高亮项，`Tab` 到“全选”和底部按钮，`Esc` 关闭 |

设置视图里的 `Esc`（返回工作台）由 settings 处理；本插件的浮层和弹窗打开时 `Esc` 先关闭它们。详情页不拦截 `Esc`：未保存的修改留在内存里，不会丢。

### 窄窗

- 输入区最窄时（见 [composer](../composer/README.md#窄窗与最小窗口)）模型选择器的显示名先截断，最短保留 4 个字符加省略号；思考强度的文字不截断。
- 模型选择器的弹出层宽度不超过窗口宽度减 32px；靠近窗口边缘时自动偏移，保持在窗口内。
- 模型页的字段始终单列。内容列变窄时列表行的第二行截断主机名，按钮不换行。
- 弹窗的宽度不超过窗口宽度减 32px，高度不超过窗口高度减 32px；窗口高 480px 时“从服务获取”的列表随之变矮并在内部滚动，底部按钮始终可见。
- 设置视图的目录在窄窗下的表现由 [settings](../settings/README.md) 决定。

## 插槽

本插件不声明插槽。注册：

| 插槽 | 声明者 | 内容 | 收到的数据 | 注册项 |
|---|---|---|---|---|
| `composer.notice` | [composer](../composer/README.md#插槽) | 没有模型时的引导 | `{ target }` | `id: "models-onboarding"`，`order: 10` |
| `composer.controls` | composer | 模型选择器 | `{ target }` | `id: "model"`，`order: 10` |
| `composer.controls` | composer | 思考强度 | `{ target }` | `id: "reasoning"`，`order: 20` |
| `settings.page` | [settings](../settings/README.md) | 模型页 | 不使用框架给页面的数据 | `key: "models"`，`order: 20`（外观之后、关于之前）；`meta` 是 `{ title, icon: "Box" }`：标题“模型”的词典键与图标名 |

- 模型页显示列表还是某个模型服务的详情，是本插件自己的界面状态，不是设置视图的子页面：目录里只有“模型”一项。
- 页面标题“模型”、内容列的宽度与滚动由 settings 的框架提供，本插件只渲染标题以下的内容。详情页顶部的“← 全部模型服务”和模型服务的名称是本插件自己画的，排在框架的页面标题下面。
- `settings.page` 是键控插槽，注册项的字段是 `key`、`order`、`meta`、`component`，页面组件的 props 是 `{}`（[settings](../settings/README.md#插槽)）。插槽的模型见[桌面 GUI](../../../docs/subsystems/desktop-gui.md)。

## 命令与快捷键

| 命令 | 标题 | 参数 | 默认快捷键 | 可用条件 | 动作 |
|---|---|---|---|---|---|
| `models.openSettings` | 打开模型设置 | `{ providerId?: ModelProviderId }` | 无 | 始终 | 打开设置视图的模型页。带 `providerId` 且这个模型服务存在时显示它的详情，否则显示列表 |
| `models.addProvider` | 添加模型服务 | — | 无 | 已连接 Host | 打开设置视图的模型页，并显示添加模型服务的表单；有一份没保存的添加表单时回到那一份 |

- “已连接 Host”即 `ctx.host.connection` 的快照里 `state` 是 `"connected"`，这个源放进命令的 `watch`。参数类型用声明合并登记在 [commands](../commands/README.md#commandmap) 的 `CommandMap`，写在本插件的 `src/commands.ts`。
- 两个命令都先执行 [settings](../settings/README.md) 的 `settings.open`（`ctx.commands.run("settings.open", { page: "models" })`）切到设置视图的模型页，再改本插件自己的界面状态。
- 调用方：引导里的按钮、模型选择器的“管理模型…”、[conversation](../conversation/README.md#错误提示) 的错误提示里的“打开模型设置”。
- 本插件执行但不注册的命令：`settings.open`（settings）、`composer.focus`（[composer](../composer/README.md#命令与快捷键)）。命令与快捷键的总表在 [commands](../commands/README.md)。

## 状态

### 客户端模型 `ctx.models`

模型服务与模型在界面一侧的镜像，在 `src/model.ts`：不导入 React 和 Cordis，`host`、`settings`、`sessions` 与记日志的函数从参数进来；`src/service.ts` 的服务类把它接成 `ctx.models`（[客户端模型怎样做成服务](../../../docs/cookbook/adding-a-desktop-plugin.md)）。数据以 Host 为准：不做乐观更新，只在收到响应或通知后改变。

```ts
// 示意，精确类型以源码为准
interface ModelSelection {
  modelId: ModelId;
  reasoning: ReasoningLevel;
}

type ResolvedSelection =
  | { state: "none" }
  | { state: "ok"; model: Model; reasoning: ReasoningLevel }
  | { state: "model_missing"; reasoning: ReasoningLevel }
  | { state: "reasoning_unsupported"; model: Model; reasoning: ReasoningLevel };

interface ModelsClient {
  readonly status: "loading" | "ready" | "error";
  readonly error: RpcError | null;                       // status 为 error 时
  providers(): readonly ModelProvider[];                 // 按添加的先后，各带自己的模型
  getProvider(id: ModelProviderId): ModelProvider | undefined;
  models(): readonly Model[];                            // 全部模型：按模型服务的顺序，服务内按添加的先后
  getModel(id: ModelId): Model | undefined;
  reload(): Promise<void>;                               // modelProvider/list；不拒绝

  // 可观察的源：@sokami/store 的 Source
  readonly stateSource: Source<{ status: "loading" | "ready" | "error"; error: RpcError | null }>;
  readonly providersSource: Source<readonly ModelProvider[]>;
  selectionSource(target: Target): Source<ResolvedSelection>;   // 同一个位置返回同一个源

  // 选择
  defaultSelection(): ModelSelection | null;             // 新会话的默认选择；一个模型都没有时为 null
  selectionFor(target: Target): ResolvedSelection;       // 一个位置当前的选择，以及它能不能用
  select(target: Target, selection: ModelSelection): Promise<void>;

  // 配置的写操作，与 Host 的方法一一对应
  createProvider(input: ModelProviderInput): Promise<ModelProvider>;
  updateProvider(id: ModelProviderId, revision: string, patch: ModelProviderPatch): Promise<ModelProvider>;
  deleteProvider(id: ModelProviderId): Promise<void>;
  checkProvider(draft: ModelProviderDraft, signal: AbortSignal): Promise<CheckResult>;
  listRemoteModels(draft: ModelProviderDraft, signal: AbortSignal): Promise<RemoteModelsResult>;
  createModel(input: ModelInput): Promise<Model>;
  updateModel(id: ModelId, revision: string, patch: ModelPatch): Promise<Model>;
  deleteModel(id: ModelId): Promise<void>;
}
```

`Target` 是 [sessions](../sessions/README.md#客户端模型-ctxsessions) 的位置类型，其余类型来自 Host models 的协议文件。

- `apply` 里先用 `ctx.host.onNotification` 登记四个通知，再登记 `ctx.host.onConnected(listener)`；监听里调用 `modelProvider/list`（即 `reload()`），初次读取和每次重连之后的重读是同一条路径（[onConnected](../connection/README.md#onconnected)）。之后靠通知同步：

| 通知 | 对镜像 |
|---|---|
| `modelProvider/updated` | 按 `provider.id` 新增或整体替换这个模型服务，连同它的全部模型 |
| `modelProvider/removed` | 按 `providerId` 删除模型服务和它名下的模型 |
| `model/updated` | 在 `model.providerId` 指的模型服务里按 `model.id` 新增或替换 |
| `model/removed` | 从 `providerId` 指的模型服务里删除 `modelId` |

- 新增的对象按顺序放进去，不是追加在末尾：模型服务与模型都按 `createdAt` 升序，相同时按 `id` 升序，与 [Host](../../host/models/README.md#配置方法) 的顺序相同。所以检查连接的提示里说的“第一个模型”就是 Host 实际用的那一个。
- 写方法的响应带回的对象按同样的方式并入，所以 `createProvider()` 返回时新的模型服务已经在 `providers()` 里；响应和通知先后到达不会产生重复。
- 写方法失败时拒绝，错误是 `@sokami/rpc` 的 `RpcError`，由发起操作的界面用 `businessCode(error)` 取 `data.code` 后显示；请求不排队、不重发，连接不可用时立即以 `protocol.connection_closed` 拒绝；模型自身不保存操作级的错误。`model_provider.conflict`、`model.conflict` 的 `details` 只有当前的 `revision`（[并发修改](../../../docs/subsystems/protocol.md#并发修改)）：镜像里这个对象的 `revision` 与它相等时直接拒绝，引起冲突的那次修改的通知已经到了；不相等时先等一次 `reload()` 再拒绝。所以界面处理冲突时读到的镜像总是当前的内容。
- `checkProvider()`、`listRemoteModels()` 的连接失败不是拒绝，在返回值的 `type: "failed"` 里。`signal` 中止时经 `ctx.host` 取消请求，Promise 以取消拒绝，界面不把它当错误显示。
- 三个源是 [`@sokami/store`](../../../packages/store/README.md) 的 `Source`。注册组件时经 `inject` 的 `sources` 交给渲染器，组件得到对应的钩子；`apply` 里的代码和别的插件直接读属性与方法（[组件拿数据的通道](../../../docs/subsystems/desktop-gui.md#组件拿数据的通道)）。
- `selectionSource(target)` 的快照就是 `selectionFor(target)` 的结果，在这些情况下更新：镜像或 `status` 变了；`models.defaultModel`、`models.defaultReasoning` 变了（`ctx.settings`）；这个会话摘要里的 `modelId` 或 `reasoning` 变了（`ctx.sessions`）。结果没变时保持同一个引用。位置按会话 ID 比较，“新会话”位置按工程 ID 比较。
- 快照不可变：每次变化产生新的数组，没变的模型服务和模型对象保持同一个引用。
- 通知的登记与 `onConnected` 的监听经返回撤销函数的登记接口注册，插件卸载时撤销，并中止进行中的检查与获取。
- API Key 的明文不进入这个模型：它只作为 `createProvider()`、`updateProvider()`、`checkProvider()` 的参数经过。

`status` 的变化：

| 发生了什么 | `status` |
|---|---|
| 插件启动 | `"loading"` |
| 一次 `modelProvider/list` 成功 | `"ready"`，此后不再离开 |
| 还没有读到过时，一次读取失败，原因不是连接结束 | `"error"`，`error` 是那个 `RpcError` |
| 还没有读到过时，重新读取开始（“重试”，或重新连上） | `"loading"`，`error` 清空 |

- `reload()` 自己接住失败，返回的 Promise 不拒绝。原因是 `protocol.connection_closed` 时什么也不改，等下一次重新连上。其余原因记一条日志（`model list load failed`，带异常）：还没有读到过时是 `error` 级，并把 `status` 改成 `"error"`；已经读到过时是 `warn` 级，保留原有的内容。
- 已经 `"ready"` 之后的重读不回到 `"loading"`：重新连上时，模型页的列表、模型选择器和发送按钮照常显示断开前的内容，响应到达后换成新的。
- 响应到达时用它整体替换镜像，没变的模型服务和模型对象保持原来的引用。Host 的 `modelProvider/list` 是同步处理的，响应反映的是它在消息序列里那个位置的状态，此后的变化由通知逐条带来，所以替换之后不需要再合并；读取在途时到达的通知照常并入，随后被响应覆盖。
- 同一时刻只采用最近一次读取的结果：较早发出的读取后到时丢弃。读取在途时再调用 `reload()` 不发第二个请求，返回同一个 Promise。
- 连接断开期间镜像保留断开前的内容，`status` 不变。

别的插件经 `ctx.models` 使用模型配置：[composer](../composer/README.md#发送按钮) 用 `stateSource` 和 `selectionSource()` 判断能否发送，创建会话时用 `defaultSelection()` 带上模型与思考强度。

### 一个位置的选择

`selectionFor(target)` 给出一个位置当前的模型与思考强度，以及它们能不能用。模型选择器、思考强度和输入区的发送按钮都读它，判断只写在这一处。

| `state` | 条件 | 界面 |
|---|---|---|
| `"none"` | 一个模型都没有 | 引导；发送不可用 |
| `"ok"` | 模型存在，思考强度是 `off` 或在模型的 `reasoningLevels` 里 | 正常 |
| `"model_missing"` | 会话记录的模型在镜像里找不到 | 模型选择器显示“选择模型”；发送不可用 |
| `"reasoning_unsupported"` | 模型存在，会话记录的思考强度不是 `off`，也不在模型的 `reasoningLevels` 里 | 思考强度带警告；发送不可用 |

- 会话位置：模型与思考强度取自 `ctx.sessions.get(sessionId)` 的摘要（`modelId`、`reasoning`）。会话不在列表里时（它刚被删除，当前位置即将换走）按“新会话”位置算。
- “新会话”位置：`defaultSelection()` 不为空时是 `"ok"`，否则是 `"none"`。后两种状态只出现在会话位置。
- `status` 不是 `"ready"` 时返回 `"none"`；调用方先看 `status`，区分“还在加载”“加载失败”和“没有模型”。
- 后两种状态下不替用户改选：Host 不接受这样的轮次，界面在发送之前就说明，由用户重新选择。

### 新会话的默认选择

“新会话”位置还没有会话，它的模型与思考强度取自两个设置键。`defaultSelection()` 的算法：

1. 一个模型都没有：返回 `null`。
2. 模型：`models.defaultModel` 指的模型存在就用它；否则（从没选过，或那个模型已被删除）用 `models()` 的第一个。
3. 思考强度：`models.defaultReasoning` 是 `off` 或在所选模型的 `reasoningLevels` 里就用它；否则用 `off`。

第 2、3 步的回落只是算出来的结果，不写回设置。设置键只在用户自己选择时写入。

`select(target, selection)` 是模型选择器与思考强度共用的入口：

| 位置 | 做什么 |
|---|---|
| 一个会话 | 调用 `session/setModel`，参数是 `sessionId`、`modelId`、`reasoning`。本插件不使用它的返回值：成功后会话摘要经 `session/updated` 更新，两个控件随之变化。然后把这次选择写成默认选择（见下一行） |
| “新会话”位置 | 经 `ctx.settings.set()` 写 `models.defaultModel` 与 `models.defaultReasoning`：先模型、后思考强度，一次一个；值没有变的键不发请求。任何一次失败，返回的 Promise 以那个 `RpcError` 拒绝，后面的键不再写 |

- 所以新会话默认使用上一次选用的模型和思考强度，不论上一次是在哪个位置选的。
- `session/setModel` 失败时不写默认选择。它的错误码是 `session.not_found` 与 `model.not_found`（模型的 ID 不存在）；思考强度不被模型支持是参数错误（`-32602`），界面在调用之前已经把不支持的档位换成 `off`，不会触发（[新建与修改](../../../docs/subsystems/sessions.md#新建与修改)）。会话位置上，写默认选择失败只记一条警告（`default selection save failed`，带异常；原因是 `protocol.connection_closed` 时不记），返回的 Promise 照常兑现：这次切换的结果由 `session/setModel` 决定。
- “新会话”位置上，写设置就是切换本身，所以失败要让调用它的菜单知道：菜单保持打开并显示错误（[模型选择器](#模型选择器)的失败表，设置的错误走“其他”一行）。第一个键写成、第二个失败时不把第一个写回去：`selectionFor()` 按设置的实际值给出结果，是新模型加原来的档位，新模型不支持那个档位时按[默认选择](#新会话的默认选择)的规则是 `off`。界面显示的就是这个结果，用户可以再选一次。
- 会话位置的选择以会话摘要的 `modelId` 与 `reasoning` 为准，不在本地先改。
- 轮次运行中可以调用：进行中的请求不受影响，下一次请求（包括重试）用新的选择。

### 什么存在哪

| 状态 | 位置 |
|---|---|
| 模型服务、模型 | Host（`models_provider`、`models_model`），界面只读镜像 |
| API Key | Host 的凭据文件。界面只知道是否已设置和末四位 |
| 新会话的默认模型与思考强度 | 设置键 `models.defaultModel`、`models.defaultReasoning`，由 Host 的 `models` 声明 schema 与默认值 |
| 会话选定的模型与思考强度 | Host 的 `sessions`（会话摘要），本插件经 `session/setModel` 修改 |
| 模型页显示列表、哪个模型服务的详情，还是添加表单 | 本插件的视图 store（`@sokami/store` 的 `defineStore`），仅内存。离开模型页或设置视图再回来时保持离开时的样子；`models.openSettings` 不带 `providerId` 时回到列表 |
| 各模型服务未保存的表单内容、检查连接的结果、是否正在检查 | 同一个视图 store，仅内存，按模型服务保存。中止检查用的 `AbortController` 不进 store，留在 `apply` 的闭包里 |
| 弹窗的开合与其中的输入、搜索内容、列表的勾选 | 同一个视图 store，仅内存；弹窗关闭时清除 |

本插件不拥有设置键。

## 配置

无。

## 测试

数据层在 `node --test` 里测，`host`、`settings`、`sessions`、`commands` 用假的（[替身](../../../docs/testing.md#替身)）。表单的校验、补丁的生成、冲突时的字段比较、容量的写法、搜索的匹配、批量添加的流程、错误文案的映射写成不导入 React 的函数，放在 `src/` 下以用途命名的文件里，组件只负责显示。

| 测什么 | 断言 |
|---|---|
| 镜像 | 四个通知各自的结果；新增的对象按 `createdAt`、`id` 排进去；写方法的响应与通知先后到达不产生重复；没变的对象保持同一个引用；`modelProvider/removed` 连同它名下的模型一起删除 |
| `status` | [`status` 的变化](#客户端模型-ctxmodels)那张表的每一行；`reload()` 不拒绝；已经 `ready` 后重读失败保留内容；较早的读取后到时被丢弃；在途时再次 `reload()` 只发一个请求；`protocol.connection_closed` 时什么也不改 |
| 写方法 | 失败时以原来的 `RpcError` 拒绝，镜像不变；冲突时镜像的 `revision` 与 `details.revision` 不相等就先重读再拒绝，相等就不重读 |
| 新会话的默认选择 | [算法](#新会话的默认选择)的三步：没有模型；默认模型存在；没设置或指向不存在的模型时用第一个；思考强度不被支持时用 `off`；回落不写设置 |
| 一个位置的选择 | [那张表](#一个位置的选择)的四种 `state`；会话不在列表里时按“新会话”位置；`status` 不是 `"ready"` 时是 `"none"`；结果没变时 `selectionSource()` 的快照是同一个引用；同一个位置返回同一个源 |
| `select()` | 会话位置调用 `session/setModel` 后写默认选择，失败时不写；会话位置写默认选择失败只记警告、Promise 兑现。“新会话”位置只写设置键：先模型后思考强度，值没变的不写；第一个失败时不写第二个；任何一个失败时 Promise 拒绝，已经写成的不回滚 |
| 连接表单的校验 | [校验表](#连接表单)的每一行；三条不阻止保存的提示各自的条件（本机地址不提示明文传输） |
| 补丁的生成 | 只带改过的字段；API Key 的三种情况（没动、更换、清除）；“更换”后留空等于没动；请求头的增删改得到整份新的 `headers`；兼容设置留空得到 `null` |
| 检查连接的草稿 | [取法表](#检查连接)的每一行 |
| 冲突时的字段比较 | 列出的字段与当前值；API Key 只给出“已更换”“已清除”“已设置” |
| 错误文案的映射 | 保存、检查连接（含没带 Key 时的 `model.unauthorized`）、模型的添加与编辑、两种删除、切换模型各表的每一行 |
| 容量的写法 | `999`、`1000`、`8192`、`128000`、`1000000`、`1500000` 各自的结果 |
| 搜索 | 模型选择器：每个词都要匹配、匹配模型服务名、不区分大小写、没有匹配项的分组隐藏。“从服务获取”：匹配模型 ID 与显示名，不清除被隐藏项的勾选；“全选”只作用于可见且尚未添加的项 |
| 批量添加 | 按列表顺序一次一个；`model.duplicate` 当作成功；一项失败后继续后面的项；“停止”之后不再发下一个请求；`model.provider_not_found` 与 `protocol.connection_closed` 时停止；再点只添加仍然勾选、还没添加的项 |
| 视图 store | 每个操作的结果；表单内容按模型服务保存，添加中的单独保存；模型服务被删除时清除的两种时机；检查的结果在相关字段改动后清除；添加被打断的标记在再次保存或取消时清除 |
| 命令 | `models.addProvider` 的可用条件；两个命令先执行 `settings.open` 再改界面状态；`providerId` 不存在时显示列表；有没保存的添加表单时回到那一份 |

界面靠实际操作检查（[界面的人工检查](../../../docs/testing.md#界面的人工检查)）：

- 首次使用的整条路径：引导、添加模型服务、自动打开“从服务获取”、添加模型、返回后可以发送，草稿还在。
- 连接表单：三种协议的占位文字与说明；三条提示；高级里的请求头与兼容设置；字段错误出现在字段下方，焦点移到第一个出错的字段。
- API Key 的五种显示；保存后只显示末四位；“更换”“清除”与各自的撤销。
- 未保存的修改：离开详情页再回来还在，列表行有“未保存”；“取消”恢复；添加中的表单离开后再点“添加模型服务”回到原样。
- 检查连接：成功的两种、失败的提示与“详情”、检查中点“取消”、改动字段后结果清除。
- 从服务获取：获取中、失败、空列表、搜索与全选、已添加的项、添加中的进度与“停止”、有项失败后的样子与再次添加。
- 手动添加与编辑：两个弹窗的校验与请求期间的状态；思考档位的多选，可以一个都不选。
- 两种删除的确认与焦点的去向；删除正在被会话使用的模型后，那个会话的选择器显示“选择模型”。
- 模型选择器：分组、搜索、选定时的 Spinner 与关闭、失败时的一行错误、“管理模型…”；思考强度的菜单与档位不被支持时的警告。
- 只用键盘走完[键盘](#键盘)表的每一行；输入法组字时 `Enter` 不触发保存。
- 在任务管理器里结束 Host：模型页保留内容，发请求的控件禁用并有说明，表单仍可编辑；重新启动后恢复并重新读出。
- 窄窗：弹窗不超出窗口；窗口高 480px 时“从服务获取”的列表在内部滚动，底部按钮可见。

## 限制与后续

- 没有内置的服务预设：地址、协议都由用户填写，界面只给随协议变化的占位文字和说明。没有 OAuth 登录。
- 手动添加时看不到内置目录会给出什么容量，要添加之后才能看到并修改。
- 自定义请求头不加密，并且会显示在界面上。
- 兼容设置只有一个 JSON 文本框，不逐项列出开关；写错的开关要到请求时才暴露。
- 模型和模型服务不能手动排序，模型不能在模型服务之间移动，不能批量删除。
- 是否支持图片输入不显示也不能改：v0.1 没有功能使用它。
- 检查连接的结果不保存，重启后不保留。
- 未保存的表单内容只在本次运行内保留。
- 模型选择器没有“最近使用”和收藏；模型多的时候靠搜索。

### v0.2 起

- 费用估算与用量汇总的显示。Host 一侧的范围见 [Host models 的 README](../../host/models/README.md)。
