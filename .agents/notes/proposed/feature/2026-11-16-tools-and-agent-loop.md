# Agent Note: 工具与 Agent 循环

Status: proposed

## 问题

v0.1 的会话只有“一次模型请求 → 一条助手消息”。v0.2 要让 Agent 读写工程文件、运行命令，这需要回答八件事：工具怎么注册（`ctx.tools`）；一个步骤里的多个工具调用怎么调度；工具结果保存什么、大输出怎么办；首批工具是哪几个；Windows 上命令怎么执行、怎么停；用户按停止时进行中的工具怎么办；轮次运行中用户又发了消息怎么办；工具卡片由谁渲染。

旧研究稿（2026-11 初始研究的“工具结果与大输出”“结束、等待与恢复”“任务、停止与恢复”“本机执行与工具环境”四节）对这些问题给了原则性的回答，但没有落到数据结构和事件上，其中几条与参考项目的实际做法不符。本记录逐条重评，并给出 v0.2 的设计和它对 v0.1 地基的要求。

## 提案

v0.2 的轮次由多个步骤组成：每一步是一次模型请求，请求以 `tool_use` 结束时 Host 执行这一步要求的工具调用，把每个调用的开始和结果各记成一条会话事件，再开始下一步，直到某一步不再要求工具。循环留在 Host `sessions` 里，沿用 v0.1 的 `turn.started`、`step.started`、`assistant.message`、`turn.completed`，只新增 `tools.declared`、`tool.call`、`tool.result` 三种事件；队列是一张表，不是事件。工具经新 Host 插件 `tools` 提供的 `ctx.tools.register()` 注册，首批七个工具分属 `tool-files`、`tool-shell` 两个 Host 插件。工具主体返回的内容分成两份：给模型的文本（`content`，由 `tools` 统一截断到上限）和给界面的结构化事实（`meta`，例如退出码、文件路径、差异），两份都随 `tool.result` 落库；超出上限的全文存成一个资源（Host `resources` 拥有的文件），模型用 `read` 按范围取回，不另设专用工具。只读工具可以并行，会改动工程或运行命令的工具独占执行，结果始终按模型给出的顺序提交。停止是协作式的：`turn/interrupt` 中止模型请求和所有进行中的工具，等它们真正停稳、最后一条 `tool_use` 助手消息里的每个调用都有一条结果之后才写 `turn.completed`。轮次运行中发来的消息进入会话的队列，在轮次正常结束后依次开始新的轮次；用户选择“插入当前轮次”的消息在下一步开始前进入上下文。工具卡片由桌面 GUI 插件从调用与结果的事实派生，按工具名分发到键控插槽，Host 不下发界面描述。

### 插件与归属

| 单元 | 拥有什么 |
|---|---|
| Host `sessions` | 步骤循环、一步里的调度、三种新事件、队列表、工具条目与队列的通知 |
| Host `tools`（新，`@sokami/host-tools`） | `ctx.tools`：注册表、参数校验、超时、停止之后的收尾时限、模型展示上限与全文落盘、执行前的判定（调用 `ctx.permissions.authorize()`，见[确认与权限](2026-11-16-approvals-and-permissions.md)） |
| Host `resources`（新，[存储的资源一节](../../../../docs/subsystems/storage.md#资源v02-起)） | 全文文件：创建、按会话删除（监听 `sessions` 在删除提交之后发出的进程内事件 `sessions/removed`）、给 GUI 的按范围读取 |
| Host `tool-files`（新） | `read`、`list`、`glob`、`grep`、`write`、`edit` 六个工具 |
| Host `tool-shell`（新） | `shell` 工具；进程的启动、输出采集、进程树的终止 |
| Host `models`、`model-pi-ai` | `ModelRequest` 的工具声明与工具结果消息、`tool_call` 块、`tool_use` 结果 |
| 桌面 `conversation` | 工具条目的通用卡片、按工具名分发的键控插槽、队列的界面 |
| 桌面 `tool-files`、`tool-shell`（新） | 各自工具的卡片 |

`tools` 没有 RPC 方法，所以没有 `./protocol`；`tool-files` 与 `tool-shell` 的 `./protocol` 只导出各自 `meta` 的类型，供桌面卡片 `import type`。命令执行器不单独做成服务：v0.2 只有 `shell` 工具一个使用者。

### 模型层的增量

[请求入口](../../../../docs/subsystems/models.md#请求入口)与[助手输出](../../../../docs/subsystems/models.md#助手输出)增加下面这些，其余不变。

```ts
// 示意
interface ToolDeclaration {
  name: string;
  description: string;
  parameters: JsonObject;            // JSON Schema，顶层 type 为 object
}

// ModelRequest 新增
tools?: ToolDeclaration[];           // 省略或为空表示这次请求不带工具

// ModelRequest.messages 新增一种
{ role: "tool"; callId: string; name: string; content: string; isError: boolean }

// AssistantBlock 新增一种
{ type: "tool_call"; callId: string; name: string; arguments: JsonObject; argumentsError?: string }

// AssistantOutcome 新增一种
"tool_use"
```

- `tool_use` 的含义：请求正常结束，并且 `blocks` 里至少有一个 `tool_call` 块。它由适配器按块判断，不按服务的结束原因判断；`rawFinishReason` 仍然只用于排查。正常结束、没有 `tool_call` 块时沿用 v0.1 的规则（`completed` 或 `model.empty_response`）。
- 只有 `tool_use` 的输出里的 `tool_call` 块会被执行、会进入之后的请求。`truncated`、`interrupted`、`failed` 的输出里可能留有参数不完整的 `tool_call` 块：它们保留在 `blocks` 里供界面显示，适配器编码历史时跳过它们。
- 同一个输出里 `callId` 互不相同、非空，由适配器保证；服务给出的 ID 不满足时适配器换成自己生成的 ID，并把原值留在 `replay` 里。`callId` 只在一个步骤内唯一，跨步骤的配对用 `stepId` 加 `callId`。
- `arguments` 是解析后的对象。服务给出的参数文本不是 JSON 对象时，块是 `{ type: "tool_call", callId, name, arguments: {}, argumentsError }`，`argumentsError` 是说明文字，带着模型发来的原文；这样的调用不执行，`ctx.tools.prepare()` 直接给出 `tool.invalid_arguments` 的结果，让模型看到自己发错了什么。pi-ai 的 `parseToolCallArguments` 就是这个形状。
- 流事件增加 `tool_call.start`（`index`、`callId`、`name`）和 `tool_call.delta`（`index`、`text`，参数文本的一段增量），随后是这个块的 `block.end`。增量只用于界面预览，Host 不解析它。
- 工具结果消息的 `content` 与 `isError` 取自 `tool.result` 事件原样。消息紧跟在产生调用的那条助手消息之后，顺序与 `tool_call` 块的顺序相同。

### 会话事件

v0.2 新增三种事件，并给两种已有事件各加一个可省略的字段。[不变量](../../../../docs/subsystems/sessions.md#不变量)里“每个 `turn.started` 之后紧跟一条 `user.message`”“每个 `step.started` 恰好对应一条 `assistant.message`”两条不变（前一条在手动压缩的轮次上有例外，见[上下文与压缩提案](2026-11-16-context-and-compaction.md#会话事件)）。

| 类型 | 何时追加 | `turnId` | 引发的通知 |
|---|---|---|---|
| `tools.declared` | 一步的发送事务里、`step.started` 之前，条件是这次请求的工具声明与本会话上一条 `tools.declared` 不同 | 该轮次 | 无 |
| `tool.call` | 一个调用通过了校验与确认、主体即将开始执行时 | 该轮次 | `item/started` |
| `tool.result` | 一个调用有了最终结果；按模型给出的顺序提交 | 该轮次 | 有 `tool.call` 时 `item/completed`；没有时 `item/started`、`item/completed` |

`tools.declared`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `digest` | `string` | `tools` 的规范化 JSON 的 SHA-256，十六进制 |
| `tools` | `ToolDeclaration[]` | 这次请求带的工具声明，按 `name` 排序 |

`tool.call`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 工具条目的 ID |
| `stepId` | `StepId` | 要求这个调用的步骤 |
| `callId` | `string` | 该步骤助手消息里对应 `tool_call` 块的 `callId` |
| `name` | `string` | 工具名 |
| `authorization` | `{ by: "scope" \| "rule" \| "mode" \| "user"; ruleId?: PermissionRuleId; grant?: "once" \| "session" \| "project" }` | 这次调用靠什么放行，见[确认与权限](2026-11-16-approvals-and-permissions.md#记录)。不进入模型请求 |

参数不重复保存：执行用的参数就是该步骤 `assistant.message` 里那个 `tool_call` 块的 `arguments`。v0.2 没有任何环节改写参数。

`tool.result`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 工具条目的 ID；有 `tool.call` 时与它相同 |
| `stepId`、`callId`、`name` | 同上 | 同上 |
| `outcome` | `"completed" \| "failed" \| "denied" \| "interrupted" \| "not_started" \| "unknown"` | 见下表 |
| `content` | `string` | 给模型的文本，原样成为工具结果消息的 `content` |
| `isError` | `boolean` | 原样成为工具结果消息的 `isError` |
| `error` | `{ code: string; message: string }`，可省略 | `outcome` 为 `failed` 时一定有 |
| `meta` | `JsonObject`，可省略 | 工具定义的结构化事实，只给界面，不进入模型请求 |
| `overflow` | `{ resourceId: ResourceId; chars: number; lines: number }`，可省略 | 全文超过展示上限时，保存全文的资源与全文的规模。文件路径不进事件：模型看到的路径已经在 `content` 的说明行里 |
| `durationMs` | `number`，可省略 | 主体运行的毫秒数；主体没有开始时没有 |

| `outcome` | 何时 | 之前有 `tool.call` | `isError` |
|---|---|---|---|
| `completed` | 主体返回 | 有 | 主体给出的值，缺省 `false` |
| `failed` | 工具不存在、参数不合 schema（主体没有开始）；主体抛错、超时 | 前两种没有，后两种有 | `true` |
| `denied` | 确认请求被拒绝，或它要访问的路径受保护 | 没有 | `true` |
| `interrupted` | 主体已经开始，被停止之后停稳 | 有 | `true` |
| `not_started` | 轮次被停止时这个调用还没开始；Host 意外结束后补记的、没有 `tool.call` 的调用 | 没有 | `true` |
| `unknown` | Host 意外结束后补记的、有 `tool.call` 而没有结果的调用；停止之后主体没有在时限内停稳 | 有 | `true` |

- 新的不变量：每条 `outcome` 为 `tool_use` 的 `assistant.message` 里的每个 `tool_call` 块，在所属轮次的 `turn.completed` 之前恰好有一条 `stepId`、`callId` 相同的 `tool.result`，顺序与块的顺序相同；`tool.call` 至多一条，在它的 `tool.result` 之前。
- `denied`、`interrupted`、`not_started`、`unknown` 和主体没有开始的 `failed`，`content` 是 Host 源码里的固定英文句子，写进事件之后就是事实，不需要版本号。`unknown` 的句子告诉模型这个操作可能已经部分生效，先用只读工具核对再决定是否重做。
- `step.started` 增加 `toolsDigest`（`string`，可省略）：这次请求带工具时，等于此前最近一条 `tools.declared` 的 `digest`。重建请求时用它取出工具声明。工具声明不在每一步重复保存，因为七个工具的声明约 10 KB，一个轮次可以有几十步。
- `turn.completed` 增加 `error`（`{ code: string; message: string }`，可省略）：轮次以 `failed` 结束而原因不在任何一步的助手消息里时有，例如下一步开始前发现会话选定的模型已被删除（`turn.model_unavailable`）。[轮次](../../../../docs/subsystems/sessions.md#轮次)相应增加 `error?: { code: string; message: string }`，界面按它显示失败原因。

### 条目与通知

每个工具调用是一个条目：[条目](../../../../docs/subsystems/sessions.md#条目)的联合增加 `ToolCallItem`。

```ts
// 示意
interface ToolCallItem {
  type: "toolCall";
  id: ItemId;
  startedAt: number;                   // tool.call 的时间；主体没有开始过的是 tool.result 的时间
  completedAt?: number;                // tool.result 的时间；running 时没有
  stepId: StepId;
  callId: string;
  name: string;
  arguments: JsonObject;
  status: "running" | ToolOutcome;     // 没有 tool.result 时是 running
  authorization?: ToolAuthorization;   // tool.call 的同名字段；主体没有开始过的没有
  output?: string;                     // 只在 running 时有：进行中输出的末尾，至多 64 KiB，只在内存里
  content?: string; isError?: boolean; error?: { code: string; message: string };
  meta?: JsonObject; overflow?: { resourceId: ResourceId; chars: number; lines: number }; durationMs?: number;
}
```

不新增通知方法，沿用 `item/started`、`item/delta`、`item/completed`，`seq` 分别是 `tool.call`、无、`tool.result` 的序号。`item/delta` 的 `delta` 增加三种：`tool_call.start`、`tool_call.delta`（助手消息条目，流事件原样）、`tool.output`（工具条目，`{ type: "tool.output", text }`，主体经 `exec.progress()` 报告的进行中输出）。进行中输出不落库；订阅响应里运行中的工具条目带 `output`，中途打开的窗口能看到已有的末尾部分。队列另有一条通知，见[队列与插入](#队列与插入)。

一个带工具的轮次的时序（同一格里的事件在一个事务里，同一行的写库与通知在一个同步步骤里）：

| 时刻 | 写库 | 通知 |
|---|---|---|
| `turn/start` 被接受 | `turn.started`、`user.message`、（`tools.declared`）、`step.started` | 与 v0.1 相同 |
| 流的 `end`，`outcome` 为 `tool_use` | `assistant.message` | `item/completed` |
| 一个调用的主体开始前 | `tool.call` | `item/started`（工具条目，`running`） |
| 主体报告进行中输出 | 不写库 | `item/delta`（`tool.output`） |
| 一个调用的结果提交 | `tool.result` | `item/completed`（主体没开始过的：`item/started`、`item/completed`） |
| 这一步的调用都有了结果 | （`tools.declared`）、插入的 `user.message` 各一条、`step.started` | 每条插入的消息 `item/started`、`item/completed` → `item/started`（助手消息）→ 有消息被插入时 `session/queueUpdated` |
| 流的 `end`，`outcome` 不是 `tool_use` | `assistant.message`、`turn.completed` | 与 v0.1 相同 |
| 调用都有了结果、轮次已被要求停止 | `turn.completed` | `turn/completed`、`session/updated` |

### 工具服务 `ctx.tools`

```ts
// 示意
interface ToolDefinition<A extends JsonObject = JsonObject> {
  name: string;                        // ^[a-z][a-z0-9_]{0,47}$，全局唯一
  description: string;                 // 模型可见
  parameters: z.ZodType<A>;            // 参数的 schema；声明里的 JSON Schema 由它导出
  concurrency: "shared" | "exclusive"; // shared：不改变工程与外部状态，可以与别的 shared 调用同时运行
  timeoutMs?: number;                  // 缺省用配置的 defaultTimeoutMs
  access?(args: A, call: { cwd: string }): Access[];  // 这次调用要访问什么；缺省按整个工具询问。见确认与权限提案
  execute(args: A, exec: ToolExecution): Promise<ToolOutput>;
}

interface ToolExecution {
  sessionId: SessionId; turnId: TurnId; stepId: StepId; itemId: ItemId; callId: string;
  cwd: string;                         // 该步骤 step.started 记录的工程路径
  signal: AbortSignal;                 // 停止或超时时中止
  timeoutMs: number;                   // 这次调用生效的时限
  progress(text: string): void;        // 进行中的输出，只到界面
  fullOutput(): { write(text: string): void };  // 这次调用的全文资源的写入口；工具自己流式保存全文时用，第一次调用时创建资源
}

interface ToolOutput {
  content: string;                     // 给模型的文本；长度不限，由 tools 截断
  isError?: boolean;
  meta?: JsonObject;                   // 序列化后不超过 16 KiB，超过时这次调用以 tool.meta_too_large 失败
  paths?: string[];                    // 这次调用成功读写的文件的绝对路径，至多 64 项；只在内存里交给 sessions，用于发现嵌套的工程规则
  interrupted?: boolean;               // 主体因 signal 中止而提前返回
}

interface ToolsService {
  register<A extends JsonObject>(definition: ToolDefinition<A>): () => void;
  declarations(): { digest: string; tools: ToolDeclaration[] };
  prepare(call: ToolCallInput, signal: AbortSignal): Promise<PreparedCall | RejectedCall>;
}

interface ToolCallInput { sessionId: SessionId; turnId: TurnId; stepId: StepId; itemId: ItemId; callId: string; name: string; arguments: JsonObject; argumentsError?: string; cwd: string; approvalMode: "ask" | "allow_all"; project: { id: ProjectId; path: string } }
interface PreparedCall { ok: true; concurrency: "shared" | "exclusive"; execute(progress: (text: string) => void): Promise<ToolResult> }
interface RejectedCall { ok: false; result: ToolResult }
// ToolResultBody 是 tool.result 事件的 body；ToolOutcome 是它的 outcome 的类型
type ToolResult = Pick<ToolResultBody, "outcome" | "content" | "isError" | "error" | "meta" | "overflow" | "durationMs"> & { paths?: string[] };
```

- `register()` 经 `ctx.effect()` 挂在调用方身上，插件卸载时工具随之注销。名字不合规或已被占用时抛 `SokamiError("tool.name_taken" 或 "tool.invalid_definition")`，注册方启动失败。JSON Schema 在注册时导出一次（Zod 的导出接口未核对，实现前确认）。
- `declarations()` 同步返回当前全部工具的声明，按 `name` 排序，`digest` 随注册表变化重算并缓存。`sessions` 在一步的同步步骤里调用它，与取模型快照同一时刻。
- `prepare()` 做主体开始之前的全部事情：按名字找工具（`tool.not_found`）、用 schema 校验参数（`tool.invalid_arguments`，`content` 带出错的字段；带 `argumentsError` 的调用不校验，`content` 就是它）、取得放行（下一条）。不通过时返回 `RejectedCall`，其中 `result` 是可以直接写成 `tool.result` 的结果。它不抛异常；`signal` 中止时以 `not_started` 的 `RejectedCall` 返回。
- 放行：`prepare()` 在校验之后、返回 `PreparedCall` 之前，用工具的 `access()` 算出这次调用要访问什么，连同 `approvalMode` 与 `project` 交给 `ctx.permissions.authorize()`。允许：返回 `PreparedCall`，`authorization` 记进 `tool.call`。拒绝：返回 `outcome` 为 `denied` 的 `RejectedCall`，`content` 告诉模型这个操作被拒绝了。等待期间轮次被停止：请求被撤回，返回 `not_started`。哪些调用不问、请求怎样到达界面、规则怎样保存，见[确认与权限提案](2026-11-16-approvals-and-permissions.md)。`tools` 因此依赖 `permissions`：没有它工具不能启动，不存在“没人判定就放行”的装配。
- `PreparedCall.execute()` 运行主体并总是兑现，不拒绝。它负责：给主体一个自己的 `AbortSignal`（调用方的 `signal` 中止或到达 `timeoutMs` 时中止）；主体抛 `SokamiError` 时以它的 `code` 记 `failed`，抛别的错误时记 `tool.execution_failed`；超时记 `failed`、`tool.timeout`；主体返回 `interrupted: true` 或在调用方中止之后才返回时记 `interrupted`；最后按[大输出](#大输出)截断 `content`。
- 取消是协作式的：`execute()` 不让主体与中止信号竞速，等主体真正返回。主体必须观察 `exec.signal`。中止之后主体在 `abortGraceMs`（默认 10 000）内仍未返回时，`execute()` 记一条 `error` 日志（工具名、调用 ID），以 `unknown` 兑现并不再等待。这与 `ctx.models` 保证流一定结束是同一条规则：停止不会一直等下去，但等不到的时候如实报告“结果未知”，不报告“已停止”。
- `tools` 的配置：`defaultTimeoutMs`（120 000）、`abortGraceMs`（10 000）、`maxInlineChars`（40 000，约 10 000 token，与 Codex 给命令输出的默认上限同一量级）。
- v0.2 没有“工具执行之后”“请求之前”“轮次结束之前”的拦截事件：它们没有监听者，按“事件至少有一个监听者才存在”的规则不建。[会话的 v0.2 一节](../../../../docs/subsystems/sessions.md#v02-起)的“拦截点”一条照此写。

### 步骤循环

循环接在 [`sessions` 的发送与重试](../../../../plugins/host/sessions/README.md#发送与重试)和[接收与结束](../../../../plugins/host/sessions/README.md#接收与结束)上，改动三处。

发送步骤（第 2、3、4 步）：取快照时多取 `ctx.tools.declarations()`；`ModelRequest.tools` 是它的 `tools`；会话不属于工程（`project` 为 `null`）时不带工具，`tools` 省略。发送事务里，声明的 `digest` 与本会话上一条 `tools.declared` 不同时先追加 `tools.declared`，`step.started` 带 `toolsDigest`。

结束步骤按流的 `end` 分两支：

1. `outcome` 不是 `tool_use`：与 v0.1 相同，一个事务追加 `assistant.message` 与 `turn.completed`。多步之后轮次的最终状态由最后一步的 `outcome` 决定，映射不变。
2. `outcome` 是 `tool_use`：一个事务只追加 `assistant.message`，发 `item/completed`，然后进入[一步里的调度](#一步里的调度)。调度结束时这一步的每个调用都已有 `tool.result`。此时轮次已被要求停止：追加 `turn.completed`（`interrupted`），结束。否则开始下一步。

开始下一步在一个同步步骤里完成（它之前可以等待的准备：更新上下文消息、检查容量与压缩，见[上下文与压缩提案](2026-11-16-context-and-compaction.md#开始一步)），与发送的第 2 到第 6 步相同，只有这些区别：不追加 `turn.started`；模型与思考强度重新取会话当前选定的值，取不到或档位不被支持时不发请求，追加 `turn.completed`（`failed`，`error.code` 为 `turn.model_unavailable` 或 `turn.reasoning_unsupported`）；队列里等待插入的消息各追加一条 `user.message`（见[队列与插入](#队列与插入)）；`messages` 按下面的规则从事件折叠。

历史的折叠规则在 [v0.1 的三条](../../../../docs/subsystems/sessions.md#历史)上扩展，对 v0.1 的事件结果不变：

- 一个未被取代的轮次按事件顺序贡献消息：每条 `user.message` 一条用户消息；每条 `assistant.message` 一条助手消息，条件是它有非空白的正文块，或者 `outcome` 是 `tool_use`；每条 `tool.result` 一条工具结果消息。
- `source` 取自该助手消息所属步骤的 `step.started`，不再是“该轮次的 `step.started`”。
- 重建一条 `step.started` 的请求时，`tools` 取序号小于它的最近一条 `tools.declared`，并核对 `digest` 等于 `toolsDigest`。

`RunningTurn` 相应地从“一个条目、一个控制器”变成：当前步骤的助手消息条目、运行中的工具条目表（`Map<ItemId, ToolCallItem>`）、一个贯穿整个轮次的 `AbortController`。v0.2 不设步骤数上限。

重试：`turn/retry` 的目标轮次含有 `tool.call` 事件时返回 `turn.retry_has_tool_calls`，界面在这样的轮次上不显示“重试”。从头重试会把已经执行过的写入和命令再做一遍。失败或被停止之后用户发一条新消息即可继续：原轮次没有被取代，它已保存的调用与结果都在上下文里，不会重新执行。同一轮次里对瞬时错误的自动重试不在本提案里设计；事件的形状容得下它（失败的 `assistant.message` 之后同一轮次再有 `step.started`），届时折叠规则需要加一条“后面还有步骤的失败助手消息不进入上下文”。

### 一步里的调度

`sessions` 按 `tool_call` 块的顺序处理一步里的调用，规则如下。

1. 依次对每个调用生成 `itemId`，调用 `ctx.tools.prepare()`。得到 `RejectedCall`：它的结果进入待提交序列，处理下一个。
2. 得到 `exclusive` 的 `PreparedCall`：等运行中的调用全部返回，追加 `tool.call`，执行，等它返回，再处理下一个。
3. 得到 `shared` 的 `PreparedCall`：运行中的调用少于 `maxParallelToolCalls`（`sessions` 的配置，默认 8）时追加 `tool.call` 并开始执行，不等它返回就处理下一个；达到上限时等其中一个返回。
4. 结果按块的顺序提交：一个调用的结果已经得到、排在它前面的调用都已提交时，追加它的 `tool.result`（各自一个事务）并发通知。
5. 轮次被要求停止之后不再 `prepare()` 新的调用，剩下的调用各得到一条 `not_started` 的结果；已经开始的等它们返回。

一个调用失败不影响同一步里的其他调用：失败是给模型的结果。确认请求因此也按模型给出的顺序逐个出现。

### 停止、失败与补记

`turn/interrupt` 的语义不变：等轮次真正结束才返回（[停止](../../../../docs/subsystems/sessions.md#停止)）。v0.2 里“真正结束”多了工具。

| 被要求停止时 | 发生什么 | 轮次状态 |
|---|---|---|
| 正在接收模型流 | 与 v0.1 相同。流以 `interrupted` 结束，输出里的 `tool_call` 块不执行、没有结果 | `interrupted` |
| 流恰好以 `tool_use` 结束 | `assistant.message` 照常保存，每个调用得到 `not_started` | `interrupted` |
| 正在执行工具 | 中止轮次的控制器；运行中的主体各自停稳后得到 `interrupted`（或它们自然的结果，或超过时限的 `unknown`）；等待确认的被撤回，与没开始的一样得到 `not_started` | `interrupted` |

- 停止之后队列不自动继续，见[队列与插入](#队列与插入)。
- Host 正常退出走同一条路，原因是 `host_shutdown`。
- Host 意外结束后的补记在 v0.1 的规则上扩展：最后一条 `step.started` 没有 `assistant.message` 时照 v0.1 补一条；最后一条 `assistant.message` 是 `tool_use` 时，给每个缺结果的调用补 `tool.result`（有 `tool.call` 的记 `unknown`，没有的记 `not_started`）；最后补 `turn.completed`（`interrupted`、`host_restarted`）。Host 不替模型去查询外部状态，也不在重启后继续执行没做完的调用。
- `tool.result` 的事务失败（例如磁盘写满）时与 v0.1 结束事务失败的处理相同：记 `error` 日志，结果留在内存里，轮次保持 `running`，下一次停止或删除时重试提交。

### 大输出

分两层，各有一个所有者。

- 采集上限由产生输出的工具负责：`read` 的行数与字节数上限、`grep` 与 `glob` 的结果条数上限、`shell` 的落盘上限。超过采集上限而被丢弃的部分在 `content` 和 `meta` 里说明，不提供继续读取。
- 模型展示上限由 `tools` 统一负责：`content` 超过 `maxInlineChars` 时保留开头与末尾各一半，中间换成一行说明（省略了多少字符、全文文件的路径、用 `read` 按范围读它），事件带 `overflow`。工具经 `exec.fullOutput()` 自己保存了全文时（`shell`），`tools` 用那个资源；否则 `tools` 把主体返回的 `content` 全文写成资源。没有超过上限时，主体经 `exec.fullOutput()` 建的资源被删除。
- 全文是一个资源：`ctx.resources.createText({ sessionId })` 返回 `{ id, path, write(text), close(): Promise<{ chars, lines }>, discard(): Promise<void> }`，文件按[资源的规则](../../../../docs/subsystems/storage.md#资源v02-起)放在 `data/resources/` 下，UTF-8 编码；`close()` 时写 `resources_resource` 的记录。先关闭资源、后提交引用它的 `tool.result`。删除会话时资源一起删除。界面经 `resources/readText`（`resourceId`、`offset`、`limit`）按范围取全文。这三个接口是本提案对 `resources` 的全部要求，它的其余契约在它自己的规格里。
- 资源文件不是模型可见内容的记录：模型看到的是 `content`，之后读文件得到的内容记在那次 `read` 的 `tool.result` 里。`read` 把它当作普通文件按路径读。
- `tool-files` 的 `read` 按路径直接读资源文件，是[存储](../../../../docs/subsystems/storage.md)“别的插件不自己读所有者的文件”一条的例外，写进资源一节：文件是只追加、关闭后不再变的文本，路径是模型给出的参数。
- `read` 读资源文件不需要确认；读工程之外的其他路径要确认，可以按文件夹给本会话的授权（[确认与权限提案](2026-11-16-approvals-and-permissions.md#判定)）。

### 首批工具

七个工具，名字用短的小写单词。路径参数可以是绝对路径，也可以是相对 `exec.cwd`（工程路径）的路径；返回给模型的路径用正斜杠。

| 工具 | 参数 | 并发 | 给模型的 `content` | `meta` |
|---|---|---|---|---|
| `read` | `path`、`offset`、`limit` | `shared` | 带行号的文本；默认与上限 2000 行，单行超过 2000 字符截断，总量超过 50 KiB 截止并说明下一个 `offset` | `path`、`startLine`、`endLine`、`totalLines`、`truncated` |
| `list` | `path` | `shared` | 一层目录项，目录带 `/`，至多 1000 项 | `path`、`count`、`truncated` |
| `glob` | `pattern`、`path` | `shared` | 匹配的路径，按修改时间从新到旧，至多 200 条 | `count`、`truncated` |
| `grep` | `pattern`、`path`、`glob`、`ignore_case`、`context`、`limit` | `shared` | `路径:行号:内容`，至多 200 条 | `matches`、`files`、`truncated` |
| `write` | `path`、`content` | `exclusive` | 一句确认：新建还是覆盖、字节数 | `path`、`created`、`additions`、`deletions`、`diff` |
| `edit` | `path`、`old_string`、`new_string`、`replace_all` | `exclusive` | 一句确认：替换了几处 | 同 `write` |
| `shell` | `command`、`timeout_ms` | `exclusive` | 输出与退出码，见[命令执行](#命令执行) | `exitCode`、`timedOut`、`shell`、`outputChars` |

- `edit` 是字面量替换：`old_string` 在文件里必须恰好出现一次，`replace_all` 为真时替换全部；找不到或不唯一时以 `files.no_match`、`files.ambiguous_match` 失败，`content` 告诉模型先 `read` 再重试。v0.2 不提供 `apply_patch`：它的补丁语法是为特定模型训练的，对其他模型服务的模型不可靠（见替代方案）。
- 文件按 UTF-8 读写。`read` 把 CRLF 统一成 LF 给模型；`edit` 在统一成 LF 的文本上匹配，写回时恢复文件原有的换行符和 BOM。不是合法 UTF-8 或含 NUL 的文件以 `files.not_text` 失败。
- `write` 与 `edit` 在写盘之前把原内容交给 `ctx.changes.begin()`，写完后提交新内容；一轮改了哪些文件、怎样撤销，见[工作台与改动审查](../../implemented/feature/2026-11-16-workbench-and-change-review.md#核心设计决策)。
- `read`、`write`、`edit` 成功时经 `ToolOutput.paths` 给出目标文件的绝对路径（[嵌套的工程规则](2026-11-16-context-and-compaction.md#工程规则)靠它发现）。
- `meta.diff` 是统一格式的差异，超过 12 KiB 时截断并置 `truncated`；界面用它画改动，不重新读文件。
- `grep` 与 `glob` 遵守 `.gitignore`，实现用随应用分发的 ripgrep（依赖与分发方式未核对，实现前确认）。
- 工具说明（`description`）经 `ModelRequest.tools` 进入请求，不拼进系统提示词。系统提示词里与工具有关的行为指引属于[上下文与压缩提案](2026-11-16-context-and-compaction.md)里的新模板版本。
- 首批工具里没有联网的：抓取网页、搜索都不内置。项目所有者 2026-11-25 定下联网由 v0.5 的 MCP 服务提供；在那之前模型只能经 `shell` 自己取，每次照常确认。
- v0.2 不做“先读后改”的门禁：`edit` 的唯一匹配已经能发现文件与模型的印象不符；`write` 覆盖已有文件时 `meta.diff` 让用户看到被覆盖的内容。

### 命令执行

`shell` 每次调用启动一个新进程，运行一条命令，等它结束，不保留状态；v0.2 没有持久的 shell 会话、伪终端和后台进程。

- Windows 上的可执行文件依次解析：`%ProgramFiles%\PowerShell\7\pwsh.exe`、`PATH` 上的 `pwsh.exe`、`%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`。解析结果在插件启动时确定，写进工具说明（让模型知道是 PowerShell 7 还是 5.1）和 `meta.shell`。其他平台用 `/bin/bash -lc`。
- 启动参数是 `-NoLogo -NoProfile -NonInteractive -Command <命令>`，命令作为一个 argv 元素；命令前拼接把 `[Console]::OutputEncoding` 与 `$OutputEncoding` 设为 UTF-8 的前导，因为 Windows PowerShell 5.1 默认按系统代码页输出。
- 工作目录是 `exec.cwd`。标准输入关闭，窗口隐藏。环境变量取 Host 进程的环境，去掉 `ELECTRON_RUN_AS_NODE` 等只对 Host 自己有意义的变量（清单在实现时按 Host 的启动方式确定）。
- 时限：`timeout_ms` 缺省 120 000，上限 600 000。到时或被停止时终止整个进程树，等进程退出事件到达之后主体才返回。Windows 上把进程放进一个 Job Object，终止时结束整个 Job：Codex 与 DSH 都这样做。Node 没有内置的 Job Object 接口，实现前用探针在 FFI 库与随应用分发的小启动器之间选定；探针都不通过时退到 `taskkill /PID <pid> /T /F`，并把“父进程先退出的孙进程会漏掉”写进 `tool-shell` 的限制。
- 输出：标准输出与标准错误按到达顺序合并成一个文本流，按 UTF-8 增量解码。每段输出经 `exec.progress()` 发给界面；全文流式写进 `exec.fullOutput()`，至多 64 MiB，超过的部分丢弃并计数；内存里只留开头与末尾各 20 000 字符，用来组成 `content`。
- `content` 的格式是输出文本后跟一行 `Exit code: <n>`；超时再加一行说明。非零退出码不是工具错误（`isError` 为 `false`）：它是给模型的事实。启动失败是 `failed`、`shell.spawn_failed`。
- Windows 上被强制终止的进程退出码是 1，没有信号；工具说明里告诉模型这一点，`meta.timedOut` 与 `outcome` 才是判断依据。

### 队列与插入

队列是 Host `sessions` 的一张表，不是会话事件：排队中的消息还不是模型可见内容，它可以被编辑和移除，交付的那一刻才成为 `user.message`。

```ts
// 示意
interface QueuedMessage { id: QueuedMessageId; text: string; mode: "turn" | "step"; createdAt: number }
```

- 表 `sessions_queued_message`：`id`、`session_id`、`position`、`text`、`mode`、`created_at`。一个会话至多 20 条，超过时 `queue.full`。删除会话时一起删除。
- `turn/start` 增加可选参数 `mode`（缺省 `turn`），返回值改成 `{ outcome: "started"; turnId } | { outcome: "queued"; message: QueuedMessage }`。会话没有运行中的轮次时立即用这条消息开始轮次（`mode` 被忽略），队列里已有的消息留在原处，等这个轮次以 `completed` 结束后继续；有时入队，不再返回 `turn.already_running`。由 Host 判断走哪一支，两个窗口同时发送时不会有一方收到错误。
- `queue/update`（`sessionId`、`queuedId`、`text`、`mode`）、`queue/remove`（`sessionId`、`queuedId`）、`queue/send`（`sessionId`、`queuedId`：会话没有运行中的轮次时用这条消息开始轮次，否则 `turn.already_running`）。消息已经交付或被移除时返回 `queue.not_found`。
- 通知 `session/queueUpdated`（`notifyTopic`，载荷 `{ sessionId, queue: QueuedMessage[] }`，整个队列的快照），在每次队列变化提交之后发出；订阅响应带 `queue`。
- `turn` 模式：轮次以 `completed` 结束后，在结束步骤的通知之后，Host 取队首的消息按[发送](../../../../docs/subsystems/sessions.md#发送)开始新的轮次，一条消息一个轮次。校验不通过（例如模型已被删除）时消息留在队列里，队列停下。
- 轮次以 `failed` 或 `interrupted` 结束时队列不自动继续：消息留着，界面显示它们并给出“发送”，由用户决定。Host 启动时同样不自动处理队列。
- `step` 模式（界面上的“插入当前轮次”）：开始下一步时，队列里所有 `step` 模式的消息按顺序各成为当前轮次的一条 `user.message`，排在这一步的工具结果之后，并从队列移除。当前轮次没有下一步就结束了：它们留在队列里，模式不变；轮次结束后取队首时不看模式，其余 `step` 模式的消息在新轮次的下一步开始前插入。Codex 在这种情况下让同一个轮次再发一次请求；Sokami 让它成为新的轮次，这样“模型不再要求工具，轮次就结束”没有例外，模型看到的消息顺序两种做法相同。
- 插入的消息只出现在已有工具调用的轮次里（下一步只在 `tool_use` 之后才有），而含工具调用的轮次不能重试，所以 `turn/retry` 取“目标轮次那条 `user.message`”始终没有歧义。
- 停止只有一个动作：`turn/interrupt` 停止整个轮次（模型请求和工具），队列保留。“只停止当前回复”在没有子会话时没有独立的含义，随[子 Agent 提案](2026-11-16-subagents.md)再出现。

### 工具卡片

卡片由桌面 GUI 插件从 `ToolCallItem` 派生，Host 不下发标题、图标、摘要这类界面描述。

- 桌面 `conversation` 声明一个键控插槽，键是工具名，给子项的数据是 `{ item: ToolCallItem }`；没有注册卡片的工具用通用卡片：工具名、参数的 JSON、`content` 文本、状态。插槽名按[桌面界面](../../../../docs/subsystems/desktop-gui.md)的命名规则在 `conversation` 的规格里定。
- 桌面 `tool-files`、`tool-shell` 往这个插槽注册各自的卡片，`meta` 的类型从对应 Host 插件的 `./protocol` `import type`。`meta` 缺失或不合类型时（主体没开始的结果）退回通用卡片的内容。
- 助手消息里的 `tool_call` 块只在流式阶段由 `conversation` 显示成一行“正在准备 <工具名>”；同一步骤里 `callId` 相同的工具条目出现之后，由工具条目的卡片取代。
- 运行中的 `shell` 卡片显示 `output` 加上之后的 `tool.output` 增量；结束后显示 `content`，`overflow` 存在时给出查看全文的入口（`resources/readText`）。
- 卡片上显示 `authorization`：这次调用为什么没有问（在工程范围内、按规则、当时是“不询问”），或用户同意的范围（[确认与权限](2026-11-16-approvals-and-permissions.md#记录)）。
- 状态用词（运行中、已完成、失败、已拒绝、已停止、未执行、结果未知）进术语表，文案走词典。

### 旧研究稿各条结论的去向

| 旧结论 | 去向 | 理由 |
|---|---|---|
| 工具结果保留结构字段，另为模型生成有预算的预览 | 保留 | 即 `meta` 与 `content` 两份 |
| 文件读取和搜索支持范围、行数、结果数限制 | 保留 | 写成了各工具的具体上限 |
| 采集量、保存量、单次展示量分别管理；命令输出流式写入所属资源 | 修改 | 收成两层：采集上限归工具，展示上限归 `tools`；全文是 `resources` 的一个文件 |
| 返回值带资源身份，Agent 与 GUI 按资源与范围继续读取 | 修改 | 模型不经专门的资源工具，用 `read` 按路径读全文文件；界面经 `resources/readText` |
| 采集阶段丢弃的部分记录为未保留 | 保留 | `shell` 超过 64 MiB 的部分计数并说明 |
| 步骤结果分六类（完成、执行本地工具、继续供应商生成、等待供应商、等待用户、中断或失败） | 修改 | v0.2 只在 `AssistantOutcome` 上加 `tool_use`；供应商侧续接与后台生成没有使用者，等待用户属于确认提案 |
| 必须读取原始结束原因来分支（`pause_turn`） | 修改 | 是否执行工具按块判断；`rawFinishReason` 已保留，只用于排查。`pause_turn` 的事实未核对 |
| 供应商已执行的工具记录结果，Host 不再执行 | 推迟 | v0.2 不声明服务端工具 |
| 流式工具参数只用于预览，完整调用在流成功结束后才调度 | 保留 | 即 `tool_call.delta` 与“只执行 `tool_use` 输出里的调用”。Codex 不等流结束就开始执行，见替代方案 |
| 恢复：调用已保存未执行时进入原授权与执行流程 | 推翻 | 停止或重启之后自动执行有副作用的调用违背用户的预期；这类调用记 `not_started`，由模型在下一个轮次重新提出 |
| 恢复：工具已有结果、回传失败时用同一结果继续 | 保留 | 结果在事件里，之后的请求从事件折叠，不重新执行 |
| 恢复：外部动作已发出、结果不清时先查询真实状态 | 修改 | Host 记 `unknown` 并告诉模型，由模型用只读工具核对；Host 没有通用的查询办法 |
| Host 统一管理重试，SDK 不叠加 | 保留 | v0.1 的模型层已是如此；自动重试不在本提案 |
| 运行中的新消息入队；“插入当前任务”在步骤交接点进入上下文 | 保留 | 即 `turn` 与 `step` 两种模式 |
| 待处理消息可逐条编辑、移除 | 保留 | `queue/update`、`queue/remove` |
| 用户提交带稳定身份，重连后同一次提交只入队一次 | 推迟 | 桌面的连接在本机，请求不会重发；远程连接出现时再加幂等键 |
| 主停止入口是“暂停任务”，另有继续、停止当前回复、清空、停止并清空 | 推翻 | v0.2 只有“停止轮次”和队列的逐条移除；暂停与继续任务树属于子 Agent 提案 |
| 独立终端、开发服务器、后台命令各有生命周期 | 推迟 | v0.2 的命令都随调用结束；后台进程需要进程面板与确认规则 |
| 恢复时区分“尚未开始”与“执行结果待核对” | 保留 | 即 `not_started` 与 `unknown`，由有没有 `tool.call` 区分 |
| 应用引擎与工程工具的环境分开，Host 从固定路径启动 | 保留 | 落在 `shell` 的环境变量规则上 |
| Windows 直接使用选择的工程目录 | 保留 | `exec.cwd` 是工程路径 |
| Android 上 Host 的运行方式、前台服务 | 不在本提案 | 属于 Android 版本的设计 |

## 参考实现

路径相对 `.references/`。只列实际打开核对过的文件。

### Codex

- `codex/codex-rs/core/src/session/turn.rs`（`run_turn`、`try_run_sampling_request`、`drain_in_flight`）：一个轮次是一个循环，每次迭代发一次模型请求。流里每完成一个输出项（`ResponseEvent::OutputItemDone`）就为其中的工具调用建一个 future 推进 `FuturesOrdered`，工具在流还没结束时就开始执行；流结束后按推入顺序取出结果并记进会话历史，所以结果的顺序是模型给出的顺序。循环的继续条件是 `needs_follow_up = model_needs_follow_up || has_pending_input`：模型要求了工具，或者轮次运行中有用户输入到达。运行中到达的输入在下一次迭代开始时从 `sess.input_queue` 取出并入当前轮次；模型不再要求工具而队列里还有输入时，同一个轮次继续发请求。
- `codex/codex-rs/core/src/tools/parallel.rs`：每个轮次一把 `RwLock<()>`。`supports_parallel` 的工具取读锁，其余取写锁，所以只读工具互相并行、其余工具独占。等锁的阶段可以被取消，结果是 `ToolAbort::BeforeDispatch`，给模型的输出是固定文本 `aborted before dispatch`；执行中被取消的输出是 `aborted by user after <秒>s`（`exec_command` 另有带 `Wall time` 的格式）。被中止的调用同样得到一条模型可见的结果，并区分“没开始”和“开始之后”。
- `codex/codex-rs/tools/src/tool_executor.rs`：工具的接口 `ToolExecutor` 带 `tool_name()`、`spec()`、`supports_parallel_tool_calls()`；并行与否按工具声明，不按参数。只看了方法名的清单，没有通读。
- `codex/codex-rs/core/src/context_manager/normalize.rs`（`ensure_call_outputs_present`、`remove_orphan_outputs`）：每次构建请求前修补历史。有调用而没有输出的（分叉或恢复的会话）插入一条内容为 `aborted` 的合成输出，有输出而没有调用的删除。Codex 在读的时候修补，不改写已保存的记录；Sokami 在写的时候补齐（停止时、启动补记时写 `tool.result`），因为“请求能从事件逐字重建”不允许折叠时凭空添加内容。
- `codex/codex-rs/models-manager/src/model_info.rs`、`codex/codex-rs/protocol/src/openai_models.rs`、`codex/codex-rs/core/src/tools/spec_plan.rs`：工具输出的截断策略是模型元数据的一部分（`truncation_policy`，按字节或按 token），不认识的模型用 10 000 字节。`apply_patch_tool_type` 同样是模型元数据，不认识的模型是 `None`，这时请求里不带 `apply_patch` 工具：Codex 自己只向声明支持的模型提供它。
- `codex/codex-rs/utils/output-truncation/src/lib.rs`：截断保留开头与末尾，去掉中间（`truncate_middle_chars`）。只核对了入口，没有读到“全文另存”的做法。
- `codex/codex-rs/core/src/unified_exec/mod.rs`、`codex/codex-rs/core/src/exec.rs`：只核对了常量。统一执行是持久的终端会话：一次调用等待 250 ms 到 30 000 ms 就把已有输出交还模型，进程留在后台（至多 64 个），模型看到的输出默认上限 10 000 token，缓冲上限 1 MiB。一次性执行的默认时限是 10 000 ms。
- `codex/codex-rs/utils/pty/src/win/job.rs`：Windows 上用 Job Object 管理进程树（`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`、`TerminateJobObject`）。只核对了它使用的接口。

### DSH

- `dsh/docs/tool-execution-pipeline.zh.md`、`dsh/packages/core/tools/README.zh.md`：每次调用走固定流水线 `tools/pre-execute`（waterfall：允许／拒绝／询问）→ 单调守卫（只能拒绝）→ `tools/execute`（环绕包装：超时、重试）→ 工具主体 → `tools/post-execute`（替换内容、附加上下文、阻止）→ `finalizeContent` → `tools/result`（只读观测）。`tool/call` 事件在执行前写入，`tool/result` 在最终结果冻结后写入。
- `dsh/packages/core/tools/src/contracts.ts`：`ToolDefinition` = 名称、说明、参数 schema、`output { schema, render(args, value), presentationMeta?(args, value) }`、`execute(args, exec)`、可选 `timeoutMs`、`isConcurrencySafe(args)`、`presentCall`、`presentResult`。工具主体返回规范 JSON 值；模型看到的内容由 `output.render` 从该值生成；`presentationMeta` 生成随 `tool/result` 持久化的 `meta`，供界面使用。规范值本身**不**进持久事件。取消的错误码区分 `ABORTED_BEFORE_DISPATCH`（主体未开始）和 `ABORTED`（主体已开始）。
- `dsh/packages/core/tools/src/batch.ts`：一个步骤的调用批次按模型给出的顺序扫描；`isConcurrencySafe(args) === true` 的连续调用进入有界滚动池（默认上限 10，见 agent-loop README 的 `maxParallelToolCalls`），其余调用独占执行并形成屏障。策略判定、结果提交和 `tool/result` 写入都保持模型顺序。中止时：已开始的调用等它结算并提交，未开始的调用各补一对合成的 `tool/call` + `ABORTED_BEFORE_DISPATCH` 结果，保证调用与结果配对完整。
- `dsh/.agents/notes/implemented/architecture/2026-07-19-cooperative-tool-cancellation.zh.md`：取消是协作式的。工具主体必须观察 `exec.signal`，注册表**不**让工具 promise 与取消竞速，等主体真正停稳才报告完成；否决“竞速后丢弃”的理由是副作用仍可能存活时就报告了完成。
- `dsh/.agents/notes/implemented/architecture/2026-07-08-tool-output-spill-files.zh.md`：大输出分两层。资源上限由产生输出的一方负责（抓取的最大字节、命令输出的内存上限）；模型上下文上限由一个 `tools/post-execute` 策略统一负责（`maxInlineTokens`，保留首尾，全文 `saveText()` 存成会话作用域的文件，返回定位符加“用 read／grep 读它”的提示）。明确**不**增加面向模型的专用 `artifact_read` 工具，复用已有的 `read`。`read` 自身的结果跳过该策略以免循环。
- `dsh/.agents/notes/implemented/architecture/2026-08-23-client-derived-tool-presentation.zh.md`：工具卡片由界面一侧从原始事件派生。会话读取只下发原始 `tool/call`（名称、参数原文）和 `tool/result`（内容、是否失败、结构化错误、`meta`），Host 不在读历史时调用 `presentCall`／`presentResult`、不下发 view。界面按工具名分发到键控插槽 `tool.call.toolview`，未注册的工具走通用卡片。理由：Host 端投影让读历史依赖工具注册表和作用域恢复，且重复了 `meta` 里已有的事实。
- `dsh/packages/shell/README.zh.md`、`dsh/packages/shell/shell/src/types.ts`、`dsh/packages/shell/pwsh-local/src/index.ts`、`dsh/packages/shell/pwsh-local/src/resolve.ts`、`dsh/packages/shell/tool-pwsh/README.zh.md`：命令执行分三层：执行器约定 `ctx.shell`（`ShellExecRequest { command, workdir, timeoutMs, onExpiry, signal, env }` → `ShellRunResult { exitCode, signal, timedOut, aborted, timeoutMs, stdout, stderr }`，`timedOut` 与 `aborted` 互斥，按先到的原因归类）、平台执行器（Windows 上 `pwsh-local`）、面向模型的工具（`pwsh`）。Windows 上的可执行文件按 `%ProgramFiles%\PowerShell\7\pwsh.exe` → `PATH` 上的 `pwsh.exe` → `System32\WindowsPowerShell\v1.0\powershell.exe` 解析；启动参数 `-NoLogo -NoProfile -NonInteractive -Command <一个 argv 元素>`；每条命令前拼接 `[Console]::OutputEncoding = UTF8; $OutputEncoding = UTF8` 前导，因为 5.1 默认用系统代码页输出。默认超时 120 s，每个流内存上限 64,000 字节，超出部分写临时 spill 文件（上限 64 MiB）。每次调用是全新进程，不保留状态（另有 `tool-pwsh-persistent`）。Windows 上被强制终止的命令以退出码 1 结算且没有信号，工具说明里专门教模型这一点。非零退出不是工具错误，只有启动失败和中止才是。进程树管理在 `dsh/packages/subprocess/subprocess-local/src/windows-job.ts` 和 `win32-process`（经 FFI 使用 Job Object 的私有 runner），只看了文件头，未通读。
- `dsh/packages/fs/README.zh.md`、`dsh/packages/fs/tool-fs/README.zh.md`：文件工具是 `read`（`file_path`、`offset`、`limit`；默认与上限 2000 行、单行 2000 字符、50 KiB）、`write`、`edit`（字面量 `old_string` → `new_string`，默认要求唯一匹配）、`apply_patch`（Codex 风格补丁，**默认关闭**），搜索是 `glob`、`grep`（随包的 ripgrep）。可选的“先读后改”策略：`write` 覆盖和 `edit` 要求目标此前被 `read` 过且版本未变，否则以 `FS_NOT_OBSERVED`／`FS_STALE_VERSION` 失败并给出恢复指令。`read` 可并行，改动类互斥。
- `dsh/packages/core/agent-loop/README.zh.md`、`dsh/packages/core/agent-loop/src/inbox.ts`：步骤失败时，已有 `tool/call` 而无结果的调用补 `TOOL_OUTCOME_UNKNOWN`（模型被告知结果未知、只允许重试只读或幂等操作），没有调用记录的补 `TOOL_NOT_STARTED`。两个错误码定义在 DSH 的 session 包里（`dsh/packages/core/agent-loop/tests/resume.spec.ts` 的 import 可见）。`dsh/packages/core/agent-loop/src/agent.ts`：助手消息记进历史之后才执行工具；结束原因是输出上限（`max-tokens`）时直接结束这一步，不执行其中的工具调用；没有工具调用就是 `completed`。`dsh/packages/core/agent-loop/src/constants.ts`：`DEFAULT_MAX_PARALLEL_TOOL_CALLS = 10`。被取消的模型流保留已交付给用户的文本并标 `interrupted`。收件箱（inbox）有两个待处理列表：轮次边界领取一条排队提示词，步骤之间只领取 next-step 输入（steering）；每次变更是一条 `agent/inbox/spliced` 持久事件。

### Pi

- `pi/packages/ai/src/types.ts`：pi-ai 的工具调用块是 `ToolCall { type: "toolCall", id, name, arguments: JsonObject, … }`，另有 Google 的 `thoughtSignature` 等协议原生字段；工具结果消息是 `ToolResultMessage { role: "toolResult", toolCallId, toolName, content: (文本或图片)[], details?, isError, timestamp, … }`，`details` 是不发给模型的结构化数据；工具声明 `Tool` 的 `parameters` 是 JSON Schema；`StopReason` 里有 `toolUse`，还有 `pending`、`deferred` 两个本次没有核对含义的值；流事件有 `toolcall_start`、`toolcall_delta`（`delta` 是参数文本的增量）、`toolcall_end`（带完整的 `ToolCall`）。Sokami 的 `tool_call` 块、工具结果消息、三种流事件都能由 `model-pi-ai` 一对一翻译。
- `pi/packages/ai/src/utils/json-parse.ts`（`parseToolCallArguments`）：调用结束时参数文本不是合法的 JSON 对象（修复之后仍不是）时，`arguments` 为 `{}`，`argumentsError` 带原因和模型发来的原文，由工具校验把它报告给模型。流式阶段的部分解析（`parseStreamingJson`）只用于预览。
- `pi/packages/agent/src/agent-loop.ts`：外层循环处理 follow-up 消息，内层循环一次迭代是一次模型请求加一批工具。steering 消息在每批工具之后取（`getSteeringMessages`），放进下一次请求之前；follow-up 消息只在 Agent 本来要停下时取（`getFollowUpMessages`），取到就继续循环。这就是本提案的 `step` 与 `turn` 两种模式，区别是 Pi 把 follow-up 接在同一次运行里。一批工具默认并行，配置为 `sequential` 或批里任何一个工具声明 `executionMode: "sequential"` 时整批顺序执行；信号已中止时剩下的每个调用直接得到一条 `Operation aborted` 的错误结果，注释说明目的是不留下没有结果的调用。`beforeToolCall`、`afterToolCall` 两个钩子可以阻止调用、改写结果。

## 对当前版本的要求

只有三条会让 v0.1 的实现返工；其余都是 v0.2 直接新增或修改（首个公开版本之前不做向后兼容）。

- [`sessions` 的“从事件到摘要与内容”](../../../../plugins/host/sessions/README.md#从事件到摘要与内容)与[桌面 `conversation` 的“对话记录”](../../../../plugins/desktop/conversation/README.md#对话记录) → 折叠函数按事件顺序产出“轮次 → 有序的条目列表”，界面按列表逐个渲染条目，轮次末尾的状态行取自 `Turn`；两处都不写成“取这个轮次的那条用户消息和那条助手消息”。`conversation` 里“一个轮次是一条用户消息加它引出的助手输出”改成“一个轮次是按先后排列的条目，v0.1 里是一条用户消息和一条助手消息” → v0.2 的轮次有多条助手消息、工具条目和插入的用户消息；按“恰好一对”写的折叠和布局要整体重写。
- [会话的“历史”](../../../../docs/subsystems/sessions.md#历史)与[重建一次请求的输入](../../../../docs/subsystems/sessions.md#重建一次请求的输入) → 助手消息的 `source` 写成“取自 `stepId` 相同的那条 `step.started`”，不写“该轮次的 `step.started`”；[不变量](../../../../docs/subsystems/sessions.md#不变量)里“`status` 由该轮次唯一一步的 `outcome` 决定”写成“由该轮次最后一步的 `outcome` 决定” → v0.1 里两种写法结果相同、成本为零；v0.2 的一个轮次里各步可以用不同的模型，按轮次取 `source` 会让适配器错用 `replay`。
- [`sessions` 的“接收与结束”](../../../../plugins/host/sessions/README.md#接收与结束) → 结束步骤拆成两个各自可调用的部分：“结束一步”（追加 `assistant.message`、发 `item/completed`）和“结束轮次”（追加 `turn.completed`、改摘要行、移除 `RunningTurn`、兑现 `ended`），v0.1 在同一个事务里先后调用两者；`RunningTurn.output` 的“留着重试提交”挂在“结束一步”上 → v0.2 的循环在两者之间插入工具执行和下一步；合在一起写的结束步骤连同它的失败重试路径都要拆。

不需要 v0.1 预留的：`Item.type` 已经是开放的联合，GUI 对不认识的类型显示占位；`body` 的可选字段省略不写，所以 `step.started.toolsDigest`、`turn.completed.error` 可以直接加；[存储的资源一节](../../../../docs/subsystems/storage.md#资源v02-起)已经为命令的完整输出留了位置。

## 曾考虑的替代方案

**把循环放进独立的 Host 插件。** 循环要在同一个事务边界里追加事件、改摘要行、发通知。放在别的插件里，要么 `sessions` 把“追加任意事件”作为服务开放出去（事件的不变量就不再由一个所有者保证），要么 `sessions` 再包一层同样的步骤。循环留在 `sessions`，可替换的部分（工具、确认）经服务接入。

**Host 端下发卡片描述。** DSH 做过又否决了：读历史要依赖工具注册表，卸载工具插件之后旧会话的卡片无法生成，并且重复了 `meta` 里已有的事实。

**给模型一个专门读全文的工具。** 多一个工具就多一份模型可见的说明和一条要测试的路径；`read` 已经能按范围读文件。DSH 的结论相同。

**让工具的 promise 与停止信号竞速。** 停止会更快返回，但副作用可能还在继续时就报告了“已停止”。保留协作式取消，加一个收尾时限并在超时时如实记 `unknown`。

**用会话事件记录队列。** DSH 的收件箱每次变更是一条持久事件。Sokami 的会话事件只增不改、读取时逐条校验，队列的编辑与移除会留下与模型可见内容无关的事件；交付时写的 `user.message` 已经记录了模型看到的内容。

**新增 `turn/continue`，不带用户消息地续接失败的轮次。** 它要求放松“`turn.started` 之后紧跟 `user.message`”的不变量，并且在历史以助手消息结尾时发出的请求不被一部分模型接受。用户发一条新消息能得到同样的结果。

**每一步把工具声明全文写进 `step.started`。** 重建最简单，但同样的 10 KB 在一个轮次里重复几十次。按摘要去重的 `tools.declared` 只在声明变化时写一次。

**以 `apply_patch` 作为修改工具。** Codex 只向模型元数据里声明支持的模型提供它，不认识的模型不带这个工具；DSH 有实现但默认关闭。Sokami 面向任意模型服务，字面量替换的 `edit` 对各家模型都成立。

**持久的 shell 会话与伪终端。** Codex 的统一执行让命令留在后台、模型分次取输出。它带来跨轮次存活的进程、进程面板、伪终端的原生依赖和另一套停止语义；v0.2 的目标（读、改、跑测试与构建）用一次性命令能完成。持久会话作为之后的独立工具加入，不改 `shell`。

**流还没结束就开始执行工具。** Codex 这样做，工具更早返回。Sokami 等流以 `tool_use` 结束才执行：流中途失败或被停止时，已执行的调用会挂在一条 `failed` 或 `interrupted` 的助手消息上，“只有 `tool_use` 的输出里的调用才有结果”这条配对规则就要加例外，重建也跟着复杂。

## 验收标准

- 在一个工程的会话里让模型“读某个文件并改一处”，会话事件依次出现 `tools.declared`、`step.started`、`assistant.message`（`tool_use`）、`tool.call`、`tool.result`、`step.started`……`turn.completed`；从任意一条 `step.started` 重建出的 `ModelRequest` 与当时发出的逐字相同，包括 `tools` 和工具结果消息。
- 一步里三个 `read` 调用同时运行，三条 `tool.result` 的顺序与 `tool_call` 块的顺序相同；`edit` 之后的 `read` 在 `edit` 的结果提交之后才开始。
- 运行一条 60 秒的命令时按停止：进程树里的全部进程在 `turn/completed` 通知到达之前已经退出；该调用的 `tool.result` 是 `interrupted`，同一步里排在它后面的调用是 `not_started`；`turn/interrupt` 在通知之后返回。
- 执行工具时强行结束 Host，重启后该轮次是 `interrupted`、`host_restarted`，进行中的调用有一条 `unknown` 的结果；下一个轮次的请求能被模型服务接受（调用与结果配对完整）。
- 一条输出 5 MB 的命令：`tool.result.content` 不超过 `maxInlineChars` 加一行说明，全文文件存在且完整，模型能用 `read` 读到中间部分；删除会话后文件不存在。
- 轮次运行中发送两条消息，界面显示队列并能编辑、移除；轮次正常结束后它们依次各自开始一个轮次。按停止之后队列不自动继续。以“插入当前轮次”发送的消息出现在下一步的请求里，位置在工具结果之后。
- 卸载桌面 `tool-shell` 之后，旧会话里的 `shell` 调用以通用卡片显示，不报错。
- Windows 上分别在装有 PowerShell 7 和只有 Windows PowerShell 5.1 的机器上，输出中文的命令在 `content` 里不乱码。

## 风险

- 进程树的终止：Job Object 需要 FFI 库或随应用分发的启动器，两者都是新的原生依赖，要在打包后的应用里验证。退到 `taskkill /T` 时，父进程先退出的孙进程会漏掉：命令已报告结束而进程还在。
- 不遵守 `exec.signal` 的第三方工具会让停止多等 `abortGraceMs`，之后它的副作用可能仍在继续；Host 只能如实记 `unknown`。
- 没有步骤数上限：模型陷入循环时只有用户停止能结束它，费用由用户承担。
- 没有“先读后改”的门禁：用户在编辑器里改了文件、模型随后 `write` 覆盖，用户的改动被盖掉；`meta.diff` 让它被看见，[改动记录](../../implemented/feature/2026-11-16-workbench-and-change-review.md#核心设计决策)保存了被覆盖的内容，撤销这一轮可以找回。
- `turn/retry` 在含工具的轮次上不可用，失败之后要用户自己发一条消息才能继续，比一个按钮多一步。
- 不属于工程的会话没有工具。
- `callId` 在一个输出里是否总是唯一、非空，取决于各模型服务和 pi-ai 的各个协议实现，没有逐个核对；适配器兜底生成 ID 的规则因此是必需的。pi-ai 的 `pending`、`deferred` 两个结束原因的含义没有核对，`model-pi-ai` 实现工具之前要确认它们各自映射到哪个 `outcome`。
- 工程里的 `.asar` 文件：Electron 内嵌的 Node 把这种路径当作归档，`read`、`list`、`write` 对它的结果与普通文件不同（[实测的行为](../../../../docs/testing.md#怎么跑)，是在 `ELECTRON_RUN_AS_NODE=1` 下测的，Host 所在的 `utilityProcess` 里没有单独测）。实现 `tool-files` 时先在 Host 进程里确认，再决定是否对 Host 进程关掉这项支持（`process.noAsar`）。
- 有意放弃：持久 shell、后台进程、服务端工具、图片形式的工具结果、工具参数的改写、步骤级自动重试的设计。
