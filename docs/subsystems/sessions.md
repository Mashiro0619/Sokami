# 会话

会话的全部历史是一个仅追加的会话事件序列：界面上显示的、发给模型的，都从它重建。本页定义会话、轮次、步骤、条目四个对象，会话事件，发送、停止、失败、重试、分叉、退出与重开时依次发生什么，GUI 按什么顺序收到哪些通知，模型上下文怎么构成，以及草稿。

这些语义由 Host 插件 [`sessions`](../../plugins/host/sessions/README.md) 实现，由桌面的 [`sessions`](../../plugins/desktop/sessions/README.md)、[`conversation`](../../plugins/desktop/conversation/README.md)、[`composer`](../../plugins/desktop/composer/README.md)、[`models`](../../plugins/desktop/models/README.md) 消费。

- 每个方法的参数 schema 与返回、通知载荷的精确类型、`CREATE TABLE`、配置在 `sessions` 的 README，类型定义在它的 `src/protocol.ts`。本页给出跨插件要对齐的对象、字段和规则。
- 订阅、错误、并发修改、取消的通用规则在[通信协议](protocol.md)；事件表与事务在[存储](storage.md#会话事件)；助手输出、错误分类、历史消息怎样转成模型协议的格式在[模型层](models.md)；状态用词在[术语表](../glossary.md#状态用词)。
- v0.1 只有对话，没有工具。后续版本的内容只出现在 [v0.2 起](#v02-起)。
- 下文单说 `sessions`、`models`、`projects` 时指 Host 插件；桌面插件写作“桌面的 `sessions`”。

| 方法 | 作用 | 本页的位置 |
|---|---|---|
| `session/list` | 取全部会话的摘要 | [会话摘要](#会话摘要) |
| `session/start`、`session/getSendReceipt`、`session/create`、`session/rename`、`session/setModel` | 新建、改名、切换模型或思考强度 | [新建与修改](#新建与修改) |
| `session/prepareDelete`、`session/delete` | 核对独立工作区并删除会话 | [删除](#删除) |
| `session/subscribe`、`session/readPage`、`session/readWindow`、`session/readItem`、`session/readCompaction`、`session/unsubscribe` | 订阅会话和回读历史 | [订阅](#订阅) |
| `turn/start` | 发送一条消息 | [发送](#发送) |
| `turn/interrupt` | 停止运行中的轮次 | [停止](#停止) |
| `turn/edit` | 按消息 ID 从选中消息前分叉并重发 | [失败与重试](#失败与重试) |
| `turn/retry` | 末轮追加尝试，历史轮次分叉重试 | [失败与重试](#失败与重试) |
| `session/fork` | 在一个轮次处分叉出一个新会话 | [分叉](#分叉) |
| `draft/get`、`draft/set` | 读写草稿 | [草稿](#草稿) |

## 对象

```text
会话 session
└─ 轮次 turn            一条用户输入引出的全部工作
   └─ 步骤 step         一次模型请求
      └─ 条目 item      用户消息、助手消息
```

| 对象 | ID 前缀 | 说明 |
|---|---|---|
| 会话 | `ses_` | 属于一个项目，或不属于任何项目；创建后不能改所属项目。记录选定的模型与思考强度 |
| 轮次 | `trn_` | 从领取一条用户输入开始，到不再欠任何工作为止 |
| 步骤 | `stp_` | 一次模型请求。发出请求之前先记录这次请求的全部可变输入 |
| 条目 | `itm_` | 界面渲染和模型上下文的基本单元：一条用户消息，或一次模型请求产生的助手消息 |

- ID 由 Host 生成，格式见 [ID 与时间](../conventions.md#id-与时间)。
- 轮次、步骤、条目的 ID 在一个会话之内唯一，跨会话不保证：[分叉](#分叉)出来的会话带着来源的事件，其中的 ID 原样保留，两个会话里因此有相同的轮次 ID 和条目 ID。协议里指一个轮次的地方都同时带会话 ID；GUI 存轮次和条目时按会话分开，不拿它们的 ID 当全局的键。
- 同一会话同一时刻最多一个轮次在运行，由 Host 判定。
- v0.1 的一个轮次恰好有一个步骤、两个条目：用户消息在前，助手消息在后。
- 步骤不是协议里的独立对象：它的请求快照随助手消息条目给到 GUI。

### 会话摘要

会话摘要 `SessionSummary` 是侧栏和标题栏用的那部分状态。它是全局对象：`session/list` 返回全部会话的摘要（顺序不作保证，GUI 自己按 `lastActivityAt` 排），任何一项变化都以 `session/updated`（载荷是完整的摘要）发给所有完成握手的连接，不需要订阅。

```ts
// 示意；精确类型在 @sokami/host-sessions/protocol
interface SessionSummary {
  id: SessionId;
  projectId: ProjectId | null;
  removedProject: { id: ProjectId; name: string; path: string } | null;
  title: string;
  modelId: ModelId;
  protocol: ModelProtocol | null;
  reasoning: ReasoningLevel;
  createdAt: number;
  lastActivityAt: number;
  lastTurn: { id: TurnId; status: Turn["status"]; interruptReason?: Turn["interruptReason"] } | null;
}
```

| 字段 | 含义 | 来自 |
|---|---|---|
| `projectId` | 会话所属的在册项目。会话不属于项目，或它的项目已被移除时为 `null` | `session.created` 记录的项目 ID，读出时经 `ctx.projects.get()` 解析 |
| `removedProject` | 会话记录的项目已被移除时，是它的 ID 和移除前的名称、路径；其余情况为 `null` | 同上 |
| `title` | 标题。还没有任何消息、也没改过名的会话是空串 | 最后一条 `session.renamed`；没有时取第一条 `user.message` 算出的默认标题 |
| `modelId`、`protocol`、`reasoning` | 会话选定的模型、可选线协议（`null` 表示跟随模型默认协议）与思考强度，下一次请求使用它们 | 最后一条 `session.model_changed`；没有时取 `session.created` |
| `createdAt` | 创建时间；分叉出来的会话是分叉的时间 | 最后一条 `session.forked` 的时间；没有时取 `session.created` 的时间 |
| `lastActivityAt` | 最后活动时间，侧栏按它排序 | 最后一条 `turn.started` 或 `session.forked` 的时间；两者都没有时等于 `createdAt` |
| `lastTurn` | 最后一个轮次的 ID、状态和中断原因；没有轮次时为 `null` | 最后一条 `turn.started`，以及它的 `turn.completed` |

- 摘要是投影：存在 `sessions_summary` 里，与事件在同一个事务里更新，随时可以按上表从事件重算。
- `projectId` 与 `removedProject` 不落在摘要表里，每次读出摘要时算：摘要表只存 `session.created` 记录的项目 ID，`ctx.projects.get()` 返回带 `removedAt` 的记录时 `projectId` 为 `null`、`removedProject` 取它的 ID、名称和路径。所以移除项目不改写任何会话数据，见[项目被移除](#项目被移除)。
- `lastActivityAt` 只随发送和重试变化；分叉出来的会话从分叉的时间算起。改名、切换模型、回复结束、启动时的补记都不改变它，侧栏的顺序因此只随用户自己的操作变动。
- `modelId` 可以指向已被删除的模型：删除模型不改写会话。这样的会话可以查看，发送和重试被拒绝，直到用 `session/setModel` 另选一个。
- 会话没有自己的状态字段。侧栏里会话显示的是 `lastTurn` 的状态。
- 默认标题：把第一条用户消息里连续的空白（含换行）各压成一个空格、去掉首尾空白，取前 30 个字素（`Intl.Segmenter` 的 `grapheme`），不加省略号。

### 轮次

```ts
// 示意；精确类型在 @sokami/host-sessions/protocol
interface Turn {
  id: TurnId;
  status: "running" | "completed" | "interrupted" | "failed";
  interruptReason?: "user" | "host_shutdown" | "host_restarted" | "schedule_timeout";
  retryOf?: TurnId;                                            // 这个轮次是对哪个轮次的重试
  startedAt: number;
  completedAt?: number;                                        // running 时没有
}
```

- 状态的含义与转换见[轮次的状态](#轮次的状态)。
- 一个轮次已被取代，当且仅当同一会话里有另一个轮次的 `retryOf` 等于它的 ID。这是唯一的判定规则：Host 构建上下文、GUI 折叠显示都按它算，协议里没有单独的“已被取代”字段。
- 最后一个轮次指 `turn.started` 的 `seq` 最大的那个。它不可能已被取代。

### 条目

```ts
// 示意；精确类型在 @sokami/host-sessions/protocol
type Item = UserMessageItem | AssistantMessageItem;

interface UserMessageItem {
  type: "userMessage";
  id: ItemId;
  startedAt: number;
  completedAt: number;
  text: string;
}

interface AssistantMessageItem {
  type: "assistantMessage";
  id: ItemId;
  stepId: StepId;
  startedAt: number;
  completedAt?: number;            // 还在生成时没有
  request: {                        // 这一步请求的快照里界面用得上的部分，取自 step.started
    provider: { id: ModelProviderId; name: string; baseUrl: string };
    model: { id: ModelId; modelId: string; name: string };
    reasoning: ReasoningLevel;
  };
  blocks: AssistantBlock[];        // 还在生成时是到此刻为止收到的内容
  outcome?: AssistantOutcome;      // 生成结束后一定有
  error?: ModelError;              // outcome 为 failed 时一定有
  usage?: ModelUsage;              // 服务报告了用量时有
}
```

- 条目自己不带轮次 ID。它属于哪个轮次由所在的位置给出：订阅的响应里条目列在它的轮次之下，通知里另有 `turnId`。一个轮次里条目的顺序就是它们产生的先后。
- `AssistantBlock`、`AssistantOutcome`、`ModelError`、`ModelUsage` 的定义见[助手输出](models.md#助手输出)。条目里的 `blocks`、`outcome`、`error`、`usage` 就是 `assistant.message` 事件保存的助手输出里的同名字段。
- 助手输出里的 `replay` 与 `rawFinishReason` 不进条目：`replay` 只给适配器用，可能很大，GUI 永远拿不到它。
- 条目的 `type` 是开放的联合，v0.2 起会增加。GUI 遇到不认识的类型按[桌面的约定](../../plugins/desktop/conversation/README.md#对话记录)显示成占位，不报错。
- 条目没有 `completedAt` 就是还在生成。用户消息一出现就是完整的，`startedAt` 与 `completedAt` 相同，都是 `user.message` 事件的时间。
- 助手消息条目的 ID 在步骤开始时就分配好，写在 `step.started` 里。流式过程中、落库之后、Host 重启补记之后，同一条助手消息始终是同一个 ID。
- `request` 里的名称是发请求那一刻的快照，之后改了模型或模型服务的配置，历史里显示的仍是当时的。

## 会话事件

会话的历史是 `sessions_event` 表里按 `seq` 排列的事件（表结构见[存储](storage.md#会话事件)）。每条事件有信封和 `body` 两部分：

```ts
// 示意：信封的各字段对应表的各列
interface SessionEvent {
  sessionId: SessionId;
  seq: number;             // 会话内从 1 起连续递增
  type: string;            // 下表的类型之一
  turnId: TurnId | null;   // 不属于任何轮次的事件为 null
  createdAt: number;       // 追加这条事件的时间
  body: object;            // 结构由 type 决定，存成 body_json
}
```

### 事件类型

现在有十种事件。

| 类型 | 何时追加 | `turnId` | 引发的通知 |
|---|---|---|---|
| `session.created` | `session/create` 或 `session/start` | `null` | `session/updated` |
| `session.renamed` | `session/rename`；自动标题被采用；分叉时带上来源现在的标题 | `null` | `session/updated` |
| `session.model_changed` | `session/setModel` 改变了模型或思考强度；分叉时带上来源现在的选择 | `null` | `session/updated` |
| `session.forked` | `session/fork`：写在新会话里，接在复制来的事件之后 | `null` | `session/updated` |
| `title.requested` | 发出自动标题的模型请求之前 | `null` | 无 |
| `turn.started` | `turn/start`、`turn/retry` 被接受 | 该轮次 | `turn/started`、`session/updated` |
| `user.message` | 与 `turn.started` 同一个事务 | 该轮次 | `item/started`、`item/completed` |
| `step.started` | 发出模型请求之前；v0.1 与 `turn.started` 同一个事务 | 该轮次 | `item/started` |
| `assistant.message` | 这次模型请求结束，无论结果如何 | 该轮次 | `item/completed` |
| `turn.completed` | 轮次结束；v0.1 与 `assistant.message` 同一个事务 | 该轮次 | `turn/completed`、`session/updated` |

### body 字段

`body` 里没有值的可选字段省略不写；`null` 只用于“明确为空”本身是取值的字段（`projectId`、`project`）。时间、轮次 ID 在信封里，`body` 不重复。类型名 `ReasoningLevel`、`ModelProtocol`、`AssistantOutput`、`ModelUsage` 见[模型层](models.md)。

`session.created`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `projectId` | `ProjectId \| null` | 会话所属的项目；不使用项目时为 `null`。之后不再变 |
| `modelId` | `ModelId` | 创建时选定的模型 |
| `protocol` | `ModelProtocol`，可省略 | 创建时显式指定的线协议；省略表示跟随模型默认协议 |
| `reasoning` | `ReasoningLevel` | 创建时选定的思考强度 |

`session.renamed`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `title` | `string` | 新标题，已去掉首尾空白，非空 |
| `source` | `"user" \| "auto"` | `user`：用户改名；`auto`：自动标题。分叉带过来的标题沿用它在来源里的出处 |
| `usage` | `ModelUsage`，可省略 | 标题请求的用量。只在 `source` 为 `auto` 且服务报告了用量时有；分叉带过来的标题不带 |

`session.model_changed`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `modelId` | `ModelId` | 新选定的模型 |
| `protocol` | `ModelProtocol`，可省略 | 新选定的线协议；省略表示跟随模型默认协议 |
| `reasoning` | `ReasoningLevel` | 新选定的思考强度 |

`session.forked`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `from` | `{ sessionId: SessionId; turnId: TurnId; cut: "after" \| "before" }` | 从哪个会话、在哪个轮次、切在它之后还是之前分叉出来的。来源之后被删除时，`sessionId` 不再指向任何会话 |

`title.requested`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `promptVersion` | `number` | 标题提示词模板的版本 |
| `itemId` | `ItemId` | 作为输入的那条用户消息 |
| `provider` | `{ id: ModelProviderId; name: string; protocol: ModelProtocol; baseUrl: string }` | 这次请求使用的模型服务的快照 |
| `model` | `{ id: ModelId; modelId: string; name: string }` | 这次请求使用的模型的快照；`modelId` 是发给服务的模型名 |
| `maxOutputTokens` | `number` | 这次请求的输出上限 |

`turn.started`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `retryOf` | `TurnId`，可省略 | 这个轮次是对哪个轮次的重试。普通发送没有这个字段 |

`user.message`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 这条用户消息的条目 ID |
| `text` | `string` | 消息文本，与 `turn/start` 收到的一致；重试时是原轮次那条文本的副本 |

`step.started`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `stepId` | `StepId` | 步骤 ID |
| `itemId` | `ItemId` | 这一步将产生的助手消息的条目 ID，预先分配 |
| `promptVersion` | `number` | 系统提示词模板的版本 |
| `date` | `string` | 写进系统提示词的日期：Host 所在时区的当天，`YYYY-MM-DD` |
| `os` | `string` | 写进系统提示词的操作系统名称与版本，例如 `Windows 11 Pro 10.0.26300` |
| `project` | `{ name: string; path: string } \| null` | 写进系统提示词的项目名称与路径。会话不属于项目，或项目已被移除时为 `null` |
| `provider` | `{ id: ModelProviderId; name: string; protocol: ModelProtocol; baseUrl: string }` | 这次请求使用的模型服务的快照 |
| `model` | `{ id: ModelId; modelId: string; name: string }` | 这次请求使用的模型的快照；`modelId` 是发给服务的模型名 |
| `reasoning` | `ReasoningLevel` | 这次请求的思考强度 |
| `maxOutputTokens` | `number` | 这次请求的输出上限：模型当时的 `maxOutputTokens` |

`assistant.message`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 与所属 `step.started` 的 `itemId` 相同 |
| `stepId` | `StepId` | 所属的步骤 |
| `output` | `AssistantOutput` | 这次请求的[助手输出](models.md#助手输出)，原样保存，包括 `replay` |

`turn.completed`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `status` | `"completed" \| "interrupted" \| "failed"` | 轮次的最终状态 |
| `interruptReason` | `"user" \| "host_shutdown" \| "host_restarted" \| "schedule_timeout"` | 仅在 `status` 为 `interrupted` 时出现 |

`provider` 快照不含自定义请求头、兼容开关和 API Key：它们不是模型可见内容，请求头还可能带着密钥。

### 不变量

折叠事件的代码和测试都依赖它们：

- 每个会话的第一条事件是 `session.created`，`seq` 为 1，只有一条。
- 每个 `turn.started` 最终对应恰好一条 `turn.completed`。同一会话里轮次不交叠：上一个轮次的 `turn.completed` 之前不会出现下一个 `turn.started`。
- 每个 `turn.started` 之后紧跟同一轮次的一条 `user.message`。
- 每个 `step.started` 之后、所属轮次的 `turn.completed` 之前，恰好有一条 `stepId` 相同的 `assistant.message`。请求成功、被停止、失败都写这一条，区别在 `output.outcome`。
- `turn.completed` 的 `status` 由该轮次最后一步的 `outcome` 决定（v0.1 的轮次只有一步）：`completed`、`truncated` 对应 `completed`，`interrupted` 对应 `interrupted`，`failed` 对应 `failed`。
- `retryOf` 指向同一会话里一个已结束的轮次，并且新轮次开始时它是最后一个轮次。因此一个轮次最多被重试一次，重试关系是链，不是树。
- 分叉出来的会话里，最后一条 `session.forked` 之前的事件是从来源原样复制的：`seq`、类型、轮次 ID、时间、`body` 都与来源里的那一条相同；之后的事件是它自己的。复制来的部分自身满足上面各条：切点不落在轮次中间，复制来的每个 `retryOf` 指向的轮次也在复制来的部分里。
- 事件一旦追加就不再改，也不单独删除；唯一的删除是删除整个会话。更正用新事件表达。

其他规则：

- 事件的 `body` 结构要改时，先看旧事件还能不能被正确读取。不能的话加新的事件类型，不改旧类型的含义。
- 从库里读出事件时按类型校验一次 `body`。遇到不认识的类型或不合结构的 `body` 时读取失败并指出会话 ID 与 `seq`，不跳过：漏掉一条事件会改变之后所有事件的含义。

### 序号

- `seq` 按会话从 1 起连续递增，没有空洞。它在追加事件的事务里分配，等于该会话上一条事件的 `seq` 加一；事务回滚不消耗序号。
- 同一个事务追加的几条事件序号相邻，顺序固定：发送事务是 `turn.started`、`user.message`、`step.started`，结束事务是 `assistant.message`、`turn.completed`。
- 不属于轮次的事件（改名、切换模型、标题请求、分叉）同样占用序号。GUI 用 `seq` 表示“内容对应到第几条事件”，不检查它是否连续（[位置与缺口](protocol.md#位置与缺口)）。
- 分叉出来的会话沿用复制来的事件的序号，`session.forked` 接在它们后面，所以它的序号同样从 1 起连续。

## 什么落库

| 内容 | 何时落库 | 说明 |
|---|---|---|
| 用户消息 | 发送被接受时 | `user.message`，与 `turn.started`、`step.started` 在同一个事务里 |
| 一次请求的输入 | 发出模型请求之前 | `step.started` 记录这次请求实际使用的全部可变输入，见[重建一次请求的输入](#重建一次请求的输入) |
| 模型的流式增量 | 不落库 | 只作为 `item/delta` 通知发给订阅了该会话的连接 |
| 模型的输出 | 流结束时一次写入 | 一条 `assistant.message`；被停止或失败时写入已收到的部分 |
| 标题请求 | 发出之前 | `title.requested`；结果被采用时再写 `session.renamed` |
| 草稿 | `draft/set` | 存在 `sessions_draft`，不是事件，不进入会话历史 |

- 流式过程中，Host 在内存里持有正在生成的条目。GUI 中途订阅时，订阅响应带上它到此刻为止的内容，之后接着收增量。
- 应用在流式过程中被强行结束，内存里已收到的内容丢失。重开后该轮次是“已中断”，助手消息为空。这是有意的取舍：不让每个增量都写库。

## 轮次的状态

```text
turn/start、turn/retry ─→ running ─┬─ 模型说完（outcome 为 completed 或 truncated）─→ completed
                                   ├─ 被停止（用户停止、删除会话、Host 正常退出）───→ interrupted
                                   ├─ 请求失败 ───────────────────────────────────→ failed
                                   └─ Host 意外结束，下次启动时补记 ───────────────→ interrupted
```

| 状态 | 含义 |
|---|---|
| `running` | 正在请求模型或接收回复 |
| `completed` | 正常结束。包括回复因输出上限被截断（`outcome` 为 `truncated`），界面另行提示 |
| `interrupted` | 没有说完就结束了，原因在 `interruptReason` |
| `failed` | 请求出错，原因在助手消息的 `error` |

| `interruptReason` | 何时 | 界面用词 | 已收到的内容 |
|---|---|---|---|
| `user` | `turn/interrupt`；`session/delete` 停止运行中的轮次 | 已停止 | 保留 |
| `host_shutdown` | Host 正常退出时还在运行 | 已中断 | 保留 |
| `schedule_timeout` | 定时任务超时，执行服务核对原轮次后停止其执行范围 | 定时任务超时，本轮已中断 | 保留 |
| `host_restarted` | Host 意外结束，下次启动时补记 | 已中断 | 丢失 |

`running`、`completed`、`failed` 的界面用词见[术语表](../glossary.md#状态用词)。从按下停止到轮次真正结束之间，轮次仍是 `running`，界面显示“正在停止…”。

## 发送

`turn/start` 的参数是 `sessionId` 和 `input: { text }`，返回 `{ turnId }`。前四步在同一个同步步骤里完成，中间不让出事件循环。

1. 校验。会话不存在返回 `session.not_found`；会话有运行中的轮次返回 `turn.already_running`；会话选定的模型已不存在返回 `turn.model_unavailable`；会话显式记录的协议不在该模型当前支持的协议列表里返回 `turn.protocol_unsupported`；选定的思考强度既不是 `off` 也不在该模型当前的 `reasoningLevels` 里返回 `turn.reasoning_unsupported`。文本为空、只有空白或超过长度上限属于参数错误（`-32602`）；上限是协议常量，值在 `sessions` 的 README。
2. 取快照并构建请求。读出模型与模型服务的配置、经 `resolveEffectiveBaseUrl()` 解析本次生效的协议与规范化地址、项目（`ctx.projects.get()`）、当天日期、操作系统，按[上下文的构成](#上下文的构成)算出这次的 `ModelRequest`（带上本次生效 `protocol`）。输出上限取模型此刻的 `maxOutputTokens` 并显式写进请求，不依赖 `ctx.models` 的缺省值。
3. 发送事务。一个事务里追加 `turn.started`、`user.message`、`step.started`，更新摘要：`lastTurn` 为这个轮次且 `running`，`lastActivityAt` 为现在；这是会话的第一条消息且没改过名时，写入默认标题。
4. 发出通知（见[一次发送的时序](#一次发送的时序)），调用 `ctx.models.stream(request, signal)` 开始接收，返回 `{ turnId }`。请求到这里结束，GUI 清空输入框。
5. 流式接收。把流事件折叠进内存里的助手消息条目，并作为 `item/delta` 发给订阅者。
6. 结束事务。流以 `end` 结束时，一个事务里追加 `assistant.message`、`turn.completed`，更新摘要的 `lastTurn`；然后发出通知。

- 第 3 步提交之前的任何失败，这次发送没有留下任何东西，请求以错误结束，用户的输入还在输入框里，可以重发。第 3 步提交之后的任何失败都记录在会话里，用户能看到发生了什么。
- 取快照、写 `step.started`、调用 `stream()` 必须在同一个同步步骤里：`ctx.models.stream()` 在被调用时同步读出配置（[请求入口](models.md#请求入口)），这样事件里记录的快照就是这次请求实际使用的配置，中间不会插进一次配置修改。
- `step.started` 与 `turn.started` 在同一个事务里，所以不存在“轮次开始了、步骤还没记录”的中间状态。
- 模型请求失败不是 RPC 错误：`turn/start` 已经成功返回，失败记录在会话里，经通知到达。
- 轮次运行期间不能发送第二条消息。GUI 关闭窗口、断开连接都不影响运行中的轮次。

## 停止

总览和会话树停止按 [Host 执行协调](../../plugins/host/sessions/README.md#执行协调) 固定目标。重连仅查原操作的回执，不重新计算目标。下述规则适用于单轮中断。

`turn/interrupt` 的参数是 `sessionId` 和 `turnId`。它等轮次真正结束才返回。

1. 校验。会话不存在返回 `session.not_found`；轮次不属于这个会话返回 `turn.not_found`；轮次已经结束返回 `turn.not_running`。
2. 记下中断原因 `user`，中止进行中的模型请求（`AbortSignal` 传到 HTTP 层）。已经在停止过程中的轮次不重复中止。
3. 流以 `outcome` 为 `interrupted` 的 `end` 结束，带上已收到的内容。
4. 结束事务：追加 `assistant.message`（已收到的内容）与 `turn.completed`（`interrupted`，原因 `user`），更新摘要。
5. 发出通知，然后 `turn/interrupt` 返回 `{}`。

- 界面在收到 `turn/completed` 通知后才显示“已停止”，不以 `turn/interrupt` 的响应为准；按下按钮到收到通知之间显示“正在停止…”。
- 中止发出时流可能已经给出了自然的结果（两者几乎同时发生）：轮次按流的实际结果结束，状态是 `completed` 或 `failed`，没有中断原因，`turn/interrupt` 照常返回 `{}`。
- 任何连接都可以停止任何轮次。两个连接同时停止同一个轮次时，两个请求等待同一次结束，都返回 `{}`。
- `turn/interrupt` 不响应 `$/cancelRequest`：对它发取消没有效果，轮次照样停止，请求照常返回（[取消](protocol.md#取消)）。
- 请求中止之后模型服务那边可能仍然计费，这一点从 Sokami 一侧无法控制。
- 中止之后流一定在时限内结束，由 `ctx.models` 保证（[请求入口](models.md#请求入口)），所以 `turn/interrupt` 不会一直等下去。`sessions` 不另设等待上限。

## 失败与重试

模型请求失败时，`assistant.message` 的 `output.outcome` 是 `failed`，`output.error` 带[错误分类](models.md#错误)，`output.blocks` 是出错前已收到的内容；轮次状态 `failed`。界面在该轮次的位置显示原因和“重试”，文案与下一步按分类码取（[conversation](../../plugins/desktop/conversation/README.md#错误提示)）。

`turn/edit` 接受 `sessionId`、`turnId`、`itemId` 和 `input`。Host 在活动历史中核对具体用户消息，分叉并在新会话中发送修改后的内容。未指定附件时沿用原附件，显式空列表会移除附件。编辑插话时，新会话保留插话前工具请求和结果已配对的步骤，将截取的原轮次标为中断。编辑不会在原会话追加回退事件，也不改动磁盘文件。

`turn/retry` 接受 `sessionId`、`turnId` 和可选的 `itemId`。较早的轮次通过分叉重试。末轮的普通消息在原会话追加一次尝试，`retryOf` 关联旧轮次，模型回放跳过已被取代的尝试。重发末轮中的插话会在现有上下文后追加该条内容。已执行工具或越过活动上下文边界的轮次不能直接重试。

两项命令均返回 `{ sessionId, turnId }`。提交前先检查会话状态、消息归属与发送 Hook。用户切走时，客户端保留其当前视图。工作树沿用来源会话的当前绑定。

- 对一个本身就是重试的轮次再重试，新轮次的 `retryOf` 指向它，不指向链上更早的轮次。链上的每一个都已被取代，都不进入上下文。
- 重试使用会话当前选定的模型与思考强度，所以用户可以先换模型再重试。换模型之后，历史里其他模型留下的 `replay` 怎么处理见[历史与换模型](models.md#历史与换模型)。
- 瞬时错误自动重试归 Host `models` 管理（[超时与重试](models.md#超时与重试)）：仅在尚未产出任何内容块之前、命中限流/服务端错误/网络/超时且 `models.retryMaxAttempts > 0` 时按退避策略自动重试，并通过 `item/delta` 的 `retrying` 实时告知界面倒计时（不落库）；已输出内容或非瞬时错误不自动重试，交由用户手动重试。

## 分叉

分叉把一个会话到某个轮次为止的记录复制成一个新会话，原会话不变。它有两种切法，各对应一个用法：从某一轮之后接着走另一条路（`after`），回到自己发过的某条消息、改写后重发（`before`）。一个会话始终是一条线：没有会话之内的分支，也没有在分支之间切换。

`session/fork` 的参数是 `sessionId`、`turnId`、`cut`，返回 `{ session }`，值是新会话的摘要。下面七步在一个同步步骤里完成，第 3 到第 6 步是一个事务。

1. 校验。会话不存在返回 `session.not_found`；轮次不属于这个会话返回 `turn.not_found`；`cut` 为 `after` 而这个轮次还没有结束返回 `turn.not_ended`。
2. 定下切点，即新会话带走的最后一条事件。`after`：这个轮次的 `turn.completed`。`before`：这条消息第一次发送之前的那条事件，也就是它所在的重试链上最早那个轮次的 `turn.started` 的前一条。
3. 复制。把来源里序号不大于切点的事件原样写到新会话名下。
4. 追加 `session.forked`，记下来源会话、轮次和切法。
5. 带上来源现在的状态，各用一条普通事件。新会话里已经有轮次、而来源现在的标题与复制来的事件算出的标题不同：追加 `session.renamed`，`source` 沿用来源标题的出处（来源有用户改名时为 `user`，否则为 `auto`）。来源现在选定的模型或思考强度与复制来的事件算出的不同：追加 `session.model_changed`。
6. 插入新会话的摘要。`before` 时把那条消息的文本原样存成新会话的草稿。
7. 发 `session/updated`（新会话的摘要），返回。

| `cut` | 新会话里的轮次 | 新会话的草稿 | 用法 |
|---|---|---|---|
| `after` | 来源从开头到这个轮次为止的全部轮次，包括其中已被取代的 | 无 | 从某一轮之后分叉 |
| `before` | 来源里在这条消息第一次发送之前开始的全部轮次；对它的每一次尝试都不在内 | 这条消息的文本 | 回到某条消息改写重发 |

- 新会话是独立的会话：有自己的 ID、摘要、订阅和草稿，之后的发送、重试、改名、分叉、删除都只作用于它。删除来源不影响它，删除它不影响来源。
- 复制的是事件本身，不是对来源的引用。新会话的[历史](#历史)和[重建一次请求的输入](#重建一次请求的输入)因此只用它自己的事件，规则不变；代价是同一段记录存了两份。
- 复制来的轮次、步骤、条目沿用来源的 ID（[对象](#对象)）。复制来的事件互相引用的地方（`retryOf`、`stepId`、`itemId`）在新会话里因此照样成立。
- `after` 可以切在任何已经结束的轮次上，不论它是 `completed`、`interrupted` 还是 `failed`，也不论它是否已被取代。切在失败的轮次之后，新会话的最后一个轮次就是那个失败的轮次，可以在新会话里重试它。
- `before` 不要求轮次已经结束：来源的这个轮次还在运行时也可以回到它的消息之前，来源照常运行。
- `before` 的切点落在重试链最早一次之前：同一条消息的几次尝试一起留在来源里，新会话里没有一条没人回答的旧消息。
- 新会话里没有运行中的轮次：两种切法都不落在轮次中间。
- 项目：`session.created` 是复制来的，新会话属于来源的项目；那个项目已被移除时，新会话同样显示成“项目已被移除”。
- 模型与思考强度取来源现在选定的，不校验是否还可用。不可用时新会话与来源一样：可以查看，发送和重试被拒绝，直到另选一个。
- 标题：新会话里有轮次时沿用来源现在的标题。一个轮次也没有时（`before` 切在第一条消息上），不带标题：它与新建的会话一样，等自己的第一条消息来定默认标题。
- 时间：新会话的 `createdAt` 与 `lastActivityAt` 是分叉的时间，它因此排在侧栏的最前面。复制来的轮次和条目保留各自原来的时间。
- [自动标题](#自动标题)按新会话自己的事件判断：复制来的事件里有 `title.requested`，或带过来的标题是自动标题时，不再请求；否则它下一个完成的轮次照常请求一次。
- 分叉出来的会话可以再分叉。新会话带着来源的那条 `session.forked`，再加上自己的一条；最后一条说的是它自己。
- 分叉只复制会话事件。v0.1 的会话没有工具，没有别的东西要带。

## 退出与重开

### Host 正常退出

平台发来 `host/shutdown` 时（[平台连接](protocol.md#平台连接)），Host 入口按挂载的逆序卸载各插件。`sessions` 在自己的清理函数里收尾：对每个运行中的轮次按[停止](#停止)的第 2 到第 4 步结束它，中断原因是 `host_shutdown`，已收到的内容随 `assistant.message` 保存；进行中的标题请求被中止，结果丢弃；清理开始之后完成的轮次不再触发自动标题。清理函数等全部轮次结束并落库之后才返回，这时 `storage`、`models`、`rpc` 都还在：提供服务的插件要等依赖它的插件清理完才开始自己的清理（[生命周期](plugins.md#生命周期)）。

### 启动时补记

Host 在收尾完成之前被结束（崩溃、被强行结束、超过平台的等待上限）时，数据库里会留下没有结束的轮次。`sessions` 插件激活时、开始接受请求之前：

1. 找出摘要里最后一个轮次是 `running` 的会话。同一会话里轮次不交叠，没有结束的轮次只可能是最后一个。
2. 对每个这样的会话，一个事务里补齐事件：该轮次的 `step.started` 没有对应的 `assistant.message` 时，追加一条 `output` 为 `{ blocks: [], outcome: "interrupted" }` 的；再追加 `turn.completed`，`status` 为 `interrupted`，`interruptReason` 为 `host_restarted`；更新摘要。
3. 不自动继续任何轮次，不重发任何请求。

- 补记的事件的时间是补记发生的时间，`lastActivityAt` 不变。
- 补记发生在任何 GUI 连接握手之前，所以不发通知：GUI 握手后取到的就是补记后的状态。
- 用户重开应用后看到的是：历史完整，被打断的轮次标为“已中断”，可以重试。Sokami 不在用户不知情的情况下重新发请求。
- 一个应用数据根目录同一时间只被一个 Host 使用（[存储](storage.md#目录)）；两个 Host 打开同一个数据库会各自补记，把对方运行中的轮次记成已中断。

## 事务边界与崩溃窗口

每一步写入要么整体完成，要么没有发生。下表是每个时间点上进程被结束后数据库的状态，以及重开后发生什么。

| 进程被结束的时刻 | 数据库里的状态 | 重开后 |
|---|---|---|
| 发送事务提交之前 | 没有这个轮次的任何事件 | 没有痕迹。输入还在 GUI 的输入框或草稿里，由用户重发 |
| 发送事务提交之后、`turn/start` 的响应到达 GUI 之前 | 同下一行 | 同下一行。GUI 没有收到轮次 ID，把这次发送当作失败并保留输入框里的文字；重开后这个轮次已经在会话里，保留的文字与它重复 |
| 流式过程中；或流已结束、结束事务还没提交 | `turn.started`、`user.message`、`step.started` 齐全，没有 `assistant.message` 与 `turn.completed`，摘要的最后一个轮次是 `running` | 补记成已中断，助手消息为空。已收到的内容只在内存里，丢失 |
| 结束事务提交之后、通知发出之前 | 完整 | 不需要补记。GUI 重新订阅时拿到最终状态 |
| 补记进行到一半 | 已补记的会话完整，其余会话的最后一个轮次仍是 `running` | 下次启动补完剩下的 |
| `title.requested` 提交之后、标题请求结束之前 | 有请求记录，没有 `source` 为 `auto` 的 `session.renamed` | 不重发。标题保持原样 |
| 删除会话时：运行中的轮次已停止、删除事务还没提交 | 会话还在，最后一个轮次是 `interrupted` | 会话仍在列表里，可以再删一次 |
| `session/create`、`session/rename`、`session/setModel`、`session/fork`、`draft/set` 执行中 | 各是一个事务 | 要么完成，要么没有发生。分叉做到一半不会留下半个会话 |

- 结束事务执行失败而进程没有退出（例如磁盘写满）：记一条 `error` 日志，这个轮次保持 `running`，不发 `turn/completed`，Host 留着已经得到的助手输出。之后对它的 `turn/interrupt` 再执行一次结束事务：成功则轮次按流的实际结果结束，仍然失败则请求以 `-32603` 结束。Host 重启后由补记处理。
- 事务里不发通知、不做网络请求。通知一律在事务提交之后发出，见[订阅与通知](#订阅与通知)。

## 订阅与通知

### 通知与事件的对应

| 通知 | 发给谁 | 对应的事件 | 带 `seq` | 关键字段 |
|---|---|---|---|---|
| `session/updated` | 所有完成握手的连接 | 任何改变摘要的事件；项目被移除 | 否 | `session`：完整的 `SessionSummary` |
| `session/removed` | 所有完成握手的连接 | 会话被删除 | 否 | `sessionId` |
| `turn/started` | 订阅了该会话的连接 | `turn.started` | 是 | `sessionId`、`turn` |
| `item/started` | 同上 | `user.message`；`step.started`（助手消息条目开始） | 是 | `sessionId`、`turnId`、`item` |
| `item/delta` | 同上 | 无 | 否 | `sessionId`、`turnId`、`itemId`、`delta` |
| `item/completed` | 同上 | `user.message`；`assistant.message` | 是 | `sessionId`、`turnId`、`item`（完整的条目） |
| `turn/completed` | 同上 | `turn.completed` | 是 | `sessionId`、`turn`（最终状态） |

- 这些通知由 `sessions` 经 `ctx.rpc` 直接发出。v0.1 里 `sessions` 不发进程内事件：没有别的 Host 插件消费会话的变化。
- 带 `seq` 的通知，`seq` 是它对应的那条事件的序号：应用这条通知之后，内容对应到第几条事件。
- 每个条目恰好有一条 `item/started` 和一条 `item/completed`。用户消息一出现就是完整的，两条通知紧挨着发出，带同一个 `seq` 和同一份内容。
- `item/delta` 的 `delta` 是下面四种之一，结构与[流事件](models.md#请求入口)对应：

| `delta.type` | 字段 | GUI 怎么折叠 |
|---|---|---|
| `text.delta` | `index`、`text` | 把 `text` 追加到第 `index` 个块的末尾；块还不存在时新建一个正文块 |
| `thinking.delta` | `index`、`text` | 同上，新建的是思考块 |
| `block.end` | `index`、`block` | 用 `block` 整个替换第 `index` 个块。这个块此后不再有增量 |
| `retrying` | `attempt`、`maxAttempts`、`delayMs`、`retryAt`、`errorCode` | 记录当前瞬时错误自动重试的倒计时状态；收到后续内容块或 `item/completed` 时自动清除 |

- `block.end` 带完整的块，包括思考块的 `durationMs`。所以 GUI 不需要猜一个块是否还在接收：块收到 `block.end` 之前在接收，之后就是结束了。被服务端隐去的思考块没有增量，只有 `block.end`。
- 不同块的增量可能交错到达，按 `index` 归并，不假设顺序。
- `item/delta` 不落库，丢了不影响最终状态：`item/completed` 带完整内容，GUI 用它整个替换条目。
- Host 可以把同一个块相邻的增量合并成一条再发。尚未发出的增量必须在这些时刻之前发出：为新的订阅生成响应、这个块的 `block.end`、条目的 `item/completed`。

### 一次发送的时序

一次 `turn/start` 被接受后，订阅了该会话的连接依次收到下面的通知。`n` 是 `turn.started` 的序号，`m` 是 `assistant.message` 的序号。

| 顺序 | 通知 | `seq` | 关键内容 |
|---|---|---|---|
| 1 | `turn/started` | n | `turn`：`status` 为 `running`，带 `startedAt`；重试时带 `retryOf` |
| 2 | `item/started` | n+1 | 用户消息条目，已完整 |
| 3 | `item/completed` | n+1 | 同一个用户消息条目 |
| 4 | `item/started` | n+2 | 助手消息条目：`blocks` 为空，没有 `completedAt`，带 `request` |
| 5 | `session/updated` | — | 摘要：`lastTurn.status` 为 `running`，新的 `lastActivityAt`；第一条消息时带默认标题 |
| 6 | `item/delta`，零条或多条 | — | 正文与思考的增量、块的结束 |
| 7 | `item/completed` | m | 完整的助手消息条目：带 `outcome`、`completedAt`，失败时带 `error`，有用量时带 `usage` |
| 8 | `turn/completed` | m+1 | `turn`：最终的 `status`、`completedAt`，被中断时带 `interruptReason` |
| 9 | `session/updated` | — | 摘要：`lastTurn.status` 为最终状态 |

- 先提交后通知。第 1 到 5 条在发送事务提交之后发出，第 7 到 9 条在结束事务提交之后发出。
- 一个事务的提交和它对应的全部通知的发出在同一个同步步骤里完成，中间不让出事件循环。因此不会有哪个订阅的响应落在“事件已提交、通知还没发”的中间。
- `m` 通常是 n+3。轮次运行期间会话里追加了别的事件（改名、切换模型）时它更大；这些事件只引发 `session/updated`，不带 `seq`。
- `session/updated` 发给所有完成握手的连接，包括没有订阅这个会话的；没有订阅的连接只收到第 5、9 两条，侧栏据此显示运行中与结束。
- 第 1 到 5 条先于 `turn/start` 的响应发出，第 7 到 9 条先于等待中的 `turn/interrupt` 的响应发出：响应到达时，GUI 的数据已经反映了这次请求的结果（[请求与通知](protocol.md#请求与通知)）。
- 自动标题被采用时，另有一条 `session/updated`，时间不定，与轮次的通知没有先后关系。

### 订阅

`session/subscribe` 的规则（`afterSeq`、去重、取消订阅、会话被删除时的清理）在[通信协议](protocol.md#订阅一个会话)。本节定义响应的内容。

```ts
// 示意；精确类型在 @sokami/host-sessions/protocol
interface SessionContent {
  olderCursor?: {generation: number; beforeSeq: number};
  turnOffset?: number;                              // 当前页第一轮前有多少轮，零时省略
  timelineUnchanged?: true;                         // 增量响应保留已有压缩和切换记录
  subscriptionCursor?: number;                      // 仅订阅响应，作用域为这条连接上的这个会话
  seq: number;                                     // 内容对应到第几条事件：会话当前最后一条事件的序号
  turns: Array<{ turn: Turn; items: Item[] }>;     // 按轮次开始的先后；items 按产生的先后
  forkedFrom?: {                                   // 分叉出来的会话才有
    sessionId: SessionId;                          // 来源会话；可能已被删除
    turnId: TurnId;                                // 在哪个轮次分叉的
    cut: "after" | "before";
    inheritedTurns: number;                        // 按开始的先后数，前多少个轮次是复制来的
  };
}
```

- `forkedFrom` 取自最后一条 `session.forked`。`inheritedTurns` 把已被取代的轮次也算在内；带不带 `afterSeq` 它都在响应里，值相同。GUI 用它在复制来的轮次与新会话自己的轮次之间标出分界，并给出打开来源的入口；来源不在会话列表里时这个入口不可用。
- `compactions` 与 `markers` 按活动序号与轮次和条目共享预算和游标。只有时间线记录的一页也可以继续回读。客户端向前翻页时分别按压缩 ID 与切换序号合并，保留较新版本。增量响应带 `timelineUnchanged: true` 时沿用现有时间线，否则替换。超出预算的变更要求重新订阅当前会话。
- 压缩记录超过 4 KiB 时只返回标为 `deferred` 的摘要预览。展开时用 `session/readCompaction`，携带会话、记录 ID、`afterSeq` 版本和偏移。与正文分块一样，只按 Host 的 `nextOffset` 续读，拼接后校验记录身份和版本。回退后不可见的摘要不能续读。
- 首次只加载最近一页。增量返回变化的完整轮次。回读早期历史时，同一轮可能跨页，分叉分界用 `turnOffset` 和 `inheritedTurns` 共同定位。
- 运行中的轮次总是在 `turns` 里，与 `afterSeq` 无关。它的最后一个条目是正在生成的助手消息：没有 `completedAt`，`blocks` 是到此刻为止收到的全部内容，其中已经收到 `block.end` 的块是完整的块。之后到达的 `item/delta` 接在它后面。
- 中途订阅的 GUI 从块本身判断思考是否结束：还在生成的条目里，既没有 `durationMs` 也没有 `redacted` 的思考块还在接收。
- 已被取代不在响应里标出，GUI 按[轮次](#轮次)的规则从 `retryOf` 算。增量订阅时被重试的旧轮次不在响应里，新轮次带着 `retryOf` 出现，结果相同。
- 会话事件和历史投影在同一事务内提交。首次读取旧会话按事件重建轮次及统计，按请求页补建已结束轮的条目。历史回退使旧游标失效。

响应与随后的通知无缝衔接，靠三条保证：

- `session/subscribe` 的处理函数是同步的：先发出这个会话尚未发出的增量，再登记订阅、读出状态、生成响应，全部在一个同步步骤里完成。
- 事务的提交与通知的发出也在一个同步步骤里（上一节）。所以序号不大于响应的 `seq` 的事件，对应的通知在生成响应之前都已经发出；序号更大的，都还没发出。
- 响应先于它之后产生的任何通知写到连接上。`vscode-jsonrpc` 在处理函数返回后的下一个微任务里写出响应，中间不经过事件循环的下一轮；所以处理函数和 `ctx.rpc` 包在它外面的那一层，在读出状态之后都不能等待任何尚未完成的操作。

客户端以 `subscriptionCursor` 为边界回放订阅期间的暂存通知。只用 `seq` 判断事件进度会漏掉同一事件发出的多条通知和流式增量。

### 多个窗口

- 每个窗口是一条独立的连接，有自己的订阅集合。两个连接订阅同一个会话时，收到同样的通知，顺序相同。
- 中途订阅的连接从订阅响应里拿到正在生成的条目，随后与其他连接收到同样的 `item/delta`。
- 任何连接都可以对任何会话发送、停止、重试、分叉、改名、切换模型、删除。结果经通知到达所有相关的连接，发起动作的连接不被特殊对待。
- “只有一个生效”由 Host 判定：两个连接同时对同一会话 `turn/start`，先处理的被接受，后处理的得到 `turn.already_running`。
- 已建会话的草稿提交后发出 `draft/updated`，窗口按修订重新读取，见[草稿](#草稿)。

## 上下文的构成

每次模型请求的输入是一个 `ModelRequest`（[请求入口](models.md#请求入口)）：系统提示词、消息列表、模型、思考强度、输出上限。它完全由会话事件和源码里的提示词模板决定。

### 系统提示词

系统提示词由一个模板和三个输入渲染出来：

| 部分 | 内容 | 记录在哪 |
|---|---|---|
| 模板 | 固定的基础说明，以及日期、操作系统、项目三处占位 | `sessions` 插件的源码，按版本号索引；`step.started` 的 `promptVersion` |
| 日期 | Host 所在时区的当天，`YYYY-MM-DD` | `step.started` 的 `date` |
| 操作系统 | 名称与版本。桌面上是 Node 的 `os.version()` 加 `os.release()` | `step.started` 的 `os` |
| 项目 | 会话所属项目的名称与路径 | `step.started` 的 `project` |

- 会话不属于项目，或它的项目已被移除时，`project` 为 `null`，渲染出的提示词里没有项目一段。项目被移除之后的请求因此不再带项目信息。
- 项目改名、重新定位之后，下一次请求用新的名称和路径；以前的请求里记录的仍是当时的值。
- 模板只增不改：改动提示词就是新增一个版本号更大的模板，旧模板留在源码里，这样旧事件永远能重建。首个公开版本之前可以直接改模板并要求删库重建，与[迁移](storage.md#迁移)的规则相同。
- 模板的文字在 [`sessions` 的 README](../../plugins/host/sessions/README.md#模型可见内容) 和源码里。

### 历史

消息列表按顺序由三部分组成：

1. 之前每个未被取代的轮次的用户消息。
2. 紧跟在各自的用户消息之后，该轮次的助手消息，条件是它至少有一个非空白的正文块。不满足条件的整条跳过。
3. 本轮的用户消息，排在最后。

- 已被取代的轮次整个不进入上下文，用户消息和助手消息都不进。
- “至少有一个非空白的正文块”对所有 `outcome` 一视同仁。被停止或失败但已经说出一部分的回复会带入：模型看到一条没说完的回复，与用户看到的一致。只有思考、没有正文的回复不带入。
- 助手消息以 `{ role: "assistant", output, source }` 交给模型层：`output` 是事件里保存的助手输出原样，`source` 是 `{ providerId, modelId }`，取自 `stepId` 与这条 `assistant.message` 相同的那条 `step.started` 的 `provider.id` 与 `model.modelId`。消息里的哪些内容进入报文（原生状态还是只有正文）由适配器按[历史与换模型](models.md#历史与换模型)决定，`sessions` 不裁剪。
- 助手消息被跳过时，请求里会出现相邻的两条用户消息。`sessions` 不合并它们，也不插入说明。
- 输入超过模型容量时触发一次紧急压缩。无法生成有效摘要时保留原始上下文，用户可改用容量更大的模型或开新会话。

### 重建一次请求的输入

给定一条 `step.started`（序号 `s`），当时发给模型层的 `ModelRequest` 按下面的规则重建，结果与当时的逐字相同：

1. `system`：用 `promptVersion` 取出模板，代入 `date`、`os`、`project` 渲染。
2. `messages`：只看该会话里序号小于 `s` 的事件，按[历史](#历史)的规则折叠。已被取代的判定只用这些事件里的 `retryOf`，包括本轮自己的 `retryOf`；序号大于 `s` 的重试不影响这次请求。
3. `modelId`：`model.id`。`reasoning`：`reasoning`。`maxOutputTokens`：`maxOutputTokens`。
4. 请求发往哪里：`provider` 与 `model` 快照里的模型协议、接口地址和发给服务的模型名。

不在事件里的东西：

| 内容 | 在哪 | 为什么不记录 |
|---|---|---|
| 提示词模板的文字 | 源码，按版本号索引 | 版本号已经唯一确定它 |
| `ModelRequest` 怎样编码成模型协议的报文 | 适配器与它依赖的库 | 取决于适配器版本、兼容开关和请求头。重建的范围到 `ModelRequest` 为止，也就是 Sokami 决定给模型看的内容 |
| API Key、自定义请求头 | 凭据文件、`models_provider` | 不是模型可见内容；密钥不进会话事件 |

标题请求按同样的方式重建：`title.requested` 给出模板版本、作为输入的用户消息和模型快照。

规则：让模型看到一种新的输入之前，先让它出现在事件里。新的可变输入加进 `step.started` 或新的事件类型，不从“当前配置”里临时读取后直接放进请求。

## 自动标题

第一个完成的轮次结束后，Host 发一个不带历史的小请求生成标题。每个会话最多发一次。

触发的条件，在一个轮次以 `completed` 结束时判断：

- `sessions` 的配置 `autoTitle` 为真（默认值）；
- 这个会话还没有 `title.requested` 事件，也没有 `source` 为 `auto` 的 `session.renamed`（[分叉](#分叉)带过来的自动标题）；
- 这个会话没有 `source` 为 `user` 的 `session.renamed`。

过程：

1. 在一个同步步骤里：读出模型与模型服务的配置，追加 `title.requested`，调用 `ctx.models.stream()`。模型是触发它的那个轮次的 `step.started` 记录的 `model.id`：它刚完成一次请求。这个模型或它的模型服务已不存在时，不发请求也不写事件，留到下一个完成的轮次再判断。
2. 请求的内容：`system` 是标题提示词模板（按 `promptVersion` 取，在源码里）；`messages` 只有一条用户消息，文本是这个会话的第一条用户消息，按模板版本规定的长度截断。它与默认标题取的是同一条，不一定是触发轮次的那一条：第一个轮次失败或被停止、用户另发一条才完成时，标题仍然按开头的那一条起；`reasoning` 是 `off`；输出上限取 `sessions` 的配置与模型的 `maxOutputTokens` 中较小的一个。
3. 流结束后，同时满足下面的条件就采用：`outcome` 是 `completed` 或 `truncated`；正文归一化之后非空；会话还在；请求期间用户没有改名。采用时追加 `session.renamed`（`source` 为 `auto`，带 `usage`），更新摘要，发 `session/updated`。
4. 其余情况不写事件，记一条 `warn` 日志，标题保持原样。不重试，不向用户报错。

- 归一化：取全部正文块拼起来的第一个非空行，去掉首尾空白和包住整行的引号，超过长度上限时截断。上限是 `sessions` 的配置。
- 标题请求不属于任何轮次，不产生条目，不进入会话的模型上下文，不改变 `lastActivityAt`，它的流式输出不发通知。
- 用量记在 `session.renamed` 的 `usage` 里。没有被采用的标题请求，用量只进日志。
- 用户手动改过名的会话不再自动改。标题请求进行中用户改了名，结果被丢弃。
- 删除会话、Host 退出时，进行中的标题请求被中止，结果丢弃。Host 开始退出之后完成的轮次不触发标题请求，条件留到下次启动后再判断。
- 追加 `title.requested` 的事务失败时不发请求，留到下一个完成的轮次；采用的事务失败时标题保持原样，不重试。两种失败都只记日志，不影响已经结束的轮次（[Host 的 `sessions`](../../plugins/host/sessions/README.md#自动标题)）。
- `title.requested` 也是“已经试过”的标记：标题请求失败、被丢弃、被崩溃打断之后都不再发第二次。
- 自动标题的开关、标题的长度上限、标题请求的输出上限都是 `sessions` 的[配置](plugins.md#配置与设置)：装配时给定，改了要重启，v0.1 没有修改它们的界面。`sessions` 没有设置键。

## 新建与修改

### 首发与发送回执

`session/start` 用一个 UUID 标识一次首发。Host 先在同一 SQLite 事务中创建会话、初始化有效权限、保存待发草稿及附件引用并登记 pending 回执。回滚时不会发布会话。异步 Hook 在事务外执行。轮次、用户消息和 succeeded 回执同事务提交，只清理未被其他端更新的待发草稿。Hook 阻断或落库失败保留会话中的待发稿，客户端也保留原位置的输入。启动时将未完成的 pending 标为 interrupted，禁止自动重放。succeeded 表示已受理，模型最终成败另见轮次记录。

`turn/start` 和 `turn/enqueue` 可带同一形式的操作 ID。带 ID 时，队列项或轮次与成功回执同时提交。并发同 ID、同参数的提交共用执行结果。回执只存来源、请求摘要、会话及已受理的轮次或队列身份和必要排序信息。删除会话后保留去重记录，迟到的重试不能复活会话。不同来源或负载重用同一 ID 返回 `session.operation_conflict`，失败或中断的 ID 返回 `session.operation_incomplete`。客户端用 `session/getSendReceipt` 查询本地或远程对应来源，未知和 pending 均不能作为删除会话的依据。

### 空会话

`session/create` 的参数是 `projectId`（可为 `null`）、`modelId`、`reasoning`，返回 `{ session }`。

- 校验：`projectId` 不为 `null` 时必须是在册的项目，否则返回 `project.not_found`；`modelId` 指的模型不存在时返回 `model.not_found`。这两个是别的域的错误码，含义和 `details` 与所属插件定义的相同（[错误](protocol.md#错误)）。`reasoning` 既不是 `off` 也不在该模型的 `reasoningLevels` 里，是调用方的错误，返回 `-32602`，`data.issues` 指向 `reasoning`。
- 一个事务里追加 `session.created`、插入摘要，然后发 `session/updated`。
- 没有轮次的会话是合法的状态：标题为空串，`lastTurn` 为 `null`。它出现在 GUI 先建会话、第一条消息却没发出去的时候（[composer 的发送过程](../../plugins/desktop/composer/README.md#发送)）。Host 不清理这样的会话。

`session/rename` 的参数是 `sessionId`、`title`。

- 标题去掉首尾空白后与当前标题相同：不写事件，直接成功。
- 否则追加 `session.renamed`（`source` 为 `user`），更新摘要，发 `session/updated`。此后这个会话不再自动生成标题。
- 改名不带修订号，后到的覆盖先到的（[并发修改](protocol.md#并发修改)）。

`session/setModel` 的参数是 `sessionId`、`modelId`、`reasoning`。

- 模型与思考强度的校验与 `session/create` 相同：`model.not_found`，或 `-32602`。
- 模型与思考强度都没变：不写事件，直接成功。否则追加 `session.model_changed`，更新摘要，发 `session/updated`。
- 轮次运行中可以调用：进行中的请求已经记下自己的快照，不受影响；下一次请求（包括重试）用新的选择。

`session/rename` 与 `session/setModel` 在会话不存在时返回 `session.not_found`。

创建和切换时的校验只保证当时可用。之后模型被删除，或它的思考档位被改掉，会话记录的选择不变；下一次 `turn/start`、`turn/retry` 返回 `turn.model_unavailable` 或 `turn.reasoning_unsupported`，直到用 `session/setModel` 重新选择。

## 项目被移除

移除项目只取消登记：`sessions` 不改写任何会话事件，也不改写摘要表。

- `projects` 在移除提交之后用 `ctx.parallel` 发出进程内事件 `projects/removed`（[事件](plugins.md#事件)）。`sessions` 的监听者是同步的：为记录的项目 ID 等于它的每个会话发一次 `session/updated`，这些通知因此先于 `project/remove` 的响应到达 GUI。通知的内容：摘要的 `projectId` 变为 `null`，`removedProject` 带上项目的 ID 和移除前的名称、路径。GUI 据此把这些会话移到“会话”分组，并在标题栏显示旧路径和“已移除”。
- 会话的 `session/updated` 与项目的 `project/removed` 是两条通知，GUI 各处理一次。`removedProject.id` 让 GUI 能把两者合成一次变化：`removedProject.id` 指的项目还在 GUI 的项目列表里时，这个会话仍按属于它来显示；项目从列表里消失的那一次更新里，会话才离开它。做法在[桌面 `sessions`](../../plugins/desktop/sessions/README.md#会话列表)。
- 同一个监听者删除该项目“新会话”位置的草稿。监听者失败不影响已经提交的移除，只记一条 `error` 日志；漏掉的草稿由启动时的清理补上（[草稿](#草稿)）。
- 运行中的轮次不受影响：它的 `step.started` 已经记下了当时的项目快照。
- 之后的每一次模型请求，`step.started` 的 `project` 为 `null`，系统提示词不再带项目信息。
- 再次添加同一个文件夹得到新的项目 ID。原来的会话记录的是旧 ID，仍然是“项目已被移除”，不回到新项目名下。
- 移除不需要跨插件的事务：`projects` 把项目标为已移除就完成了，`sessions` 的两个字段是读出时算的。中途崩溃不会留下不一致。

## 删除

`session/prepareDelete({ sessionId })` 返回 `{ workspace }`。没有独立文件、子目录或登记中的工作副本时，`workspace` 为 `null`。否则返回 `{ version, files, directories, bytes }`。链接计入文件数，字节数只计算常规文件。桌面和远程都能预检，预检不返回路径，也不授予删除权限。

普通删除发送 `session/delete({ sessionId })`。独立目录有内容时，只有桌面能在同一请求中显式提供 `workspace`。选择保留会话不会发起删除。

| 桌面选择 | 请求中的 `workspace` |
|---|---|
| 导出后删除 | `{ action: "export", version, targetPath }` |
| 删除会话及文件 | `{ action: "discard", version }` |

1. 检查会话的独立目录是否有未保存或待恢复的工作副本，包括已断线窗口上报的占用。遇到占用返回 `session.workspace_in_use`，保留会话。错误响应不包含文件路径。
2. 缺少必要选择或远程提交了工作区选择，返回 `session.workspace_confirmation_required`。有运行中的轮次时，按[停止](#停止)结束它，中断原因是 `user`。停止期间新增的占用也会阻止删除。
3. 核对文件版本，执行用户选择的导出并逐项复核。工作区变动返回 `session.workspace_changed`，导出或验证失败返回 `session.workspace_export_failed`。两种情况均保留原会话和工作区。核对通过后中止标题请求，在同一数据库事务中删除会话事件、摘要和草稿。
4. 等待相关进程和资源释放。数据库提交后，再次核对注册项目、工作副本、独立目录与导出内容。只清理批准清单内的文件，只移除空目录。出现新增内容、修改或清理失败时，保留剩余文件，并通过 `session/workspaceRetained` 向本地窗口提供位置。
5. 发 `session/removed` 给所有完成握手的连接，清掉所有连接对它的订阅，然后返回 `{}`。

- 第 2 步照常发出 `item/completed`、`turn/completed`，随后才是 `session/removed`。
- 会话不存在返回 `session.not_found`。

## 草稿

已建会话的未发文本、附件、代码引用、诊断和审查批注由 Host 的 `sessions_draft` 表持久化，不进入会话历史和模型请求。新会话草稿按设备和项目区分。桌面读写本机 Host，Web 与 Android 保存在各自设备，远程不能访问桌面的 `new` 位置。

每个位置一份草稿。位置的类型与桌面界面的“当前位置”相同：

```ts
// 示意；精确类型在 @sokami/host-sessions/protocol
type DraftTarget =
  | { kind: "session"; sessionId: SessionId }
  | { kind: "new"; projectId: ProjectId | null };   // “新会话”位置：每个项目一份，不使用项目一份
```

| 方法 | 参数 | 返回 | 语义 |
|---|---|---|---|
| `draft/get` | `target` | `{ text, attachments?, quotes?, revision }` | 首次读取没有记录时返回空串和修订 0 |
| `draft/set` | `target`、`expectedRevision`、`text`、完整 `attachments?` 和 `quotes?` | `{ revision }` | 仅接受当前修订，成功后增加修订号。省略的集合视为空集合 |

- 校验：会话位置的会话不存在返回 `session.not_found`；“新会话”位置的 `projectId` 不为 `null` 时必须是在册的项目，否则返回 `project.not_found`。
- `quotes` 按输入顺序保存 `DraftQuote`。每项有唯一 ID、类型、显示标签和 Markdown 正文。审查批注还保留来源会话、轮次、路径、旧版或新版、行范围和意见起点，即使实际发给父会话也能定位。用户发送时，客户端按顺序把引用正文放在输入文本前，块间空一行。历史只记录最终送出的文本与附件。
- 修订冲突返回 `draft.conflict`，`details.current` 包含当前正文、修订、附件和引用。客户端保留本机内容供选择。会话草稿提交后广播 `draft/updated { sessionId, revision }`，不广播正文。清空也会产生新修订，过期设备不能让已清空的草稿复活。
- 发送被接受后，GUI 使用对应修订调用 `draft/set` 清理已发送的内容（[composer 的草稿](../../plugins/desktop/composer/README.md#草稿)）。
- Host 自己只在一处写草稿：以 `before` [分叉](#分叉)时，在分叉的事务里把那条消息的文本存成新会话的草稿。GUI 打开新会话时照常经 `draft/get` 取到它。
- 清理：删除会话时，它的草稿在删除事务里一并删除；项目被移除时，该项目“新会话”位置的草稿被删除。不使用项目的“新会话”位置的草稿不会被自动清理。
- 项目的移除和草稿的清理不在一个事务里。`sessions` 启动时删除项目已不在册的“新会话”草稿，补上 Host 在两步之间被结束时漏掉的清理。

## v0.2 起

阶段 1 已落地多步 Agent 循环、运行期 Steer/Queue、5 档权限与 Plan 模式、上下文检查器与自动/手动压缩、附件与 `@` 引用，跨插件契约如下：

- **多步 Agent 循环与工具调度**：一个轮次可含多个步骤（每步记录自己的 `step.started`）；连续 `shared` 只读工具在有界并行池（上限 8）并发执行，`exclusive` 写入或命令工具作为独占栅栏串行执行；工具调用与结果分别记录为 `tool.call` 与 `tool.result` 事件，并预留 `tools.declared` 工具声明事件与重复调用提醒。含工具调用的轮次不走单步 `turn/retry`；启动时 `host_restarted` 补记按 4 种崩溃场景完整收口悬空步骤、工具调用与压缩。
- **Steer / Queue（`sessions_queued_message`）**：轮次运行期间可经 `turn/enqueue` 提交后续输入（默认 `steer` 在当前工具批次后立即注入并记录 `delivery: "steer"`；可选 `queue` 在本轮 `completed` 后依次自动启动并记录 `delivery: "queue"`），支持编辑、移除与置顶/提升模式（`turn/queueList` / `turn/queueUpdate` / `turn/queueRemove` / `turn/queuePromote`）。
- **权限、Plan 与澄清问答**：由 Host [`permissions`](../../plugins/host/permissions/README.md) 统一守卫；权限切换与 `AGENTS.md` / `@session` 冻结快照写入 `context.message`；Plan 提案与采纳写入 `plan.proposed`、`plan.resolved`、`plan.adopted`（支持清空上下文执行）。
- **提示词、上下文检查与压缩**：首步锁定 `system.snapshot` 保护前缀缓存，支持 `session/refreshPrompt` 显式刷新；`session/inspectContext` 以最新服务商 `usage` 为锚点加尾部估算返回 6 维度统计与实时重建预览；`session/compact`（及自动阈值/溢出 1 次紧急压缩）支持同模型 `prefix_replay` 与辅助模型 `serialized_transcript` 两条路径。序列化路径按消息分段处理，超长单条在完整字符处切分，并把前段摘要带入下一段。只有全部请求完整结束且摘要非空、不含工具调用才推进活动边界。中断、截断或失败时原始上下文保持有效。记录 `compaction.requested` / `compaction.completed`（含累计 `readFiles`/`modifiedFiles`），`session/fork` 在 `cut: "before"` 落于压缩点之前时以 `turn.not_forkable` 拒绝。
- **辅助上下文预算**。`registerContextSource` 默认保留全部注入。只有显式标为 `auxiliary` 的可重新发现内容（技能目录、记忆目录、延迟 MCP 工具目录、压缩后召回）使用剩余预算。先计入系统词、工具与已选历史、用户任务和附件、显式会话引用、必要规则与授权，再按来源顺序整项纳入能放下的辅助内容。启用自动压缩时以其触发阈值为界，否则使用整个上下文上限。该选择发生在写入 `context.message` 之前，回放不需要重新选择。不会删除历史里已经投递的内容。
- **最终输入预算**。主模型步骤在注入、历史投影和图片处理后按实际系统词、工具声明与有序消息复算输入。仅支持工具增量的协议计入历次声明变化。检查器在有效的服务端用量锚点上追加尾部估算，系统词、工具或模型变化会使旧锚点失效。输入估算达到上下文上限时走单次溢出压缩路径，保留用户原文。估计值不能替代供应商实际分词或账单。
- **附件与 `@session` 引用**：`turn/start`、`user.message` 与 `sessions_draft` 支持 `attachments`（`image`/`paste`/`file`）；非视觉模型提交图片在写入事件前以 `turn.images_unsupported` 拒绝；图片按模型上限经 `ctx.resources` 懒缩放后送入模型；`@session` 引用在发送时将目标会话摘要冻结进 `context.message`；分叉会话时自动调用 `ctx.resources.cloneForSession` 共享资源引用计数。

## 与参考实现的对照

对象与通知取自 Codex，事件日志取自 DSH。下面各条都对照过所列的源文件（本地路径归属见[参考项目](../references.md)）。

取自 Codex：

- 轮次与条目是协议对象；轮次有 `status`（`completed`、`interrupted`、`failed`、`inProgress`）和起止时间；条目的生命周期是 `item/started`、增量、`item/completed`。见 `thread_data.rs`（`.references/codex/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs`）的 `Turn`、`turn.rs`（`.../v2/turn.rs`）的 `TurnStatus`、`item.rs`（`.../v2/item.rs`）的 `ItemStartedNotification` 与 `ItemCompletedNotification`。
- `turn/interrupt` 的响应等到轮次真正中止才发出。见 `turn_processor.rs`（`.references/codex/codex-rs/app-server/src/request_processors/turn_processor.rs`）的 `turn_interrupt_inner`。

取自 DSH：

- 会话是仅追加的事件日志，模型的消息历史从日志派生，不单独存储；崩溃后没有结束的轮次由读取一方追加一条合成的结束事件，已有的事件不动。见 `session.zh.md`（`.references/dsh/docs/subsystems/session.zh.md`）与 `persistence.zh.md`（`.references/dsh/docs/subsystems/persistence.zh.md`）。
- 请求的输入写进日志，使每次请求都是日志的纯函数。DSH 用 `request/header` 与 `system/message` 两种事件，Sokami 把它们并进 `step.started`。见 `session.zh.md` 的“请求头事件”。
- 被取消的回复把已经送达的部分保存成助手消息，并留在模型可见的历史里。见 `session.zh.md` 的 `assistant/message`。
- 标题请求在调用模型之前先记录。见 `session-title.zh.md`（`.references/dsh/docs/subsystems/session-title.zh.md`）的“辅助请求记录”。
- 分叉复制一段事件前缀，原样带着序号，新会话与来源此后互不相干；切点只能落在轮次之间，落在未结束的轮次里时拒绝，不悄悄截断。见 `session.zh.md` 的“活跃会话 fork API”。DSH 在复制来的事件之后追加一条 `session/end-seed` 作分界，不记来源；Sokami 的 `session.forked` 同时是分界和出处。

分叉的两种切法取自 Codex 与 Pi：

- Codex 的 `thread/fork` 建一个新线程并记下 `forkedFromId`（`thread.rs` 的 `ThreadForkParams`、`thread_data.rs`）；历史可以截在第 n 条用户消息之前（`thread_manager.rs` 的 `ForkSnapshot::TruncateBeforeNthUserMessage`），这就是 `before`。
- Pi 的 `/fork` 从更早的一条用户消息建新会话，`/clone` 复制当前的整条线，新会话的头部记着 `parentSession`（`.references/pi/packages/coding-agent/docs/sessions.md`、`session-format.md`）。Pi 另有会话文件之内的分支（`/tree`），Sokami 不做。

与两者不同：

- Codex 的增量按类型各有一个通知（`item/agentMessage/delta`、`item/reasoning/textDelta` 等）；Sokami 只有 `item/delta`，按块序号区分，因为一条助手消息里的正文块和思考块属于同一个条目。
- Codex 在用户中断之后向历史写一条模型可见的 `<turn_aborted>` 标记（`.references/codex/codex-rs/core/src/context/turn_aborted.rs`）；Sokami v0.1 不写标记，模型只看到没说完的回复。
- DSH 的 `assistant/message` 事件内嵌这次请求带时间的原始分片流；Sokami 只保存折叠后的内容块，不按分片回放。
- DSH 的日志是 JSONL 文件；Sokami 的事件在 SQLite 里，事件与摘要在一个事务里更新，理由见[会话事件存 SQLite](../../.agents/notes/implemented/architecture/2026-11-16-session-events-in-sqlite.md)。
