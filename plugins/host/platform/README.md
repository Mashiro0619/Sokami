# @sokami/host-platform

`ctx.platform` 封装 Host 与桌面主进程或无界面入口之间的私有连接，处理凭据、插件编译、浏览器调用、启动结果和退出。

- 依赖的服务：无。
- 使用者：[`storage`](../storage/README.md)、[`logger`](../logger/README.md)、[`credentials`](../credentials/README.md)（目录的路径）；`credentials`（加解密）。
- 它不在组合的清单里，由 [`apps/host`](../../../apps/host/README.md) 固定挂载，挂载时收到入口交来的 `PlatformLink`（[组合](../../../docs/subsystems/plugins.md#组合)）。它没有可由用户补丁修改的配置。
- 平台连接的定位与规则见[通信协议](../../../docs/subsystems/protocol.md#平台连接)。需要窗口的系统能力（选择文件夹、打开链接、窗口控制）不走这里，由界面一侧的 [`native`](../../desktop/native/README.md) 提供。

## 服务

```ts
export interface PlatformPaths {
  readonly root: string;          // <根目录>
  readonly data: string;          // <根目录>/data
  readonly credentials: string;   // <根目录>/credentials
  readonly logs: string;          // <根目录>/logs
}

export interface PlatformService {
  paths(): PlatformPaths;
  compilePlugin(input: PluginCompileRequest): Promise<PluginCompileOutput>;
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<{ plaintext: string; reencrypt: boolean }>;
}
```

| 方法 | 语义 | 失败 |
|---|---|---|
| `paths()` | 返回应用数据根目录及三个子目录的绝对路径。同步，值在 Host 的整个生命周期里不变。目录由各自的所有者在第一次使用时创建，本方法不创建 | 不失败 |
| `encrypt(plaintext)` | 请平台把明文加密，返回 base64 的密文。平台不保存任何东西 | `platform.encryption_unavailable`、`platform.unavailable` |
| `decrypt(ciphertext)` | 请平台把 base64 的密文解密。`reencrypt` 为 `true` 表示平台的密钥已经更换，调用方应当用返回的明文重新加密并替换保存的密文 | `platform.decrypt_failed`、`platform.encryption_unavailable`、`platform.unavailable` |

错误码是 `src/protocol.ts` 里的常量对象 `PlatformErrorCode`（`encryptionUnavailable`、`decryptFailed`、`unavailable`）加同名的联合类型。平台一侧只能 `import type`，用联合类型约束它自己写的两个字面量。

| `SokamiError` 的 `code` | 何时 | 由谁产生 |
|---|---|---|
| `platform.encryption_unavailable` | 平台的加密不可用。Windows 上 `safeStorage` 在应用就绪之后总是可用，这种情况主要出现在别的平台 | 平台返回 |
| `platform.decrypt_failed` | 密文解不开：换了系统用户、保护密钥丢失、密文损坏 | 平台返回 |
| `platform.unavailable` | 平台在 10 秒内没有回应，或平台连接已经结束 | 本插件 |

规则：

- 明文和密文都不进日志。失败时记录的只有方法名和错误码。
- `encrypt` 与 `decrypt` 没有取消：它们很快，调用方不传 `signal`。
- 10 秒的上限是常量 `PLATFORM_REQUEST_TIMEOUT_MS`，不是配置。加解密是无状态的，超时之后平台即使仍然完成了这次请求，也不留下任何需要对账的状态；所以这里可以设上限，而 GUI 连接上的请求不设（[请求与通知](../../../docs/subsystems/protocol.md#请求与通知)）。
- 加密不可用时不退化成明文：错误原样交给调用方，保存凭据的操作失败（[凭据](../../../docs/subsystems/storage.md#凭据)）。

## 协议

平台连接上的消息。类型在 `src/protocol.ts`，平台一侧（[`apps/desktop`](../../../apps/desktop/README.md) 的主进程）`import type` 它来实现另一端。这些方法不登记到 `@sokami/contracts` 的 `Methods`：它们不在 GUI 连接上。

```ts
// src/protocol.ts
export interface PlatformRequests {
  "platform/plugin/compile": { params: PluginCompileRequest; result: PluginCompileReply };
  "platform/credential/encrypt": { params: { plaintext: string }; result: { ciphertext: string } };
  "platform/credential/decrypt": { params: { ciphertext: string }; result: { plaintext: string; reencrypt: boolean } };
}

export interface HostRequests {
  "host/shutdown": { params: Record<string, never>; result: Record<string, never> };
}

export interface PlatformNotifications {
  "host/startFailed": StartFailure;
}

export interface StartFailure {
  kind: "profile" | "assembly";
  message: string;                                              // 一句英文的概括
  path?: string;                                                // profile：出错的位置，例如 host.sessions.config.autoTitle
  failed?: { id: string; code?: string; message: string }[];    // assembly：启动失败的插件；code 是 SokamiError 的 code
  waiting?: { id: string; missing: string[] }[];                // assembly：停在等待的插件和各自缺的服务
}
```

| 消息 | 方向 | 语义 |
|---|---|---|
| 请求 `platform/plugin/compile` | Host → 平台 | 串行编译插件，排队和执行合计限时 60 秒，Host 请求限时 65 秒。只返回内存产物、哈希和警告或明确的失败原因。类型见 [protocol.ts](src/protocol.ts) |
| 请求 `platform/credential/encrypt` | Host → 平台 | `plaintext` 是 1–65536 个字符的字符串。返回 base64 的密文 |
| 请求 `platform/credential/decrypt` | Host → 平台 | `ciphertext` 是 base64 字符串。返回明文与 `reencrypt` |
| 通知 `host/startFailed` | Host → 平台 | Host 的装配以失败告终，或用户补丁里给 Host 的一段不合法。一次启动至多发一次 |
| 请求 `host/shutdown` | 平台 → Host | 要求 Host 收尾。Host 完成收尾之后才回应 `{}` |

- 平台连接没有握手：两端是同一次构建的产物。连接建立后任何一方都可以立刻发消息。
- 平台一侧的错误用 `-32000` 加 `data.code`（上表的 `platform.encryption_unavailable`、`platform.decrypt_failed`），形式与 GUI 连接相同。本插件把它们转成同名的 `SokamiError`。
- 平台校验每个请求的参数，不合法时返回 `-32602`。本插件把它当作缺陷：记 `error`，以 `platform.unavailable` 失败。
- 桌面上平台用 `safeStorage.encryptStringAsync` 与 `decryptStringAsync` 实现这两个方法，`reencrypt` 取自后者返回的 `shouldReEncrypt`。

### 启动失败的报告

入口在装配以失败告终时兑现 `link.startFailure`，本插件随即发出 `host/startFailed`。

- Host 不自己退出。平台收到这条通知后记下原因，然后按正常退出的流程发 `host/shutdown`：已经启动的插件照常收尾（例如数据库做检查点后关闭），Host 回应，平台结束进程。启动失败因此不需要另一条退出的路径，也不存在“消息刚发出进程就退出、对端没收到”的问题。
- `failed[].message` 与 `message` 在发出之前经过 [`redact`](../../../packages/contracts/README.md#redact)。
- 界面怎样把它显示成启动失败视图，见 [`apps/desktop`](../../../apps/desktop/README.md)。

### 退出

收到 `host/shutdown` 时，处理函数调用 `link.shutdown()` 并等它兑现，然后回应 `{}`。

- `link.shutdown()` 由入口实现：它让 [`rpc`](../rpc/README.md) 停止接受新请求，然后按挂载的逆序卸载其余插件，每个插件在自己的清理函数里收尾。过程见 [`apps/host`](../../../apps/host/README.md)。
- 本插件不在这次卸载之内：它要留着把回应发出去。回应之后平台结束进程，本插件的清理函数不保证运行，它也没有需要落盘的状态。
- 收尾期间又收到 `host/shutdown`：等同一次收尾，一起回应。
- 收尾期间 `encrypt`、`decrypt` 照常可用：正在结束的轮次不需要它们，但别的插件的清理不应当因为平台服务提前消失而失败。
- Host 这一侧不给收尾设上限。平台等回应的上限在 [`apps/desktop`](../../../apps/desktop/README.md)，到时它直接结束进程，没有结束的轮次由下次启动的[补记](../../../docs/subsystems/sessions.md#启动时补记)处理。
- [Host 卸载](../../../apps/host/README.md#退出)期间报告错误时，`link.shutdown()` 在其余清理结束后拒绝。平台插件记下 `host shutdown failed` 并返回 RPC 错误 `host.shutdown_failed`，不向调用端暴露底层错误详情。

## 数据

没有表、设置和文件。它拥有平台连接：`apply` 里用 `@sokami/rpc/node` 的 `createConnection(link.transport, { onRequest })` 建立，插件卸载时关闭。

`ctx.platform` 封装 Host 与桌面主进程或无界面入口之间的私有连接，处理凭据、插件编译、浏览器调用、启动结果和退出。

## 配置

没有 `Config`。`apply(ctx, link)` 的第二个参数是入口交来的对象：

```ts
import type { Transport } from "@sokami/rpc";

export interface PlatformLink {
  readonly paths: PlatformPaths;                  // 随启动参数到达
  readonly transport: Transport;                  // 平台连接的传输
  readonly startFailure: Promise<StartFailure>;   // 装配失败时兑现；成功时永不兑现
  shutdown(): Promise<void>;                      // 卸载其余插件，全部结束后兑现
}
```

## 模型可见内容

无。

## 测试

用 `@sokami/rpc/testing` 的 `memoryTransportPair()` 测试：`encrypt`、`decrypt` 的往返；平台返回的两种错误转成同名的 `SokamiError`；10 秒内没有回应时以 `platform.unavailable` 失败（用假的定时器）；连接结束后的调用立刻失败；`host/shutdown` 等 `link.shutdown()` 兑现后才回应，重复的 `host/shutdown` 只触发一次收尾；`startFailure` 兑现后发出一条 `host/startFailed`。

## 限制与后续

- 平台一侧是无状态的：不缓存明文，不保存密文。密文文件归 [`credentials`](../credentials/README.md)。
- 桌面上 `decryptStringAsync` 返回的 `shouldReEncrypt` 在什么情况下为真，Electron 的文档只说“密钥已经轮换或有了新的密钥”。重新加密的做法在 `credentials`，这条路径在真机上很难触发，实现时用假的平台测试它。
- Android 端改为纯原生 Kotlin 应用（不运行 Node Host），不使用本平台连接（[Android 提案](../../../.agents/notes/proposed/architecture/2026-11-16-android.md)）。
