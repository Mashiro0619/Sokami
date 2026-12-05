# Agent Note: 驱动外部 Agent

Status: proposed

## 问题

用户的机器上常常已经装着官方的编码 Agent：Codex、Claude Code，以及 Gemini CLI、Copilot、OpenCode、DSH、Pi 这些。它们各自带着模型请求、工具、上下文管理、工程规则、MCP 配置和登录，有的带着订阅的额度。用户想在 Sokami 的界面里用它们：同一批工程、同一个会话列表、同一块对话记录和确认面板，与 Sokami 自己的 Agent 并排，并且能在一个会话里从一方换到另一方。T3 Code 整个产品做的就是这件事；项目所有者在 2026-11-24 提出要学它的做法，并问能不能做成插件。

Sokami 现有的扩展点装不下它。`ctx.models` 的适配器是“一次请求、一条流”（[模型层](../../../../docs/subsystems/models.md)）；外部 Agent 接过去的是整个轮次：它自己发多次模型请求、自己执行工具、自己决定给模型看什么、自己向用户要确认。要回答的是：它挂在哪个扩展点上，核心为此付出什么；先说哪一种协议；会话怎样在两种执行者之间来回；它的记录、确认、改动怎样与 Sokami 自己的规则相处；Windows 上怎样启动和停止这些进程。

项目所有者在 2026-11-24 定下的约束：

- Sokami 自己的 Agent 是主线。这项能力只是一个插件，不为它牺牲 Sokami 自身。
- 要它是为了两件事：用上订阅的额度，一个界面管所有 Agent。
- 一个会话里能换执行者，在原会话里直接换和分叉成新会话两种都要。用在四种时候：额度用完接着干、按难度分工、对比两边的做法、卡住时换人接手。
- 第一版用外部 Agent 自己的登录和配置。把 Sokami 里配置的模型服务交给它用，之后作为可选的一块。
- 权限在界面上统一成几档，由 Sokami 对应到各家；新会话默认最保守的一档。
- 订阅额度在一轮中途用完时，这一轮停下并说明原因，给出“换成 … 继续”，用户点了才换。
- 添加外部 Agent 时，Sokami 找到之后列出来，用户点“添加”才保存。
- 用项目所有者登录的 Codex 跑真实轮次的探针，等开始做这项能力时再做。
- 第一版只说 ACP，不为 Codex、Claude Code 各写专用的对接。
- 两个适配器：界面写明安装命令并检查，也提供一键安装。
- 排在 v0.5 之后，做成外部插件：经 v0.5 的外部插件机制安装，不在默认的组合里。在那之前专注 Sokami 自己的 Agent。
- 分叉会话是通用的会话功能，优先级高，排在 v0.2 之前单独做，不属于这份提案。

## 提案

能做成插件。核心只多一个扩展点：Host `sessions` 的轮次执行者，即一个轮次可以不由 Sokami 自己的 Agent 循环来跑，而交给一个注册进来的执行者。外部 Agent 的其余一切都在一个外部插件里（标识 `acp`，经 [v0.5 的外部插件机制](2026-11-16-distribution-and-external-plugins.md#外部插件的包与权限明示)安装，不在默认的组合里）：它的 Host 部分向这个扩展点注册一个执行者，自己拥有用户配置的外部 Agent、探测、适配器的安装、进程、协议、原生会话的对应和换执行者时交接的文字；它的桌面部分拥有设置页、输入区里的选择和两种条目的渲染。第一版只说一种协议，Agent Client Protocol（ACP）：Codex 与 Claude Code 经 ACP 协议组织维护的适配器接入，其余说 ACP 的程序直接接入。没有装这个插件时，应用的行为与没有这份提案时相同。

这是提案。项目所有者 2026-11-24 定下它排在 v0.5 之后（[路线图](../../../../docs/product/roadmap.md#版本顺序)）：它用到 v0.2 的确认请求和 v0.5 的外部插件机制。到 2026-11-24 为止没有对任何外部 Agent 跑过一个真实的轮次，也没有运行过任何 ACP 程序；实测的只有与本机 Codex 的 `app-server` 的握手（[参考实现](#参考实现)）。开始做之前按那时的版本重新核对这里写到的协议、适配器和各家的条款。

### 核心为它付出什么

“只是一个插件”在这里有三条标准：Sokami 自己的 Agent 的规则、事件、不变量和模型请求不因它改变；`sessions` 不依赖它；去掉插件之后没有残留的行为。按这个标准，核心要做的是下面七件，每件都有边界：

| 要做的 | 在哪 | 边界 |
|---|---|---|
| 轮次执行者的注册表，`turn/start` 里的一处分支 | Host `sessions` | 注册表为空时这处分支走不到。依赖方向是插件 → `sessions`，不是反过来 |
| 五种事件、两种条目 | Host `sessions` 与 `packages/contracts` | 新类型只出现在外部轮次里；自己的 Agent 的事件类型和不变量一条不改 |
| 自己的 Agent 读历史时，把外部轮次折成一段写明出处的文字 | `sessions` 的上下文折叠 | 没有外部轮次的会话，模型请求与现在逐字节相同 |
| 确认请求不绑定工具调用 | v0.2 的 `permissions` 规格 | 在写 v0.2 规格时改，不是做完再改；自己的工具确认的行为不变 |
| 结束进程树、解析 Windows 上的可执行文件 | `packages/` | v0.2 的 `tool-shell` 本来就要；外部插件在构建时把这段代码打进自己的包 |
| 轮次执行者的注册、`ctx.permissions.ask()` 对外部插件公开 | `@sokami/plugin-sdk`（v0.5） | 公开接口多这两项的类型；之后改它们要顾及用户装着的外部插件 |
| 以后每个会话功能写明它在外部轮次上的表现 | 各功能的规格 | 默认是“没有”，不用设计；要支持时才付出 |

最后一条是长期的代价，也是最容易失控的一条：重试、撤销、队列、压缩、子 Agent、记忆，每一样都会被问“外部轮次上怎么办”。规则是外部轮次只有三样：显示、停止、换执行者继续。别的功能在外部轮次上一律不出现，直到有人为某一样单独提出并写明代价。

不为它付出的：

- 根规则不改（[记录的边界](#记录的边界)）。
- 自己的 Agent 的工具循环、确认方式、改动记录、重放规则不改，也不为了两边一致去迁就外部 Agent 的做法。
- 不为它做工作区快照、撤销和重试（[改动与重试](#改动与重试)）。
- 不做应用内登录，不显示用量与额度。适配器的安装在插件里（[界面与流程](#界面与流程)），核心不参与。
- 核心与 `packages/` 不为它增加第三方依赖。
- 现在的代码不为它预留任何东西。`sessions` 的扩展点在开始做这项能力时才建：没有使用者的扩展点不建。

### 先做 ACP

对接外部 Agent 有两条路：说各家自己的接口（Codex 的 `app-server`、Claude Agent SDK），或者说 ACP。第一版只走 ACP，专用的驱动不在计划里。

ACP 是一份公开的协议：界面是客户端，Agent 程序是服务端，两者在标准输入输出上说 JSON-RPC。开会话、发一轮输入、收消息与工具活动、回答确认、停止，对所有实现它的程序是同一组方法。它的官方注册表在 2026-11-24 有 46 个条目，其中有 Gemini CLI、GitHub Copilot、Cursor、OpenCode、Qwen Code、Kimi Code、Kiro CLI、goose。Codex 与 Claude Code 自己不说 ACP，注册表里的 `codex-acp`、`claude-acp` 两条是协议组织维护的适配器：`@agentclientprotocol/codex-acp` 启动 Codex 的 `app-server`，在两种协议之间翻译；`@agentclientprotocol/claude-agent-acp` 建在官方的 Claude Agent SDK 上（读自两个包的 README）。

| | ACP | 各家的专用接口 |
|---|---|---|
| 一份对接代码接几家 | 所有说 ACP 的程序；Codex、Claude Code 经适配器 | 一家一份 |
| 谁跟着各家的版本改 | 适配器的维护者；Sokami 只跟协议 | Sokami。Codex 的 `app-server` 在命令的帮助里标着 `[experimental]` |
| 能用到的能力 | 协议里有的：消息、思考、工具活动与差异、确认、模型与方式的选择、会话的接续（程序声明了才有）。第 2 版预览里还有用量、计划、分叉 | 那一家的全部，例如 Codex 的账号与额度、把历史消息直接注入会话、退回一轮 |
| 用户要装什么 | Agent 本身；Codex、Claude Code 各多一个适配器（npm 包） | Agent 本身 |

选它的理由：

- 它正对着两个动机里的“一个界面管所有 Agent”：一份对接代码换来一批程序。
- 维护的成本落在插件之外。Codex 的专用驱动要做的事（启动 `app-server`、翻译它的事件）正是 `codex-acp` 已经在做并跟着 Codex 的版本维护的；Sokami 再写一遍，是把一份随别人的版本变化的代码背到自己身上，与“不为它牺牲自身”相反。
- T3 Code 对不是它专门支持的 Agent 也一律走 ACP，并规定共用的 ACP 适配器里不为某一家写特例；原生适配器只留给不说 ACP 的协议（[`03_providers.md`](../../../../.references/t3code/docs/internals/03_providers.md)）。它的 Codex、Claude 两个原生适配器做的事远比这里的第一版多：子 Agent、后台任务、计划、附件、回退与分叉、登录流程。

代价：

- 适配器是第三方代码，装不装、装哪个版本由用户决定。`codex-acp` 自带一份 Codex（依赖 `@openai/codex` ^0.171.0），不一定是用户自己装的那一份；它的 README 说可以用 `CODEX_PATH` 指向另一份。
- 能力以适配器实现了什么为准。订阅额度用完时能不能认出来、有没有重置时间，取决于适配器怎样报告，没有验证。
- 出了问题多一层要查。

ACP 的公共部分在某件具体的事上不够用、而那件事值得时，再为那一家加一份对接；那时在插件内部把“说哪种协议”提成注册表，核心不用动。

### 插件与归属

| 单元 | 拥有什么 |
|---|---|
| Host `sessions` | 轮次执行者的扩展点：注册表、`turn/start` 的分支、外部轮次的事件与条目、停止与补记；会话选定的执行者；把外部轮次折进模型上下文的规则 |
| 外部插件 `acp` 的 Host 部分（新） | 向 `sessions` 注册一个执行者；用户配置的外部 Agent（表 `ext_acp_agent`）；探测与状态；适配器的安装；ACP 的客户端；连接与子进程的生命周期；每个会话在每个外部 Agent 那里的原生会话（表 `ext_acp_thread`）；交接文字的生成；权限档位到各家方式的对应；`ext/acp/*` 的 RPC 方法和通知 |
| Host `permissions`（v0.2） | 外部 Agent 发来的确认，与 Sokami 自己的确认请求是同一种全局对象 |
| `packages/` | 结束进程树、解析可执行文件，与 v0.2 的 `tool-shell` 共用 |
| 外部插件 `acp` 的桌面部分（新） | 外部 Agent 的客户端镜像；设置视图的“Agent”页；往 [`composer.controls`](../../../../plugins/desktop/composer/README.md#插槽) 注册执行者的选择和权限档位，往 `composer.notice` 注册失败之后的“换成 … 继续”；往 `conversation.item` 注册两种条目的渲染 |
| 桌面 `composer`、`conversation` | 不改。三个插槽都已经有 |

- 依赖方向是插件 → `sessions`。`sessions` 不知道 ACP，也不知道有哪些外部 Agent：它只认识注册进来的执行者。
- 名字按[外部插件的约定](2026-11-16-distribution-and-external-plugins.md#外部插件的包与权限明示)：表 `ext_acp_<对象>`，RPC 的域 `ext/acp/`，错误码的域 `ext.acp`，设置键与命令以 `ext.acp.` 开头，执行者的 `kind` 是 `ext.acp`。它不叫 `agents`：那是[子 Agent 提案](2026-11-16-subagents.md)里角色注册表所在的 Host 插件的名字。源码放在仓库的哪里、怎样发布，开始做时随外部插件机制定。
- 没有装这个插件时，注册表是空的，应用照常启动。Android 上的 Host 就是这个状态：手机上没有这些程序。手机连接电脑上的 Host 时（[Android 提案](../architecture/2026-11-16-android.md)的 v1.x），电脑上的外部轮次与别的轮次一样可见、可答确认。
- 已经有外部轮次的数据在没有装插件的组合里打开：会话照常列出，可以继续由自己的 Agent 使用；外部轮次的条目没有渲染者，`conversation.item` 显示成占位。
- 插件认识的程序各有一份资料，是数据不是代码：显示名、探测时找的命令名、适配器的包名、确切版本与安装命令、没有登录时要运行的命令、权限档位对应它的哪种方式、它会读的密钥类环境变量。第一版两份：Codex（`codex-acp`）与 Claude（`claude-agent-acp`）。别的程序走“自定义命令”。协议的代码里不按程序名分支，程序之间的差别只在资料里。

### 轮次执行者

```ts
// 示意
interface TurnExecutor {
  kind: string;                                   // 这个插件用 "ext.acp"；全局唯一
  describe(ref: string): { name: string; unavailable?: string } | undefined;   // 不认识这个 ref 时是 undefined
  run(turn: ExecutorTurn, signal: AbortSignal): AsyncIterable<ExecutorEvent>;
  answer(turnId: TurnId, requestId: string, choice: number): void;
  forget(sessionId: SessionId): Promise<void>;    // 会话被删除：结束它的进程，清掉执行者为它保存的状态
}

interface ExecutorSelection { kind: string; ref: string; options: JsonObject }   // ref 与 options 对 sessions 不透明

interface ExecutorTurn {
  sessionId: SessionId;
  turnId: TurnId;
  cwd: string;                                    // 工程的路径
  text: string;                                   // 用户这一轮的输入
  selection: ExecutorSelection;
  transcript(): TranscriptTurn[];                 // 这个会话此前的轮次，不含已被取代的
}

interface TranscriptTurn {
  turnId: TurnId;
  by: "sokami" | { kind: string; ref: string; name: string };
  user: string;
  replies: string[];                              // 回复的正文，不含思考
  activities: { title: string; status: string }[];   // 每次工具调用或活动一行
  status: "completed" | "interrupted" | "failed";
}

type ExecutorEvent =
  | { type: "input"; context: string; detail: JsonObject }
  | { type: "message.start"; key: string }
  | { type: "text.delta" | "thinking.delta"; key: string; index: number; text: string }
  | { type: "message.end"; key: string; blocks: AssistantBlock[] }
  | { type: "activity.start" | "activity.end"; key: string; activity: ExecutorActivity }
  | { type: "activity.output"; key: string; text: string }
  | { type: "request"; requestId: string; activityKey?: string; items: ExecutorRequestItem[]; choices: ExecutorChoice[] }
  | { type: "request.closed"; requestId: string }
  | { type: "end"; outcome: "completed" | "interrupted" | "failed"; error?: { code: string; message: string } };

interface ExecutorActivity {
  kind: "command" | "edit" | "read" | "search" | "fetch" | "tool" | "other";
  title: string;                                  // 外部 Agent 给的一行说明
  status: "running" | "completed" | "failed" | "declined" | "interrupted" | "unknown";
  command?: { text: string; cwd: string; exitCode?: number };
  files?: { path: string; change: "add" | "update" | "delete"; diff?: string }[];
  tool?: { server?: string; name: string };
  output?: string;                                // 结束时的输出，截到上限
  durationMs?: number;
  allowedBy?: "user" | "level";                   // 这次活动问过确认时，是用户点的还是权限档位放行的
}

type ExecutorRequestItem =
  | { kind: "command"; command: string; cwd: string }
  | { kind: "file.write"; path: string }
  | { kind: "other"; title: string };
interface ExecutorChoice { label: string; kind: "allow_once" | "allow_always" | "reject_once" | "reject_always" }
```

- `run()` 的约定与 `ctx.models.stream()` 相同：流一定以恰好一个 `end` 结束。`signal` 中止后执行者请外部程序停止并等它报告结束；等了 `stopGraceMs`（默认 10 000，与工具提案的 `abortGraceMs` 同值）还没有结束时，执行者结束进程树，以 `end` 报告，没有结束的活动记成 `unknown`。
- 第一个事件必须是 `input`。执行者把任何东西交给外部程序之前先发出它，`sessions` 把它落库之后才取下一个事件。`context` 是这一轮除用户输入之外交给外部程序的文字（交接的历史，没有时是空串）；`detail` 是执行者要留档的事实：外部 Agent 的名称、程序的版本、原生会话的标识、这一轮用的选项。
- `transcript()` 是对会话事件的折叠，自己的 Agent 的轮次与外部轮次是同一个形状。它不含思考、工具调用的参数与输出、附件。
- `key` 是外部程序自己给消息和活动的标识，`sessions` 把它对应到自己生成的条目 ID。
- 活动的种类和确认选项的种类是封闭集合，取自 ACP：它本来就是为“一个界面接许多 Agent”归一化过的。认不出的种类归入 `other`，界面不因为程序的名字走不同的分支。
- 执行者不声明能力。外部轮次只有显示、停止、换执行者继续；“重试”“撤销改动”这些在外部轮次上没有入口，不靠能力位去开关。

### 会话与执行者

- 会话摘要增加“选定的执行者”，可以为空。为空表示由 Sokami 自己的 Agent 执行，用的是会话选定的模型与思考强度；这两样照旧保存，换到外部 Agent 再换回来时还在。
- 新方法 `session/setExecutor`（`sessionId`，`executor`：一个 `ExecutorSelection` 或 `null`），事件 `session.executor_changed`；`session/create` 增加可省略的 `executor`。轮次运行中可以调用，进行中的轮次不受影响，下一轮生效，与 `session/setModel` 相同。同一个外部 Agent 之内换模型、强度、权限档位也是这个方法，变的是 `options`。
- 外部轮次要求会话属于一个工程：它的工作目录就是工程的路径。不属于工程的会话里外部 Agent 不可选，并说明原因。
- `turn.started` 增加可省略的 `executor`（`kind`、`ref`、当时的名称）。带着它的轮次就是外部轮次；轮次的读出带着它，界面在每个外部轮次上标出是谁执行的。
- 选定的执行者不可用（外部 Agent 被删除或停用、程序找不到、插件没有装）：会话照常查看，`turn/start` 以 `turn.executor_unavailable` 拒绝，界面说明原因并让用户换一个执行者。与模型被删除时的做法相同。
- 外部轮次不触发自动标题：标题用默认规则，用户可以改名。会话的第一轮由自己的 Agent 执行时，自动标题照旧。

### 一个外部轮次

外部轮次沿用 `turn.started`、`user.message`、`turn.completed`，不产生 `step.started` 和 `assistant.message`。新增的事件：

| 类型 | 何时追加 | 引发的通知 |
|---|---|---|
| `session.executor_changed` | 用户换了执行者或它的选项 | `session/updated` |
| `executor.input` | 执行者发出 `input`，在它把输入交给外部程序之前 | 无 |
| `executor.message` | 外部 Agent 的一段回复结束 | `item/completed` |
| `executor.activity_started` | 外部 Agent 的一次活动开始 | `item/started` |
| `executor.activity_ended` | 这次活动有了最终状态 | `item/completed` |

- `executor.input` 相当于 `step.started` 之于模型请求：这一轮交出去的东西的快照。body 是 `context` 与 `detail`；用户的文本在 `user.message` 里。
- `executor.message` 的 body 是条目 ID 和 `blocks`（与助手输出相同的正文块和思考块）。执行者把相邻的思考与正文归成一条消息，遇到活动就断开。它只在结束时落库，进行中的内容在内存里，与 v0.1 的助手消息相同。
- 活动分开始和结束两条，与工具提案的 `tool.call`、`tool.result` 同一个理由：活动会改动工程，Host 意外结束之后要能说出“这件事开始过，结果未知”。它们不复用 `tool.call`、`tool.result`：那两种事件绑着步骤、调用标识和授权记录（[工具提案的会话事件](2026-11-16-tools-and-agent-loop.md#会话事件)），复用会把自己的 Agent 的不变量搅进来。
- 条目的联合增加 `executorMessage` 与 `executorActivity`。通知不新增：沿用 `item/started`、`item/delta`、`item/completed`；活动进行中的输出只走 `item/delta`，不落库。
- 轮次失败而原因不在任何条目里时（程序找不到、没有登录、进程中途退出、额度用完），原因写在 `turn.completed` 的 `error` 里；这个字段是工具提案加的。发送事务提交之后的失败都记在会话里，与 v0.1 的规则相同。

一次发送依次发生：

1. `turn/start` 校验：会话存在，没有运行中的轮次，属于一个工程，选定的执行者在注册表里且 `describe()` 没有报告不可用。
2. 发送事务追加 `turn.started`（带 `executor`）、`user.message`，更新摘要。发通知，调用执行者的 `run()`，返回 `{ turnId }`。
3. 执行者建立连接，打开或接续原生会话，准备好交接的文字，发出 `input`；`sessions` 追加 `executor.input`。
4. 事件流折叠进内存里的条目并发增量；消息结束、活动开始、活动结束时各自一个事务落库。执行者发出 `request` 时 `sessions` 交给 `ctx.permissions`，回答经 `answer()` 送回。
5. 收到 `end`：追加 `turn.completed`，更新摘要，发通知。

[不变量](../../../../docs/subsystems/sessions.md#不变量)里关于 `step.started` 与 `assistant.message` 的两条只约束没有 `executor` 的轮次；“每个 `turn.started` 之后紧跟一条 `user.message`”“每个 `turn.started` 对应恰好一条 `turn.completed`”对两种轮次都成立。新的不变量：外部轮次里 `executor.input` 至多一条，在这一轮的任何消息与活动之前；每条 `executor.activity_started` 在所属轮次的 `turn.completed` 之前恰好有一条条目 ID 相同的 `executor.activity_ended`。

停止、退出与重开：

- 停止：`turn/interrupt` 的语义不变，等轮次真正结束才返回（[停止](../../../../docs/subsystems/sessions.md#停止)）。没有结束的活动：外部 Agent 报告了结束的照它的结果，被执行者结束进程的记成 `unknown`，界面说“结果未知”，不说“已停止”。
- Host 正常退出：先按 `host_shutdown` 停止运行中的轮次，再关闭所有连接、结束进程树，然后才退出。不留下没有界面看着的外部 Agent。
- 启动时补记在 v0.1 的规则上扩展（[启动时补记](../../../../docs/subsystems/sessions.md#启动时补记)）：有 `executor.activity_started` 而没有结束的活动各补一条 `unknown` 的 `executor.activity_ended`，再补 `turn.completed`（`interrupted`、`host_restarted`）。内存里没落库的回复丢失。外部 Agent 自己的会话文件里可能比 Sokami 多记了一段，不去对账。

### 换执行者与交接

两边的内容都在 Sokami 的会话事件里，所以换执行者不需要哪一方去读另一方的会话文件：接手的一方拿到的是从事件折出来的文字。两轮之间随时可以换。

- 换到一个外部 Agent。`ext_acp_thread` 记着这个会话在这个外部 Agent 那里的原生会话，以及它已经看过哪一轮为止。这一轮开始时，原生会话没有看过的轮次（第一次用它时是此前的全部）经 `transcript()` 取出，按预算选出一部分，渲染成一段文字，作为 `input.context` 落库，再与用户的输入一起交出去。从 Sokami 自己的 Agent 换过来、从另一个外部 Agent 换过来，是同一条路。
- 换回 Sokami 自己的 Agent。上下文的折叠遇到外部轮次时把它折成两条消息：用户的输入原样作为用户消息；外部 Agent 的回复正文和每次活动的一行结果合成一条助手消息，开头是一行固定的英文句子，写明这一轮由哪个外部 Agent 完成。不带思考，不带工具调用块。这是模型可见的输入，它的每个字来自会话事件（`user.message`、`executor.message`、`executor.activity_ended`）和 Host 源码里的固定句子，请求仍然能从事件重建。
- 选取的规则取自 T3 Code 的 portable handoff：是原文的选取，不是让模型写的摘要；短的会话全带，长的优先保留最近的问答、最初的请求和活动的结果；用户这一轮的输入永不截短；思考、工具调用的状态、附件不带。T3 Code 的预算默认 16 000 token；Sokami 的数值在实现时定，放在插件的配置里。被省略的部分在文字里写明省略了几轮。
- 原生会话接不上（程序换了版本、它的会话文件被清掉、程序没有声明接续的能力而进程已经关闭）时，开一个新的原生会话，把此前的全部轮次当作没看过，照上面的规则交接；`executor.input` 的 `detail` 里记着换了原生会话。用户不用做什么。
- 交接的文字是固定的英文模板加原文，模板在插件的源码里；写进事件之后就是事实。

分叉成新会话是另一件事。分叉会话（把一个会话到某一轮为止的记录复制成一个新会话）是通用的会话功能，排在 v0.2 之前单独交付（[路线图](../../../../docs/product/roadmap.md#版本顺序)），不属于这份提案。有了它，“分叉之后换执行者”不需要这份提案再做什么：新会话里选定的外部 Agent 没有看过任何一轮，照上面的规则交接。四种用法里“对比两边的做法”除了分叉还要两份互不干扰的工作副本，否则两个执行者改的是同一个文件夹；这不在提案里。

### 记录的边界

根规则不改。“模型能看到的，一定有记录”约束的是 Sokami 发出的模型请求；外部轮次里 Sokami 不发模型请求，它运行的是一个外部程序。这与 v0.2 里自己的 Agent 用命令工具运行 `codex exec` 是同一种情形：那条命令自己会去请求模型，没有人认为它违反这条规则。

| 内容 | 谁决定 | Sokami 记录什么 |
|---|---|---|
| 用户的输入；交给外部 Agent 的历史、工作目录、模型、强度、权限档位 | Sokami | `user.message`、`executor.input`、`session.executor_changed` |
| 用户对确认的回答 | Sokami | 那次活动的最终状态和 `allowedBy` |
| 外部 Agent 的回复与活动 | 外部 Agent 报告，Sokami 保存副本 | `executor.message`、`executor.activity_started`、`executor.activity_ended` |
| 系统提示词、工具声明、历史的裁剪与压缩、工程规则和 MCP 的读取 | 外部 Agent | 不记录 |

- 交给外部程序的每一样输入都先成为事件，这一点与模型请求相同：不从“当前配置”里临时读出来直接交出去。
- 外部轮次的内容进入 Sokami 自己的模型请求时，规则照常适用：进入请求的文字来自事件。
- Sokami 不读、不解析外部 Agent 的会话文件；[产品定义](../../../../docs/product/overview.md#不做什么)的“不兼容其他 Agent 的会话格式”不变。
- 界面如实标明：每个外部轮次带着执行者的名称；一个会话第一次使用外部 Agent 时说明一次，它发给模型的内容、它的权限与隔离由它自己决定，Sokami 记录的是交给它的和它回报的。
- 实现时在[会话](../../../../docs/subsystems/sessions.md)里写一句这条规则管到哪里，根 `AGENTS.md` 不动。

### 确认与权限档位

外部 Agent 自己判断什么要问、自己执行。Sokami 做的是把它的问题送到用户面前，再把回答送回去。

- 执行者收到外部 Agent 的确认时发出 `request`；`sessions` 把它交给 `ctx.permissions` 的入口 `ask()`，生成一个[确认请求](2026-11-16-approvals-and-permissions.md#确认请求)。它与 Sokami 自己的确认请求是同一种全局对象，走同一组通知、同一个面板、同一个 `approval/respond`。
- 请求里的事实（命令原文与目录、文件路径，或一行说明）是外部 Agent 报告的，不是 Sokami 判定出来的；界面标明它来自哪个外部 Agent。可选的回答由外部 Agent 给出，Sokami 原样列出，拒绝的选项也在其中。
- “总是允许”这类范围由外部 Agent 自己记住，Sokami 不为它保存规则；`permissions_rule` 与本会话的授权只管 Sokami 自己的工具。

权限档位是三档：“需要时询问”“改文件不询问”“不询问”。前后两档与 Sokami 自己的 Agent 的[确认方式](2026-11-16-approvals-and-permissions.md#确认方式)同名同义；中间一档只在那个外部 Agent 有对应的方式时出现。新会话默认“需要时询问”。一档有两半：外部 Agent 自己处在哪种方式，和 Sokami 怎样回答它的询问。

- 插件有资料的程序（第一版是 Codex 与 Claude 的两个适配器）：资料里有一张表，把每一档对应到这个程序自己的方式。选了一档，插件把外部 Agent 切到对应的方式，它的询问照常送到用户面前。`codex-acp` 的 README 列出的方式是 `read-only`、`workspace-write`、`agent`、`agent-full-access`，另有确认与沙箱两个会话选项；哪一档对应哪一个，要对着真实的程序定，探针一步之前不写进规格。
- 没有资料的程序：Sokami 不知道它的各种方式是什么意思，不替它选。档位只决定 Sokami 怎样回答它的询问：“需要时询问”全部送到用户面前；“改文件不询问”自动允许种类是 `edit`、`delete`、`move` 的请求；“不询问”自动允许全部。它自己的方式照它报告的名称列在旁边，由用户选，界面写明这一档管的只是 Sokami 的回答。T3 Code 对注册表里的程序就是这样做的（[`providers-acp.md`](../../../../.references/t3code/docs/user/providers-acp.md)）。
- 档位放行的每一次都记在那次活动上（`allowedBy: "level"`），与用户点的分得开。
- [没有沙箱时的边界](2026-11-16-approvals-and-permissions.md#没有沙箱时的边界)那张表不适用于外部 Agent：它的隔离是它自己的。界面不把外部 Agent 的隔离说成 Sokami 的。

### 改动与重试

第一版只显示外部 Agent 报告的改动，不能在 Sokami 里撤销；外部轮次也没有“重试”。两样都不为它做。

- [改动记录](../../implemented/feature/2026-11-16-workbench-and-change-review.md#核心设计决策)靠 Sokami 的文件工具在写盘前后调用 `ctx.changes`；外部 Agent 自己写盘，Sokami 拿不到写之前的内容。外部 Agent 报告了路径和差异的改动显示在活动卡片上（ACP 的 `tool_call` 里 `diff` 类型的内容）；轮次末尾的改动卡片和“撤销”在外部轮次上没有，界面写明原因。撤销用用户自己的 Git。
- 这与 v0.2 留着的一个缺口是同一个：自己的 Agent 用命令造成的修改也不在改动记录里，补上它要在轮次的两端给工作区拍快照（T3 Code 用隐藏的 Git 引用做检查点，只读了它的文档）。哪天 Sokami 为自己的 Agent 做了快照，外部轮次的撤销随之就有；在那之前不单独为外部 Agent 做。v0.2 把 `changes` 写成规格之前，把“逐次写入时记录”与“轮次两端拍快照”放在一起比较一次，这是它自己的缺口要求的，与这份提案无关。
- 重试要求外部 Agent 把它自己的会话退回一轮。ACP 第 1 版没有这样的方法；第 2 版预览有分叉。第一版不接：`turn/retry` 对外部轮次以 `turn.retry_unsupported` 拒绝，界面不显示按钮。再发一条消息即可。

### 失败后的接续

- 外部轮次失败时 `turn.completed` 的 `error` 带原因。插件认出是额度或频率的限制时错误码是 `executor.usage_limit`，外部 Agent 给了重置时间就带上；认不出时是一般的失败，原文照样显示。
- 以失败或中断结束的最后一轮之后，输入区上方有“换成 … 继续”：列出 Sokami 自己的 Agent（会话选定的模型）和其余就绪的外部 Agent。点了之后把会话的执行者换成它，并把刚才那条用户输入作为新的一轮发出；接手的一方经交接看到失败的那一轮里已经完成的回复和活动。
- 不自动换。[产品定义](../../../../docs/product/overview.md#不做什么)的“不做模型的自动路由和回退”对执行者同样成立。
- 这个入口由插件的桌面部分注册在 `composer.notice`，所以反过来也有：自己的 Agent 的一轮失败（例如模型服务的额度用完）而有就绪的外部 Agent 时，同样可以换过去继续。

### 进程

- 一个 Sokami 会话在一个外部 Agent 那里是一个原生会话、一个进程。ACP 允许一条连接上开多个会话，T3 Code 对 Codex 也是一个进程服务全部会话；这里不这样做：结束一个停不下来的轮次要能结束进程树而不牵连别的会话，工作目录和环境也是进程级的。代价是每个会话在空闲关闭之后要重新握手。
- 连接在轮次结束后空闲 `idleCloseMs`（默认 300 000）就关闭，下一轮按原生会话的标识接续。程序没有声明接续的能力时，连接留到会话被删除或 Host 退出；之后再用就是新的原生会话加一次完整的交接。

Windows 上的四件事：

- 找到真正的可执行文件。用户配置的是命令名或路径，按 PATH 与 PATHEXT 解析。解析结果是 `.cmd`、`.bat`、`.ps1` 时不能不经外壳启动，而经外壳启动要自己处理引号。做法取自 T3 Code：npm 生成的垫片按它指向的包找到里面的程序直接启动；认不出的包装脚本经 `cmd.exe` 启动，参数逐个转义。PATH 上排在第一个的命令可以是用户自己写的包装脚本（2026-11-24 的开发机上 `codex` 就是），所以设置页显示解析出的真实路径，并允许直接填它。
- 环境变量。从 Host 的环境出发，去掉 Electron 与 Sokami 自己的变量（`ELECTRON_RUN_AS_NODE`、`SOKAMI_*`），去掉这个外部 Agent 的配置里没有写明的密钥类变量（程序的资料给出清单，例如 `OPENAI_API_KEY`、`CODEX_API_KEY`、`ANTHROPIC_API_KEY`），再叠上配置里的 `env`。后一条取自 T3 Code 的 provider 规则：环境里碰巧有一个 Key 时，外部 Agent 会不声不响地用到另一个账号上。
- 不弹出控制台窗口（`windowsHide`）。标准错误进 Host 日志，按日志的脱敏规则。
- 结束进程树。Windows 没有 POSIX 的进程组，`child.kill()` 只结束直接的子进程。先请外部 Agent 自己结束，超时后用 `taskkill /PID <pid> /T /F`（T3 Code 的做法）。

插件的协议与数据：

- 方法 `ext/acp/list`、`ext/acp/create`、`ext/acp/update`、`ext/acp/delete`：整表单提交，带修订号，与模型服务相同。
- 方法 `ext/acp/detect`：按各份资料里的命令名在 PATH 上找，返回找到的程序、真实路径、版本与建议的配置，不保存。方法 `ext/acp/check`：对一个已配置的外部 Agent 做被动的检查。方法 `ext/acp/options`：参数是 `agentId` 与工程，返回它报告的模型与强度、可用的权限档位；没有资料的程序另带它自己的方式。方法 `ext/acp/install`：把一份资料里写明的适配器装进插件的数据目录（[界面与流程](#界面与流程)）。
- 通知 `ext/acp/updated`、`ext/acp/removed`，发给所有已握手的连接。
- 表 `ext_acp_agent`：`id`（前缀 `agt`）、`program`（资料的标识，或 `custom`）、`name`、`command`、`args_json`、`env_json`、`enabled`、`revision`、时间。表 `ext_acp_thread`：`session_id`、`agent_id`、`native_id`、`seen_turn_id`、时间；随会话或外部 Agent 的删除而删除。
- 检查是被动的：找到可执行文件，握手，读版本和登录状态。它不打开会话，不启动 MCP 服务，不触发登录。
- 对外部程序发来的不认识的通知和更新类型跳过并记一条 `debug` 日志，不报错：这些程序由用户自己升级，协议里会出现写成之后才有的东西。认识的消息结构不合时照常失败。

### 登录与条款

第一版用外部 Agent 自己的登录和配置。Sokami 不发起它们的登录流程，不保存它们的令牌。

- 检查的结果是没有登录时，设置页写明要在终端里运行什么（程序的资料给出，例如 `codex login`），并提供“重新检查”。ACP 的握手里程序会列出它的登录方式（`codex-acp` 列的是 ChatGPT 登录、API Key、客户端提供的自定义网关），第一版不调用；要不要提供应用内登录是产品取舍。
- 配置里的 `env` 第一版只放路径这类不是密钥的值，例如 Codex 的 `CODEX_HOME`、Claude 的 `CLAUDE_CONFIG_DIR`，用来指向另一套配置；界面这样说明。
- 登录状态只读“有没有登录”。外部 Agent 返回的账号信息（邮箱、套餐）不进日志，不进会话事件。
- 外部 Agent 自己发网络请求，发往它的厂商和它配置的服务。[产品原则](../../../../docs/product/overview.md#产品原则)第 6 条和[安全](../../../../docs/subsystems/security.md)的网络清单在实现时加上“用户启用的外部 Agent 自己发出的请求”。
- 把 Sokami 里配置的一个模型服务交给外部 Agent 用，不在第一版，之后做成一个单独的可选插件：它在启动子进程时把接口地址和 Key 交过去。两边都留着口子：`codex-acp` 接受环境变量里的 Key 和客户端提供的自定义网关（读自它的 README），CC Switch 给 Claude Code 写的是 `ANTHROPIC_BASE_URL` 与 `ANTHROPIC_AUTH_TOKEN`。它要求那个模型服务说这个 Agent 用的协议。

条款上各家不一样：

- ACP：公开的协议。官方 TypeScript SDK `@agentclientprotocol/sdk` 和两个适配器都是 Apache-2.0。Sokami 是协议的客户端一方；另一端是什么程序、它怎样登录、受什么条款约束，由那个程序和它的厂商决定。
- Codex：`@openai/codex` 是 Apache-2.0。`codex-acp` 用的 `app-server`，官方文档把它定位为“the interface Codex uses to power rich clients”，并写着“Use it when you want a deep integration inside your own product”（2026-11-24 读）。用 ChatGPT 订阅登录的 Codex 被第三方界面驱动有没有限制，没有读它的服务条款，没有核对。
- Claude：Claude Agent SDK 的官方概述（2026-11-24 读）有一条说明，原文是：

  > Unless previously approved, Anthropic does not allow third party developers to offer claude.ai login or rate limits for their products, including agents built on the Claude Agent SDK. Use the API key authentication methods described in the Quickstart instead.

  同一页规定了名称：可以叫“Claude Agent”“Claude”或“{产品名} Powered by Claude”，不可以叫“Claude Code”，也不能用它的视觉元素。适配器 `claude-agent-acp` 建在这个 SDK 上；Sokami 自己不包含这个 SDK，它启动的是用户装的适配器。这种安排下那条说明对 Sokami 是否适用，没有读到答案。所以 Sokami 不提供 Claude 的登录入口，文档和界面不推荐用订阅登录来运行它，也不把经适配器运行说成绕开那条说明的办法；界面上用这个程序自己报告的名称（注册表里它叫“Claude Agent”）。用 API Key 运行是那条说明写明可以用的方式。公开发布时对订阅登录取什么态度，是项目所有者要定的（[当前状态](../../../../docs/STATUS.md#等项目所有者回答)）。

### 界面与流程

桌面前端要改版，这里只写流程和状态，不写布局。

- 发现与添加。用户打开设置的“Agent”页或选择器里的“添加 Agent…”时才探测。找到的列出名称、版本和真实路径，用户点“添加”才保存。也可以手动添加：填命令、参数、环境变量，任何说 ACP 的程序都行。Sokami 不在后台扫描，也不自动添加。
- 装适配器。找到了 Codex 或 Claude Code 本身而没有找到它的适配器时，照样列出它，给两条路。一条是自己装：写明要装哪个包、运行哪条命令，装好后点“重新检查”。另一条是点“安装”：插件把资料里写明的那个确切版本装进自己的数据目录。安装之前显示包名、版本和来源；安装中显示进度，可以取消；失败时显示原因，自己装的那条路仍然在。装好的版本不自动更新，资料里的版本变了时由用户点更新。
- 状态。每个外部 Agent 一行，状态是五种之一：就绪（带版本）、没有找到程序、没有登录（带要运行的命令）、版本不支持（带原因）、检查失败（带原因）。检查进行中显示进行中，不显示上一次的结果。
- 选择。输入区的执行者选择把“Sokami”（后面是当前的模型）和就绪的外部 Agent 列在一起。选了外部 Agent 之后，旁边出现它报告的模型、强度和权限档位，读的时候有等待状态，读不出时说明原因并可以重试。会话不属于工程时外部 Agent 不可选，并说明要先选工程。
- 换执行者之后的第一轮。用户消息下方有一行“已把此前的对话交给 Codex”，写明带了几轮、省略了几轮，可以展开看交过去的文字。它读的是 `executor.input`。
- 运行中。回复流式显示；每次活动一行，命令带输出的末尾，编辑带差异；外部 Agent 要确认时，那一行、轮次状态和侧栏会话行显示“等待确认”，与 v0.2 的设计相同。按停止后显示“正在停止…”，直到外部 Agent 报告结束。
- 失败与恢复。程序不见了或没有登录：这一轮失败，写明原因和要运行的命令，修好后再发一条即可。进程中途退出：已经落库的条目都在，这一轮失败，下一条消息重新连接并接续。额度用完：写明原因和重置时间（有的话）。这几种之后都有“换成 … 继续”。
- 没有的功能不出现：外部轮次上没有“重试”和“撤销改动”，不显示成置灰而不说明的按钮。

### 顺序

排在 v0.5 之后。那时 v0.2 的确认请求、v0.5 的外部插件机制和分叉会话都已经有了，按下面的顺序做：

1. 探针。两个适配器的被动握手（空的配置目录，不涉及账号）；再用项目所有者登录的 Codex 经 `codex-acp` 跑一个真实的只读轮次，录下完整的消息流作为第一份回放样本。确认[风险](#风险)里标了“没有验证”的各条，定下权限档位在 Codex 与 Claude 上各对应什么方式。
2. 只读的外部轮次。`sessions` 的扩展点，插件的 Host 与桌面两部分。外部 Agent 处在它只读的方式，Sokami 拒绝它发来的每一个确认。用户能在工程里向 Codex 提问，看到它读了什么、搜了什么。
3. 换执行者与交接，两个方向。
4. 确认与写入。用 v0.2 的确认请求（Host `permissions` 的全局对象与桌面的面板）。到这一步外部 Agent 可以在 Sokami 里改文件、运行命令。
5. 适配器的一键安装。前四步里适配器由用户照写明的命令自己装。

Host 部分用回放样本和真实的程序验证。每一步做完，插件都处在可以安装使用的状态。

之后按需要各自单独提出：把 Sokami 的模型服务交给外部 Agent 的可选插件；作为 Sokami 自己的 Agent 的子 Agent 被委派（[子 Agent](2026-11-16-subagents.md) 的委派工具指向同一个执行者）；某一家的专用对接。

不做：轮次运行中插入消息、计划、图片与附件、应用内登录、自动更新外部程序、用量与额度的显示、ACP 注册表的在线目录、向外部 Agent 注入 Sokami 的工具或 MCP 服务、撤销与重试。

## 参考实现

路径相对 `.references/`。只列实际打开核对过的文件。T3 Code 是提交 `ac3af66f`，Codex 是 `ee344ca9`，DSH 是 `39163dd3`，Pi 是 `7cc21c24`，CC Switch 是 `3b8e5f3f`。

### T3 Code

- `t3code/docs/internals/03_providers.md`（通读）：provider 的规则。本提案采用的：只暴露真有的能力；健康检查保持被动；去掉实例没有配置的环境凭据；对不是自家的 Agent 严格按 ACP，共用的适配器里不写按程序名的特例；额度与频率的限制归成单独的一类错误，带重置时间；适配器的测试用从真实程序录下的回放。它还有一条“不用自动回答确认来模拟没有的权限方式”，而用户文档写着对注册表里的程序按会话的权限方式回答确认（下一条）；两处怎样并存没有追到代码。
- `t3code/docs/user/providers-acp.md`（通读）：注册表里的程序与本地的 ACP 命令怎样添加（DSH 是命令 `dsh`、参数 `--profile` 与 `acp`）；它专门支持的几家不出现在注册表的列表里；注册表里的程序由 T3 Code 下载到自己的目录；确认按会话的权限方式回答，读文件和搜索从不等确认；程序不能退回自己的会话时，回退之后的下一轮开一个新的原生会话并把保留的对话交过去。
- `t3code/docs/user/portable-handoffs.md`（通读）、`t3code/apps/server/src/orchestration-v2/ContextHandoffDelivery.ts`（通读）：换 provider 时的交接。按预算选取原文，不是摘要；适配器支持时把历史直接注入原生会话（Codex），否则拼在用户输入之前，格式是历史、一个空行、`User message:`、用户的输入；投递的状态落库，状态不明时换一个新的原生会话。`ContextHandoffService.ts`（622 行）只看了导出的名字。
- `t3code/docs/user/permission-modes.md`（通读）、`CodexAdapterV2.ts` 的 `codexRuntimeModeTurnDefaults`（通读这个函数）：四档权限方式，按会话选，provider 没有的档退回最保守的一档。Codex 上的对应：最保守的一档是确认策略 `untrusted` 加只读沙箱；改文件不问的一档是 `on-request` 加工作区可写；自动审查的一档在此之上把审查者换成 `auto_review`；完全访问是不发沙箱类的确认加 `dangerFullAccess`。
- `t3code/docs/user/providers-codex.md`、`providers-claude.md`、`install.md` 的 Providers 一节（读过）：一个程序可以配多个实例，各有自己的环境变量与启动参数，密钥类的可以标成敏感；T3 Code 用的是用户装好的程序和它已有的登录。
- `t3code/packages/provider-core/src/server/ProviderAdapter.ts`（903 行，通读）：适配器的契约。事件是一个联合，轮次以一个终结事件结束（`completed`、`interrupted`、`cancelled`，或带原因的 `failed`）。`ExecutorEvent` 是它的子集。
- `t3code/packages/effect-acp/src/_generated/meta.gen.ts`、`schema-v1.gen.ts`、`t3code/packages/effect-acp/scripts/generate.ts`（检索）：ACP 的方法名、`session/update` 的种类、`ToolKind`、`ToolCallStatus`、`PermissionOptionKind`、`StopReason`。第 2 版的类型取自上游的 `schema-v2.0.0-alpha.3`，方法表里有 `session/fork`、`session/resume`、`session/list`、`session/set_config_option`、`auth/login`，没有第 1 版里 Agent 请客户端读写文件的 `fs/*`。
- `t3code/packages/provider-acp-registry/`（看了文件清单，检索了 `AcpRegistrySupport.ts`）：注册表的地址是 `https://cdn.agentclientprotocol.com/registry/v1/latest/registry.json`；`npx`、`uvx` 的包必须带确切的版本；Claude、Copilot、OpenCode、Kimi 等各有一个文件处理这一家的差别。
- `t3code/apps/server/src/orchestration-v2/Adapters/CodexAdapterV2.ts`（9 474 行；读了启动进程和分拣帧的两段，其余是检索）、`ClaudeAdapterV2.ts`（15 495 行；读了第 2550 到 2700 行和若干处检索）：两家的原生适配器。Codex 报告“already has an active writer”时提示用户这个会话正在另一个 Codex 客户端里打开。
- `t3code/packages/shared/src/shell.ts` 的 `resolveSpawnCommand`（通读这个函数）、`t3code/apps/server/src/provider/Drivers/ClaudeExecutable.ts`（读了前 80 行）：Windows 上把 `.cmd`、`.bat` 垫片解析成包里的程序；解析不出时拼成一条转义过的命令行交给外壳。`t3code/apps/server/src/process/SpawnWorker.ts`（读了结束进程的一段）：`taskkill /pid <pid> /T /F`，失败时至少结束直接的子进程。`t3code/packages/provider-core/src/server/processGroup.ts`（通读）：POSIX 上按进程组发信号。

### ACP 的注册表与两个适配器

2026-11-24 取自网络，没有检出到 `.references/`，没有运行。

- 注册表（上面的地址）：46 个条目。`codex-acp` 是 Codex，版本 2.10.0，以 `npx` 分发 `@agentclientprotocol/codex-acp`；`claude-acp` 是 Claude Agent，版本 0.110.0，有二进制和 `npx`（`@agentclientprotocol/claude-agent-acp`）两种分发，许可证一栏写的是 `proprietary`；`pi-acp` 是第三方维护的 Pi 适配器。DSH 不在注册表里。
- `@agentclientprotocol/codex-acp` 的 README（npm 上的 2.11.0）：它是标准输入输出上的 ACP 服务端，启动 Codex 的 App Server 并在两边翻译；登录方式有 ChatGPT、API Key（`CODEX_API_KEY` 或 `OPENAI_API_KEY`）和客户端提供的自定义网关；会话选项里有模型、强度、确认、沙箱；报告命令、文件改动、确认、MCP 工具调用、思考、计划、用量；包里自带兼容的 `@openai/codex`，`CODEX_PATH` 可以指向另一份；初始方式是 `read-only`、`workspace-write`、`agent`、`agent-full-access` 之一。
- `@agentclientprotocol/claude-agent-acp` 的 README（GitHub 的 `main`）：用官方的 Claude Agent SDK 实现 ACP 的 Agent 一方；独立的可执行文件里带着它运行的 Claude CLI，`CLAUDE_CODE_EXECUTABLE` 可以指向用户已有的那一份；同时提供第 1 版和第 2 版，第 2 版是预览，原文是“v2 is not frozen yet”。
- npm 注册表：`@agentclientprotocol/codex-acp` 2.11.0（依赖 `@openai/codex` ^0.171.0、`@agentclientprotocol/sdk` ~2.9.1）；`@agentclientprotocol/claude-agent-acp` 0.110.1（依赖 `@anthropic-ai/claude-agent-sdk` 0.3.330）；`@agentclientprotocol/sdk` 2.10.0。三个都是 Apache-2.0。`@zed-industries` 名下的 `codex-acp`、`claude-code-acp`、`claude-agent-acp` 已标为弃用，指向上面两个包。

### Codex

- `codex/codex-rs/app-server/README.md`（读了“Thread rollback”“Windows sandbox implementation selection”“Model provider configuration”三节）：`thread/rollback` 已从接口里移除，改用 `thread/revert`；自定义网关的认证可以是环境变量里的 Key。
- 协议本身是 Sokami 自己协议的来源，对照在[会话：与参考实现的对照](../../../../docs/subsystems/sessions.md#与参考实现的对照)。

### DSH、Pi、CC Switch

- `dsh/packages/acp/README.zh.md`（读过）：DSH 自带 ACP 服务端。
- `pi/packages/coding-agent/docs/rpc.md`（读过）、`t3code/packages/provider-pi/src/server/rpc.ts`（检索）：Pi 自己的方式是 `pi --mode rpc`，标准输入输出上每行一个 JSON。
- `cc-switch/src-tauri/src/`（检索）：它给 Claude Code 写 `ANTHROPIC_BASE_URL`、`ANTHROPIC_AUTH_TOKEN`，给 Codex 写 `model_providers` 与 `wire_api`。没有读它的写入逻辑。

### 本机实测

2026-11-24，Windows 11，脚本与输出在仓库之外（[材料位置](../../../../docs/STATUS.md#材料位置)）。实测的是 Codex 的 `app-server`，也就是 `codex-acp` 底下的那一层；ACP 这一层没有实测。

- 装着 `codex-cli` 0.162.1（npm 包 `@openai/codex`，同一天注册表上的最新版本是 0.172.0）和 `claude` 2.1.289。`claude` 只确认了装着，没有运行。PATH 上没有 `codex-acp`、`claude-agent-acp`，也没有 `dsh`、`gemini`、`opencode`、`pi`。
- PATH 上有三个 `codex`：第一个是用户自己的 `.cmd` 包装脚本，它转给一个 PowerShell 脚本；后两个是 npm 的垫片。原生程序在平台子包里：`node_modules/@openai/codex-win32-x64/vendor/x86_64-pc-windows-msvc/bin/codex.exe`。
- `codex app-server generate-json-schema --out <目录>` 导出 317 个文件：105 个客户端请求，84 个服务端通知，10 个服务端请求；确认策略是 `untrusted`、`on-request`、`never` 和一种细分的对象，沙箱是 `read-only`、`workspace-write`、`danger-full-access`。
- 握手探针，Node 24.22.2 与 Electron 45.3.2 内嵌的 Node（`ELECTRON_RUN_AS_NODE=1`）各一次，用一个空的 `CODEX_HOME`，没有打开会话、没有发起轮次：`spawn(codex.exe, ["app-server"], { shell: false })` 成功；`initialize` 在 529 ms、462 ms 时答复；`account/read` 返回 `account: null`、`requiresOpenaiAuth: true`；握手之后收到一条没有请求过的通知；关闭标准输入后进程在 58 ms、46 ms 内以退出码 0 结束；标准错误没有输出。

### 官方文档

2026-11-24 读。

- Claude Agent SDK 概述（`https://code.claude.com/docs/en/agent-sdk/overview`）：SDK 是“A library that runs the Claude Code binary”；关于第三方产品的登录与名称的说明，见[登录与条款](#登录与条款)。
- Codex app-server（`https://learn.chatgpt.com/docs/app-server`）：定位、默认的传输是标准输入输出上每行一个 JSON。

## 对当前版本的要求

v0.1 的代码不需要为它改动或预留。已经合用的：条目的 `type` 是开放的联合，桌面的 `conversation.item` 按条目类型分发，不认识的类型显示成占位；输入区已有 `composer.controls` 与 `composer.notice` 两个插槽；Host 与界面之间只有协议；轮次与条目的通知不区分内容是谁产生的。

v0.2 的提案写成规格时照下面两条做，外部 Agent 之后就能直接用上：

- [确认请求](2026-11-16-approvals-and-permissions.md#确认请求)不绑定工具调用。`Approval` 现在固定带 `stepId`、`callId`、`toolName`，回答是“允许第几项”或“拒绝”。改成：来源是带标签的联合（Sokami 的工具调用，或一个轮次执行者）；可选的回答是 Host 给出的一个列表，每项带种类，拒绝的选项也在列表里，回答是下标；`ApprovalItem` 留出只有一行说明的一种。
- 结束进程树、解析可执行文件的代码放 `packages/`，不写在 `tool-shell` 里面。

## 曾考虑的替代方案

**先为 Codex、Claude 各写专用的驱动，ACP 排在后面。** 这是这份提案的上一稿：Codex 的协议与 Sokami 自己的协议最近，能力也最全。放弃的理由在[先做 ACP](#先做-acp)：三份对接代码各跟着一家的版本走，是这项能力里最大的一笔维护成本，而它只是一个插件；`codex-acp` 已经在做 Codex 那一份翻译。

**`sessions` 依赖外部 Agent 的插件，会话创建时定下执行者，之后不能换。** 也是上一稿。依赖方向反了：核心的会话插件要认识一个可选的能力。不能换则是因为当时认为两边的历史无法互相翻译；T3 Code 的做法说明不需要翻译，交接的是原文的选取，而两边的原文都在 Sokami 的事件里。

**改写根规则，为外部 Agent 开一个例外。** 上一稿打算把“模型能看到的，一定有记录”改成分两种情况的写法。不需要：规则约束的本来就是 Sokami 发出的模型请求。为一个可选的插件去改根规则，正是“为它牺牲自身”。

**插件自带一套会话，完全不碰 `sessions`。** 核心一行不改。但会话列表、标题、改名、删除、草稿、通知、重开后的补记都要再做一遍，界面上是并排的两套东西，也没法在一个会话里换执行者。它省下的是一个有边界的扩展点，付出的是产品。

**只做成 Sokami 自己的 Agent 的一个工具，由模型决定什么时候委派。** 用的全是 v0.2 已有的扩展点。但每一轮都要先经过 Sokami 自己的模型，用不上“订阅额度用完之后换一边接着干”，也不是用户直接与那个 Agent 对话。它作为同一个执行者的另一种用法留到以后。

**把外部 Agent 注册成 `ctx.models` 的适配器。** 现成的扩展点，不用改 `sessions`。适配器是一次请求一条流：`sessions` 会照常为它构建历史、记录 `step.started`，而外部 Agent 自己还有一份历史，同一段对话就有了两个互不相同的上下文；工具活动和确认在流事件里没有位置；“请求能从事件重建”在这里是假的。

**在伪终端里运行 CLI，解析屏幕上的输出。** 不需要对方提供任何接口。输出是给人看的，没有结构，随版本变；确认只能靠模拟按键。

**以外部 Agent 的会话文件为准，Sokami 不保存副本。** 没有两份记录不一致的问题。但会话列表、重开、以后的历史搜索都要先启动那个程序才能显示内容；它被卸载、换了账号或清了目录，Sokami 里的会话就空了；换执行者时也没有可以交接的原文。

**一个外部 Agent 一个进程，服务它的全部会话。** 省内存，也省掉每个会话的握手。停不下来的轮次只能靠结束进程解决，共享进程会牵连别的会话；工作目录和环境是进程级的。之后有数据说明代价太大时再改。

## 验收标准

按[顺序](#顺序)的各步。

- 探针之后：仓库里有一份经 `codex-acp` 从真实的 Codex 录下的只读轮次的消息流，插件的测试用它，不用手写的帧；[风险](#风险)里标了“没有验证”的各条有了结论；权限档位的对应表里填的是实测的取值。
- 没有装这个插件时应用照常启动；`sessions` 已有的测试不用改就通过；一个没有外部轮次的会话，装着插件与没装时记下的 `step.started` 相同。
- 插件经外部插件机制安装、停用、卸载；卸载并勾选删除数据之后，库里没有 `ext_acp_` 开头的表。
- 在一台装有 `codex-acp` 并已登录 Codex 的 Windows 上，设置的“Agent”页探测到它，显示版本和真实路径。只装了 `codex` 而没有适配器时，列出 Codex，写明要装的包和命令，并有“安装”；没有点“安装”时应用没有下载任何东西。点了之后，插件的数据目录里是资料写明的那个版本，“重新检查”通过。
- 会话里选 Codex，发一条要读文件的消息：回复流式显示，读文件和搜索各显示成一行活动；会话事件依次是 `turn.started`（带 `executor`）、`user.message`、`executor.input`、若干 `executor.message` 与成对的活动事件、`turn.completed`。
- 回复途中按停止：`turn/interrupt` 返回时轮次是“已停止”，外部 Agent 那边这一轮已经结束；再发一条消息能继续。
- 关掉应用再打开：历史都在；再发一条，Codex 记得上一轮说过的内容。
- 轮次运行中强行结束 Host：系统里没有留下这个会话的子进程和它启动的命令；重开后这一轮是“已中断”，开始过而没有结束的活动显示“结果未知”。
- 换执行者：先由自己的 Agent 谈两轮，换成 Codex 问刚才定了什么，它答得出，`executor.input` 的 `context` 里是那两轮的原文；再换回自己的 Agent 问 Codex 刚才做了什么，它答得出，这一步的模型请求能从事件重建。
- 一轮失败之后（程序不见了、没有登录、额度用完）：原因写明；输入区上方有“换成 … 继续”，点了之后接手的一方接着做；没有点时什么都不发生。
- 第 4 步：默认的档位下 Codex 要运行命令时确认面板出现，写明命令和它来自 Codex；允许后命令运行、输出显示；拒绝后那次活动是“已拒绝”，轮次继续。换成“不询问”后面板不出现，活动上标着由档位放行。
- 用一个没有资料的 ACP 程序（DSH 的 `dsh --profile acp`）走通只读的轮次和交接；它自己的方式照原名列出。
- 界面上每个外部轮次都带着执行者的名称；外部轮次上没有“重试”和“撤销改动”。

## 风险

- 协议和适配器都在变，版本由用户决定。ACP 第 2 版还在预览；两个适配器更新很快（同一天注册表里的 `codex-acp` 是 2.10.0，npm 上已是 2.11.0）；`codex-acp` 底下的 `app-server` 标着 `[experimental]`。握手时读版本，回放样本按版本录；即使这样，用户升级之后也可能先坏掉，再等 Sokami 跟上。
- 长期的代价是那条“每个会话功能写明它在外部轮次上的表现”。“默认没有”守不住的时候，这项能力就在侵蚀主线。
- 交接是有损的。接手的一方只看到正文和每次活动的一行结果，长会话还要按预算省略；它够不够用没有验证，探针和第 3 步要拿真实的任务试。
- 两套权限并存。用户可能以为外部轮次也受 Sokami 自己的确认规则约束。对没有资料的程序，档位只管 Sokami 怎样回答，管不了它问不问；这句话写得不够显眼就是事故。
- 额度用完能不能认出来、有没有重置时间，取决于适配器，没有验证。认不出时它只是一次一般的失败。
- 条款。Claude 的限制见[登录与条款](#登录与条款)。Codex 的订阅登录被第三方界面驱动有没有限制，没有核对。
- 体量。T3 Code 的 ACP 两个包合起来约 17 700 行（不含测试），两家的原生适配器各是一万行上下。本提案靠只做第 1 版协议、窄的事件集合、封闭的活动种类和验收标准把第一版压小；压不住的时候，这个插件的维护成本会超过它带来的东西。
- 记录不完整，有意放弃：外部 Agent 发给模型的内容不在 Sokami 里，重建不了它的请求；它自己压缩了历史 Sokami 不知道；Host 意外结束后两边的记录不一致，不对账。
- 改动不能撤销、外部轮次不能重试，有意放弃。
- 没有验证的进程行为，探针一步要确认：适配器是 Node 程序，从 Host 所在的 `utilityProcess` 启动它和它再启动的 Codex，停止与结束时整棵进程树的表现；轮次或命令运行中关闭标准输入时各层是否结束、命令是否留下；`taskkill /T` 结束不了已经脱离父进程的孙进程；Windows 上 Codex 的沙箱没有准备好时，只读方式下的命令怎样处理。
- 同一个 Codex 会话被两个客户端同时打开会冲突。Sokami 建的会话在 Codex 自己的客户端里也看得到，用户可能在那边接着用。
- 账号信息。读登录状态时程序会返回邮箱和套餐；插件只取“有没有登录”，漏进日志就是隐私问题。
- 一键安装意味着插件下载并运行第三方的代码。来源限定为程序资料里写明的包与确切版本。怎样取（ACP 注册表里的二进制分发，还是用户机器上的 npm）、怎样校验都没有定，开始做时读 T3 Code 的 [`provider-acp-registry`](../../../../.references/t3code/packages/provider-acp-registry) 之后定；下载的地址要进[安全](../../../../docs/subsystems/security.md)的网络清单。
