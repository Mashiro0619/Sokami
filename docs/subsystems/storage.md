# 存储

桌面和无界面 Host 在业务根目录保存 SQLite 主库、搜索索引、资源、凭据密文、插件和配置。Electron 运行环境另行存放。表结构由所属插件的迁移定义，跨插件共享的[会话事件](#会话事件)约定见下文。

## 目录

根目录由平台决定（桌面上是主进程）。各目录的绝对路径随启动参数交给 Host，Host 插件经 `ctx.platform.paths()` 读取，不自己推算用户目录。

主进程按三层优先级决定业务根目录（决策与探针见 [`~/.sokami` 默认数据目录与自定义路径方案](../../.agents/notes/implemented/architecture/2026-11-25-sokami-home-and-custom-data-dir.md)）：

| 优先级 | 来源 | 根目录 |
|---|---|---|
| 1 | 环境变量 `SOKAMI_HOME` | 它给出的绝对路径，忽略引导文件。开发脚本用它把数据放到 `F:\work\sokami\dev\<配置名>`（[开发数据](../development.md#开发数据)） |
| 2 | 引导指针 `%LOCALAPPDATA%\Sokami\bootstrap.json` | 文件里 `home` 给出的绝对路径，由设置「关于」页的「更改位置…」写入 |
| 3 | 默认值 | `~/.sokami`（Windows 上是 `C:\Users\<用户>\.sokami`） |

Electron 自身的运行时数据（Chromium 缓存、单实例锁、`Local State`）与业务根目录分离，按业务根目录归一化后的路径哈希存放在 `%LOCALAPPDATA%\Sokami\runtime\<16位十六进制哈希>\`。

```text
<根目录>/                          （默认 ~/.sokami，仅含业务数据）
  data/
    sokami.db                      SQLite 数据库，连同 sokami.db-wal、sokami.db-shm
    search-index.db                搜索索引及其 WAL 和共享内存文件
    resources/                     按内容去重的资源正文与图片变体
  credentials/                     凭据的密文，一个凭据一个文件，文件名是凭据 ID
  plugins/                         用户安装的外部插件目录（全局唯一，含 registry.json、<id>/ 与 .compiled/）
  logs/                            日志，按天一个文件
  profile.patch.json               用户对默认组合的修改
  window-state.json                窗口的大小与位置、上次的明暗主题

%LOCALAPPDATA%\Sokami\
  bootstrap.json                   可选，GUI 选定的自定义根目录指针
  runtime\<rootHash>\              Electron 的 userData 与 sessionData（含 Local State 与单实例锁）
```

| 路径 | 所有者 | 说明 |
|---|---|---|
| `data/sokami.db` | Host 的 [`storage`](../../plugins/host/storage/README.md) | 其他插件经 `ctx.storage` 读写自己的表 |
| `data/search-index.db` | Host 的 [`search`](../../plugins/host/search/README.md) | 按会话进度更新，升级时需保留仅存在于旧索引的工具正文 |
| `data/resources/` | Host 的 [`resources`](../../plugins/host/resources/README.md) | 资源正文与变体的路径、引用和回收见[资源](#资源) |
| `credentials/` | Host 的 [`credentials`](../../plugins/host/credentials/README.md) | 见[凭据](#凭据) |
| `plugins/` | Host 的 [`plugin-manager`](../../plugins/host/plugin-manager/README.md) | 外部插件全局安装目录（不扫描项目内 `.sokami/plugins/`），含 `registry.json`、`compatibility.json`、`<id>/`、`.staging/`、`.trash/`、`.sokami-types/` 与 `.compiled/<id>/rev-<N>/` 零构建编译产物缓存（主进程经 `sokami://app/plugins/<id>/...` 同源只读提供桌面端脚本、样式与静态资源） |
| `logs/` | 目录由两个写入者共用：Host 的 [`logger`](../../plugins/host/logger/README.md) 拥有 `host-<日期>.log`，主进程拥有 `main-<日期>.log` | 一个文件一个写入者。格式、保留天数、脱敏见该 README；主进程的那一份见 [apps/desktop](../../apps/desktop/README.md) |
| `profile.patch.json` | 用户编辑；主进程（[apps/desktop](../../apps/desktop/README.md)）读取 | 应用不写这个文件。主进程在建窗口之前读一次，Host 和渲染进程不读它；怎样叠加到默认组合见[组合](plugins.md#组合) |
| `window-state.json` | 主进程（[apps/desktop](../../apps/desktop/README.md)） | 见[窗口状态](#窗口状态) |
| `%LOCALAPPDATA%\Sokami\bootstrap.json` | 主进程（[apps/desktop](../../apps/desktop/README.md)） | 记录 GUI 选定的自定义根目录及迁移时的 `Local State` 一次性交接标记 |
| `%LOCALAPPDATA%\Sokami\runtime\<rootHash>\` | Electron | 主进程把 `userData` 与 `sessionData` 指到这里，隔离缓存与单实例锁。Host 和插件不读写它 |

规则：

- 一个根目录同一时间只被一个应用实例使用。主进程把 `userData` 指向该根目录专属的 `runtime\<rootHash>` 后再获取单实例锁，保证同一个根目录只有一个实例（第二个实例把已有窗口唤到前台后退出），而不同根目录可以并行多开。两个 Host 打开同一个数据库会各自执行启动时的补记，把对方正在运行的轮次记成已中断。
- 根目录由主进程创建；各子目录由它的所有者在第一次使用时创建。`logs/` 有两个写入者，各写各的文件（主进程的 `main-<日期>.log`、Host `logger` 的 `host-<日期>.log`），各自在写之前确认目录存在。
- 一个文件只有一个写入者。别的进程或插件需要其中的内容时，经所有者的服务取，不自己读文件。
- 整体替换的小文件（凭据密文、`window-state.json`、`bootstrap.json`）用“写临时文件再改名”的方式写入，断电或崩溃后文件要么是旧内容，要么是新内容。
- 应用的业务数据都在根目录之内；只有 Electron 运行时目录与自定义路径指针位于 `%LOCALAPPDATA%\Sokami\`。

## 数据库

- `data/sokami.db` 是业务主库。`storage` 插件激活时通过 `node:sqlite` 打开写入连接，其他插件经 `ctx.storage` 协调写入与事务。卸载时做检查点并关闭。
- 搜索索引有自己的连接与迁移。历史版本的工具全文可能只有索引副本，清理或迁移前先检查[可重建范围](../../plugins/host/search/README.md)。工作区文件名索引用内存 SQLite，退出后按需重建。
- 数据库打不开时（文件损坏、没有读写权限、磁盘不可用），`storage` 启动失败，Host 随之启动失败，启动失败视图给出原因和文件路径。应用不自动删除、改名或重建数据库文件。
- 打开后设置 `journal_mode = WAL`、`synchronous = NORMAL`、`foreign_keys = ON`。`NORMAL` 的含义是：应用崩溃不丢已提交的事务；操作系统崩溃或断电可能丢掉最后几个事务，但数据库不会损坏。
- 主库事务在 Host 同步执行，避免在事务中等待异步操作。搜索回填按页让出执行时间，长重建时可用临时 Worker 做搜索库的被动 WAL 检查点。实测见[验收记录](../remediation-validation.md)。

### ctx.storage

`storage` 插件提供 `ctx.storage`，只有三个方法，都是同步的。精确的签名与失败情况见 [`storage` 的 README](../../plugins/host/storage/README.md)。

```ts
// 示意：sessions 插件激活时
ctx.storage.migrate("sessions", [initial, addArchivedAt]);        // 登记并执行本插件的迁移
const appendEvent = ctx.storage.prepare("INSERT INTO sessions_event (session_id, seq, type, turn_id, created_at, body_json) VALUES (?, ?, ?, ?, ?, ?)");
ctx.storage.transaction(() => {                                    // 回调里抛错即回滚
  appendEvent.run(sessionId, seq, type, turnId, createdAt, bodyJson);
  updateSummary.run(/* ... */);
});
```

| 方法 | 语义 |
|---|---|
| `migrate(plugin, migrations)` | 把这个插件的表结构升到代码认识的最新版本，见[迁移](#迁移)。插件在激活时、使用自己的表之前调用一次 |
| `prepare(sql)` | 返回预编译语句（`node:sqlite` 的 `StatementSync`），用 `run`、`get`、`all` 执行。插件在激活时编译好，之后反复使用 |
| `transaction(fn)` | 在一个事务里同步执行 `fn` 并返回它的返回值。`fn` 抛错时回滚并把错误原样抛出 |

`transaction` 的规则：

- 回调必须是同步的。回调返回 Promise 视为错误：事务回滚并抛出。事务不能跨越 `await`，否则别的写入会混进同一个事务。
- 可以嵌套。内层调用加入最外层的事务，一起提交或回滚。任何一层抛出的错误都要一路传到最外层，不在事务中间捕获后继续。
- 事务外的单条语句各自成为一个事务。要么都成、要么都不成的几条写入必须放进 `transaction`。

使用规则：

- **SQL 只出现在拥有那张表的插件里。** 其他插件经该插件的服务读写，不直接查别人的表。
- **一律绑定参数**，不拼接 SQL 字符串。
- **事务要小。** 一个事务只做一件业务上不可分的事。模型的流式增量不写库（[会话](sessions.md#什么落库)）。
- **成批的写入分批。** 导入、运行期的数据整理这类写入很多行的操作，每个事务不超过 50 行，批与批之间让出事件循环。探针实测 100 行一批的事务 p99 约 17 ms，足以让流式输出出现可感知的停顿。迁移不受此限：它在插件开始服务之前执行。删除一个会话也不拆开：它必须原子完成。
- **服务方法可以是同步的。** 读写数据库不需要 `async`；只有涉及文件、网络、子进程时才异步。
- **从库里读出的 JSON 列在所属插件里校验一次**，之后按确定的类型使用（[代码规范](../conventions.md#信任类型在边界校验)）。

### 表的归属与命名

| 插件 | 表 |
|---|---|
| `storage` | `storage_migration`、`storage_meta` |
| `settings` | `settings_entry` |
| `resources` | `resources_blob`、`resources_resource`、`resources_session_ref`、`resources_variant` |
| `projects` | `projects_project` |
| `models` | `models_provider`、`models_model`、`models_credential_cleanup` |
| `permissions` | `permissions_rule`、`permissions_session_mode` |
| `prompts` | `prompts_template`、`prompts_active_preset` |
| `sessions` | `sessions_event`、`sessions_summary`、`sessions_draft`、`sessions_queued_message`、`sessions_pending_compaction`、`sessions_send_receipt`、`sessions_execution_stop` |
| `sessions` 历史投影 | `sessions_history`、`sessions_history_turn`、`sessions_history_item`、`sessions_history_timeline` |
| `changes` | `changes_turn`、`changes_file`、`changes_action`、`changes_restore`、`changes_restore_file` |
| `hooks` | `hooks_project_trust` |
| `mcp` | `mcp_project_trust`、`mcp_server_overrides`、`mcp_oauth_state`、`mcp_secret_grants`、`mcp_session_activated_tools` |
| `memory` | `memory_tombstone`、`memory_watermark` |
| `remote` | `remote_device` |
| `subagents` | `subagent_mailbox_outbox` |
| `swarm` | `swarm_team`、`swarm_member`、`swarm_message`、`swarm_task`、`swarm_delivery_outbox` |
| 外部插件（`<id>`） | 仅允许 `ext_<safeId>__*` 双下划线前缀表（`<id>` 内短横线转为下划线，且禁止连续 `--` 以防相邻插件前缀碰撞），随 `uninstall({ deleteData: true })` 经 `ctx.storage.purgeExternalPlugin(id)` 一并删除表、视图、触发器与迁移记录 |

上表列出主库中的表。搜索库的结构由 [`search`](../../plugins/host/search/README.md) 单独维护。

- 表名是 `<插件名>_<对象的单数名>`。插件名里的短横线换成下划线。
- 列名小写下划线。业务对象的主键是带前缀的字符串 ID（[ID 与时间](../conventions.md#id-与时间)）。
- 时间是整数毫秒，列名以 `_at` 结尾。布尔是 `INTEGER` 的 0 或 1。取值封闭的列用 `TEXT` 加 `CHECK`。
- 结构化但不参与查询的数据存成 JSON 文本，列名以 `_json` 结尾。会被筛选或排序的字段单独成列。
- 表用 `STRICT`。索引名是 `<表名>_<列名>_idx`。
- 需要留下记录的移除不删行，用一个可空的时间戳列表示：`projects_project` 的 `removed_at` 为 `NULL` 表示在册。只对在册的行成立的唯一约束用部分唯一索引（`WHERE removed_at IS NULL`）。
- 外键只在同一个插件的表之间声明。引用别的插件的对象时只存它的 ID，不建外键：一致性由持有引用的插件经对方的服务和事件维护。例如会话记着它所属项目的 ID；项目被移除时 `projects` 不删这一行，只记下移除时间，`sessions` 监听 `projects/removed` 后通知受影响的会话，读出会话摘要时经 `ctx.projects.get()` 判断项目是否还在册。这样移除项目不需要跨插件的事务，一个插件改表结构也不会牵动另一个插件的迁移。

### 迁移

每个插件维护自己的迁移，放在 `plugins/host/<name>/src/migrations/`，一个版本一个文件，只增不改。

```text
plugins/host/sessions/src/migrations/
  0001-initial.ts
  0002-add-archived-at.ts
```

```ts
// plugins/host/sessions/src/migrations/0001-initial.ts（示意）
import type { Migration } from "@sokami/host-storage";

export const initial: Migration = {
  version: 1,
  sql: `
    CREATE TABLE sessions_event ( /* ... */ ) STRICT;
  `,
};
```

- 迁移是导出 SQL 文本的 `.ts` 模块，不是 `.sql` 文件。内部包以源码形式被 Node 直接运行，也被打包进 Host 的产物；`.ts` 模块在这两种情况下都能被 import，`.sql` 文件则需要打包器专用的导入方式，`node --test` 读不了。
- 文件名是四位版本号加说明。`version` 从 1 开始连续递增，与文件名的编号一致。清单不连续或有重复时 `migrate` 抛错。
- `storage` 用 `storage_migration` 表记录每个插件已经执行到哪个版本。
- `migrate` 在一个事务里按顺序执行所有缺少的版本并更新记录。其中任何一条失败，整批回滚，数据库停在原来的版本，错误抛给插件，插件启动失败。
- 迁移完成之前插件不注册服务，所以依赖它的插件不会在表结构就绪之前运行。
- 迁移的 SQL 里不写事务控制语句和 `PRAGMA`。
- 数据库里记录的版本比代码里最高的版本还高时（用户装回了旧版本），`migrate` 不执行任何 SQL 并抛错。Host 启动失败，启动失败视图显示“数据由更新版本的 Sokami 创建，当前版本无法读取。”，不尝试读写这些表。
- 已经合入主干的迁移不再修改，要改结构就加新文件。首个公开版本之前例外：可以直接改 `0001` 并让开发者删库重建，这段时间不承诺保留数据。

首个公开版本起：

- 每次格式变化都有迁移，并用一份旧库样本检查升级结果。
- 事件类型或 JSON 列的结构发生旧代码读不了的变化时，也加一条迁移来推进版本，即使它不改表结构。这样旧版本应用遇到新数据时被版本检查拦下，而不是在读取时出错。

## 会话事件

会话的全部历史是一张仅追加的事件表，由 `sessions` 插件拥有。它是会话状态的唯一事实来源：界面上显示的、发给模型的，都从它重建。

```sql
CREATE TABLE sessions_event (
  session_id TEXT NOT NULL,         -- 会话 ID
  seq        INTEGER NOT NULL,      -- 会话内从 1 起连续递增
  type       TEXT NOT NULL,         -- 'user.message'、'assistant.message'、'turn.completed' ……
  turn_id    TEXT,                  -- 所属轮次的 ID；不属于任何轮次的事件为 NULL
  created_at INTEGER NOT NULL,      -- 追加的时刻，毫秒时间戳
  body_json  TEXT NOT NULL,         -- 这种事件类型的 body，一个 JSON 对象
  PRIMARY KEY (session_id, seq)
) STRICT;
```

- 事件只追加，不修改、不删除。唯一的例外是删除整个会话。更正用新事件表达。
- `seq` 在追加事件的事务里分配，等于该会话上一条事件的 `seq` 加一。事务回滚不消耗序号，所以一个会话的 `seq` 没有空洞。同一个事务追加的几条事件序号相邻。订阅用它表示位置（[通信协议](protocol.md#订阅)）。
- `type` 不加 `CHECK`：事件类型是一个带判别标签的联合类型，定义在 `sessions` 插件里，读取时按它校验 `body_json`。类型的清单、各自的 `body` 字段和不变量见[会话](sessions.md#会话事件)。
- 这张表不用 `WITHOUT ROWID`。助手消息的 `body_json` 可以有几十 KB，而 SQLite 的文档建议 `WITHOUT ROWID` 用在不存大字符串、平均行大小不到一页的约二十分之一的表上，4 KiB 的页约 200 字节（sqlite.org 的 WITHOUT ROWID 页第 4 节，2026-11-24 读）。这个库的页是 4096 字节（实测）。按会话读取走主键 `(session_id, seq)` 的索引，再回表取行。
- **模型能看到的，一定有记录。** 任何进入模型请求的内容都必须能从事件重建。要让模型看到一种新的输入，先加事件类型。
- 会话列表需要的标题、状态、最后活动时间存在 `sessions_summary`。它是投影：与事件在同一个事务里更新，随时可以从事件重算。草稿在 `sessions_draft`，它不是事件，不进入会话历史。
- 删除会话时，在一个事务里删掉它的事件、摘要和草稿。

事件放在 SQLite 而不是 JSONL 文件里，这样事件与投影能在一个事务里更新，重开时不需要扫描文件修复索引；代价是不能直接用文本工具查看会话。理由、替代方案与长会话的实测见[会话事件存 SQLite](../../.agents/notes/implemented/architecture/2026-11-16-session-events-in-sqlite.md)。

## 资源

不适合放进数据库的大块内容存成文件：附件（图片、大段粘贴、任意文件）、超长工具输出与 Plan 文档，由 Host 插件 [`resources`](../../plugins/host/resources/README.md) 统一管理。

- 每个资源有一个 `res_` 开头的 ID，按内容 SHA-256 去重落盘在 `data/resources/blobs/<sha256 前两位>/<sha256>`（原子临时文件 + `rename`），图片按模型或预览尺寸生成的懒缩放变体缓存在 `data/resources/variants/<变体哈希前两位>/<变体哈希>`。
- 表 `resources_blob` 维护内容引用计数与元信息；`resources_resource` 记录 `id`、`sha256`、`session_id`、`kind`、`filename`、`mime_type`、`size_bytes`、`width`、`height`、`meta_json`；`resources_session_ref` 维护 `(resource_id, session_id)` 多对多归属；`resources_variant` 缓存按 `(source_sha256, profile_key)` 索引的变体。
- 会话事件里只存资源 ID 和必要的预览片段。
- 先写文件、后写数据库引用（按 `sha256` 进程内串行锁防写删竞态）；删会话时原子移除该会话在 `resources_session_ref` 中的引用，仅当最后一个会话引用移除且 Blob `ref_count` 归零时一并删除原 Blob 与全部无其他引用的变体。分叉会话时调用 `cloneForSession` 共享同一 `ResourceId` 而不复制大文件；未绑定会话的孤儿暂存资源可通过 `attachToSession` 关联或由 `gcOrphans()` 回收。
- 读写经 `ctx.resources` 或 `resource/*` RPC，别的插件不自己拼路径。`read` 工具读取落盘超长工具输出或附件文件时经路径守卫放行受控路径。

## 凭据

API Key 等凭据不进数据库、不进日志、不进会话事件。密文存在 `credentials/` 下的文件里，加解密由平台完成。

```text
保存：GUI ──apiKey（RPC 参数）──→ models ──ctx.credentials.set──→ credentials
        credentials ──platform/credential/encrypt──→ 平台 ──密文──→ credentials ──写入──→ credentials/models/<凭据 ID>
使用：models ──ctx.credentials.get──→ credentials ──读文件──→ platform/credential/decrypt ──明文──→ models ──→ 模型请求
```

- 平台只做加解密，不保存任何东西（[平台连接](protocol.md#平台连接)）。Windows 上用 Electron 的 `safeStorage`。
- 密文文件由 Host 的 [`credentials`](../../plugins/host/credentials/README.md) 插件读写：`credentials/<所有者>/<凭据 ID>`，所有者是调用它的 Host 插件的名字，凭据 ID 以 `crd_` 开头，文件里只有密文。一个插件读不到别的插件的凭据。它提供 `ctx.credentials.set`、`get`、`delete`。
- 数据库里只保存凭据 ID（例如 `models_provider` 的凭据 ID 列）。凭据属于引用它的那个对象，随它一起删除。
- 模型服务先登记新凭据 ID 再写密文。提交服务引用时同时登记待回收的旧 ID，之后再删除旧密文。进程中断或文件被占用时，模型插件在下次启动重试。详见 [Host 模型服务的更新步骤](../../plugins/host/models/README.md#修改模型服务的步骤)。
- Host 在每次发请求前取出明文，用完不保留。改了 Key，下一次请求就用新的。
- 常规列表（`modelProvider/list`）与通知不返回明文。设置页默认遮蔽显示并附带末四位，用户主动点击查看或复制时经 `modelProvider/revealApiKey` 按需单次解密，不在渲染进程持久化；修改时整体替换。
- 平台的加密不可用时，保存凭据的操作失败并说明原因，不退化成明文保存。
- 密文读不出来或解不开时（文件丢失、换了系统用户、保护密钥丢失），`ctx.credentials.get` 失败，用到它的请求失败并提示重新填写 Key。不把它当作“没有设置 Key”悄悄继续。

密文绑定两样东西：当前的系统用户，以及对应运行时目录 `%LOCALAPPDATA%\Sokami\runtime\<rootHash>\Local State` 里的一把密钥。实机探针（Electron 45.3.2）确认 `safeStorage` 用的密钥（`os_crypt.encrypted_key`，由 DPAPI 保护）保存在 Electron `userData` 的 `Local State` 文件里，且首次运行会在进程退出时落盘。所以 `Local State` 不是可以随手清掉的缓存：删掉它，已保存的凭据就解不开了。通过设置「关于」页的「迁移现有数据并重启」更改目录时，主进程会先拷贝到同盘临时 staging 目录并逐文件校验后再原子切入目标目录（失败不污染目标目录），同时自动把旧运行时目录的 `Local State` 同步到新运行时目录，并在下次启动取得单实例锁后通过 `bootstrap.json` 的 `pendingLocalStateFrom` 补做一次原子交接，同一 Windows 用户下已存 API Key 无需重填。

明文在内存和日志里的规则见[安全](security.md#凭据)。

## 设置

应用级的小设置存在 `settings` 插件的键值表 `settings_entry` 里，经 `ctx.settings.get`、`set`、`watch` 读写；表结构、键的声明方式和 RPC 见 [`settings` 的 README](../../plugins/host/settings/README.md)。

- 每个键只有一个所有者。所有者定义它的 schema 和默认值，别处不写第二份默认值。
- Host 插件拥有的键命名为 `<Host 插件名>.<名字>`，名字小驼峰，例如 `models.defaultModel`。外部插件拥有的键命名为 `ext.<id>.<名字>`。所有者在 Host 一侧声明 schema 和默认值，`settings` 在写入时按它校验。
- 桌面 GUI 插件拥有的键一律以 `view.` 开头：`view.<桌面插件名>.<名字>`（外部插件为 `view.ext.<id>.<名字>`），例如 `view.theme.mode`、`view.shell.sidebarWidth`、`view.sessions.lastOpened`、`view.projects.collapsed`。它们是只有界面关心的状态与偏好。Host 不解读它们的值，只负责保存和通知；所有者在读取时校验并补默认值。外部插件卸载并勾选删除数据时同步清理 `ext.<id>.*` 与 `view.ext.<id>.*` 设置键以及 `credentials/ext.<id>/` 凭据目录。
- 值是 JSON。只放小的、应用级的设置；有自己结构和生命周期的数据（模型服务、项目、草稿）用自己的表。
- 每个键的含义、类型和默认值写在拥有它的插件的 README 里。
- 窗口的大小与位置不在这里，见[窗口状态](#窗口状态)。

## 窗口状态

窗口的大小、位置和是否最大化由主进程保存在根目录的 `window-state.json` 里，不经 Host。建窗口时 Host 还没有启动，主进程必须在不依赖数据库的情况下知道窗口该开在哪。

同一个文件里还记着上次的明暗主题，窗口创建时用它决定底色，避免启动时闪一下。它只是上一次结果的缓存：用户选的主题模式以设置键 `view.theme.mode` 为准。文件的字段与读写时机见 [apps/desktop](../../apps/desktop/README.md)。

侧栏宽度等窗口之内的界面状态存在[设置](#设置)里。

## 日志

日志不是业务数据，但放在同一个根目录的 `logs/` 下。格式、级别、轮转、保留天数和脱敏规则见 [`logger` 的 README](../../plugins/host/logger/README.md)。

## 备份与导出

模型服务与模型配置支持在模型设置页一键导出与合并导入无密钥 JSON（`modelProvider/exportConfig` / `importConfig`，自动排除本地 API Key 并剥离代理 URL 中的账密）；会话支持通过侧栏会话菜单「导出为 Markdown…」或命令 `sessions.exportMarkdown` 导出为 Markdown 文件（经 `session/exportMarkdown`，支持 `includeThinking` 与 `includeToolOutputs` 选项，桌面菜单默认不包含思考过程、包含工具输出并经系统保存对话框落盘）；数据目录整体迁移见设置「关于」页。

- 根目录里保存全部业务数据：关闭应用后把整个根目录复制走即可备份数据库、日志、设置和补丁。应用运行时不要只复制 `sokami.db`，最近的写入可能还在 `sokami.db-wal` 里。
- 在同一台机器、同一个系统用户下放回原路径即可连同凭据一并恢复；若手工挪到了不同路径，需一并把对应的 `%LOCALAPPDATA%\Sokami\runtime\<oldHash>\Local State` 复制到新路径对应的运行时目录，或直接经设置的「更改位置…」迁移。
- 换了机器或系统用户后，数据库、日志和设置照常可用，凭据解不开，需要重新填写 Key。
- 会话原始事件保存在 SQLite 数据库里，不能直接当文本文件查看；如需阅读或归档，请使用会话菜单的 Markdown 导出。
