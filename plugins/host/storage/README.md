# @sokami/host-storage

`storage` 为 Host 管理 SQLite 业务主库，执行各插件的迁移，提供预编译语句和事务。插件经 `ctx.storage` 读写自己的业务表。独立搜索索引归 [`search`](../search/README.md) 管理。

- 依赖的服务：`platform`（数据目录的路径）。
- 使用者：`settings`、`projects`、`models`、`sessions`。
- 跨插件的规则（业务主库的写入连接、表的归属与命名、SQL 只出现在拥有那张表的插件里、迁移只增不改、事务要小）在[存储](../../../docs/subsystems/storage.md#数据库)，本页不重复；这里是三个方法的精确语义、失败情况和它自己的数据。为什么在 Host 进程内同步读写，见 [SQLite 在 Host 进程内](../../../.agents/notes/implemented/architecture/2026-11-16-sqlite-in-host-process.md)。

## 服务

```ts
import type { StatementSync } from "node:sqlite";

export interface Migration {
  version: number;   // 从 1 起连续递增
  sql: string;       // 一条或多条 SQL 语句
}

export interface StorageService {
  migrate(plugin: string, migrations: readonly Migration[]): void;
  prepare(sql: string): StatementSync;
  transaction<T>(fn: () => T): T;
}

export const StorageErrorCode = {
  openFailed: "storage.open_failed",
  newerSchema: "storage.newer_schema",
  migrationFailed: "storage.migration_failed",
} as const;
export type StorageErrorCode = (typeof StorageErrorCode)[keyof typeof StorageErrorCode];
```

三个方法都是同步的。`Migration`、`StorageService` 与 `StorageErrorCode` 从包根导出，别的 Host 插件和 Host 入口用 `import type` 引用。本插件没有 RPC 方法，所以没有 `./protocol`。这三个错误码会随启动失败的报告到达界面（[`StartFailure`](../platform/README.md#启动失败的报告) 的 `failed[].code`）：桌面的 TypeScript 程序引用不到这个包的类型（包根带着 `node:sqlite`），启动失败视图按错误码的字符串取文案，取不到时用通用的一句（[启动失败视图](../../../apps/desktop/README.md#启动失败视图)）。改这三个错误码的名字时同时改那张表。

### migrate

`migrate(plugin, migrations)` 把一个插件的表结构升到代码认识的最新版本。插件在 `apply` 里、使用自己的表之前调用一次。

1. 检查清单：`version` 必须是 `1, 2, …, n`，顺序与数组一致，没有空缺和重复。不满足时抛 `Error`（`storage.migrate("<plugin>"): versions must be 1..n in order`）。这是程序错误，不是运行时的状况。
2. 开一个事务，读出 `storage_migration` 里这个插件的版本，没有记录算 `0`。
3. 记录的版本大于 `n`：不执行任何 SQL，抛 `SokamiError`，`code` 为 `storage.newer_schema`。
4. 按顺序执行版本大于记录值的每一条迁移。每条迁移的 `sql` 作为一个整体执行，可以包含多条语句。
5. 把记录更新为 `n`，`applied_at` 为当前时间，提交。记录的版本已经等于 `n` 时不写任何东西。

| 失败 | 抛出 | 数据库的状态 |
|---|---|---|
| 清单不连续或有重复 | `Error` | 没有变化 |
| 数据库里的版本比代码高 | `SokamiError`：`storage.newer_schema`，`details` 是 `{ plugin, databaseVersion, codeVersion }` | 没有变化 |
| 某条迁移的 SQL 失败 | `SokamiError`：`storage.migration_failed`，`details` 是 `{ plugin, version }`，`cause` 是 SQLite 的错误 | 整批回滚，停在原来的版本。建表这类语句也在事务里，一起回滚 |
| 迁移的 SQL 自己提交或回滚了事务 | `SokamiError`：`storage.migration_failed`，`message` 说明迁移不得包含事务控制语句 | 这条迁移之前的内容可能已经提交。判断方法：执行完一条迁移后连接已经不在事务里 |

- 调用它的插件不接住这些错误：错误让它的 `apply` 失败，Host 的装配随之以失败告终，[启动失败视图](../../../docs/architecture.md#启动顺序)按 `code` 显示原因。`storage.newer_schema` 的文案是“数据由更新版本的 Sokami 创建，当前版本无法读取。”
- 同一个插件再次调用（插件被卸载后重新加载）是安全的：版本已经是最新，什么也不做。
- `plugin` 是插件在组合里的 `id`，例如 `sessions`、`model-pi-ai`。
- 迁移的 SQL 里不写事务控制语句和 `PRAGMA`。迁移文件的组织与“只增不改”的规则见[迁移](../../../docs/subsystems/storage.md#迁移)。

### prepare

`prepare(sql)` 返回 `node:sqlite` 的预编译语句 `StatementSync`，用它的 `run`、`get`、`all` 执行。

- 插件在 `apply` 里、`migrate` 之后把要用的语句编译好，之后反复使用。不在每次调用时重新编译。
- `run(...params)` 返回 `{ changes, lastInsertRowid }`；`get(...params)` 返回一行，没有匹配时是 `undefined`；`all(...params)` 返回行的数组。行是普通对象，键是列名。
- 参数一律绑定，位置参数（`?`）或命名参数都可以。不拼接 SQL 字符串。
- SQL 有语法错误、表或列不存在时，`prepare` 抛出 SQLite 的错误。这是程序错误。
- 语句只在提供它的这次 `storage` 激活期间有效。数据库关闭之后再用，抛 `statement has been finalized`。依赖 `storage` 的插件先于它完成清理，所以正常的卸载顺序里不会遇到。
- 不跨 `await` 使用 `iterate()` 的迭代器：没读完的迭代器会让一个读事务一直开着。需要全部结果时用 `all()`。

### transaction

`ctx.storage.inTransaction` 标明当前连接是否位于事务中。事务内读取可包含尚未提交的改动，不应发布到共享缓存。

`transaction(fn)` 在一个事务里同步执行 `fn`，返回它的返回值。

- 最外层的调用以 `BEGIN IMMEDIATE` 开始，`fn` 正常返回后 `COMMIT`。
- `fn` 抛错：`ROLLBACK`，然后把这个错误原样抛出。
- `fn` 返回 Promise 或任何带 `then` 方法的对象：`ROLLBACK`，抛 `Error`（`storage.transaction callback must be synchronous`）。事务不能跨越 `await`：等待期间别的写入会混进同一个事务。
- 嵌套调用加入最外层的事务，不另开事务，也不用保存点。内层正常返回时什么都不提交，最外层返回时一起提交。
- 内层抛错时整个事务作废。错误应当一路传到最外层；外层的回调把它接住并正常返回时，最外层仍然回滚，并抛 `Error`（`storage.transaction: an inner failure was caught inside the transaction`，`cause` 是那个内层错误）。所以不存在“内层失败了、外层提交了一半”的结果。
- `COMMIT` 本身失败（例如磁盘已满）：事务回滚，抛出 SQLite 的错误。
- 事务之外的单条语句各自成为一个事务。

业务规则不靠解析 SQLite 的错误来表达。需要“不存在才插入”“没有被占用才改”时，在同一个事务里先查后写：连接只有一个，事务是同步的，先查后写之间不会有别的写入。

```ts
// 示意：projects 的 relocate()
const project = ctx.storage.transaction(() => {
  const other = findByPathKey.get(pathKey);
  if (other !== undefined && other.id !== id) throw new SokamiError(ProjectErrorCode.pathInUse, "Folder is already a project", { details: { projectId: other.id } });
  updatePath.run(path, pathKey, now, id);
  return toProject(findById.get(id));
});
```

### SQLite 的错误

`node:sqlite` 抛出的错误是 `Error`，带 `code: "ERR_SQLITE_ERROR"`、`errcode`（SQLite 的扩展结果码）和 `errstr`。`storage` 不包装它们，`migrate` 除外。

- 约束冲突、语法错误属于程序错误：业务规则应当在写入之前检查过。
- 磁盘已满、数据库被别的程序锁住、读写出错属于环境的失败。它们同样原样抛出，经 RPC 到达界面时是 `-32603`，原因在日志里（[限制与后续](#限制与后续)）。

## 数据

### 数据库文件

`<数据目录>/sokami.db`，连同 SQLite 自己维护的 `sokami.db-wal` 与 `sokami.db-shm`。数据目录取自 `ctx.platform.paths().data`，不存在时由 `storage` 创建。

激活时依次：

1. 创建数据目录（已存在则跳过）。
2. 用 `new DatabaseSync(path, { timeout: 1000 })` 打开。`timeout` 是遇到别的连接持有锁时最多等待的毫秒数；应用自己只有一个连接，等待只在别的程序打开了这个文件并正在写入时发生。
3. 执行 `PRAGMA journal_mode = WAL`、`PRAGMA synchronous = NORMAL`、`PRAGMA foreign_keys = ON`，并读回 `journal_mode`：不是 `wal` 时视为打开失败（数据目录所在的文件系统不支持 WAL）。
4. 建立 `storage_migration`（见下），并检查 `storage` 自己的版本。
5. 构造服务；`apply` 返回后 `ctx.storage` 出现。

第 1 到第 4 步任何一步失败，`apply` 抛 `SokamiError`：`code` 为 `storage.open_failed`，`details` 是 `{ path }`，`message` 带上原因，`cause` 是原始错误。记录的 `storage` 版本比代码高时是 `storage.newer_schema`。Host 的装配随之失败，启动失败视图给出原因和文件路径。第 2 步成功之后才失败的（第 3、4 步），抛错之前先关闭连接，不做检查点。`storage` 不删除、不改名、不重建数据库文件，也不改表里的任何一行；`sokami.db-wal` 与 `sokami.db-shm` 可能因为这次打开而被创建或清空，这不算改动数据。

卸载时（Host 退出）：执行 `PRAGMA wal_checkpoint(TRUNCATE)`，然后关闭连接。正常关闭之后磁盘上只剩 `sokami.db` 一个文件。检查点失败时记一条 `warn` 并照常关闭：WAL 文件留在磁盘上，下次打开时 SQLite 自己恢复，不丢数据。Host 被直接结束（没有走到卸载）时也是这样。依赖 `storage` 的插件在它之前完成清理，所以 `sessions` 结束运行中的轮次、写入最后的事件时数据库还开着。

### 表

```sql
CREATE TABLE IF NOT EXISTS storage_migration (
  plugin     TEXT    NOT NULL PRIMARY KEY,           -- 插件在组合里的 id
  version    INTEGER NOT NULL CHECK (version >= 1),  -- 已经执行到的版本
  applied_at INTEGER NOT NULL                        -- 最近一次迁移完成的时间，毫秒
) STRICT;
```

- 一个插件一行。没有行表示这个插件的迁移一条都没执行过。
- 这张表由 `storage` 在打开数据库后直接建立，不经过 `migrate`。它自己的结构版本记在同一张表里，`plugin` 为 `storage`，v0.1 是 `1`。
- 别的插件不读写这张表。

`storage_meta` 存放数据库的键值元数据。用户在[桌面数据迁移](../../../apps/desktop/README.md#迁移和清理)时选择清理旧数据，迁移程序会在目标库的离线副本写入 `home_transfer_id`。它是这次复制的唯一标识，供启动后核对目标库。新建空库不生成该标识，后续迁移选择清理旧数据时生成新值。

`storage` 没有设置键、没有 RPC 方法、不发事件。

## 配置

没有配置。等待锁的上限是常量 `BUSY_TIMEOUT_MS`（1000）。

## 模型可见内容

无。

## 验证过的行为

本插件的测试在开发用的 Node 24.22.2 与 Electron 45.3.2 内嵌的 Node 24.22.2 上都通过（`pnpm test:electron "plugins/host/storage/**/*.test.ts"`），两边自带的 SQLite 都是 3.53.4。下面分两组：前一组由测试覆盖，后一组只在写本页时的探针里运行过（Node 26.13.1，SQLite 3.54.1），测试没有覆盖。

测试覆盖的：

- 三条 `PRAGMA` 设置后读回的值是 `wal`、`1`（`NORMAL`）、`1`；`busy_timeout` 读回 1000。
- 上面描述的 `transaction`：提交、回滚、嵌套的提交与回滚；内层错误被外层接住时最外层回滚并抛错，`cause` 是内层错误；回调返回 Promise 或带 `then` 的对象时回滚并抛错（嵌套的回调也一样）；失败之后下一次事务照常工作。
- `COMMIT` 失败：用延迟检查的外键让语句成功、提交失败，错误是 `FOREIGN KEY constraint failed`，事务回滚，之后连接照常可用。
- 上面描述的 `migrate`：从空库执行、只执行缺少的版本、版本已是最新时 `applied_at` 不变、空清单不留记录、数据库版本更高时不执行 SQL、清单有空缺、重复或乱序时抛错。
- 建表语句在事务里：一条包含两条 `CREATE TABLE`、第二条失败的迁移回滚之后，第一张表不存在，同一批里前面已经成功的迁移也回滚，记录的版本不变。
- 迁移的 SQL 里写了 `COMMIT`：报 `storage.migration_failed`，记录的版本没有更新。之后连接照常可用。
- `STRICT` 表拒绝类型不符的值（`cannot store TEXT value in INTEGER column`）。
- 打不开的三种情况都是 `storage.open_failed`：数据目录建不出来（路径中间是一个文件）、`sokami.db` 的位置是一个文件夹、`sokami.db` 不是数据库文件。最后一种情况下文件原样留着。
- `storage` 自己的版本比代码高：`storage.newer_schema`，`storage_migration` 的内容不变。
- 写入之后 `sokami.db-wal` 存在；卸载之后数据目录里只有 `sokami.db`。重新打开后数据还在，版本记录不变。
- 连接关闭后使用它的语句：抛 `statement has been finalized`。
- 另一个连接持有写事务时开始事务：等满 `BUSY_TIMEOUT_MS` 后以 `database is locked` 失败；对方放开之后照常工作。

只在探针里运行过的：

- 内存数据库（`:memory:`）设置 WAL 后读回的仍是 `memory`。
- 主键冲突的错误：`code` 是 `ERR_SQLITE_ERROR`，`errcode` 是 `1555`，`message` 是 `UNIQUE constraint failed: <表>.<列>`。
- 数据库文件所在的目录不存在时打开失败：`unable to open database file`，`errcode` 是 `14`。`node:sqlite` 不创建目录。
- `PRAGMA wal_checkpoint(TRUNCATE)` 之后、连接关闭之前，`sokami.db-wal` 的大小是 0。

## 测试

`src/storage.test.ts`，23 条（[测试](../../../docs/testing.md)），覆盖的行为列在[验证过的行为](#验证过的行为)。测试在临时目录里建真实的数据库文件，不用 `:memory:`：内存数据库不支持 WAL。`ctx.platform` 用一个只给出 `paths()` 的假服务；`ctx.storage` 从一个声明了 `inject: ["storage"]` 的插件里取，和真实的使用者一样。测试用的表都以 `test_` 开头。

没有覆盖：检查点失败时的那条 `warn`（没有找到不靠改代码就能让检查点失败的办法）；不支持 WAL 的文件系统；磁盘已满。

## 限制与后续

- 磁盘已满、数据库被别的程序锁住这类环境的失败没有单独的错误码。v0.1 里它们以 `-32603` 到达界面，界面显示通用的出错提示，原因在日志里。
- 数据根目录在不支持 WAL 的文件系统上（例如被重定向到网络共享的配置目录）时启动失败并说明原因，不退回别的日志模式。
- 没有备份、导出和完整性检查的接口。备份的做法见[备份与导出](../../../docs/subsystems/storage.md#备份与导出)。
- 首个公开版本起，每次格式变化都带迁移，并用旧库样本检查升级结果（[迁移](../../../docs/subsystems/storage.md#迁移)）。
