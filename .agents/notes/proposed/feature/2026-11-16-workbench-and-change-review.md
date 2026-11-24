# Agent Note: 工作台与改动审查

Status: proposed

## 问题

v0.2 的 Agent 会改文件。用户需要知道一轮改了什么、能把它撤回去，并且撤销不能冲掉自己后来的修改。v0.3 要在同一个窗口里看文件、做小改、开终端、看 Git 状态、预览网页。v0.4 起关掉窗口后任务还要能继续。

需要定下来的事：一轮的改动用什么记录（快照、差异还是依赖 Git）；撤销怎么做、与用户手工修改冲突时怎么办；Git 集成到多深；文件树、编辑器、终端、预览各归哪个插件、数据归谁；窗口关闭后 Host 是否继续运行；旧研究稿选的 CodeMirror 6、xterm.js、node-pty 是否仍然合适，哪些现在不必定。

旧研究稿（`docs/research/2026-11-initial-research.md` 的“工作台与日常流程”一章）给出的是一张完整工作台的愿景：文档服务、持久草稿、三方合并、按块暂存、任务树的暂停。本记录按版本把它切开，逐条重评。

## 提案

三个决定：

1. 一轮的改动由 Host 自己记录：文件工具每次写入之前和之后的整文件内容，按会话保存在工程之外。不依赖 Git：工程不一定是仓库，机器上不一定有 git，提交之后记录也不能消失。记录只覆盖文件工具的写入，命令对文件的修改不在其中，界面如实说明。
2. 撤销是把文件恢复成那一轮之前的内容，前提是文件此刻的内容与那一轮写完时相同。不同就是冲突：不写文件，告诉用户。撤销之后模型经一条上下文消息得知。
3. 工作台是主区右边的一个内容区，里面是标签页。v0.2 只有“审查”一种标签页；v0.3 的文件、终端、Git、预览各是一种，各由一对 Host 插件与桌面插件负责。进程和数据都归 Host，界面只是镜像。

### 插件与归属

| 单元 | 版本 | 拥有什么 |
|---|---|---|
| Host `changes`（新） | v0.2 | 改动记录的表与内容文件、差异计算、撤销与恢复、`changes` 上下文来源 |
| Host `tool-files` | v0.2 | 写入前后调用 `ctx.changes` |
| 桌面 `shell` | v0.2 | 主区右边的内容区：插槽 `workbench.aside`、宽度、窄窗时的浮层 |
| 桌面 `panel`（新） | v0.2 | 内容区里的标签页：`ctx.panel`，标签页种类的注册、打开、关闭、恢复 |
| 桌面 `changes`（新） | v0.2 | 轮次末尾的改动卡片、审查标签页 |
| 桌面 `conversation` | v0.2 | 插槽 `conversation.turn.footer` |
| Host `workspace`、桌面 `files`（新） | v0.3 | 目录列表、文件读写、目录监听、文件名搜索；文件树、文件标签页 |
| Host `terminals`、桌面 `terminal`（新） | v0.3 | PTY 进程与输出缓冲；终端标签页 |
| Host `git`、桌面 `git`（新） | v0.3 | git 命令的调用与解析；状态、差异、暂存、提交 |
| 桌面 `preview`（新） | v0.3 | 预览标签页 |
| `apps/desktop` | v0.4 | 托盘、关窗行为 |

### 改动记录（v0.2）

```sql
CREATE TABLE changes_file (
  session_id   TEXT NOT NULL,
  turn_id      TEXT NOT NULL,
  path         TEXT NOT NULL,     -- 绝对路径，fs.realpath 的结果，正斜杠
  before_hash  TEXT,              -- 这一轮第一次写它之前的内容的 SHA-256；NULL：之前不存在
  after_hash   TEXT,              -- 这一轮最后一次写完的内容的 SHA-256；NULL：没有记下（见下）
  before_size  INTEGER,
  after_size   INTEGER,
  stored       INTEGER NOT NULL,  -- 1：两侧内容都已保存，可以对比和撤销
  additions    INTEGER,           -- 行数；没有保存或是二进制时为 NULL
  deletions    INTEGER,
  state        TEXT NOT NULL CHECK (state IN ('applied', 'reverted')),
  updated_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, turn_id, path)
) STRICT;

CREATE TABLE changes_action (
  session_id   TEXT NOT NULL,
  seq          INTEGER NOT NULL,  -- 会话内从 1 递增
  turn_id      TEXT NOT NULL,
  action       TEXT NOT NULL CHECK (action IN ('undo', 'redo')),
  paths_json   TEXT NOT NULL,     -- 实际改写了的文件
  created_at   INTEGER NOT NULL,
  PRIMARY KEY (session_id, seq)
) STRICT;
```

- 内容文件在 `data/changes/<会话 ID>/<SHA-256>`，按内容寻址：上一轮写完的内容就是下一轮开始前的内容，只存一份。存的是原始字节，编码、BOM、换行符原样保留。
- 一行是一个轮次对一个文件的净变化：`before` 取这一轮第一次写入之前，`after` 取最后一次写入之后。同一轮里对同一个文件的多次编辑合成一行；每次调用各自的差异仍在工具卡片的 `meta.diff` 里。净变化为空（两个摘要相同）的行不列出。
- 单侧超过 `maxFileBytes`（配置，默认 2 097 152）的文件、会话的内容文件合计超过 `maxSessionBytes`（默认 268 435 456）之后的文件：有行，`stored` 为 0，没有内容文件，不能对比和撤销，界面写明原因。
- 删除会话时删掉它的行和目录。`sessions` 为此在删除提交之后发一个进程内事件 `sessions/removed`（`resources` 也用它）；启动时清理没有对应会话的目录。
- 路径在 Windows 上用 `fs.realpath` 给出的实际大小写（实现时确认它对盘符和各级目录都成立）。

```ts
// 示意
interface ChangesService {
  begin(input: { sessionId: SessionId; turnId: TurnId; path: string; before: Uint8Array | null }): Promise<ChangeTicket>;
  list(sessionId: SessionId, turnId: TurnId): TurnChanges;
  diff(sessionId: SessionId, turnId: TurnId, path: string, signal: AbortSignal): Promise<FileDiff>;
  undo(sessionId: SessionId, turnId: TurnId, paths?: string[]): Promise<ChangeActionResult>;
  redo(sessionId: SessionId, turnId: TurnId, paths?: string[]): Promise<ChangeActionResult>;
}
interface ChangeTicket { commit(after: Uint8Array): Promise<void>; abort(): Promise<void> }

interface ChangedFile {
  path: string; display: string;            // display：工程内是相对路径，否则是绝对路径
  status: "added" | "modified";
  additions?: number; deletions?: number;
  stored: boolean; unstoredReason?: "oversized" | "budget" | "incomplete";
  binary?: true;
  state: "applied" | "reverted";
}
interface TurnChanges { files: ChangedFile[]; additions: number; deletions: number; shellCalls: number }
type FileDiff =
  | { kind: "text"; before: boolean; after: boolean; hunks: DiffHunk[]; coarse: boolean }
  | { kind: "binary" } | { kind: "unavailable"; reason: "oversized" | "budget" | "incomplete" };
interface DiffHunk { oldStart: number; oldLines: number; newStart: number; newLines: number; lines: string[] }  // 每行带 +、- 或空格
interface ChangeActionResult { results: { path: string; outcome: "done" | "conflict" | "unavailable" }[] }
```

- `tool-files` 的 `write` 与 `edit` 在写盘之前调用 `begin()`（它们为了生成 `meta.diff` 本来就读了原内容），写盘成功后 `commit()`，写盘失败时 `abort()`。`begin()` 保存 `before` 的内容文件并插入或找到那一行；它失败时这次调用以 `changes.record_failed` 失败，文件没有被写。所以不存在“写了却没有撤销依据”的写入。
- `commit()` 失败（内容文件写不进去）时这一行 `stored` 置 0、`after_hash` 为空，记 `error` 日志；工具调用仍然成功，因为文件确实已经写了。`begin()` 之后 Host 意外结束的行同样没有 `after_hash`，原因显示为 `incomplete`。
- `shellCalls` 是这一轮里 `shell` 工具的调用数，由 `changes` 从会话内容读出。它大于 0 时界面加一句“这一轮还运行了命令，命令对文件的修改不在此列”。
- 差异在请求时由两份内容文件算出，三行上下文；含 NUL 字节的一侧算二进制；逐行比较超过 `diffTimeoutMs`（默认 100）时退化成整文件替换并置 `coarse`（DSH 与 Codex 的同一个做法）。差异库与 `tool-files` 生成 `meta.diff` 用的是同一个，选型未核对，实现前确认。

协议：

| 方法 | 参数 | 返回 | `data.code` |
|---|---|---|---|
| `changes/list` | `{ sessionId, turnId }` | `TurnChanges` | `session.not_found` |
| `changes/diff` | `{ sessionId, turnId, path }` | `FileDiff` | `session.not_found`、`changes.not_found` |
| `changes/undo`、`changes/redo` | `{ sessionId, turnId, paths? }` | `ChangeActionResult` | `session.not_found`、`changes.turn_running` |

通知 `changes/updated`（按会话的主题，载荷 `{ sessionId, turnId }`）：一次工具调用的 `commit()` 之后、撤销或恢复之后发出。订阅会话的界面收到后重新 `changes/list`。

### 撤销与恢复（v0.2）

对每个选中的文件（缺省是这一轮的全部文件），在一个串行的队列里：

1. 行的 `stored` 为 0：`unavailable`。
2. 读文件此刻的内容并算摘要。撤销要求行是 `applied` 且摘要等于 `after_hash`；恢复要求行是 `reverted` 且文件的状态等于 `before`（摘要相同，或 `before_hash` 为空而文件不存在）。不满足：`conflict`，文件不动。
3. 撤销写回 `before` 的内容，`before_hash` 为空时删除文件（不删目录）；恢复写回 `after` 的内容。写入是同目录下的临时文件加重命名。
4. 改 `state`。全部文件处理完后，实际改写了文件时追加一条 `changes_action`，发 `changes/updated`。

- 会话有运行中的轮次时拒绝（`changes.turn_running`）：Agent 正在写同一批文件。
- 顺序由摘要的检查自然保证：后面的轮次改过同一个文件时，前面那一轮的撤销是 `conflict`，要先撤销后面的。用户在编辑器里改过、命令改过、切过分支，同样是 `conflict`。
- 冲突时不提供“仍然撤销”，也不做合并：界面列出冲突的文件，给出“打开文件”和“查看这一轮的差异”，由用户自己处理。三方合并等 v0.3 的编辑器有了使用场景再评估。
- 撤销不改会话事件，对话记录里那一轮照旧显示，它的工具结果仍在模型的上下文里。模型经上下文来源得知：`changes` 注册 `changes` 来源（`order` 20，机制见[上下文与压缩](2026-11-16-context-and-compaction.md#上下文来源)），`state` 是 `{ lastSeq }`；有新的 `changes_action` 时给出一条消息，列出被用户恢复成修改之前内容的文件和被重新应用的文件，并要求“需要时重新读取，不要假设之前的修改还在”。`full` 为真时列出此刻处于 `reverted` 的全部文件（至多 100 个）。
- 撤销是用户的操作，写的是工具已经被允许写过的路径，不经过[确认与权限](2026-11-16-approvals-and-permissions.md)。

### 内容区与标签页（v0.2）

- `shell` 在主区右边增加内容区，声明单个插槽 `workbench.aside`。宽度默认 480px，可调，存成 `view.shell.asideWidth`；主区不窄于 432px（v0.1 内容列的最小宽度），内容区最窄 320px。窗口不足 900px 时内容区以浮层盖住主区，带“返回对话”。`ctx.shell` 增加 `asideVisible` 与 `showAside(visible)`；没有标签页时内容区不显示。
- `panel` 往 `workbench.aside` 注册，提供 `ctx.panel`：

```ts
// 示意
interface PanelService {
  registerKind(kind: { kind: string; title(params: JsonObject): string; icon: IconName; component: ComponentType<{ params: JsonObject }> }): () => void;
  open(tab: { kind: string; key: string; params: JsonObject }): void;   // kind 与 key 相同的标签页已存在时切到它
  close(kind: string, key: string): void;
}
```

- 标签页按工程分组：每个工程一组，不属于工程的会话共用一组；切到另一个工程的会话时内容区换成那个工程的一组。布局（各组的标签页与当前项，`params` 序列化后不超过 2 KiB）存成 `view.panel.layout`，启动时恢复；种类没有注册者的标签页显示占位。工程被移除时删掉它的一组。
- 标签页只保存“打开了什么”，内容每次从 Host 读。标签页的种类自己决定关闭时要不要确认（未保存的文件、运行中的终端）。

审查与卡片：

- `conversation` 在每个已结束的轮次末尾声明有序列表插槽 `conversation.turn.footer`，props 是 `{ sessionId, turn }`。
- 桌面 `changes` 往里注册改动卡片：这一轮有改动时显示“改动了 N 个文件 +a −d”、前 5 个文件、“查看”与“撤销”（已撤销时是“恢复”）；有冲突的结果在卡片上逐个列出。
- “查看”打开种类为 `changes.review` 的标签页（`key` 是轮次 ID）：左边是文件列表，右边是所选文件的统一格式差异。差异的渲染是 `@sokami/ui-desktop` 的一个组合组件 `DiffView`（输入是 `DiffHunk[]`），工具卡片画 `meta.diff` 也用它。v0.2 不做语法高亮、并排视图和行内意见。
- 命令 `changes.undoLastTurn`（“撤销上一轮的改动”），可用条件：当前会话最后一个轮次已结束且有处于 `applied` 的改动。

### 文件（v0.3）

- Host `workspace` 提供工程目录的读写，GUI 专用：`workspace/list`（一层目录项）、`workspace/readFile`（文本、摘要、编码信息；超过 2 MiB 或不是文本时只给元数据）、`workspace/writeFile`（带 `baseHash`，磁盘上的内容与它不同时以 `workspace.conflict` 失败，不写）、`workspace/findFiles`（文件名搜索，用随应用分发的 ripgrep）、`workspace/watch` 与 `workspace/unwatch`（只监听已展开的目录的直接子项，变化经主题通知送达）。路径限制在工程路径之下。
- 文本的解码与写回（UTF-8、BOM、换行符的保留）此时有了第二个使用者，从 `tool-files` 移进 `packages/` 下的一个库。
- 桌面 `files`：文件树是 `panel` 的一种标签页，文件是另一种（`key` 是路径）。对话里的文件链接、改动卡片里的文件名都打开文件标签页。
- 编辑器用 CodeMirror 6，范围是“看文件与小改”：语法高亮、查找替换、跳到行、保存。没有语言服务，没有多光标之外的 IDE 功能。
- 未保存的内容只在标签页的内存里；关闭标签页、关窗时有未保存的内容要确认。保存冲突时显示磁盘版本与自己的版本，由用户选“覆盖”“放弃自己的修改”或另存，不做合并。
- 用户在这里的保存不进改动记录：记录回答的是“Agent 这一轮改了什么”。它只会让之后的撤销变成 `conflict`。

### 终端（v0.3）

- 终端是用户自己的交互式 shell，与 Agent 的 `shell` 工具无关：不经过确认，模型看不到它的内容。
- Host `terminals` 拥有 PTY 进程（node-pty 1.1.0，[探针](../../implemented/process/2026-11-16-toolchain.md)确认过它的预编译产物在 Electron 里直接可用）。方法：`terminal/create`（`{ projectId, cols, rows }`，工作目录是工程路径，可执行文件按 [`shell` 工具的解析顺序](2026-11-16-tools-and-agent-loop.md#命令执行)）、`terminal/write`、`terminal/resize`、`terminal/attach`、`terminal/close`、`terminal/list`。
- 输出经主题通知 `terminal/output`（`{ terminalId, offset, data }`）送达，Host 每 16ms 合并一次。Host 为每个终端保留最近 1 MiB 的原始输出；`terminal/attach` 返回这段缓冲和它的结束偏移，界面先回放缓冲，再从那个偏移接着收，所以刷新界面、关掉再打开标签页不丢输出也不重复输入。缓冲从中间截断时回放可能错乱（在 Host 上跑一个无界面的终端模拟器再序列化屏幕是替代做法，未核对）。
- 进程退出后终端保留到标签页关闭，显示退出码，不自动重启。关闭标签页结束整棵进程树；Host 退出时结束全部终端。一个工程至多 8 个终端。
- 桌面 `terminal` 用 xterm.js 渲染，颜色与字体取主题令牌。输出里的 `http://localhost:<端口>` 链接可以点开预览。

### Git（v0.3）

- Host `git` 调用系统的 `git` 可执行文件（从 `PATH` 解析，找不到时 Git 视图显示“未找到 Git”，其余功能不受影响）。不引入 Git 的库：行为要与用户在终端里看到的一致。每条命令带 `GIT_TERMINAL_PROMPT=0` 与 `GIT_OPTIONAL_LOCKS=0`，有超时和输出上限。
- v0.3 的深度：状态（分支、领先与落后、已暂存与未暂存的文件，解析 `git status --porcelain=v2 -z --branch`）、单个文件的差异（工作区对暂存区、暂存区对 `HEAD`）、按文件暂存与取消暂存、提交（填写说明）、丢弃一个文件的未暂存修改（确认后）。
- 不做：按块暂存、推送、拉取、分支与合并、储藏、历史。需要凭据和冲突处理的操作留给终端。Agent 要提交时用 `shell` 工具，受确认规则约束。
- 刷新不靠递归监听：窗口获得焦点、一个轮次结束、Git 视图里的操作完成、用户点“刷新”时重新读状态。
- “这一轮的改动”与“仓库当前的改动”是两件事，分开显示：前者来自改动记录，提交之后仍在；后者来自 Git，包括命令和用户自己的修改。

### 预览（v0.3）

- 预览标签页用 `<iframe>` 显示本机开发服务器的页面，地址只允许 `http://localhost:<端口>` 与 `http://127.0.0.1:<端口>`；带地址栏、刷新和“在浏览器中打开”。内容安全策略为此增加对应的 `frame-src`。
- 这是 v0.3 才需要定的选择。实现前用探针确认两件事：从 `sokami://app/` 的页面嵌入回环地址的 `http` 页面不被当作混合内容拦截；常见开发服务器（Vite、Next.js）不禁止被嵌入。不成立时改用主进程管理的 `WebContentsView`。
- 让 Agent 操作页面不属于预览，属于设备控制。

### 关窗与托盘（v0.4）

- 轮次与终端属于 Host，窗口关闭不停止它们，这在 [v0.1 的协议](../../../../docs/subsystems/protocol.md)里已经成立；v0.1 到 v0.3 关窗即退出，是主进程随后结束了 Host。
- v0.2 起：关窗时有运行中的轮次（v0.3 起加上运行中的终端）先确认，“停止并退出”或“取消”。
- v0.4：设置“关闭窗口时”，取值“退出应用”（默认）与“留在托盘”，设置键 `app.closeBehavior`（`"quit" | "tray"`）在 Host 的设置里，桌面 `native` 在启动和变化时经 preload 接口告诉主进程。留在托盘时窗口被销毁、Host 继续运行，托盘菜单有“打开 Sokami”与“退出”；再次打开是新建窗口，界面从 Host 重建，与刷新界面是同一条路径。“退出”始终走[退出流程](../../../../docs/subsystems/sessions.md#退出与重开)。
- 托盘图标、安装后是否随系统启动属于[分发](2026-11-16-distribution-and-external-plugins.md)。

### 旧研究稿各条结论的去向

| 旧结论 | 去向 | 理由 |
|---|---|---|
| 阅读、交办、审查、编辑、运行、Git 在同一个工程里，使用同一份工作副本 | 保留 | 内容区的标签页按工程分组，Host 的各服务都以工程路径为根 |
| 工作副本记录设备与执行环境；电脑与手机的目录分别登记并关联 | 推迟 | 属于 [Android](../architecture/2026-11-16-android.md) 与远程；桌面上工程就是一个本机目录 |
| 文件、审查、预览、终端可以并排、切换或停靠；布局插件决定位置 | 修改 | 一个内容区加标签页；并排与自由停靠没有使用者 |
| 业务状态由应用服务持有 | 保留 | 改动记录、终端进程、Git 状态都在 Host |
| 第一次使用：没有工程、没有模型时的引导 | 已在 v0.1 | 见桌面 `projects`、`models`、`composer` 的 README |
| 文档服务保存完整内容、基线、编码、BOM、换行 | 修改 | 不设文档服务：编码与换行的保留是一个库；基线就是读出时的摘要 |
| 同一文件在各窗口共享文档状态 | 推迟 | 只有一个窗口 |
| 选区交办保存文档身份、版本、范围与实际文本 | 推迟 | 需要附件与引用的设计；交给模型的实际文本进入用户消息即可重建 |
| 已有草稿而文件被改时进入合并 | 修改 | 保存时按 `baseHash` 发现冲突，由用户选择，不做合并 |
| 草稿由文档服务持久保存 | 推翻 | 编辑器的范围是小改；未保存的内容在关闭前确认。持久草稿等编辑成为主要用法再做 |
| 语言服务提供补全、跳转和诊断 | 推迟 | 不在 v0.3 的范围 |
| “本轮变化”是一轮期间工作副本的变化，标明 Agent 或人工 | 修改 | 只记录 Agent 经文件工具的写入；命令与人工的修改不在记录里，界面说明 |
| 当前改动来自 Git，历史轮次的对比来自保存的审查记录 | 保留 | 两者分开显示 |
| 历史审查保存两侧内容，重开应用后仍能查看 | 保留 | 内容文件按会话保存，随会话删除 |
| 行内意见绑定审查、文件、范围和内容版本，可交给 Agent | 推迟 | 审查视图先做只读；意见需要引用的设计 |
| 撤销选中的历史变化：反向应用，后来有修改时进入合并 | 修改 | 按文件恢复，内容不符就是冲突、不写；不做按块撤销和合并 |
| 编辑器撤销、撤销改动、Git 丢弃各有清楚的入口 | 保留 | 三个入口分别在文件标签页、改动卡片、Git 视图 |
| 按文件或选中块暂存，提交，拉取，推送 | 修改 | 按文件暂存与提交；按块暂存、拉取、推送留给终端 |
| Git index 是暂存状态的来源 | 保留 | Host `git` 不保存状态，每次从 git 读 |
| 队列、插入、暂停任务、停止当前回复等控制 | 不在本提案 | 已由[工具与 Agent 循环](2026-11-16-tools-and-agent-loop.md#旧研究稿各条结论的去向)处理 |
| 用户的终端、开发服务器各有生命周期，切页与换主题保留它们 | 保留 | 进程在 Host，标签页只是连接 |
| 重新连接终端时先恢复屏幕，输入不重复发送 | 保留 | `terminal/attach` 的缓冲与偏移 |
| 应用恢复时区分“尚未开始”和“结果待核对” | 不在本提案 | 已由工具提案的 `not_started` 与 `unknown` 处理 |
| 关闭视图只释放订阅；退出应用结束本机进程并完成写入 | 保留 | 即关闭标签页与退出流程 |
| 计划内重启 Host 等待工作结束 | 不在本提案 | 属于分发提案的更新流程 |
| “关闭最后一个窗口时”可选留在托盘或退出，并保存选择 | 保留 | v0.4，默认退出 |
| 编辑器用 CodeMirror 6 | 保留，v0.3 再锁版本 | 模块化、体积小，适合“看文件与小改”；v0.2 的差异视图不需要它。它在本应用的内容安全策略下的行为未核对 |
| 终端用 xterm.js 与 node-pty | 保留，v0.3 再锁版本 | node-pty 的加载方式已由探针确认；xterm.js 的版本与插件未核对 |

## 参考实现

路径相对 `.references/`。只列实际打开核对过的文件。

### Codex

- `codex/codex-rs/core/src/turn_diff_tracker.rs`（读了前 120 行）：`TurnDiffTracker` 在内存里跟踪“本轮的净差异”，输入只有 `apply_patch` 已提交的变更（`track_delta`），不重新读工作区；每个路径留基线与当前内容；变更不精确时整个跟踪器作废（`invalidate`）。逐行比较有 100ms 的时限，超时退化成粗粒度的差异。
- `codex/codex-rs/core/src/tools/events.rs`（第 612–640 行）与 `codex/codex-rs/app-server-protocol/src/protocol/v2/turn.rs` 的 `TurnDiffUpdatedNotification`：每次补丁之后把最新的整轮差异经 `turn/diff/updated` 发给界面，载荷是一段统一格式的文本。命令对文件的修改不在其中。
- `codex/codex-rs/core/src/config/mod.rs` 的 `GhostSnapshotConfig`：注释写明它只为让旧配置还能加载而保留，快照已经不再产生。Codex 曾经用 Git 的幽灵提交做每轮快照与撤销，现在去掉了。

### DSH

- `dsh/docs/subsystems/deliverables.zh.md` 与 `dsh/packages/deliverables/workspace-changes/README.zh.md`：每个顶层轮次的改动由两路得出。轮次开始和结束时各做一次 Git 工作树快照（私有 index，对象写进会话的临时目录，仓库的对象库以只读 alternate 挂接，不动仓库的 index 与 ref）；Git 覆盖不到的路径由文件工具在首次编辑前和轮次结束时各复制一份整文件。没有仓库或没有 git 时只有后一路，命令的改动不出现。会话日志里只有一条 `workspace/changes` 标记，摘要与两侧内容留在 Host 进程里，Host 重启后以前的轮次没有卡片。单文件上限 2 MiB，逐行比较 100ms 超时后退化成整文件替换。没有撤销。
- 同一份 README 的已知限制：快照期间 `core.splitIndex` 和 git-lfs 仍会写进仓库自己的 git 目录。
- `dsh/docs/subsystems/terminal.zh.md`（读了前 40 行）与 `dsh/packages/client/ui-sidebar-terminal/README.zh.md`（读了“使用此包”一节）：PTY 会话由 Host 上的服务持有；折叠侧栏、切换标签页保留进程，关闭标签页请求结束进程；刷新页面后在原标签页重连保存的 Host 身份；进程已消失时显示不可用并给出“新建终端”，不自动重启。Agent 打开的终端与用户的终端共用同一套服务，用户按键即接管。
- `dsh/packages/client/ui-sidebar-files/README.zh.md`（读了前 40 行）：目录树逐层列出，只监听根目录与已展开目录的直接子项；搜索经 Host。

### opencode

- `opencode/packages/core/src/snapshot.ts`（第 20–160 行）：快照是应用数据目录下的一个独立 Git 仓库（按工程 ID 与工作树路径的哈希分目录），`capture()` 把工作区写成一棵树并返回树的 ID；只在工程是 Git 仓库时可用，未跟踪的文件超过 2 MiB 不收；每 10 分钟打包一次对象。`restore()` 按“路径 → 树”恢复选中的文件，树里没有的路径被删除。
- `opencode/packages/core/src/session/revert.ts`：回退到某条消息时，从它之后每条助手消息记录的起始快照和文件清单算出要恢复的文件；回退先处于“暂存”状态（`Staged`），可以清除（恢复成回退前的快照）或提交。回退连同消息一起，是会话级的操作。

### PI-Desktop

- `pi-desktop/docs/adr/0043-message-owned-review-snapshots-and-rollback.md`：审查的依据原先从当前的 Git 工作树重建，提交之后证据就消失，后来对同一路径的编辑会让旧消息显得改了它没改的东西。现在在每次写入之前把原字节存进工程之外按会话划分的目录，证据随工具结果保存；回滚之前核对文件此刻的哈希等于那次工具写完时记录的哈希，不等就返回冲突、不动文件。它明确不再承诺覆盖命令造成的修改。
- `pi-desktop/docs/adr/0019-work-panel-subsystems.md` 与 `0108-remove-built-in-interactive-terminal.md`：工作面板曾有浏览器、审查、文件、交互式终端四块；交互式终端后来被整个移除，理由是它带来原生模块、渲染依赖、专用的 IPC 和第二套 shell 生命周期，而用户可以用系统的终端。

## 对当前版本的要求

无。核对过的三处：

- 桌面 `conversation` 与 `composer` 的宽度已经写成跟随主区，不读窗口宽度，所以主区被内容区挤窄时布局不需要改；内容区给主区留的最小宽度取 v0.1 已有的 432px。
- 窗口关闭不停止轮次、界面的全部状态能从 Host 重建，这两条 v0.1 已经成立，托盘只需要改主进程。
- 插槽、设置键、主题通知都是可以直接新增的；`shell` 的 `workbench.aside`、`sessions` 的进程内事件 `sessions/removed` 在 v0.2 加入时不改变已有的行为。

## 曾考虑的替代方案

- 依赖 Git 得出一轮的改动（比较工作树与 `HEAD`，或轮次前后各做一次工作树快照，DSH 与 opencode 的做法）：能覆盖命令造成的修改。代价是工程必须是仓库、机器上必须有 git（Windows 上不是默认就有）；每轮对整个工作树做一次 `add --all`，大仓库上是可感知的延迟；DSH 记录了它在 `core.splitIndex` 与 git-lfs 下仍会写用户的仓库。Codex 去掉了这类快照。v0.3 有了 Host `git` 之后，可以把“轮次前后的工作树快照”作为仓库工程的补充重新评估。
- 只存差异，不存两侧内容：省空间。撤销要把补丁反向应用到当前文件，内容对不上时只能失败或模糊匹配；重开应用后也拿不出“当时的文件”。整文件加摘要让冲突的判定是一次比较。
- 把内容存进 SQLite：记录与内容同一个事务，删除会话时级联。存储规则是大块内容不进数据库；按内容寻址的文件加“先存内容、再写行”的顺序已经够用。
- 把改动记成会话事件：会话事件的规则是模型可见内容的记录，改动记录不进入模型请求，而且有自己的可变状态（已撤销）。撤销真正需要让模型知道的那一句，经上下文消息进入事件。
- 撤销时连同对话一起回退（opencode）：文件与上下文保持一致，模型不需要被告知。但它丢掉了那一轮之后的对话，也要求“回退点之后的全部改动”一起撤。Sokami 的撤销是文件级的，对话是仅追加的。
- 冲突时提供“仍然撤销”：会覆盖用户或后续轮次的工作，而被覆盖的内容没有任何记录。
- 标签页不分组，整个窗口共用一组：实现最简单。切到另一个工程的会话时，面前还是上一个工程的文件和终端，容易在错的工程里操作。
- 编辑器用 Monaco：功能更全，但依赖 Web Worker、体积大，在沙箱渲染进程和严格的内容安全策略下配置成本高；“看文件与小改”用不上它多出来的部分。
- 不做内置终端（PI-Desktop 的结论）：少一个原生依赖和一套生命周期。路线图把终端列在 v0.3，开发服务器的输出与预览地址也从它来；保留，并把它的范围限制在“用户自己的 shell”。
- 预览用主进程的 `WebContentsView`：能打开任意页面、有独立的权限控制。原生视图盖在页面之上，浮层、对话框、菜单都会被它挡住，位置要随布局同步；只预览本机开发服务器时 `<iframe>` 够用。
- Git 用库（libgit2 绑定或纯 JS 实现）：不依赖用户安装 git。原生绑定多一个要随 Electron 分发的模块；纯 JS 实现对配置、钩子、过滤器的行为与用户的 git 不一致。

## 验收标准

v0.2：

- 让模型在一轮里新建一个文件、两次编辑另一个文件：轮次末尾的卡片列出两个文件，第二个文件的行数是两次编辑的净变化；重启应用后卡片和差异都还在。
- “撤销”之后两个文件回到这一轮之前的状态（新建的文件被删除），卡片变成“恢复”；“恢复”之后回到这一轮写完的状态。字节级相同，包括 BOM 与 CRLF。
- 撤销之前手工改了其中一个文件：它的结果是冲突，内容没有被动；另一个文件正常撤销。
- 连续两轮改同一个文件：先撤销前一轮得到冲突；先撤销后一轮、再撤销前一轮都成功。
- 撤销之后发下一条消息：`step.started` 之前有一条 `changes` 的 `context.message`，列出被恢复的文件。
- 轮次运行期间调用 `changes/undo` 返回 `changes.turn_running`。
- 一个 3 MiB 的文件被 `write` 覆盖：卡片列出它并说明“文件过大，不能对比和撤销”，工具调用成功。
- `begin()` 失败（把 `data/changes` 设成只读来模拟）：`write` 失败，目标文件没有变化。
- 删除会话后 `data/changes/<会话 ID>` 不存在。
- 窗口宽 900px、侧栏展开、内容区打开时，对话的内容列不窄于 432px；窗口窄于 900px 时内容区盖住主区并能返回。

v0.3：

- 在文件标签页里改一个文件并保存，磁盘上的编码、BOM、换行符不变；保存之前文件在外部被改，保存得到冲突提示，磁盘上的内容没有被覆盖。
- 终端里运行一个持续输出的命令，刷新界面后同一个标签页接上输出，不缺不重；关闭标签页后进程树里没有残留进程。
- 没有安装 git 的机器上 Git 视图显示“未找到 Git”，其余功能正常；有 git 时暂存、提交的结果与命令行里 `git status` 一致。

## 风险

- 命令对文件的修改不在记录里：格式化工具、代码生成、`git checkout` 改了什么，改动卡片不知道，也撤销不了。界面的那句说明是唯一的提示。这是本提案最大的缺口，补上它要依赖 Git 快照。
- 撤销之后模型上下文里仍有“已经改好”的工具结果，只靠一条上下文消息纠正；模型可能忽略它。
- 内容文件占磁盘：每个被改的文件每轮至多存两份，按内容去重，随会话删除；单会话 256 MiB 的上限是估计，没有度量。
- `fs.realpath` 在 Windows 上对大小写、盘符、符号链接与目录联接的行为没有核对；路径是改动记录的主键，同一个文件得到两个写法会变成两行。
- 撤销是“读、比较、写”，中间没有锁：这段时间里别的程序改了文件会被覆盖。窗口很短，但存在。
- 内置终端要长期维护一个原生依赖和 ConPTY 的行为差异（结束进程树、调整大小、中文输入法）；PI-Desktop 因此移除了它。
- `<iframe>` 预览依赖两条没有核对的事实，见“预览”。
- 有意放弃：按块撤销与合并、行内意见、持久草稿、语言服务、并排与自由停靠、按块暂存、推送与拉取、Agent 可见的终端、多窗口。
