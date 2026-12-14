# @sokami/host-credentials

凭据的存取：把明文交给平台加密，把密文写成文件；取用时读文件、请平台解密。它提供 `ctx.credentials`。明文只在调用它的那一次请求里经过，本插件不缓存、不记录。

- 依赖的服务：`platform`（凭据目录的路径、加解密）。
- 使用者：Host 的 [`models`](../models/README.md)，保存和取用模型服务的 API Key。
- 凭据放在哪、与引用它的记录按什么顺序写入和删除、明文在各处的规则，在[存储](../../../docs/subsystems/storage.md#凭据)和[安全](../../../docs/subsystems/security.md#凭据)。本页是三个方法的精确语义、文件的写法和失败情况。

凭据属于调用 `ctx.credentials` 的那个 Host 插件：所有者取自调用方的插件名（`this.ctx.fiber.name`），每个所有者一个子目录。一个插件拿着别的插件的凭据 ID 读不到、换不掉、也删不掉那个凭据。凭据 ID 由引用它的插件生成（`newId("crd")`）并保存在自己的表里，凭据随那个对象一起创建和删除；本插件不知道凭据属于所有者的哪个对象。

## 服务

```ts
import type { CredentialId } from "@sokami/contracts";

export interface CredentialsService {
  set(id: CredentialId, secret: string): Promise<void>;
  get(id: CredentialId): Promise<string>;
  delete(id: CredentialId): Promise<void>;
}

export const CredentialErrorCode = {
  notFound: "credential.not_found",
  readFailed: "credential.read_failed",
  writeFailed: "credential.write_failed",
  deleteFailed: "credential.delete_failed",
} as const;
export type CredentialErrorCode = (typeof CredentialErrorCode)[keyof typeof CredentialErrorCode];
```

`CredentialsService` 与 `CredentialErrorCode` 从包根导出。别的 Host 插件只能 `import type`，按错误码分支时用这个联合类型约束自己写的字面量。

| 方法 | 语义 | 失败 |
|---|---|---|
| `set(id, secret)` | 加密 `secret` 并保存为这个 ID 的凭据。已经存在时整体替换。兑现时密文已经落盘 | `platform.encryption_unavailable`、`platform.unavailable`：加密没有成功，磁盘上没有变化。`credential.write_failed`：密文写不进去，原有的凭据（如果有）不变 |
| `get(id)` | 返回这个凭据的明文 | `credential.not_found`：调用方名下没有这个文件（别的插件的凭据也是这个结果）。`credential.read_failed`：文件读不出来，或内容不是密文应有的形式。`platform.decrypt_failed`：密文解不开。`platform.encryption_unavailable`、`platform.unavailable` |
| `delete(id)` | 删除这个凭据。凭据本来就不存在时照常成功。兑现时文件已经不在磁盘上 | `credential.delete_failed`：文件删不掉，凭据还在 |

`credential.*` 的错误是 `SokamiError`，`details` 是 `{ credentialId }`，`cause` 是文件系统的错误。`platform.*` 的错误来自 [`ctx.platform`](../platform/README.md#服务)，原样抛出。任何错误的 `message`、`details` 里都没有明文和密文。

规则：

- **不退化成明文。** 平台的加密不可用时 `set` 失败，不保存任何东西。
- **读不出来不等于没有设置。** `get` 的每一种失败都抛错，不返回空字符串或 `undefined`。调用方把它当作这次请求的失败（Host 的 `models` 以 `model.credential_unavailable` 结束请求并提示重新填写），不当作“没有 Key”继续。
- **不缓存。** 每次 `get` 都读文件并请平台解密，所以改了凭据之后下一次 `get` 就是新值。调用方用完明文就丢弃，不存进服务对象。
- **同一个凭据的操作逐个执行。** 对同一个 ID 的 `set`、`get`、`delete` 按调用的先后排队，前一个结束才开始后一个；不同 ID 之间互不等待。所以“正在读的时候被替换”这种交错不会发生，`set` 之后紧跟的 `get` 读到的一定是新值。
- **没有取消。** 三个方法都不接受 `signal`：它们很快，而且写到一半停下来没有意义。
- **`secret` 是 1 到 65536 个字符的字符串**（平台加密请求的上限，常量 `MAX_SECRET_LENGTH`）。空字符串或超长是调用方的程序错误，同步抛 `Error`，不发给平台。调用方在自己的 RPC 参数 schema 里把长度限制得更紧。
- **ID 和所有者在拼路径之前检查。** 三个方法先用 `isId("crd", id)` 检查 ID，并检查所有者的名字是插件名的形式（`[a-z][a-z0-9-]*`），不合法时同步抛 `Error`，不返回 Promise。它们会成为路径的两段，这里是文件系统的边界：不合规的值不能变成指向目录之外的路径。
- **日志。** 成功的操作不记日志。失败时由调用方决定是否记录；本插件自己只记两种情况：重新加密失败（`warn`），改名或删除经过重试才成功（`debug`）。记录里只有凭据 ID 和错误码。

### 重新加密

平台解密时可能告知密钥已经更换（`decrypt` 返回的 `reencrypt` 为 `true`）。这时 `get` 在返回之前用同一份明文重新加密并替换密文文件。这一步是这次 `get` 在队列里的那一项的一部分，直接走写文件的内部步骤，不调用公开的 `set`（它会排在这次 `get` 后面，而 `get` 又在等它）。这一步失败不影响 `get` 的结果：记一条 `warn`，明文照常返回，下一次 `get` 再试。

## 数据

### 文件

一个凭据一个文件：`<凭据目录>/<所有者>/<凭据 ID>`，例如 `credentials/models/crd_01jd3k8z5vq4w7r9t2y6n8b0ca`。凭据目录取自 `ctx.platform.paths().credentials`，所有者是调用方的插件名。

- 文件的内容只有密文：平台返回的 base64 文本，UTF-8，没有换行，没有别的字段。读出的内容不是完整的 base64（空文件、带换行、长度不对）时是 `credential.read_failed`，不发给平台。它不含凭据属于谁、何时写入；这些在引用它的记录里。
- 文件没有扩展名。同目录下的 `<凭据 ID>.tmp` 是写到一半的临时文件。
- 凭据目录和所有者的子目录在第一次 `set` 时创建（`mkdir`，`recursive`）；插件启动时不碰磁盘。`get` 与 `delete` 遇到目录不存在时，按文件不存在处理。
- 创建目录和文件时带权限位 `0o700` 与 `0o600`。它们在 Windows 上不起作用：默认目录位于当前用户的 `~/.sokami` 之下，沿用用户主目录的访问控制；密文本身由平台绑定到当前系统用户（[存储](../../../docs/subsystems/storage.md#凭据)）。
- 本插件没有表、设置和 RPC 方法，也不发事件。

### 写入

`set` 在加密成功之后依次：

1. 以写入方式打开 `<凭据 ID>.tmp`（已存在则截断），写入密文，`fsync`，关闭。
2. 把它改名为 `<凭据 ID>`，覆盖已有的文件。
3. 改名失败时删掉临时文件，以 `credential.write_failed` 失败。

改名是原子的：崩溃或断电之后，文件要么是旧的密文，要么是新的，不会是写了一半的。崩溃留下的 `.tmp` 文件不会被读取，下一次对同一个 ID 的 `set` 把它覆盖，`delete` 把它一并删掉。

### 删除

`delete` 删除 `<凭据 ID>` 与 `<凭据 ID>.tmp`。两个文件都不存在也算成功。

### 文件被别的程序占用

Windows 上，别的程序（杀毒软件、备份、索引）正打开着目标文件时，改名和删除会以 `EPERM`、`EBUSY` 或 `EACCES` 失败。这种占用通常只持续几十毫秒，所以这两个操作遇到这三种错误时重试：间隔 50、100、200 毫秒，连同第一次共 4 次。仍然失败才报告 `credential.write_failed` 或 `credential.delete_failed`。别的错误不重试。

本插件自己不会造成这种占用：同一个凭据的操作是排队的。

### 没有记录引用的文件

凭据的引用由业务插件维护。以[模型服务](../models/README.md)为例，先写入新密文，再提交新引用与旧密文回收记录。提交失败时清理尚未引用的新密文，提交后回收失败则保留待重试记录。写完密文、尚未登记就崩溃仍可能留下孤立文件。凭据插件不按文件年龄推断引用关系。

一个插件从应用里移除之后，它的子目录留在磁盘上，不清理。

## 配置

没有配置。重试的间隔是常量 `RETRY_DELAYS_MS`。

## 模型可见内容

无。凭据只进入发往模型服务的请求头，不进入模型能读到的内容，也不进会话事件。

## 验证过的行为

从仓库根目录运行 `node --test plugins/host/credentials/src/credentials.test.ts` 和 `node scripts/test-electron.ts plugins/host/credentials/src/credentials.test.ts`，分别核对开发环境与 Electron 内置 Node 的行为。两者使用模拟加密平台。系统凭据能否随数据迁移，需要在打包应用中实际读回并使用，见[验收记录](../../../docs/remediation-validation.md)。

下面的文件系统行为另在探针里运行过（Windows 11、Node 26.13.1，探针 `probe12`），测试里是模拟的：

- 目标文件被另一个句柄打开时，改名以 `EPERM` 失败，临时文件留在原地。所以失败之后要删临时文件，并且值得重试。

没有运行过：平台真的告知密钥已更换（`shouldReEncrypt` 为真）的情况，测试里用假的平台触发。

## 测试

[凭据测试](src/credentials.test.ts)在临时目录里用真实的文件；平台是假的（可逆的假加密，能按需失败、让一次加密停住、或宣布密钥已更换）；个别文件操作按测试替换成会失败的，等待用假的 `sleep`。

- `set` 之后 `get` 得到同一个明文；第二次 `set` 替换；磁盘上的文件内容不含明文；每次 `get` 都读文件并请平台解密。
- 所有者：别的所有者用同一个 ID `get` 是 `credential.not_found`，`delete` 不影响原来的凭据；经真实的插件装配时，所有者就是调用方的插件名，文件在 `credentials/<插件名>/` 下，第一次 `set` 之前目录不存在。
- `get`：文件或目录不存在是 `credential.not_found`；内容不是完整的 base64、文件读不出来是 `credential.read_failed`；平台的三种错误原样抛出。
- `delete`：之后 `get` 是 `credential.not_found`；对不存在的凭据成功；连同 `.tmp` 一起删；崩溃留下的 `.tmp` 不会被读到，下一次 `set` 把它覆盖。
- 加密失败时磁盘上没有任何新文件、原有的凭据不变；改名失败时临时文件被删掉、原文件不变。
- 排队：对同一个 ID 连续调用 `set`、`get`、`set`、`get`、`delete`、`get`，结果与依次执行相同；另一个 ID 不等待；前一个操作失败不挡住后面的。
- 重试：改名前三次以 `EPERM`、`EBUSY`、`EACCES` 失败、第四次成功时 `set` 成功并记一条 `debug`；四次都失败时是 `credential.write_failed`；别的错误（`ENOSPC`）不重试；删除同样。
- 重新加密：密钥更换后 `get` 把文件换成新密文，再下一次 `get` 不再重新加密；重新加密失败（写不进去、平台不可用）时 `get` 仍然返回明文，记 `warn`，下一次再试。
- 不合法的 ID（含路径分隔符、前缀不对、大写）和所有者在碰文件系统之前被拒绝；空的或超长的 `secret` 不发给平台。
- 四种 `credential.*` 错误的 `message`、`details`、`cause`、`stack` 里不含明文和密文。

## 限制与后续

- 没有列出全部凭据的方法，也不清理没有记录引用的文件和已移除插件的子目录。
- 凭据只有一种：一段字符串。OAuth 的令牌、刷新和授权流程属于后续版本，届时在本插件之上加，不改变文件的形式。
- 密文绑定当前系统用户和对应 `%LOCALAPPDATA%\Sokami\runtime\<rootHash>\Local State` 里的密钥。换了机器或用户之后密文解不开，`get` 以 `platform.decrypt_failed` 失败，需要重新填写（[备份与导出](../../../docs/subsystems/storage.md#备份与导出)）。
- 明文在内存里的时间由调用方决定。JavaScript 的字符串不能主动清零，本插件不假装能做到。
- Android 本机后端由原生 [SecretStore](../../android/core/src/main/kotlin/com/mashiro/sokami/core/SecretStore.kt) 管理密钥和密文。远程端使用 Host 上已配置的服务，不从这条连接读取原始凭据。
