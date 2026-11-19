# Agent Note: 上下文构建、工程规则与压缩

Status: proposed

## 问题

v0.2 的编程 Agent 让一次轮次包含多次模型请求和大量工具结果，会话很快超过模型容量；同时模型需要看到工程里的 `AGENTS.md`、当前环境和工具说明。v0.1 的做法（固定系统提示词加全部历史，超限就失败）不够用。

需要定下来的事：每次请求的输入怎么从会话事件构建；系统提示词由什么组成；`AGENTS.md` 怎么发现、分层、何时进入请求；容量怎么估算、压缩何时触发；压缩在仅追加的事件日志里怎么记录；压缩期间到达的新消息怎么办；提示缓存对输入稳定性的要求；“模型能看到的，一定有记录”在这些环节怎么落实。

旧研究稿（`docs/research/2026-11-initial-research.md` 的“请求容量与压缩触发”“一份事实记录，三类数据”“压缩与记忆修改”“上下文构建”四节）给出了一组结论，但没有落到事件和数据结构，其中几条与参考实现的实际做法不符。本记录逐条重评。

## 提案

v0.2 的一次模型请求由四部分组成。每一部分都有记录，并且只在右列的时刻变化：

| 部分 | 内容 | 记录在哪 | 何时变 |
|---|---|---|---|
| `system` | 系统提示词模板的文字，不含日期、工程这类会变的值 | `step.started` 的 `promptVersion` | 模板出新版本 |
| `tools` | 工具声明 | `tools.declared`（[工具与 Agent 循环](2026-11-16-tools-and-agent-loop.md#会话事件)） | 工具注册表变化 |
| `messages` | 从会话事件折叠：摘要、上下文消息、用户消息、助手消息、工具结果 | 各自的事件 | 只在末尾追加；压缩与 `turn/retry` 除外 |
| 模型、思考强度、输出上限 | 与 v0.1 相同 | `step.started` | 用户切换 |

三个决定：

1. 环境信息与工程规则是**上下文消息**：一条 user 角色的消息，对应一条 `context.message` 事件，内容变了就在末尾再追加一条，不回头改写。系统提示词因此在一个会话里只随模板版本变，已发送的前缀逐字节不变。
2. 压缩是一对事件（`compaction.requested`、`compaction.completed`），记下摘要和“从哪条事件起保留”。原始事件不动，之后的请求从摘要加保留的部分折叠。
3. 压缩只发生在两次模型请求之间，由 `sessions` 串行执行；它总在一个轮次里，所以期间到达的消息走[队列](2026-11-16-tools-and-agent-loop.md#队列与插入)，不需要另一把锁。

### 插件与归属

| 单元 | 拥有什么 |
|---|---|
| Host `sessions` | 上下文来源的注册表、`environment` 来源、`context.message` 与两种压缩事件、容量估算、压缩的时机与执行、压缩轮次、`turn/compact` |
| Host `rules`（新，`@sokami/host-rules`） | 用户规则与工程规则的发现、预算、渲染；注册 `rules` 来源；设置键 `rules.userText` |
| Host `tools`、`tool-files` | `ToolOutput.paths`：一次成功的调用读写了哪些文件 |
| 桌面 `conversation` | 上下文条目与压缩条目的行、容量指示、“压缩上下文”命令 |
| 桌面 `rules`（新） | 设置页“规则”：编辑用户规则 |

压缩不做成独立插件：v0.2 只有一种策略，而它与折叠规则、事件、轮次的状态机绑在一起。切点与估算写成 `sessions` 里的纯函数（`src/compaction.ts`），单独测试。

### 系统提示词

- v0.2 的模板是一个新版本，内容是身份与行为准则、使用工具的通用指引、上下文消息的读法（`<system-reminder>` 里的内容由应用提供，不是用户说的话；规则越靠后、目录越深越具体；用户在对话里的明确要求优先于规则）。文字在规格阶段写进 [`sessions` 的 README](../../../../plugins/host/sessions/README.md#模型可见内容)。
- 模板没有占位。`step.started` 去掉 `date` 与 `os`；`project` 保留，工具的 `cwd` 取自它，但不再渲染进提示词。
- 工具的说明经 `ModelRequest.tools` 进入请求，不拼进提示词。Skills、记忆、MCP 服务的说明各自注册上下文来源，不改模板。

### 上下文来源

```ts
// 示意；ctx.sessions 新增
interface ContextSource {
  id: string;                          // ^[a-z][a-z0-9_-]{0,31}$，全局唯一
  order: number;                       // 同一步里几个来源的消息按它从小到大排列
  update(input: ContextInput): Promise<ContextUpdate | null>;   // null：这一步没有要追加的
}

interface ContextInput {
  sessionId: SessionId;
  project: { id: ProjectId; name: string; path: string } | null;
  previous: JsonObject | null;         // 这个来源上一条 context.message 的 state；从未有过时为 null
  full: boolean;                       // 为真：模型此刻看不到这个来源以前的任何消息，必须给出完整内容
  touchedPaths: string[];              // 上一步成功的工具调用经 ToolOutput.paths 报告的绝对路径；轮次的第一步为空
  signal: AbortSignal;                 // 轮次被停止时中止
}

interface ContextUpdate {
  state: JsonObject;                   // 比较用的快照，不进入模型请求；序列化后不超过 16 KiB
  text: string;                        // 给模型的内容；包裹后不超过 131 072 字节
  meta?: JsonObject;                   // 只给界面
}

registerContextSource(source: ContextSource): () => void;
```

- `full` 为真的三种情况：会话的第一步；成功的压缩之后的第一步；这个来源以前的消息都在已被取代的轮次里。判定只有一条：按[折叠规则](#折叠规则)，此刻的可见历史里有没有这个来源的 `context.message`。
- `sessions` 把 `text` 包成 `<system-reminder source="<id>">`、换行、`text`、换行、`</system-reminder>`，`text` 里字面的 `</system-reminder>` 先转义成 `&lt;/system-reminder>`，仓库里的文本关不掉这层包裹（DSH 的做法）。事件保存包裹之后的全文。
- `update()` 抛错或超出上限时这一步不开始：轮次以 `failed` 结束，`turn.completed.error.code` 为 `turn.context_failed`，`message` 带来源 ID。来源自己预期内的失败（某个规则文件读不了）由来源写进 `text` 与 `meta`，不抛。
- 来源不缓存“模型看过什么”：那是事件里的 `state`。来源可以缓存读盘结果（按路径、修改时间、大小）。
- `sessions` 自带 `environment` 来源（`order` 0）：日期（Host 所在时区，`YYYY-MM-DD`）、操作系统名称与版本、工程的名称与路径。`state` 是这三项；任何一项变了就完整再给一次，第一行写明“以这一条为准”。会话不属于工程时没有工程一行。

### 工程规则

Host `rules` 注册 `rules` 来源（`order` 10）。它给出三层内容，从宽到窄：

1. 用户规则：设置键 `rules.userText`（字符串，默认空，UTF-8 至多 32 768 字节，保存时校验）。对所有会话生效，包括不属于工程的。
2. 工程链：从工程路径向上找到第一个含 `.git`（目录或文件）的目录作为根，找不到时根就是工程路径；取根到工程路径这条链上的每一级目录。不越过根向上。
3. 嵌套规则：`touchedPaths` 里位于工程路径之下的文件，从工程路径（不含）到它所在目录的每一级。

- 每一级目录取 `AGENTS.md`，没有时取 `CLAUDE.md`；只取普通文件，内容为空白的忽略。符号链接解析后的真实路径不在根之下时跳过，并写进 `meta.skipped`。v0.2 不设 `AGENTS.override.md`、`AGENTS.local.md` 这类叠加文件。
- 文件按 UTF-8 读，去掉 BOM。每个文件在消息里是一节：绝对路径、“适用于 <目录> 及其子目录”、正文。没有“子目录覆盖上层冲突项”的机制：只是从宽到窄排列，由系统提示词告诉模型越具体越优先。
- 预算按字节：工程链合计 65 536，一次追加的嵌套规则合计 65 536。超出时先省略最宽泛的文件，最后才截断最具体的那一个；消息里列出被省略和被截断的路径，`meta` 带同样的清单。
- `state` 是 `{ user: string | null; files: Record<string, string> }`：用户规则的 SHA-256，以及每个已给过模型的文件的绝对路径到 SHA-256。
- `full` 为假时只给变化：新到达的目录里的规则文件（“附加规则”）；摘要变了的文件给新的全文（“已更新，取代之前的同名规则”）；消失的文件给一行“不再适用”。都没有时返回 `null`。`full` 为真时给三层的完整内容，嵌套规则取 `previous.files` 里仍然存在的那些。
- 每一步都检查，不设文件监视：工程链与 `state.files` 里的路径各 `stat` 一次，修改时间或大小变了才重新读。命令（`shell`）里的 `cd` 和它读写的文件不触发发现，Host 不解析命令。
- 工程规则对每个工程都读取，不设工程信任。理由和由此定下的不变量（工程文件夹里的内容不能放宽权限，也不会未经逐项同意被执行）见[确认与权限](2026-11-16-approvals-and-permissions.md#工程信任)。
- 子 Agent 怎样继承规则属于[子 Agent](2026-11-16-subagents.md)。

`ToolOutput` 增加 `paths?: string[]`（至多 64 项，绝对路径），`read`、`write`、`edit` 成功时给出目标文件。它只在内存里从 `tools` 传到 `sessions`，不进 `tool.result`：模型看到的规则全文已经记在 `context.message` 里，推导它的输入不需要再存一份。Host 意外结束后，上一步触及的目录要等下一次被触及才加载规则。

### 会话事件

新增三种事件，`turn.started` 增加一个可省略的字段。

| 类型 | 何时追加 | `turnId` | 引发的通知 |
|---|---|---|---|
| `context.message` | 一步的发送事务里、`tools.declared` 与 `step.started` 之前，每个给出内容的来源一条，按 `order` | 该轮次 | `item/started`、`item/completed` |
| `compaction.requested` | 发出摘要请求之前 | 该轮次 | `item/started` |
| `compaction.completed` | 摘要请求结束，无论结果如何 | 该轮次 | `item/completed` |

`context.message`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 上下文条目的 ID |
| `sourceId` | `string` | 来源 |
| `text` | `string` | 包裹之后的全文，原样成为一条 user 角色的消息 |
| `state` | `JsonObject` | 来源的比较快照 |
| `full` | `boolean` | 这条是否是完整内容 |
| `meta` | `JsonObject`，可省略 | 只给界面 |

`compaction.requested`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 压缩条目的 ID，与配对的 `compaction.completed` 相同 |
| `trigger` | `"threshold" \| "overflow" \| "manual"` | 为什么压缩 |
| `firstKeptSeq` | `number` | 序号不小于它的事件在压缩之后照常折叠；小于它的由摘要代替 |
| `usedTokens`、`thresholdTokens` | `number` | 触发时的估算用量与触发线；`manual` 时也记 |
| `promptVersion` | `number` | 压缩模板的版本：摘要指令与摘要消息的前缀 |
| `systemPromptVersion` | `number` | 摘要请求的 `system` 用的模板版本 |
| `toolsDigest` | `string`，可省略 | 摘要请求带的工具声明；不带工具时没有 |
| `provider`、`model`、`reasoning`、`maxOutputTokens` | 同 `step.started` | 摘要请求的快照 |

`compaction.completed`：

| 字段 | 类型 | 含义 |
|---|---|---|
| `itemId` | `ItemId` | 同上 |
| `outcome` | `"completed" \| "failed" \| "interrupted"` | 结果 |
| `summary` | `string`，可省略 | `completed` 时一定有：模型给出的摘要正文 |
| `usage` | `ModelUsage`，可省略 | 摘要请求的用量 |
| `error` | `{ code: string; message: string }`，可省略 | `failed` 时一定有：模型层的分类码，或 `compaction.empty_summary`、`compaction.not_smaller` |

`turn.started` 增加 `kind`（`"compaction"`，可省略）：手动压缩的轮次。这样的轮次没有 `user.message` 也没有 `step.started`，不能 `turn/retry`（`turn.retry_is_compaction`）。[不变量](../../../../docs/subsystems/sessions.md#不变量)相应调整：“每个 `turn.started` 之后紧跟一条 `user.message`”只对没有 `kind` 的轮次成立；新增“每条 `compaction.requested` 之后、所属轮次的 `turn.completed` 之前，恰好有一条 `itemId` 相同的 `compaction.completed`”。Host 意外结束后的补记给没有配对的 `compaction.requested` 补一条 `interrupted`。

条目的联合增加两种：`ContextItem`（`type: "context"`、`sourceId`、`text`、`full`、`meta`）与 `CompactionItem`（`type: "compaction"`、`trigger`、`status`（`running` 或 `outcome`）、`summary`、`error`、`usage`、`usedTokens`）。会话摘要增加 `contextUsage`（`{ usedTokens: number; inputLimit: number }`，可省略），随每一步结束和每次压缩结束更新，经 `session/updated` 送达。

### 折叠规则

在[工具提案的折叠规则](2026-11-16-tools-and-agent-loop.md#步骤循环)上增加。重建序号为 `s` 的 `step.started` 的 `messages`：

1. 取序号小于 `s` 的最后一条 `outcome` 为 `completed` 的 `compaction.completed`，序号记作 `c`，配对的 `compaction.requested` 给出 `firstKeptSeq`（记作 `k`）与 `promptVersion`。没有时 `k` 为 1。
2. 有 `c` 时，第一条消息是摘要消息：user 角色，文本是该版本模板的前缀加 `summary`。
3. 之后是序号在 `k` 与 `s` 之间的事件按顺序贡献的消息：`user.message`、`assistant.message`、`tool.result` 按已有规则；`context.message` 贡献一条 user 角色的消息，文本是 `text`。
4. 不贡献消息的：已被取代的轮次的全部事件；序号小于 `c` 的 `context.message`（压缩之后各来源已经完整地再给一次）；`outcome` 为 `failed` 且 `error.code` 为 `model.context_overflow` 的 `assistant.message`。

重建一条 `compaction.requested` 的摘要请求：`system` 取 `systemPromptVersion` 的模板；`tools` 取 `toolsDigest` 对应的 `tools.declared`；`messages` 是按上面的规则折叠、但只取序号小于它的 `firstKeptSeq` 的事件，末尾加一条 user 角色的摘要指令（`promptVersion` 的模板）。

### 开始一步

[工具提案的“开始下一步”](2026-11-16-tools-and-agent-loop.md#步骤循环)之前多一段可以等待的准备；轮次的第一步也走这里，所以 `turn.started`、`user.message` 自成一个事务，不再与第一条 `step.started` 同一个事务。

1. 更新上下文：依次调用各来源的 `update()`，得到待追加的上下文消息。
2. 估算用量（见[容量](#容量)），把上一步的结果算上待追加的消息。不超过触发线：到第 4 步。
3. 压缩（`threshold`）。成功后重做第 1 步，此时各来源的 `full` 都为真。失败或被停止：轮次结束，不发请求。没有可压缩的内容：到第 4 步。
4. 同步步骤：取模型与工具的快照，一个事务追加各条 `context.message`、需要时的 `tools.declared`、`step.started`，发出请求。

- 一步以 `model.context_overflow` 失败时：做一次 `overflow` 压缩，成功后重新开始一步（新的 `step.started`）。紧接在一次 `overflow` 压缩之后的那一步再次超限，或压缩做不了，轮次以 `failed` 结束，不再压缩。失败的那条助手消息留在事件里，不进入之后的请求。
- 准备期间轮次被停止：不追加 `step.started`，`turn.completed` 为 `interrupted`。准备期间 Host 意外结束：补记规则增加“运行中的轮次没有未结束的步骤”一种，补一条 `turn.completed`（`interrupted`、`host_restarted`）。
- 第 1 步到第 4 步之间让出了事件循环，但第 4 步内部不让出：`step.started` 记录的仍是 `stream()` 实际使用的配置，`context.message` 记录的就是请求里的文本。

### 容量

- 估算：一段文本的 token 数按 UTF-8 字节数除以 3 向上取整。除以 3 而不是 Codex 的 4，是因为中文一个字 3 字节、通常 1 到 2 个 token，除以 4 会低估；对英文它高估约三分之一，方向是保守的（比值未用真实用量核对，实现时用中、英、代码三种样本对照服务报告的用量确认）。
- 用量 `used` = `base` + `tail`。`base` 是可见历史里最后一条带 `usage` 的 `assistant.message` 的 `inputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`outputTokens` 之和，条件是它的序号大于最近一次成功压缩的序号；`tail` 是它之后进入请求的消息（包括待追加的上下文消息）的估算。没有这样的助手消息时 `base` 为 0，`tail` 是 `system`、工具声明的 JSON 和全部消息的估算；助手消息按各块的文本与工具参数的 JSON 计，不计 `replay`。
- 输入上限 `L` = `W` − min(`O`, floor(`W` × 0.25))，`W`、`O` 是下一步要用的模型的 `contextWindow`、`maxOutputTokens`。不直接减 `O`：有些模型的输出上限接近容量，而 pi-ai 会把实际的输出上限压到容量放得下的范围（[模型层](../../../../docs/subsystems/models.md)）。
- 触发线 = floor(`L` × `compactThresholdRatio`)，`sessions` 的配置，默认 0.85。按下一步要用的模型算，所以换到容量更小的模型不需要单独的时机：下一步开始前的同一个检查会发现它。
- `contextWindow` 是用户可改的估计值，对目录里没有的模型只是保守默认。它只决定什么时候主动压缩；是否真的超限以服务的回答为准（`overflow` 那一支）。

### 压缩

切点。可见历史分成单元：一条 `user.message` 是一个单元；一条 `assistant.message` 连同它的全部 `tool.result` 是一个单元，不拆开。`context.message` 不算单元。

| `trigger` | 保留什么 | `firstKeptSeq` |
|---|---|---|
| `threshold` | 从最新的单元向前累计估算，不超过 min(`keepRecentTokens`, floor(`L` × 0.2)) 的那些；至少保留最后一个单元 | 保留的最早单元的第一条事件 |
| `overflow` | 只保留最后一个单元 | 同上 |
| `manual` | 不保留 | `compaction.requested` 自己的序号 |

- 切点之前除了上一次的摘要没有别的单元时不压缩，也不追加压缩事件：`threshold` 直接去发请求（它也许放得下，放不下由服务回答）；`overflow` 让轮次以 `failed` 结束，`turn.completed.error.code` 为 `turn.context_overflow`；`turn/compact` 返回 `compaction.nothing_to_compact`。
- `keepRecentTokens` 是 `sessions` 的配置，默认 20 000（Pi 与 Codex 的同一个量级）。

摘要请求。`system`、`tools` 与正常的一步相同，`messages` 是切点之前的可见历史加一条摘要指令，所以它是会话上一次请求的前缀，能命中提示缓存（DSH 的做法）。上一次的摘要就在这段历史的开头，不需要单独处理。

- 模型：会话当前选定的模型；按它估算摘要请求放不下时，改用可见历史里最后一条 `outcome` 不是 `failed` 的助手消息所属步骤的模型（它装得下这段历史），条件是它仍然在册。两者都不行：不发摘要请求，不追加压缩事件，轮次以 `failed` 结束，`turn.completed.error.code` 为 `turn.context_overflow`。思考强度与输出上限同正常的一步。
- 只取回复里的正文块拼成 `summary`，工具调用块丢弃、不执行。正文为空白：`compaction.empty_summary`。摘要的估算不小于被摘要部分的估算：`compaction.not_smaller`。
- 用量记在 `compaction.completed.usage`，与步骤的用量同样计入会话的统计。
- 原生状态：被摘要的助手消息连同它的 `replay` 不再进入请求；保留的单元照常带着 `replay`，用不用由适配器按[历史与换模型](../../../../docs/subsystems/models.md#历史与换模型)决定。摘要请求的回复只取正文，它的 `replay` 不保存。v0.2 每次请求都发完整输入，没有需要随压缩作废的服务端状态。
- 摘要指令要求写明：用户的目标与约束、已经做完的事、正在做的事与下一步、关键的决定与原因、读过和改过的文件。指令与前缀的文字在规格阶段写进 `sessions` 的 README。
- 压缩不重试。失败（`failed`）时：一个事务追加 `compaction.completed` 与 `turn.completed`（`failed`，`error.code` 为 `turn.compaction_failed`，`message` 带原因）；原始事件和上一次的摘要都还在，之后的请求照旧折叠。被停止时两条都是 `interrupted`。

手动压缩。`turn/compact`（参数 `{ sessionId }`，返回 `{ turnId }`）开始一个 `kind` 为 `compaction` 的轮次：`turn.started`、`compaction.requested` 一个事务，`compaction.completed`、`turn.completed` 一个事务。

- 失败码：`session.not_found`；`turn.already_running`（不入队）；`turn.model_unavailable`；`compaction.nothing_to_compact`。
- 它是一个运行中的轮次，所以 `turn/interrupt` 能停止它，期间 `turn/start` 的消息进入队列，轮次以 `completed` 结束后队列继续。
- 压缩之后界面仍显示全部历史：对话记录从全部事件折叠，压缩条目是其中的一行，展开看摘要。

### 提示缓存

缓存按请求的前缀命中（顺序是工具声明、系统提示词、消息）。下面几条让相邻两次请求的前缀逐字节相同：

- 折叠是事件的纯函数：同一条事件永远渲染成同一条消息。渲染出的文本里没有时间戳和随机 ID；适配器对同一条消息的编码是确定的。
- 工具声明按 `name` 排序；系统提示词没有占位；会变的值都在上下文消息里，变了在末尾追加。
- 接受的失效：压缩（整段历史换成摘要）；`turn/retry`（只丢掉末尾被取代的轮次）；工具注册表变化；换模型。换思考强度是否使缓存失效因服务而异（未核对）。
- Sokami 不控制缓存标记，沿用 pi-ai 的默认（[模型层](../../../../docs/subsystems/models.md)）。把会话 ID 作为缓存键传给服务（pi-ai 的 `sessionId` 选项）未核对，v0.2 不做。

### 桌面

- 上下文条目是对话记录里的一行，收起时显示来源的名称和一句概要（`rules`：载入了几份规则；`environment`：环境信息），展开用 `Details` 显示 `text`。不认识的 `sourceId` 显示通用的“上下文更新”。
- 压缩条目是一条分隔行：进行中“正在压缩上下文…”，完成后“已压缩上下文”并可展开摘要，失败显示原因。
- 输入区显示容量指示：`contextUsage` 的 `usedTokens` 与 `inputLimit` 之比；超过触发线时提示下一步会先压缩。
- 命令 `conversation.compact`（“压缩上下文”），可用条件：已连接 Host、当前会话没有运行中的轮次。
- 设置页“规则”：一个多行文本框编辑 `rules.userText`，显示字节数与上限。

### 旧研究稿各条结论的去向

| 旧结论 | 去向 | 理由 |
|---|---|---|
| 每次请求前估算完整输入，服务端用量用于修正 | 修改 | 以上一次响应报告的用量为基数，只估算它之后新增的部分；没有基数时才估算全部。Codex 与 Pi 都是这样，误差只落在末尾一小段上 |
| 达到阈值时在步骤边界先压缩，再发正常请求 | 保留 | 即“开始一步”的第 2、3 步 |
| 切到容量更小的模型时按目标容量重建请求视图 | 修改 | 不设单独的时机：触发线按下一步的模型算；放不下时由上一个模型做摘要 |
| 压缩后仍超限时指出占用来源并给出处理入口 | 修改 | v0.2 只报告 `turn.context_overflow`，界面提示换容量更大的模型或开新会话；按来源拆分用量没有数据支撑（服务只报总量） |
| 模型绑定记录压缩阈值，目录值可被连接配置覆盖 | 修改 | 触发线由容量和一个比例算出；容量本来就可改，不再另设每个模型的阈值 |
| 一份事实记录，三类数据（任务事实、协议状态、请求视图） | 修改 | 事件日志是唯一的记录；协议状态是 `assistant.message.output.replay`；请求视图不保存，每次从事件折叠，折叠规则使它可以重建 |
| 压缩以完整的工具调用组为边界 | 保留 | 即“单元” |
| 记录覆盖的事件范围、来源与新的上下文版本 | 修改 | 记 `firstKeptSeq` 与触发原因；不设上下文版本号，“当前生效的是哪次压缩”由最后一条成功的 `compaction.completed` 决定 |
| 摘要使用该用途绑定的模型 | 推翻 | 用会话的模型：它装得下这段历史，摘要请求是上一次请求的前缀，能命中缓存。另选模型要重新付全部输入的费用，还要处理它装不下的情况 |
| 压缩开始时固定前缀范围，期间追加的事件保留 | 保留 | 范围在 `compaction.requested` 里固定；压缩是串行的，期间不会有新的模型可见事件 |
| 已保存、进入摘要请求、进入正常推理分别记录 | 修改 | 三者都能从事件算出，不另记：事件在库里即已保存，序号小于 `firstKeptSeq` 即进入摘要请求，折叠规则给出进入哪次请求 |
| 摘要请求单独记账 | 保留 | `compaction.completed.usage` |
| 首个实现按步骤边界串行压缩，期间新消息入队 | 保留 | 压缩总在一个轮次里，队列是现成的 |
| 压缩失败保留原事实并显示失败 | 保留 | 失败的压缩条目可见，轮次以 `failed` 结束 |
| 修改或删除记忆后排除旧记忆及其派生摘要，服务端续接同时退出 | 推迟 | 属于[记忆与搜索](2026-11-16-memory-and-search.md)。v0.2 每次请求都发完整输入，不使用服务端续接 |
| 规则沿当前工作目录和目标文件目录读取 | 保留 | 工程链加上文件工具触及的更深目录（DSH 的做法）；Codex 只有前一半 |
| 子目录规则覆盖上层冲突 | 修改 | 三个参考实现都没有覆盖机制，只是从宽到窄拼接；“越具体越优先”写在系统提示词里，由模型执行 |
| 实际采用的路径、正文版本和作用域随请求记录 | 修改 | 规则的全文记在 `context.message` 里，`state` 带路径与摘要；变化时记一条，不是每个请求记一遍 |
| 请求记录关联 Skill 版本、记忆版本、附件和文件片段 | 修改 | 进入请求的内容以全文记在事件里（上下文消息、工具结果），不靠版本号回查；Skills 与记忆经上下文来源接入 |
| 用户最新的明确要求优先于规则与 Skill | 保留 | 写在系统提示词里 |

## 参考实现

路径相对 `.references/`。只列实际打开核对过的文件。

### Codex：工程规则

- `codex/docs/agents_md.md` 只有一行外链，没有内容；行为以源码为准。
- `codex/codex-rs/core/src/agents_md.rs`：从当前工作目录向上找到工程根（默认标记 `.git`，可配置 `project_root_markers`；找不到标记就只看当前目录），收集**工程根到当前工作目录**这条路径上每一级的规则文件，按从根到叶的顺序拼接。每一级按 `AGENTS.override.md`、`AGENTS.md`、配置的备用文件名的顺序取第一个存在的。不越过工程根向上，也不看目标文件所在的目录。
- 同文件：总预算 `project_doc_max_bytes`，超出的那个文件被截断并产生一条警告，之后的文件跳过；工程未被信任（`active_project.is_untrusted()`）或预算为 0 时完全不读。空白文件忽略。
- 同文件：用户级说明（home 下的 `AGENTS.md`）和线程级说明排在工程规则之前，中间用 `--- project-doc ---` 分隔。没有任何“子目录覆盖上层冲突项”的机制，只是拼接，靠后的更具体。
- `codex/codex-rs/core/src/agents_md_manager.rs`：`refresh()` 在启动和每个请求边界调用，带缓存，只有环境选择、信任级别或预算变了才重新读盘。子 Agent 继承已应用的用户级和线程级说明，工程规则按自己的环境重新发现。线程级说明超过约 10,000 token 时拒绝而不截断。
- `codex/codex-rs/core/src/context/user_instructions.rs`：规则以 **user 角色的消息**进入历史，不进系统提示词，格式为 `# AGENTS.md instructions for <目录>` 加 `<INSTRUCTIONS>` 包裹的正文。
- `codex/codex-rs/core/src/context/world_state/agents_md.rs`：规则是“世界状态”的一个分节。快照只存 `{ directory, text }`。与上一次快照相同就什么都不发；变了就追加一条新消息，正文前加一句“这些 AGENTS.md 说明取代之前提供的全部 AGENTS.md 说明”；规则文件被删则追加“之前的 AGENTS.md 说明不再适用”。

### Codex：请求输入的构成

- `codex/codex-rs/core/src/context/world_state/mod.rs`：`WorldState` 是一组带稳定 ID 的分节（规则、环境、权限、模型说明、工具、协作模式等，扩展也能贡献分节）。每个分节实现 `render_diff(previous)`：给出新的比较快照和要追加给模型的片段。`WorldStateSnapshot` 是各分节快照的映射，落盘时写全量或 RFC 7386 合并补丁。
- `codex/codex-rs/core/src/session/mod.rs` 的 `record_context_updates_and_set_reference_context_item`：没有基线时（新会话、压缩之后）注入完整初始上下文；有基线时只把**变化**渲染成新的历史条目追加到末尾。条目写进历史之后，才落盘 `RolloutItem::WorldState`（全量或补丁）和 `RolloutItem::TurnContext`。
- 结论：Codex 的模型输入 = 基础说明（`instructions`）+ 历史条目。环境、规则、权限这些会变的东西全部是**历史里的条目**，变了就在末尾追加，不回头改写前面的内容。这样已发送的前缀逐字节不变，提示缓存不失效；也因此“模型看到的”就是“记录下来的”。

### Codex：压缩

- `codex/codex-rs/core/src/compact.rs` 的 `run_compact_task_inner_impl`：本地压缩把**当前完整历史**加一条摘要提示词（`SUMMARIZATION_PROMPT`，作为末尾的 user 消息）发给**同一个模型**，取回复里最后一条助手消息作摘要。上下文超限时从历史**开头**逐条删除再试，注释写明是为了保住缓存前缀和最近的消息。其他错误按 `stream_max_retries` 退避重试。
- 同文件 `build_compacted_history_with_limit`：压缩后的新历史 = 被标记为始终保留的条目 + **最近的用户消息**（从新到旧累计，上限 `COMPACT_USER_MESSAGE_MAX_TOKENS = 20_000`，超出的那条截断）+ 一条摘要（以 `SUMMARY_PREFIX` 开头的 user 角色消息）。助手消息、工具调用和工具结果全部不保留。
- 同文件 `assemble_compaction_history` 与 `insert_initial_context_before_last_real_user_or_summary`：压缩后重新渲染完整初始上下文（世界状态全量），插在最后一条真实用户消息之前；没有真实用户消息时插在摘要之前，让摘要保持在末尾。
- 同文件 `drain_to_completed`：摘要请求的用量照常记账（`update_token_usage_info`）。
- `codex/codex-rs/history/src/lib.rs` 的 `CompactedItem`：压缩在会话文件里是一条记录，带摘要文本 `message` 和**完整的替换历史** `replacement_history`，还有窗口序号与摘要请求的响应 ID。`codex/codex-rs/core/src/session/rollout_reconstruction.rs` 恢复会话时从最近一条带 `replacement_history` 的压缩记录开始重放，之前的条目留在文件里但不再进入模型输入。
- `codex/codex-rs/core/src/session/turn.rs`：自动压缩有三个时机。轮次开始前 `run_pre_sampling_compact`（`PreTurn`）；一次模型请求结束且还要继续时（`MidTurn`，第 765–828 行）；轮次结束后用量超过 `model_post_turn_compact_threshold_percent` 时（`PostTurn`）。压缩都发生在两次模型请求之间，不打断进行中的请求。压缩失败时轮次以错误结束。
- 同文件 `maybe_run_previous_model_inline_compact`：换到容量更小的模型且当前用量超过新模型的限额时，先用**上一个模型**做摘要（它装得下旧历史），新模型接手压缩后的历史。
- `codex/codex-rs/core/src/session/context_window.rs` 与 `codex/codex-rs/protocol/src/openai_models.rs`：触发线 `auto_compact_token_limit()` 是容量的 90%（可被配置调低）；硬上限是容量乘 `effective_context_window_percent`（默认 95%）。任一达到就压缩。
- `codex/codex-rs/core/src/context_manager/history.rs` 的 `get_total_token_usage`：当前用量 = **上一次响应里服务端报告的总 token 数** + 那之后新增条目的估算。估算是字节数除以 4（`codex/codex-rs/utils/string/src/truncate.rs` 的 `APPROX_BYTES_PER_TOKEN = 4`）。没有分词器，也没有“请求前把完整输入重新估一遍”。
- `codex/codex-rs/core/src/session/async_compaction.rs` 与 `compaction_replacement.rs`：后台压缩只在服务端支持远程压缩（`RemoteCompactionSupport::V2`）时启用。它记下历史的版本号和前缀长度，后台跑摘要，安装时在会话锁内核对版本号没变、长度不小于前缀，再把前缀换成摘要、后缀原样接回；对不上就丢弃结果（用量仍然计费）。本地压缩（Sokami 能用的那种）始终是内联串行的。
- `codex/codex-rs/core/src/tasks/compact.rs` 与 `codex/codex-rs/app-server-protocol/src/protocol/v2/item.rs`：手动压缩（`thread/compact/start`）是一个 `CompactTask`，与普通轮次实现同一个 `SessionTask` 接口；压缩在协议里是一个 `ContextCompaction` 条目。

### DSH：工程规则

- `dsh/packages/context/agent-instructions/README.zh.md`：规则是**持久的 user 角色消息**（带来源的 `user/message` 事件，用 `<system-reminder>` 包裹），不进系统提示词。第一次请求注入基线：用户全局文件在前，然后是工程根到会话工作目录每一级的 `AGENTS.md`、`CLAUDE.md` 及本地叠加文件 `AGENTS.local.md`、`CLAUDE.local.md`，从宽泛到具体。
- 同文件：成功的 `read`、`write`、`edit` 工具调用到达更深的目录后，**下一次请求**追加一条“附加说明”消息，带上新适用的嵌套规则文件和它的适用目录。文件内容变了追加“已更新”消息，文件消失追加“已移除”通知。路径与摘要（SHA-1）都没变的不重复注入。没有文件监视；shell 里的 `cd` 不触发发现，因为解析 shell 语法不可靠。
- 同文件：预算按字节，用户全局链和工程链各 `maxBytes`（基础组合给 65,536）；超出时先省略较宽泛的文件，最后才截断最具体的文件，并在消息里写明省略和截断了哪些路径。规则内容里的字面 `</system-reminder>` 被转义，仓库里的文本关不掉这层包裹。符号链接会被跟随，README 把它列为已知的信任边界问题。
- 同文件的“KV Cache 影响”：三种消息都是仅追加，位于已有前缀之后，不使缓存失效。

### DSH：请求的可重建性

- `dsh/.agents/notes/implemented/architecture/2026-07-05-reconstructable-requests.zh.md`：原则是“模型可见 ⟺ 已持久引用”：持有日志、日志引用的附件和固定的代码版本，就能逐字节重建每个请求。前缀缓存稳定是这条原则的推论：仅追加的日志经逐条目的纯函数投影，请求头不变时下一次请求自然是上一次的追加。
- 同文件：请求里不属于历史的部分（模型、调用参数、**工具 schema**）记在 `request/header` 事件里，每次写完整快照，原因分 `initial`、`resume`、`change`、`series`；只在真的变了或开始新序列时写。它比较过“只记差量”的编码，结论是完整快照只有一种回放表示，更简单。
- 同文件：要让本次请求看到的上下文由 `agent/pre-step` 返回消息，随步骤作为 `user/message` 落库；任何进入步骤的值都是带来源的持久消息。代价是它们在历史里累积，直到被压缩。
- `dsh/.agents/notes/implemented/architecture/2026-09-02-system-prompt-as-surface-node.zh.md`：系统提示词是一条 `system/message` 事件，固定在可见历史的第 0 位；每个步骤渲染提示词并与存活的那条比较，文本相同不写，不同就写一条替换事件。提示词因此和其他消息一样可回放，提示词变更在日志里与工具变更可区分。压缩永远不覆盖第 0 位。

### DSH：压缩

- `dsh/docs/subsystems/compaction.zh.md`：压缩在日志里是三条仅记日志的事件加一条替换消息。`compaction/start`（上锁）→ `compaction/summary`（摘要、被遮蔽的范围与各事件序号、估算 token、摘要调用的服务、模型、输出上限和用量）→ 一条带 `surfaceOp: { op: 'replace', startSeq, endSeq }` 的 `user/message`（模型实际看到的摘要）→ `compaction/end`（解锁，失败时带 `error`）。有 `start` 没有 `end` 表示中途崩溃，是可检测的遗留锁。原始事件不删除，只是不再进入模型输入。
- `dsh/packages/compaction/compaction-basic/README.zh.md`：触发阈值 `floor(min(W × 0.8, W − O − B))`，`W` 是容量、`O` 是输出上限、`B` 是余量（默认 65,536）。压缩最旧的一段，**逐字保留最近的历史**，预算是 `W − O` 的 16%。范围边界必须保持工具调用与结果配对，但不要求保持整个轮次，所以一个超大轮次里较早的步骤可以被压缩。
- 同文件：摘要请求回放系统提示词、上次请求的工具定义和被压缩的那段消息，末尾追加压缩指令，这样它是会话请求的真前缀，能命中提示缓存。只保留返回的文本。摘要必须比原文短，否则拒绝。
- 同文件：两个时机。请求前按上一次请求的计量检查压力；服务端确认上下文溢出后做一次最大幅度的压缩并重试（`maxOverflowRetries` 默认 1）。换模型时按**目标模型**的容量先量现有历史，超了就用**上一个给出过回答的模型**做摘要。
- 同文件：挂了 `compaction-tool-result-pruner` 时先裁剪超大的工具结果（不调模型），裁剪后回到阈值内就不做摘要。
- 同文件：压缩无法缩减系统提示词、工具定义，也拆不开单个超大单元。手动 `/compact` 运行期间发来的消息被接受，压缩结束后才开始处理。

### Pi

- `pi/packages/coding-agent/src/core/compaction/compaction.ts`：默认 `reserveTokens` 16 384、`keepRecentTokens` 20 000；`shouldCompact` 在用量超过容量减 `reserveTokens` 时触发。`estimateContextTokens`：最后一条有效的助手消息报告的用量（跳过被中止、出错和用量全为 0 的）加上它之后各条消息的估算，估算是字符数除以 4，图片按 4 800 字符计。`estimateProjectedContextTokens`：那条用量之后发生过压缩或上下文编辑时不再信它，整段重新估算。
- 同文件 `findCutPoint`：从最新的条目向前累计，达到 `keepRecentTokens` 处找切点；切点可以落在用户消息或助手消息上，不落在工具结果上；末尾的工具结果自己就超出预算时，保留它前面的那条助手消息。切点落在轮次中间时 `compact` 做两次摘要（之前的历史、这个轮次的前半段）再拼成一条。
- 同文件 `compact` 与 `generateTurnPrefixSummary`：摘要请求把对话序列化成一段文本放进一条提示词，不回放原来的消息；回复里出现工具调用就抛错。结果是 `{ summary, firstKeptEntryId, tokensBefore, usage, details }`，摘要末尾附上从工具调用算出的读过与改过的文件清单。
- `pi/packages/coding-agent/src/core/agent-session.ts`（只读了类型声明与检索到的行）：压缩的原因分 `manual`、`threshold`、`overflow` 三种，溢出恢复有一个 `_overflowRecoveryAttempted` 标志。
- `pi/packages/coding-agent/src/core/resource-loader.ts` 的 `loadProjectContextFiles`：先取全局目录的规则文件，再从当前目录一路向上到文件系统的根（不在仓库根停下），每一级按 `AGENTS.override.md`、`AGENTS.md`、`AGENTS.MD`、`CLAUDE.md`、`CLAUDE.MD` 取第一个存在的，从根到叶排列。没有嵌套规则的按需加载。
- `pi/packages/coding-agent/src/core/system-prompt.ts`：规则文件、Skills 清单、当前目录都是**系统提示词**里的分节（`<project_instructions path="…">`）；`diffSystemPromptSections` 把想要的分节与会话记录里回放出的分节相比，给出补丁。规则变了，系统提示词跟着变。

## 对当前版本的要求

- [`sessions` 的“发送与重试”](../../../../plugins/host/sessions/README.md#发送与重试) → 六步拆成两个各自可调用的部分：“开始轮次”（检查、追加 `turn.started` 与 `user.message`、改摘要行）和“开始一步”（取快照、构建请求、追加 `step.started`、登记、调用 `stream()`），v0.1 在同一个事务里先后调用两者 → v0.2 在两者之间插入可以等待的准备（更新上下文、压缩），第一步与后面各步共用“开始一步”；合在一起写的发送步骤要整体拆开。与[工具提案对结束步骤的要求](2026-11-16-tools-and-agent-loop.md#对当前版本的要求)对称。
- [会话的 v0.2 一节](../../../../docs/subsystems/sessions.md#v02-起)与 [`sessions` 的 v0.2 一节](../../../../plugins/host/sessions/README.md#v02-起) → “系统提示词加入工程规则和工具说明”改成“工程规则与环境信息作为上下文消息进入历史，工具说明经工具声明进入请求” → 现在的说法指向相反的设计，照着它预留会把规则做进提示词模板。

不需要 v0.1 预留的：`step.started` 的 `date`、`os` 和提示词模板里的占位在 v0.2 直接去掉（首个公开版本之前不做向后兼容）；`turn.started.kind`、`contextUsage` 是可省略字段；v0.1 的折叠已经按“轮次是有序的条目列表”写，没有用户消息的轮次不需要特殊处理。

## 曾考虑的替代方案

- 规则与环境信息放进系统提示词（Pi；v0.1 文档原来的方向）：模型更容易把它当成最高优先级的指示。但提示词在请求的最前面，规则文件每改一次、日期每变一次，整段历史的缓存都失效；模型自己编辑 `AGENTS.md` 的轮次里每一步都付全价。还要给每一步记录完整的提示词才能重建。
- 系统提示词作为一条事件固定在历史第 0 位，变了就替换（DSH）：可重建，但同样会使前缀失效。Sokami 把会变的部分全部移出提示词，剩下的由模板版本号确定，不需要这条事件。
- 上下文来源每一步都给出完整内容，由 `sessions` 比较后决定发不发：接口更简单，但嵌套规则只能整份重发。让来源拿到 `previous` 自己给出变化（Codex 的 `render_diff`），增量才有地方表达。
- 压缩后只保留最近的用户消息和摘要（Codex）：轮次中间压缩时，模型刚读到的文件内容和命令输出全部丢失，要重新读一遍。保留最近的若干单元（DSH、Pi）代价是摘要请求之后的输入大一些。
- 摘要用单独配置的小模型，或把对话序列化成文本再摘要（Pi）：好处是模型不会在摘要请求里继续干活或调用工具。代价是不命中缓存、重新付全部输入的费用，小模型还可能装不下。v0.2 用同一个模型，丢弃工具调用块；出现“摘要请求里模型总去调用工具”时再考虑不带工具声明。
- 把压缩后的完整替换历史存进压缩记录（Codex 的 `replacement_history`）：恢复时不用折叠。Sokami 的事件在 SQLite 里，按 `firstKeptSeq` 折叠就能得到同样的结果，不存第二份。
- 压缩用成对的上锁、解锁事件表达，独立于轮次（DSH）：需要另一套“会话忙”的判断和遗留锁的清理。让压缩总在轮次里，运行中的轮次就是那把锁。
- 后台压缩，正常请求照常进行（Codex 的远程压缩）：依赖服务端的压缩接口。本地摘要与正常请求并行时，摘要回来要与新增的历史对齐，v0.2 不值得。
- 压缩前先裁剪旧的超大工具结果、不调模型（DSH 的 `compaction-tool-result-pruner`）：推迟。工具结果已有 `maxInlineChars` 的上限，先看真实会话里用量的构成。
- 用分词器精确计数：各模型服务的分词器不同，自建网关背后的模型没有可用的分词器。服务报告的用量已经是精确的基数。
- 压缩做成独立的 Host 插件，`sessions` 只留扩展点：v0.2 只有一个实现，扩展点的形状现在定不准。第二种策略出现时再抽。
- 手动压缩不用轮次，另设会话级的条目和一对 RPC：要给协议加“不属于任何轮次的条目”，停止、排队、多窗口都要再做一遍。Codex 的手动压缩也与普通轮次走同一套任务机制。

## 验收标准

- 在一个带 `AGENTS.md` 的工程里新建会话并发送：事件依次是 `turn.started`、`user.message`、`context.message`（`environment`）、`context.message`（`rules`，`full` 为真）、`tools.declared`、`step.started`；第二个轮次没有新的 `context.message`。
- 模型 `read` 了 `packages/x/` 下的文件，而 `packages/x/AGENTS.md` 存在：下一步的 `step.started` 之前有一条 `rules` 的 `context.message`，只含这一个文件，`full` 为假。再读同一目录不再追加。
- 轮次之间改了工程根的 `AGENTS.md`：下一个轮次追加一条“已更新”的消息；之前的事件没有变化。
- 任取一条 `step.started` 或 `compaction.requested`，只用它之前的事件和源码里的模板重建出的 `ModelRequest` 与当时发出的逐字相同（测试：记录发出的请求，与重建的比较）。
- 用一个 `contextWindow` 调小的模型跑到触发线：事件出现 `compaction.requested`（`threshold`）、`compaction.completed`（`completed`）、各来源 `full` 为真的 `context.message`、`step.started`；这一步请求的第一条消息是摘要，最后一个单元原样保留；对话记录仍显示全部历史。
- 切点从不落在一条 `tool_use` 助手消息与它的工具结果之间（纯函数的测试，覆盖末尾单元超出预算的情形）。
- 压缩期间按停止：`compaction.completed` 与 `turn.completed` 都是 `interrupted`，之后的请求仍从原来的历史折叠。摘要请求失败时同理，轮次为 `failed`。
- 压缩期间从另一个窗口发送消息：消息进入队列，压缩所在的轮次以 `completed` 结束后才开始处理。
- 服务返回上下文超限：出现一次 `overflow` 压缩和一条新的 `step.started`；再次超限时轮次以 `failed` 结束，没有第二次压缩。
- 在 `anthropic-messages` 的服务上跑一个多步的轮次：从第二步起 `usage.cacheReadTokens` 大于 0，并随步骤增长（实际运行确认，这是“前缀稳定”唯一直接的证据）。
- 估算：中文、英文、代码三段样本的估算值都不小于服务报告的实际 token 数。

## 风险

- 摘要会丢信息。保留最近的单元和“读过、改过的文件”清单只能减轻；原始事件都在，但模型看不到，v0.2 没有让它回查旧历史的工具。
- 规则以 user 角色进入历史，对规则的服从程度可能不如放在系统提示词里；`<system-reminder>` 是 Claude 系列熟悉的写法，其他模型怎样对待它没有核对。实现时在三种协议各取一个模型验证，不行的话换成各协议通用的纯文本标题，包裹方式是 `sessions` 的一处实现。
- 规则文件是仓库里的文本，等于让仓库的作者对模型说话。转义只保证它关不掉包裹，挡不住内容本身的诱导。挡住后果的是执行之前的确认，不是信任提示（[确认与权限](2026-11-16-approvals-and-permissions.md#工程信任)）；“不询问”方式下这道关口不存在。
- 字节数除以 3 的估算没有用真实用量核对；偏低时靠 `overflow` 那一支兜住，代价是多一次失败的请求。
- 输入上限用的是用户可改的 `contextWindow`。填大了会晚压缩（由 `overflow` 兜住），填小了会早压缩、白付摘要的费用。
- 摘要请求带着工具声明，模型可能不写摘要而去调用工具；此时以 `compaction.empty_summary` 失败，轮次失败。出现频率未知。
- 日期变化、规则更新都在历史里累积消息，直到下一次压缩。长期不压缩的会话里它们占的比例应当很小，没有度量。
- 一次 `threshold` 压缩之后紧接着超限，会再做一次 `overflow` 压缩：最坏情况下一步之前付两次摘要的费用。
- 有意放弃：自动重试压缩、每个模型单独的阈值、叠加规则文件（`AGENTS.override.md`、`AGENTS.local.md`）、命令触及的目录的规则发现、后台压缩、工具结果裁剪、给模型的历史回查工具。
