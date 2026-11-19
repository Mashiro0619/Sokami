# Agent Note: 子 Agent

Status: proposed

## 问题

v0.6 让一个 Agent 把可以分开的工作交给别的 Agent：并行地读代码、审查一段改动、各自实现一个模块。需要定下来的事：子会话与父会话在事件日志上是什么关系；委派工具的接口与简报；子会话的模型、工具、权限怎样继承；并行与数量上限；结果怎样交回；停止怎样传播；界面上怎样呈现、怎样进入子会话；后台运行与完成通知。还要回答它对 v0.1 的会话数据模型有没有要求。

旧研究稿（`docs/research/2026-11-initial-research.md` 的“子 Agent 协作”一章）设计的是一棵可以暂停和继续的任务树：持久的消息队列、每个会话一个收件箱调度者、结果到达时唤醒空闲的父任务、整棵树共用预算。本记录逐条重评。

## 提案

三个决定：

1. 子 Agent 是一个普通的会话，叫子会话：自己的事件日志、同一套折叠规则、同一个步骤循环。它与父会话的关系只记在两处：子会话的 `session.created` 记下是谁委派的；父会话里是一次工具调用和它的结果。
2. 委派是一次阻塞的工具调用：`spawn_agent` 开始子会话的一个轮次，等它结束，把最后的回答作为工具结果交回。并行靠一步里的多个调用同时运行。没有收件箱、唤醒和“等待子结果”这种轮次状态。
3. 停止沿调用关系向下传播：父轮次被停止，它正在等的子轮次随之停止。v0.6 没有“暂停任务树”：停止根轮次就是全部停下；之后要接着做，父 Agent 用名字继续原来的子会话。

### 插件与归属

| 单元 | 拥有什么 |
|---|---|
| Host `agents`（新，`@sokami/host-agents`） | 角色的注册表、`spawn_agent` 工具、并行上限、`agents` 上下文来源、把子轮次的结果折成工具结果 |
| Host `sessions` | 子会话的创建与级联删除、`session.created` 的 `parent`、摘要的 `parent`、由进程内调用开始轮次、会话的工具范围 |
| Host `tools` | 按会话的角色过滤声明；`timeoutMs` 可以不设时限 |
| Host `changes` | 轮次的改动卡片把它委派出去的子轮次的改动算进来 |
| 桌面 `agents`（新） | `spawn_agent` 的工具卡片；子会话视图顶部的返回条 |
| 桌面 `sessions`、`conversation` | 侧栏不列子会话；子会话的对话记录只读 |

### 会话的关系

`session.created` 增加可省略的字段：

| 字段 | 类型 | 含义 |
|---|---|---|
| `parent` | `{ sessionId: SessionId; turnId: TurnId; stepId: StepId; callId: string }` | 创建这个子会话的那次工具调用 |
| `agent` | `{ name: string; role: string; depth: number }` | 子 Agent 在父会话里的名字、角色、深度（根会话的直接子会话是 1） |

- 子会话的 `projectId` 与父会话相同，之后不变。没有 `parent` 的会话是根会话。
- `sessions_summary` 增加 `parent_session_id`、`root_session_id`、`agent_name`、`agent_role` 四列（根会话的前一列为空，`root_session_id` 是自己）；`SessionSummary` 增加可省略的 `parent: { sessionId; rootSessionId; name; role }`。
- 子会话与根会话用同样的方法读取和订阅（`session/get`、`session/subscribe`），通知也相同。`session/list` 仍然返回全部会话，界面按 `parent` 分开。
- 子会话的标题就是 `agent.name`，不发自动标题请求。它不能改名、不能单独删除、不能 `session/setModel`（`session.is_child`）；删除根会话时在同一个事务里删掉整棵树，各自的资源与改动记录随 `sessions/removed` 清理。
- 父会话的日志里没有子会话的事件。需要“这个轮次委派了谁”时，从它的 `tool.result.meta.sessionId` 得到；反过来从子会话的 `parent` 得到。两边各记一次，不设第三张关系表。

### 委派工具

```ts
// 示意：spawn_agent 的参数
interface SpawnAgentArgs {
  name?: string;          // ^[a-z][a-z0-9-]{0,31}$，在这个父会话里唯一；省略时取 agent-1、agent-2……
  role?: string;          // 角色名，缺省 "general"
  description: string;    // 3 到 8 个词，给界面
  prompt: string;         // 简报，原样成为子会话的用户消息
  resume?: boolean;       // 为真：name 必须是已有的子会话，在它上面开始新的轮次
}
```

- 并发是 `shared`：一步里的几个 `spawn_agent` 同时运行。不设时限（`ToolDefinition.timeoutMs` 为此接受 `null`）。`spawn_agent` 声明空的访问，不经确认（[确认与权限](2026-11-16-approvals-and-permissions.md#给其他提案的回答)）。
- 新建：检查名字与角色，创建子会话（模型与思考强度取父会话这一步的值），用 `prompt` 开始它的第一个轮次。`resume`：子会话没有运行中的轮次时用 `prompt` 开始新的轮次，它之前的历史都在；有时以 `agents.busy` 失败。
- 子会话的 `user.message` 带可省略的 `source: { kind: "agent"; sessionId: SessionId; callId: string }`，界面据此显示“来自父 Agent 的简报”。对模型它仍是一条用户消息。
- 工具结果在子轮次结束时给出：

| 子轮次的结局 | 工具结果 |
|---|---|
| `completed` | `completed`；`content` 是最后一步助手消息的正文 |
| `failed` | `failed`、`agents.child_failed`；`content` 是错误的说明加已经说出的正文 |
| 被用户在子会话里停止 | `failed`、`agents.child_interrupted`；`content` 说明“用户停止了这个子 Agent”加已经说出的正文 |
| 父轮次被停止 | `interrupted`（子轮次也已停止） |

- `content` 的末尾有一行固定的说明：子 Agent 的名字，以及“可以用 `resume` 继续它”。长度由 `tools` 的[展示上限](2026-11-16-tools-and-agent-loop.md#大输出)截断。`meta` 是 `{ sessionId, name, role, turnId, status, usage }`，`usage` 是这个子轮次各步用量之和。
- 失败（都是 `isError` 的工具结果，告诉模型原因）：`agents.name_taken`、`agents.unknown_role`、`agents.not_found`（`resume` 的名字不存在）、`agents.busy`、`agents.depth_exceeded`。
- 简报怎么写由工具说明告诉模型：子 Agent 看不到这段对话，简报要自带目标、用户的原始要求与约束、已经知道的事实和文件位置、负责的范围、交付什么。Host 不往简报里自动添加内容。

### 子会话看到什么

- 系统提示词与根会话相同。环境、工程规则、Skills、MCP 说明这些上下文来源按子会话自己重新给出：它们以会话和工程为输入，子会话与父会话同属一个工程，所以得到同样的规则，嵌套规则按子 Agent 自己触及的目录加载。
- `agents` 注册 `agents` 上下文来源（`order` 5），只对子会话给出内容：你是被委派的子 Agent；最后的回答会原样交给委派者，对方看不到你的过程和工具输出，所以结论与依据都要写进最后的回答；超出范围的事不要自己扩大，写明交回。对根会话，这个来源在可用角色变化时给出角色清单（名字与一句用途）。
- 不继承父会话的历史。v0.6 没有“从父会话分叉”。
- 工具：角色决定范围。

```ts
// 示意
interface AgentRole {
  name: string;                     // ^[a-z][a-z0-9-]{0,31}$
  description: string;              // 给委派者看的一句用途
  tools: "all" | string[];          // 工具名的白名单；"all" 不含 spawn_agent，除非深度允许
  instructions?: string;            // 追加在 agents 来源给子会话的消息里
}
interface AgentsService { registerRole(role: AgentRole): () => void }
```

- 自带两个角色：`general`（全部工具）与 `explore`（`read`、`list`、`glob`、`grep`、`skill`，只读）。插件可以注册别的角色；用户自定义角色（磁盘上的定义文件）推迟。
- `ctx.tools.declarations()` 为此接受“允许的工具名”这个过滤条件；`sessions` 开始一步时按会话的角色传入。不在范围内的工具既不声明，调用时也以 `tool.not_found` 拒绝。
- 权限：子会话的有效范围不超过父会话的。子会话的确认方式创建时取父会话的值，之后不能单独放宽；本会话的授权按根会话保存，整棵树共用；确认请求带着发起它的会话 ID，面板显示在根会话的输入区上方并标出是哪个子 Agent 在问（[确认与权限](2026-11-16-approvals-and-permissions.md#给其他提案的回答)）。

### 并行与上限

- 深度：`maxDepth`（`agents` 的配置，默认 1）。深度达到上限的会话没有 `spawn_agent` 工具。默认值下只有根会话能委派。
- 并行：每个父会话同时至多 `maxParallelAgents`（默认 4）个运行中的子轮次。超出的调用按顺序等待名额，不失败；等待期间父轮次被停止，它以 `not_started` 结束。名额按父会话计，所以深度大于 1 时不会出现“等后代释放自己占着的名额”。
- 一个父会话累计至多 32 个子会话（`agents.limit_reached`）。
- 共享工作副本：几个子 Agent 写同一个工程。Host 不做文件级的协调，`edit` 的唯一匹配会发现文件已被别人改过；工具说明要求委派者按文件或模块分工，并且自己检查最后的差异。Git 的暂存与提交由委派者做，不交给并行的子 Agent。

### 停止、失败与重启

- 父轮次被停止：`spawn_agent` 的 `exec.signal` 中止，`agents` 对子轮次调用 `interruptTurn()` 并等它真正结束，再以 `interrupted` 返回。子轮次的 `interruptReason` 增加一个取值 `parent`。整棵树因此自下而上地停稳之后，父轮次才报告已停止。
- 用户在子会话里按停止：只停这个子轮次（`interruptReason` 为 `user`），父轮次收到 `agents.child_interrupted` 的结果后继续。
- 用户不能向子会话发消息：`turn/start` 对子会话返回 `session.is_child`。要改变子 Agent 的方向，告诉父 Agent。
- Host 意外结束：子会话运行中的轮次按 v0.1 的规则补记为 `interrupted`、`host_restarted`；父会话那次调用按[工具提案的补记](2026-11-16-tools-and-agent-loop.md#停止失败与补记)记为 `unknown`，`content` 写明子 Agent 的名字和“可以用 `resume` 继续”。不自动恢复。
- 含 `spawn_agent` 调用的轮次不能 `turn/retry`，这已经由“含工具调用的轮次不能重试”覆盖。

### 界面

- 侧栏只列根会话。根会话的状态仍取它自己的最后一个轮次：子轮次在运行时父轮次也在运行。
- `spawn_agent` 的工具卡片（桌面 `agents` 往 `conversation` 的按工具名分发的插槽注册）：名字、角色、`description`、状态；运行中显示子会话此刻在做什么（它最近一个条目的一行概要）和已用的步数；结束后可以展开看最后的回答。“打开”进入子会话。
- 进入子会话：主区换成子会话的对话记录，与普通会话是同一个组件；顶部一条返回条写着“子 Agent <名字> · 返回 <父会话标题>”；输入区换成一行说明，只留“停止”。桌面 `sessions` 的“当前会话”可以是子会话，侧栏高亮它的根会话。
- 一个根会话的用量显示为整棵树之和，可以展开看各子会话的。
- 后台与完成通知：轮次本来就不依赖窗口（v0.4 起关窗后可以留在托盘）。v0.6 增加一条系统通知：一个根会话的轮次结束时窗口不在前台，就显示“<会话标题> 已完成”或“……失败”，点击回到这个会话。它由桌面 `native` 提供的通知能力发出，开关是设置键 `view.notifications.turnCompleted`（默认开）。子轮次结束不单独通知。

### 旧研究稿各条结论的去向

| 旧结论 | 去向 | 理由 |
|---|---|---|
| 子 Agent 用于可分开的研究、审查和实施；根任务整合结果、处理冲突 | 保留 | — |
| 每个子会话保留自己的过程和交付物 | 保留 | 子会话是完整的会话，改动记录按它自己的轮次保存 |
| 简报含目标、最新要求与纠正、工程与目录、已有依据、负责范围、可用工具、预算、交付形式 | 修改 | 简报由委派的模型写，工具说明列出这些要点；工程、规则、工具由 Host 按子会话给出，不写进简报；没有预算 |
| 从历史分叉也补齐本轮需求 | 推迟 | v0.6 没有分叉 |
| 继续同一项工作优先使用已有子会话 | 保留 | `resume` |
| 可用工具和操作范围取父任务权限与角色范围的交集 | 保留 | 角色的白名单；权限的部分是接口点 |
| 需要扩大范围时交给父任务处理 | 保留 | 写在给子会话的说明里 |
| 多个读取任务可以并行；修改按文件或模块分工，Git 操作由协调者执行 | 保留 | 靠工具说明约束，Host 不强制 |
| 子结果记录目标、结论、依据、改动位置、状态和待处理事项 | 修改 | 结果是子 Agent 最后的回答，格式由说明要求，Host 不解析 |
| 根任务与后代共用预算账户，达到额度后暂停新请求与新委派 | 推迟 | v0.6 只汇总用量；额度需要价格数据和“暂停”这个状态 |
| 界面汇总各子任务的模型、状态和用量 | 保留 | 工具卡片与用量的展开 |
| 子结果写入持久消息队列，父任务离线或暂停后仍可读取；重复通知按身份合并 | 推翻 | 结果是父会话里的一条 `tool.result`，与别的工具结果一样落库；没有队列也就没有重复投递 |
| 并发数量与委派深度由任务配置控制 | 保留 | `maxParallelAgents`、`maxDepth` |
| 每个会话一个调度者处理收件箱，按顺序接收用户消息、子结果、外部结果 | 推翻 | 阻塞的委派不需要收件箱：子结果只在父轮次等它的时候到达。用户消息的队列已由工具提案提供 |
| 新结果唤醒等待中的父任务；有结果待整合时根任务不能标为完成 | 推翻 | 父轮次在工具调用返回之前不会结束，不存在“已输出文字但还在等结果” |
| 暂停根任务与全部子任务，之后沿原任务树继续（工作台一章） | 修改 | 停止根轮次即全部停止；继续靠新的消息和 `resume`，不保存“已暂停”的任务树 |
| 停止当前回复只停所选会话，其他子任务继续 | 保留 | 在子会话里按停止 |

## 参考实现

路径相对 `.references/`。只列实际打开核对过的文件。

### Codex

- `codex/codex-rs/protocol/src/protocol.rs` 的 `SubAgentSource::ThreadSpawn`：子线程的来源记录 `parent_thread_id`、`depth`、`agent_path`、`agent_nickname`、`agent_role`。`codex/codex-rs/app-server-protocol/src/protocol/v2/thread_data.rs` 的 `Thread` 带 `parent_thread_id`（只有子 Agent 才有）和同一棵树共用的 `session_id`。`codex/codex-rs/state/migrations/0021_thread_spawn_edges.sql`：一张 `thread_spawn_edges(parent_thread_id, child_thread_id, status)` 表记录派生关系。
- `codex/codex-rs/core/src/tools/handlers/multi_agents/` 与 `multi_agents_v2/`（文件清单）：第一版的工具是 `spawn`、`send_input`、`wait`、`resume_agent`、`close_agent`；第二版是 `spawn`、`send_message`、`followup_task`、`wait`、`interrupt_agent`、`list_agents`。委派不阻塞，等待是单独的工具。
- `codex/codex-rs/core/src/tools/handlers/multi_agents_v2/spawn.rs` 的 `SpawnAgentArgs`：`message`、`task_name`、`agent_type`、`model`、`reasoning_effort`、`fork_turns`。`multi_agents_spec.rs` 的 `spawn_agent_tool_description_v2`：子 Agent 有规范的路径名（`/root/task1/task_3`），与委派者有同样的工具，结束时最后的回答交给委派者；`fork_turns="none"` 不带任何上下文，`"all"` 带全部。
- `codex/codex-rs/core/src/config/mod.rs`：`DEFAULT_AGENT_MAX_DEPTH = 1`、`DEFAULT_AGENT_MAX_THREADS = Some(6)`、第二版每个会话的并发上限 4、`wait` 的默认时限 30 秒。
- `codex/codex-rs/core/src/agent/child_config.rs` 的 `build_agent_spawn_config`（注释）：子 Agent 的配置从父的有效配置出发，沿用发起这一步的模型与思考强度、确认策略、沙箱与工作目录，再叠加角色的覆盖。

### DSH

- `dsh/packages/subagent/README.zh.md`：委派服务加若干后端（全新的进程内子级、带父历史的分叉、ACP、Codex、Claude Code、另一个 DSH 进程），以及给模型的委派工具与控制工具。
- `dsh/packages/subagent/tool-subagent/README.zh.md`（“使用本包”“模型体验”“已知限制”）：工具立即返回 `started subagent <name>`，不等结果；子级结束后运行时向父级发完成通知。名字在调用方的子级之间唯一，省略时取 `agent-1`、`agent-2`。`maxDepth` 默认 1，达到上限时工具仍然可见、调用被拒绝。系统提示词里有一段委派指引：把互相独立的委派放在同一条消息里发出；只剩等待时结束本轮，下一个结果会开始新的轮次；脚本与格式化工具可能覆盖并发的修改，整合者要检查最后的差异并运行测试。
- `dsh/packages/subagent/subagent/README.zh.md`（检索到的行与“模型体验”“已知限制”）：每棵树的在线子级上限 `maxActiveSubagents` 默认 8，耗尽时拒绝而不排队，理由是避免等待后代的父级又在等自己占着的名额；完成通知是一条 user 角色的消息，带子级最后输出里的文本；子级的初始任务里有一段返回指引（最后的回答会自动交付，父级看不到完整过程）；子级的上下文里有一条声明（权限范围在启动时固定，需要确认的操作被自动拒绝，超出范围时在回答里说明）。已知限制里列了取消收敛期间的唤醒缺口、驻留只在进程内、已接受但未记录的消息不回放。

### Pi

- `pi/packages/coding-agent/examples/extensions/subagent/README.md` 与 `agents/scout.md`：Pi 的核心没有子 Agent，它是一个示例扩展。每个子 Agent 是一个单独的 `pi` 进程，工具调用阻塞到它结束，结果是它的输出（每个任务至多 50 KB）；一个调用里可以并行多个任务（至多 8 个、同时 4 个）或串成链；中止会传播到子进程。角色是带 frontmatter 的 Markdown 文件（`name`、`description`、`tools`、`model`），工程里的角色文件默认不加载，加载前要确认。

## 对当前版本的要求

无。逐项核对：

- 会话表不需要现在加父会话字段。`parent` 与 `agent` 是 `session.created` 的可省略字段，四个摘要列在 v0.6 的迁移里加；首个公开版本之前改表不留旧行为，之后的旧会话没有这些字段就是根会话。
- 事件不需要预留类型。子会话用的全是已有的事件；`user.message.source`、`interruptReason` 的 `parent` 都是新增的取值。
- v0.1 已经满足的两条前提，实现时不要做窄：`RunningTurn` 按会话登记（`Map<SessionId, RunningTurn>`），几个会话可以同时各有运行中的轮次；轮次的开始是一个服务方法（`startTurn()`），RPC 只是它的一个调用方。
- 侧栏在 v0.1 列出 `session/list` 的全部会话；v0.6 加一个按 `parent` 的过滤，是一行改动。

## 曾考虑的替代方案

- 不阻塞的委派（Codex、DSH）：工具立即返回，父 Agent 可以接着做别的事，或者结束轮次；子结果作为一条消息送达，父会话空闲时由它开始新的轮次。它更灵活，代价是一整套机制：持久的收件箱、由非用户输入开始的轮次、“还有子结果没到”的会话状态、送达时父会话不在线怎么办、重复送达。DSH 的已知限制里有三条出在这套机制上。阻塞的委派用已有的工具调用就表达完了，并行、停止、落库、重启后的补记都不需要新规则。它做不到的是“子 Agent 跑着的时候父 Agent 与用户继续对话”；这个需求出现时，在子会话已经是独立会话的基础上加收件箱，不需要推翻现在的结构。
- 子 Agent 的事件写在父会话的日志里，用一个字段区分：只有一份日志。折叠规则、压缩、订阅都要处处区分“这条属于谁”，子 Agent 的上下文与父会话的互相挤占容量。独立的会话让已有的每一条规则原样适用。
- 另设一张派生关系表（Codex 的 `thread_spawn_edges`）：查询一棵树更直接。关系已经在事件里，摘要的两列是它的投影，足够查询。
- 子 Agent 作为单独的进程（Pi 的示例）：隔离更强，一个子 Agent 崩溃不影响别的。Host 已经是单独的进程，会话之间没有共享的可变状态；多进程要把模型层、工具、存储的访问都跨进程化。
- 从父会话的历史分叉（Codex 的 `fork_turns`、DSH 的 fork 后端）：子 Agent 不需要简报就有全部背景，还能复用父会话的缓存前缀。它把父会话的上下文占用原样带给每个子 Agent，并行几个就是几倍；简报迫使委派者说清楚要什么。
- 深度默认大于 1：能表达“协调者、组长、组员”。Codex 与 DSH 的默认值都是 1；每多一层，停止、用量、界面的层次都更难看清。
- 并行超出上限时拒绝（DSH）：DSH 拒绝是为了避免跨层的名额死锁。名额按父会话计就没有这个问题，排队对模型更省事：它不必自己重试。
- 用户可以直接向子会话发消息：能就地纠正一个跑偏的子 Agent。但这样父 Agent 不知道子 Agent 被改了方向，交回的结果与简报对不上。v0.6 先让纠正经过父 Agent。
- 暂停并保存任务树、之后原样继续（旧研究稿）：需要“已暂停”这个持久状态、暂停期间到达的结果的处理、继续时各层的恢复顺序。停止加 `resume` 覆盖了主要的用法。

## 验收标准

- 让模型把两件互相独立的调查交给两个子 Agent：父会话的一步里有两个 `spawn_agent` 的 `tool.call`，两个子会话同时有运行中的轮次；各自结束后父会话得到两条 `tool.result`，顺序与调用的顺序相同；父会话的事件里没有子会话的任何事件。
- 子会话的第一条事件带 `parent` 与 `agent`；它的 `user.message` 是简报原文，带 `source`；它的第一步之前有 `agents` 的 `context.message`。
- `explore` 角色的子会话的工具声明里只有只读工具；它调用 `edit` 得到 `tool.not_found`。
- 子 Agent 运行中停止父轮次：两个子轮次先以 `interrupted`（`parent`）结束，然后父会话的两个调用是 `interrupted`，最后父轮次是 `interrupted`；`turn/interrupt` 的响应在这之后才到。
- 进入一个子会话按停止：它的轮次是 `interrupted`（`user`），父轮次继续，收到 `agents.child_interrupted`。
- 之后让模型“继续刚才那个子 Agent”：出现 `resume: true` 的调用，子会话里是第二个轮次，它的请求带着第一个轮次的历史。
- 一步里发出 6 个委派、上限是 4：同时运行的子轮次不超过 4 个，6 个最终都有结果。
- 子会话里再调用 `spawn_agent`（默认深度）：工具不在它的声明里。
- 运行中结束 Host 进程再启动：子会话的轮次是 `interrupted`（`host_restarted`），父会话的调用是 `unknown`，没有任何轮次自动继续。
- 侧栏不出现子会话；删除根会话后子会话的事件、资源、改动记录都不存在。
- 窗口不在前台时一个根轮次结束：出现一条系统通知，点击后回到这个会话。

## 风险

- 阻塞的委派期间父 Agent 不能回应用户：用户发的消息排队到父轮次的下一步，而下一步要等这一步的全部子 Agent 结束。长时间的委派里，用户能做的只有看和停止。
- 委派的质量取决于简报，简报由模型写。写得差的简报让子 Agent 重做父 Agent 已经做过的调查，或者做错方向。
- 并行的子 Agent 写同一个工程没有强制的协调；命令（格式化、代码生成）可能覆盖别人的修改而没有任何冲突提示。
- 用量成倍增长：每个子 Agent 都有自己的系统提示词、规则、工具声明。v0.6 只显示，不限制。
- 子会话的确认请求在界面上怎样不打断用户、又不被漏看，取决于确认与权限的设计，现在没有。
- 子会话各自压缩；父会话里的子结果是普通的工具结果，会被父会话的压缩摘要掉，之后父 Agent 只能靠 `resume` 向子 Agent 再问。
- 一个会话的轮次由另一个会话的工具调用持有，这是新的所有权关系：停止要等后代停稳，任何一层停不稳都会让上面各层按[工具的收尾时限](2026-11-16-tools-and-agent-loop.md#工具服务-ctxtools)记成 `unknown`。
- 有意放弃：不阻塞的委派与收件箱、分叉、任务树的暂停、预算、用户自定义的角色文件、用户直接指挥子 Agent、子 Agent 之间互发消息、每个子 Agent 单独的工作副本（Git worktree）、外部 Agent（ACP、Codex、Claude Code）作为后端。
