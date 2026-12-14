# @sokami/host-models

`model.image_unavailable` 表示当前轮的图片无法读取或超出总预算。会话层在调用模型服务前结束该步，记录受影响附件名，不产生这一步的模型调用。

模型服务与模型的配置、模型请求的统一入口、适配器注册表。[`sessions`](../sessions/README.md) 经 `ctx.models.stream()` 发请求；桌面的 [`models`](../../desktop/models/README.md) 插件经 RPC 管理配置；[`model-pi-ai`](../model-pi-ai/README.md) 向它注册适配器。

依赖的服务：`storage`、`rpc`、`credentials`、`settings`。

一个模型服务可以配置多个模型，共用服务的认证设置。每个服务至多保存一份本地 API Key 引用，可另设一个环境变量名。请求优先读本地密文，没有本地引用才查该变量。解密失败或配置的环境变量没有值时返回凭据错误。两者都未设置时，交给适配器处理无需 Key 的服务。见[取用顺序](src/requests.ts)。

本插件不认识任何协议，也不发 HTTP 请求：它保存配置、取凭据、按协议找到适配器并把调用交给它。配置对象、流事件、`AssistantOutput`、错误分类的含义见[模型层](../../../docs/subsystems/models.md)，这里写签名和每个方法的行为。

## 服务

`ctx.models`。只读数据库的方法同步；碰凭据文件或网络的方法异步。配置方法失败时抛 `SokamiError`，`code` 与协议一节的 `data.code` 相同。

```ts
type ModelProtocol =
  | "openai-completions"
  | "openai-responses"
  | "anthropic-messages"
  | "google-generative-ai";
type AuthMode = "default" | "bearer";
type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ProviderProxy = { mode: "inherit" } | { mode: "direct" } | { mode: "custom"; url: string };
type GlobalProxyMode = "system" | "direct" | "custom";
type RetryStrategy = "exponential" | "fixed";

interface ModelProviderApiKey {
  set: boolean;         // 是否在本机凭据库保存了 Key
  hint: string | null;  // 本地 Key 的末四位，不足 16 个字符或未保存时为 null
  envVar: string | null;// 环境变量名引用（POSIX 变量名），本地 Key 缺失时回落
  envSet: boolean;      // envVar 在 Host 当前进程环境中是否存在非空值
  unreadable: boolean;  // 本地已保存的密文凭据在本机无法读取或解密（由 modelProvider/list 探测）
}

interface ModelProvider {
  id: ModelProviderId;                       // mpr_ 开头
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl: boolean;                          // true：baseUrl 视为完整请求地址，不拼接协议路径
  apiKey: ModelProviderApiKey;
  authMode: AuthMode;                        // 默认认证头模式："default" 或 "bearer"
  cacheRetention: CacheRetention;            // 默认 Prompt Cache 保留策略："none" | "short" | "long"（默认 "short"）
  headers: Record<string, string>;
  compat: JsonObject | null;
  proxy: ProviderProxy;                      // 默认 { mode: "inherit" }（跟随全局代理设置）
  revision: string;
  createdAt: number;
  updatedAt: number;
  models: Model[];                           // 按添加的先后，见“配置方法”
}

interface Model {
  id: ModelId;                               // mdl_ 开头
  providerId: ModelProviderId;
  modelId: string;                           // 发给服务的模型名
  name: string;
  protocol: ModelProtocol | null;            // 首选默认协议覆盖；null 继承服务（或 protocols 首项）
  protocols: ModelProtocol[] | null;         // 支持的全部线协议（1–4 项去重）；null 表示仅用默认协议
  baseUrl: string | null;                    // 地址覆盖；null 继承服务（跨协议时自动规范化）
  fullUrl: boolean;                          // 仅在 baseUrl 非空时生效
  contextWindow: number;
  maxOutputTokens: number;
  reasoningLevels: Exclude<ReasoningLevel, "off">[];   // 空数组表示不支持思考
  reasoningOffParam: string | null;          // null：按协议默认；""：强制省略；非空：自定义关闭参数
  input: ("text" | "image")[];
  compat: JsonObject | null;                 // 模型级兼容覆盖；null 继承服务
  authMode: AuthMode | null;                 // 认证头模式覆盖；null 继承服务
  cacheRetention: CacheRetention | null;     // Prompt Cache 保留策略覆盖；null 继承服务
  revision: string;
  createdAt: number;
  updatedAt: number;
}

interface ModelService {
  // 配置
  listProviders(): ModelProvider[];
  getProvider(id: ModelProviderId): ModelProvider | undefined;
  getModel(id: ModelId): Model | undefined;
  resolveProtocols(
    providerProtocol: ModelProtocol,
    model: Pick<Model, "protocol" | "protocols">,
  ): { supported: ModelProtocol[]; defaultProtocol: ModelProtocol };
  resolveEffectiveBaseUrl(
    provider: Pick<ModelProvider, "protocol" | "baseUrl" | "fullUrl">,
    model: Pick<Model, "protocol" | "protocols" | "baseUrl" | "fullUrl">,
    protocolOverride?: ModelProtocol,
  ): { protocol: ModelProtocol; baseUrl: string; fullUrl: boolean };
  createProvider(input: ModelProviderInput): Promise<ModelProvider>;
  updateProvider(id: ModelProviderId, patch: ModelProviderPatch, revision: string): Promise<ModelProvider>;
  deleteProvider(id: ModelProviderId): Promise<void>;
  createModel(input: ModelInput): Model;
  updateModel(id: ModelId, patch: ModelPatch, revision: string): Model;
  deleteModel(id: ModelId): void;
  exportConfig(): ExportedModelsConfig;
  importConfig(config: ExportedModelsConfig): ImportModelsResult;
  revealApiKey(id: ModelProviderId): Promise<string | null>;

  // 请求
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  check(draft: ModelProviderDraft, signal?: AbortSignal): Promise<CheckResult>;
  checkModel(id: ModelId, signal?: AbortSignal, protocol?: ModelProtocol): Promise<CheckResult>;
  listRemoteModels(draft: ModelProviderDraft, signal?: AbortSignal): Promise<RemoteModelsResult>;

  // 适配器
  registerAdapter(adapter: ModelAdapter): () => void;
}
```

### 配置方法

```ts
interface ModelProviderInput {
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl?: boolean;                  // 缺省 false
  apiKey?: string;                    // 缺省：不设本地 Key
  apiKeyEnv?: string | null;          // 缺省 null（POSIX 环境变量名）
  authMode?: AuthMode;                // 缺省 "default"
  cacheRetention?: CacheRetention;    // 缺省 "short"
  headers?: Record<string, string>;   // 缺省 {}
  compat?: JsonObject | null;         // 缺省 null
  proxy?: ProviderProxy;              // 缺省 { mode: "inherit" }
}

interface ModelProviderPatch {
  name?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  fullUrl?: boolean;
  apiKey?: string | null;             // 缺省：保留；字符串：整体替换；null：清除
  apiKeyEnv?: string | null;          // 缺省：保留；字符串：整体替换；null：清除
  authMode?: AuthMode;
  cacheRetention?: CacheRetention;
  headers?: Record<string, string>;   // 给出时整体替换
  compat?: JsonObject | null;
  proxy?: ProviderProxy;
}

interface ModelInput {
  providerId: ModelProviderId;
  modelId: string;
  name?: string;                      // 缺省同 modelId
  protocol?: ModelProtocol | null;    // 缺省 null（继承服务）
  protocols?: ModelProtocol[] | null; // 缺省 null（单协议）；传入多协议时自动去重并与 protocol 对齐
  baseUrl?: string | null;            // 缺省 null（继承服务）
  fullUrl?: boolean;                  // 缺省 false（仅 baseUrl 非空时生效）
  contextWindow?: number;             // 这四项缺省时由适配器的 describeModel() 给出，见下
  maxOutputTokens?: number;
  reasoningLevels?: Exclude<ReasoningLevel, "off">[];
  reasoningOffParam?: string | null;  // 缺省 null
  input?: ("text" | "image")[];
  compat?: JsonObject | null;         // 缺省 null
  authMode?: AuthMode | null;         // 缺省 null
  cacheRetention?: CacheRetention | null; // 缺省 null
}

type ModelPatch = Partial<Omit<ModelInput, "providerId">>;
```

| 方法 | 语义 |
|---|---|
| `listProviders()` | 全部模型服务，按添加的先后，各带自己的模型。不含任何明文 Key。 |
| `getProvider(id)`、`getModel(id)` | 不存在时返回 `undefined`。 |
| `createProvider(input)` | 生成 `mpr_` ID。有 `apiKey` 时生成 `crd_` ID 并先 `ctx.credentials.set()`，再插入行；插入失败则删掉刚写的凭据并抛出原错误。发通知 `modelProvider/updated`。新服务没有模型。 |
| `updateProvider(id, patch, revision)` | 服务不存在 → `model_provider.not_found`；`revision` 不是当前值 → `model_provider.conflict`。字段按补丁覆盖，`apiKey` 的三种取值与各步的先后见[修改模型服务的步骤](#修改模型服务的步骤)。改 `protocol` 或 `baseUrl` 不影响已有的模型。发通知 `modelProvider/updated`。 |
| `deleteProvider(id)` | 在同一事务内登记旧凭据回收、删除服务和关联模型。提交后逐条发 `model/removed`，再发 `modelProvider/removed`，清理已失效的默认选择，回收旧密文。 |
| `createModel(input)` | 服务不存在 → `model.provider_not_found`；同一服务下 `modelId` 已存在 → `model.duplicate`。缺省的容量字段取 `adapter.describeModel(provider, modelId)` 的值；该协议没有适配器时取保守默认（`src/protocol.ts` 的常量 `ConservativeModelDefaults`，适配器不认识模型时给的也是它）：`contextWindow` 128000、`maxOutputTokens` 8192、`reasoningLevels` `[]`、`input` `["text"]`。补出的值与调用方给的值合在一起要满足[容量的约束](#容量的约束)。发通知 `model/updated`。 |
| `updateModel(id, patch, revision)` | 模型不存在 → `model.not_found`；`revision` 校验同上（`model.conflict`）。改 `modelId` 撞上同服务的另一个模型 → `model.duplicate`。补丁与库里的值合并后不满足[容量的约束](#容量的约束) → `model.invalid_capacity`。发通知 `model/updated`。 |
| `deleteModel(id)` | 删除这一行，发通知 `model/removed`。设置 `models.defaultModel` 正指向它时，在删除提交之后一并重置默认模型、协议和思考强度并通知本地窗口。 |
| `exportConfig()` | 导出全部模型服务与模型的无密钥配置 JSON（`{ version: 1, providers }`），仅包含 `apiKeyEnv` 等环境变量引用，不含任何本地加密 API Key 明文或密文，并自动剥离自定义代理 URL 中的用户名与密码。 |
| `importConfig(config)` | 按合并模式导入无密钥配置：按 `(name, protocol, baseUrl, fullUrl)` 匹配已有服务并补充其中尚未存在的 `modelId`（重复模型跳过不覆盖，已有本地 Key 保持不变）；未匹配的服务新建为无本地 Key 条目并统计 `needsApiKeyCount`（未设置本地 Key 且 `apiKeyEnv` 未解析）。全部落库后发出 `modelProvider/updated` 与 `model/updated` 通知。 |

每个改动在事务提交之后、同一个同步步骤里发出通知，中间不让出事件循环；失败的操作不发通知。

顺序：“按添加的先后”是按 `createdAt` 升序，时间相同时再按 `id` 升序（ID 是 ULID，同一毫秒内也递增）。模型服务的列表与一个服务名下的模型都按这一条；桌面的镜像用同一条规则排序。

删除模型与把默认模型置空是两步，不在一个事务里：`ctx.settings.set()` 写库之后立刻通知，不能放进别人的事务（[`settings`](../settings/README.md#服务)）。两步之间崩溃时默认模型指向一个已经删除的模型；界面把指向不存在的模型的默认值当作没有设置，新会话改用第一个模型（[新会话的默认选择](../../desktop/models/README.md#新会话的默认选择)），下一次删除或选用模型时这个值被改写。

删除对其他对象的影响：

- **会话**：会话记录的模型 ID 不改写。指向已删除模型的会话仍可查看，`turn/start` 和 `turn/retry` 返回 `turn.model_unavailable`，直到用户用 `session/setModel` 另选一个。
- **进行中的请求**：`stream()` 在第一个 `await` 之前已经取好服务与模型的快照，随后取一次凭据；删除或修改配置不会中止它，也不会改变它；改动从下一次请求起生效。
- **凭据**：随服务解除引用，密文回收见下节。

### 修改模型服务的步骤

`updateProvider` 与 `deleteProvider` 要等凭据文件的读写，中间会让出事件循环。两条规则保证它们不互相踩到：

- **同一个模型服务的 `updateProvider`、`deleteProvider` 逐个执行。** 后一个等前一个结束才开始，开始时才读行、查 `revision`；不同的模型服务之间互不等待。所以等凭据的那段时间里，这个服务的行不会被另一次修改或删除改掉。同步的 `createModel`、`updateModel`、`deleteModel` 不排队，它们不改服务行里 `updateProvider` 要写的列。
- **数据行在一个同步步骤里写完。** 等完凭据之后，改行、加 `revision`、发通知之间不再让出事件循环。

`updateProvider` 按 `patch.apiKey` 分三种：

| `apiKey` | 步骤 | 中途失败 |
|---|---|---|
| 省略 | 读行并检查，改行 | — |
| 字符串 | 校验合并后的配置，写入新凭据，再提交引用变更和旧凭据回收记录 | 提交前失败时保留旧引用，清理未引用的新密文。提交后回收旧密文失败时发出警告，保留回收记录待重试。 |
| `null` | 校验合并后的配置，提交清空凭据引用和回收记录，通知后删除旧密文 | 校验或事务失败时原凭据仍可用。回收失败会记录警告，下一次启动时重试。 |

迁移 0006 新增 `models_credential_cleanup(credential_id TEXT PRIMARY KEY)`。写新密文前先登记 ID，提交服务引用时在同一事务撤销登记，旧 ID 同时进入回收表。插件启动时只重试表中的未引用 ID，成功后移除记录。

- 更换 Key 写的是新的凭据 ID，不原地覆盖：这样“改行失败”时旧 Key 原样还在，失败的修改没有留下一半的结果。
- “读行并检查”即服务不存在 → `model_provider.not_found`，`revision` 不是当前值 → `model_provider.conflict`，都发生在碰凭据之前。

### 容量的约束

`maxOutputTokens` 不大于 `contextWindow`。两个数可能来自不同的来源（调用方、目录、保守默认、服务的模型列表），所以在三处各检查一次：

| 位置 | 两个数怎么来 | 不满足时 |
|---|---|---|
| `createModel` | 调用方给的，加上 `describeModel()` 补的 | 两个都是调用方给的：参数 schema 已经拒绝（`-32602`）。有一个是补出来的：改补出来的那个，使两者相等（调用方给了 `contextWindow` 4096、补出的 `maxOutputTokens` 是 8192 时存 4096；调用方只给了 `maxOutputTokens` 200000、补出的 `contextWindow` 是 128000 时存 200000） |
| `updateModel` | 补丁里的，加上库里的 | 两个都在补丁里：参数 schema 已经拒绝。只改了一个：抛 `model.invalid_capacity`，不修改 |
| `listRemoteModels` | 服务给的，加上 `describeModel()` 补的 | 有一个是补出来的：同 `createModel`。两个都是服务给的：把 `maxOutputTokens` 压到 `contextWindow` |

所以 `RemoteModel` 与保存下来的 `Model` 总是满足这条约束，界面把列表里的容量原样交回 `model/create` 不会被拒绝。

### API Key

- 明文只经 `createProvider`、`updateProvider`、`check`、`listRemoteModels` 的 `apiKey` 字段进入，立即交给 `ctx.credentials`，不写数据库、日志、事件，也不出现在 `modelProvider/list`、通知和导出 JSON 里；用户在界面主动点击查看/复制本机已保存 Key 时，按需经 `modelProvider/revealApiKey({ providerId })` 单次解密返回 `{ apiKey: string | null }`。
- `ModelProvider.apiKey` 是 `{ set, hint, envVar, envSet, unreadable }`：`set` 表示本机凭据库是否保存了 Key；`hint` 是本地 Key 的末四位（无 Key 或不足 16 字符时为 `null`）；`envVar` 是配置的 POSIX 环境变量名；`envSet` 表示 `envVar` 在 Host 当前进程环境中是否存在非空值；`unreadable` 在 RPC `modelProvider/list` 时异步探测每个本地凭据是否能读取并解密（失败如换机同步导致 DPAPI 无法解密时为 `true`，供界面告警提示重新填写）。
- 凭据解析优先级：本机已保存的 `credential_id` 优先；本地未保存（或 `draft.apiKey === null`）时若配置了 `apiKeyEnv`，读取 `process.env[apiKeyEnv]` 的首尾去空非空值，并把该环境变量值一并纳入 `redact` 脱敏集合；若本机 `credential_id` 存在但解密/读取失败，直接返回 `model.credential_unavailable`，不悄悄回落到环境变量。
- 保存前去掉首尾空白；去掉后为空，或含有不能放进 HTTP 头的字符（码点小于 0x21 或大于 0x7E），按参数错误拒绝（`-32602`）。
- `ctx.credentials.set()` 失败（平台加密不可用）时，创建和修改整体失败，错误原样上抛，不退化成明文保存。

### stream

```ts
interface ModelRequest {
  modelId: ModelId;
  protocol?: ModelProtocol;          // 缺省用模型的首选默认协议；显式指定时必须在模型支持列表内
  system: string;
  systemParts?: readonly string[];   // 可选静态系统分段（如 [全局, 项目+预设]），供 Anthropic 双断点缓存
  messages: ModelMessage[];
  tools?: ModelToolDefinition[];     // 声明给模型的工具列表；省略或为空表示纯文本生成
  toolTimeline?: ModelToolTimelineEntry[]; // 可选窗口内工具快照时间线（用于原生增量工具变更）
  toolChoice?: ToolChoice;           // 可选 "auto" 或 "none"
  reasoning: ReasoningLevel;         // "off"：不带思考参数
  temperature?: number;              // 可选采样温度覆盖（如 Guardian 自动审查使用 0）
  cacheKey?: string;                 // 可选稳定缓存/亲和路由会话键（如根 sessionId 或 guardian:<id>）
  cacheWarming?: boolean;            // true 时发送 1-token 非续写保活请求且不重试（跳过预算式思考模型）
  estimatedInputTokens?: number;     // 最终输入估算，仅供适配器分配输出空间，不作为模型输入
  maxOutputTokens?: number;          // 缺省用模型的 maxOutputTokens
}

type ModelMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; output: AssistantOutput; source: { providerId: ModelProviderId; modelId: string } };

type ModelStreamEvent =
  | { type: "start" }
  | { type: "retrying"; attempt: number; maxAttempts: number; delayMs: number; error: ModelError }
  | { type: "text.delta"; index: number; text: string }
  | { type: "thinking.delta"; index: number; text: string }
  | { type: "block.end"; index: number; block: AssistantOutput["blocks"][number] }
  | { type: "end"; output: AssistantOutput };
```

`AssistantOutput`、`ModelError`、`ModelUsage`、`ModelTiming` 的定义与含义见[模型层](../../../docs/subsystems/models.md)。助手消息的 `source` 是产生它的服务 ID 和上游模型名，取自当时的 `step.started` 快照，适配器靠它判断 `replay` 能不能用。

调用的过程：

1. 同步读出模型和它的服务。任何一个不存在，或该协议没有注册适配器：流只产出一个 `end`，`outcome` 为 `failed`，分类码 `model.unavailable`，不可重试。
2. `reasoning` 不是 `"off"` 且不在模型的 `reasoningLevels` 里：同样以 `model.invalid_request` 结束。`sessions` 在接受轮次时已经校验过，这里是服务自身的边界。
3. 服务有 `credential_id` 时 `await ctx.credentials.get()` 取明文。它的任何失败（文件丢失、读不出来、解不开、平台不可用）都以 `model.credential_unavailable` 结束；`rawMessage` 是那个错误的 `code` 与 `message`（例如 `credential.not_found: …`），里面没有明文和密文。请求没有发出。
4. 把 `AdapterCall`（`{ endpoint, model, request }`，见[适配器](#适配器)）交给适配器的 `stream()`，转发它的事件。

保证：

- 流总是以恰好一个 `end` 结束，之后不再有事件。`stream()` 不抛异常，不拒绝。适配器抛出异常或没给 `end` 就结束时，本插件补一个 `failed`／`model.unknown` 的 `end`，带上已见到的块；`rawMessage` 是异常的 `message`，没给 `end` 就结束时是 `adapter stream ended without an end event`。同时记一条 `error` 日志（`model adapter failed`，带适配器的 `id` 与异常）。异常的文本可能带着 Key，写进 `end` 和日志之前都先经过下面那条带 `secrets` 的脱敏：Host `logger` 自己的脱敏不知道这次请求的 Key。
- `signal` 中止后，流以 `outcome: "interrupted"` 的 `end` 结束，`blocks` 是已收到的部分。调用方提前停止迭代（`return()`）等同于中止。
- 流事件的间隔有上限：从调用适配器到第一个流事件、以及相邻两个流事件之间，超过 `streamIdleTimeoutMs` 时本插件中止这次适配器调用，流以 `failed`／`model.timeout` 的 `end` 结束，带上已见到的块。
- 中止之后的收尾有上限：`signal` 中止（或上一条的超时）之后，适配器在 `abortGraceMs` 之内给出的 `end` 原样转发；超过时本插件自己给出 `end`，并不再读适配器的流。所以“停止”不会因为适配器或底层库不响应中止而停不下来。
- 错误文本离开本插件之前经过脱敏：适配器给出的 `ModelError`（包括 `rawMessage`）和适配器抛出的异常，在写进流事件、返回值、日志之前用 [`redact`](../../../packages/contracts/README.md#redact) 处理，`secrets` 是这次请求的 API Key 与自定义请求头的全部值。`check`、`checkModel` 与 `listRemoteModels` 返回的错误、它们记的日志同样处理。
- 明文 Key 只存在于这次调用的局部变量里。
- 自动重试：在尚未产出任何内容块之前，若适配器返回 `model.rate_limited`、`model.server_error`、`model.network` 或 `model.timeout` 错误且 `models.retryMaxAttempts > 0`，本插件按 `models.retryStrategy`（指数退避或固定间隔）与 `models.retryBaseDelayMs`（遇到 `error.retryAfterMs` 时以它为下界）等待后自动重试，期间产出 `retrying` 事件；等待期间收到 `signal` 中止立即以 `interrupted` 结束。已输出内容后出错、或非瞬时错误不自动重试；不换模型、不降级参数。
- 耗时计量：每次适配器请求尝试独立以单调时钟记录 `ModelTiming`（`durationMs`、首个流事件 `ttftMs`、解码期 `decodeMs`）并附在终态 `AssistantOutput.timing` 上；自动重试的退避等待不计入下一次尝试的耗时。

### check

检查一份模型服务配置能否连通（`check()`），或测试单个已保存模型是否可用（`checkModel()`）。`check()` 的配置可以是还没保存的表单内容。

```ts
interface ModelProviderDraft {
  providerId?: ModelProviderId;       // 已保存的服务
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl?: boolean;                  // 缺省：用 providerId 已保存的；没有 providerId 时是 false
  apiKey?: string | null;             // 缺省：用 providerId 已保存的 Key；null：不带本地 Key（可回落到 apiKeyEnv）
  apiKeyEnv?: string | null;          // 缺省：用 providerId 已保存的 apiKeyEnv；null：不回落环境变量
  authMode?: AuthMode;                // 缺省：用 providerId 已保存的；没有 providerId 时是 "default"
  cacheRetention?: CacheRetention;    // 缺省：用 providerId 已保存的；没有 providerId 时是 "short"
  headers?: Record<string, string>;   // 缺省：用 providerId 已保存的；没有 providerId 时是 {}
  compat?: JsonObject | null;         // 缺省：用 providerId 已保存的；没有 providerId 时是 null
  proxy?: ProviderProxy;              // 缺省：用 providerId 已保存的；没有 providerId 时是 { mode: "inherit" }
}

type CheckResult =
  | { type: "ok"; via: "request" | "list"; latencyMs: number }
  | { type: "failed"; error: ModelError };
```

- `check(draft, signal)`：请求服务的模型列表，成功即连通，`via: "list"`，不消耗 token。当生效的 `fullUrl === true` 时无法拼接列表接口，直接返回 `{ type: "failed", error: model.invalid_request }`。失败是正常返回值（`type: "failed"`），不抛异常。`providerId` 不存在才抛 `model_provider.not_found`。
- `checkModel(id, signal)`：读取已保存的模型及其所属模型服务与凭据，解析模型级覆盖（`protocol`、`baseUrl` 跨协议自动规范化、`fullUrl`、`compat`、`authMode`、`cacheRetention`），向该模型发一次最小请求（`system` 为空，一条内容为 `ping` 的用户消息，`reasoning: "off"`，`maxOutputTokens: 16`）。`outcome` 为 `completed`、`truncated`，或分类码是 `model.empty_response`，都算可用，`via: "request"`。这会消耗少量 token。模型不存在时抛 `model.not_found`；协议无适配器、凭据读不出来或请求失败均以 `type: "failed"` 返回。

`check()` 与 `listRemoteModels()` 用同一套办法从草稿得到端点（`AdapterEndpoint`），各种失败也落成同样的结果：

| 步骤 | 做法 | 失败时 |
|---|---|---|
| 读已保存的服务 | `providerId` 给出时同步读出它 | 不存在：抛 `model_provider.not_found` |
| 找适配器 | 按草稿的 `protocol` | 没有注册：`type: "failed"`，`model.unavailable` |
| 拼端点 | `protocol`、`baseUrl` 取草稿的；`headers`、`compat`、`proxy` 草稿给了就用草稿的，省略时用已保存的；`providerId` 没给时端点的 `providerId` 是 `null` | — |
| 取 Key | 草稿的 `apiKey` 是字符串：去掉首尾空白后用它。`null`：不带 Key。省略：已保存的服务有凭据时 `await ctx.credentials.get()`，没有凭据或没有 `providerId` 时不带 Key | `get()` 的任何失败：`type: "failed"`，`model.credential_unavailable`，`rawMessage` 同 [`stream()`](#stream) 的第 3 步。请求没有发出 |
| 调用适配器 | `check()` 与 `listRemoteModels()` 调用适配器的 `listRemoteModels()`；`checkModel()` 走 `stream()` 第 4 步之后的同一段内部路径（不自动重试），它的保证（补 `end`、两个时限、脱敏）都照用 | 适配器抛出带分类码的 `SokamiError`：`type: "failed"`，分类码取它的 `code`，`rawMessage` 取 `details.rawMessage`。抛出别的东西：`model.unknown`，`rawMessage` 是异常的 `message`，并记一条 `error` 日志（`model adapter failed`） |

- 时限：`check()` 与 `checkModel()` 从调用适配器起计 `checkTimeoutMs`；`listRemoteModels()` 用 `listTimeoutMs`。到时本插件中止这次调用，结果是 `type: "failed"`、`model.timeout`。`checkModel()` 的最小请求被中止后仍按 `abortGraceMs` 等适配器收尾，所以最长等 `checkTimeoutMs` 加 `abortGraceMs`。默认值下 `checkTimeoutMs`（30 秒）短于 `streamIdleTimeoutMs`（300 秒），先到的是前者。
- `signal` 中止时三个方法都抛 `AbortError`，不返回结果。是超时还是调用方中止，由本插件按是谁触发的中止来区分，不看适配器给出的错误。
- `latencyMs` 是从调用适配器到得到结果（`end` 事件，或列表返回）的毫秒数，用单调时钟计量，取整；取凭据的时间不算在内。

### listRemoteModels

向服务请求它提供的模型，供界面勾选。不写库。

```ts
interface RemoteModel {
  modelId: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  reasoningLevels: Exclude<ReasoningLevel, "off">[];
  input: ("text" | "image")[];
  protocols?: ModelProtocol[];        // 网关响应里声明的协议列表（如 supported_endpoint_types / owned_by）
  ownedBy?: string;                   // 网关响应里的原始 owned_by 元数据
  added: boolean;                     // providerId 给出且该服务下已有同名模型
}

type RemoteModelsResult =
  | { type: "ok"; models: RemoteModel[] }
  | { type: "failed"; error: ModelError };
```

- 端点的取法、取 Key 与适配器失败时的结果、时限和中止，见上一节的表。
- 调用适配器的 `listRemoteModels()`，再对每一项用 `describeModel()` 补齐服务没给的容量与思考档位，并按[容量的约束](#容量的约束)收拢。`name` 没给时用 `modelId`。结果保持服务返回的顺序。
- 服务不提供列表接口、返回的不是列表、超过 `listTimeoutMs`，都是 `type: "failed"`。界面据此提示改用手动添加。

### 适配器

一个适配器实现若干种协议。按模型服务的 `protocol` 选择适配器；一种协议只能有一个适配器。

```ts
interface ModelAdapter {
  id: string;                                   // 写进 AssistantOutput.replay.adapter
  protocols: readonly ModelProtocol[];
  stream(call: AdapterCall, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  listRemoteModels(endpoint: AdapterEndpoint, signal: AbortSignal): Promise<AdapterRemoteModel[]>;
  describeModel(endpoint: Pick<AdapterEndpoint, "protocol" | "baseUrl">, modelId: string): ModelDefaults;
}

interface AdapterEndpoint {
  providerId: ModelProviderId | null;           // 未保存的草稿为 null
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl?: boolean;                            // true：精确请求地址，不拼接协议默认路径
  apiKey: string | undefined;                   // 已解密（本地 Key 或 apiKeyEnv 解析结果）
  authMode?: AuthMode;                          // 默认 "default"
  cacheRetention?: CacheRetention;              // 默认 "short"
  headers: Record<string, string>;
  compat: JsonObject | null;                    // 模型服务级 compat
  modelCompat?: JsonObject | null;              // 模型级 compat 覆盖
  providerProtocol?: ModelProtocol;             // 模型覆盖协议时传入原服务协议，供适配器隔离 compat
  proxy?: EffectiveProxy;                       // 由全局设置与模型服务覆盖合成的生效代理策略
}

interface AdapterCall {
  endpoint: AdapterEndpoint;
  model: Pick<Model, "modelId" | "contextWindow" | "maxOutputTokens" | "reasoningLevels" | "reasoningOffParam" | "input">;
  request: Omit<ModelRequest, "modelId" | "protocol">;
}

interface AdapterRemoteModel {
  modelId: string;
  name?: string;
  contextWindow?: number;
  maxOutputTokens?: number;
  protocols?: ModelProtocol[];
  ownedBy?: string;
}
interface ModelDefaults { contextWindow: number; maxOutputTokens: number; reasoningLevels: Exclude<ReasoningLevel, "off">[]; input: ("text" | "image")[] }
```

- `registerAdapter()` 返回撤销函数。登记挂在调用它的插件上：提供者插件卸载时适配器自动注销，不需要自己保存撤销函数。
- 注册的协议已被另一个适配器占用时抛错，提供者插件加载失败。
- 适配器的 `stream()` 遵守与 `ctx.models.stream()` 相同的保证：总以一个 `end` 结束、不抛异常、`signal` 中止时以 `interrupted` 结束。
- `listRemoteModels()` 失败时抛带 `ModelError` 分类码的 `SokamiError`（`details` 是 `{ rawMessage? }`），由本插件转成 `type: "failed"`；`signal` 中止时以 `signal.reason` 拒绝。
- `describeModel()` 同步、不联网、不失败：认识这个模型就给目录里的值，不认识就给保守默认。

## 协议

类型与错误码常量在 `src/protocol.ts`，参数 schema 在 `src/rpc.ts`。RPC 错误码的两组常量见[错误码](#错误码)。`ModelErrorCode`（模型请求失败的分类码）和每个分类码固定的 `message`（常量 `ModelErrorMessage`，[错误](../../../docs/subsystems/models.md#错误)一节的表）也在 `src/protocol.ts`，`model-pi-ai` 用的是同一份。通用规则见[通信协议](../../../docs/subsystems/protocol.md)。参数不符合 schema 返回 `-32602`，下表只列业务错误的 `data.code`。通知发给所有已握手的连接，不需要订阅，并且先于对应请求的响应发出。全部方法的调用方都是桌面的 `models` 插件。

### 方法

| 方法 | 参数 | 返回 | `data.code` | 引发的通知 |
|---|---|---|---|---|
| `modelProvider/list` | `{}` | `{ providers: ModelProvider[] }`（含本机凭据 `unreadable` 异步探测与 `envSet`） | — | — |
| `modelProvider/create` | `ModelProviderInput` | `{ provider: ModelProvider }` | 带 `apiKey` 时：保存凭据的错误码 | `modelProvider/updated` |
| `modelProvider/update` | `{ providerId, revision, patch: ModelProviderPatch }` | `{ provider: ModelProvider }` | `model_provider.not_found`、`model_provider.conflict`；`patch` 带 `apiKey` 时：写入新凭据的错误码 | `modelProvider/updated` |
| `modelProvider/delete` | `{ providerId }` | `{}` | `model_provider.not_found` | 每个模型一条 `model/removed`，然后 `modelProvider/removed`；默认模型被删时 `settings/changed` |
| `modelProvider/check` | `ModelProviderDraft` | `CheckResult` | `model_provider.not_found` | — |
| `modelProvider/listRemoteModels` | `ModelProviderDraft` | `RemoteModelsResult` | `model_provider.not_found` | — |
| `modelProvider/exportConfig` | `{}` | `{ config: ExportedModelsConfig }` | — | — |
| `modelProvider/importConfig` | `{ config: ExportedModelsConfig }` | `ImportModelsResult` | — | 新增/变更服务发 `modelProvider/updated`，新增模型发 `model/updated` |
| `modelProvider/revealApiKey` | `{ providerId }` | `{ apiKey: string \| null }` | `model_provider.not_found`；读取凭据的错误码 | — |
| `model/create` | `ModelInput` | `{ model: Model }` | `model.provider_not_found`、`model.duplicate` | `model/updated` |
| `model/update` | `{ modelId, revision, patch: ModelPatch }` | `{ model: Model }` | `model.not_found`、`model.conflict`、`model.duplicate`、`model.invalid_capacity` | `model/updated` |
| `model/check` | `{ modelId, protocol? }` | `CheckResult` | `model.not_found` | — |
| `model/delete` | `{ modelId }` | `{}` | `model.not_found` | `model/removed`；它是默认模型时 `settings/changed` |
| `model/setDefault` | `{ modelId, protocol, reasoning }` | `{}` | `model.not_found`、`model.protocol_unsupported`、`model.reasoning_unsupported` | 本地窗口收到一条 `settings/changed`，只包含实际变化项 |

- 凭据的错误码来自 [`credentials`](../credentials/README.md#服务) 与 [`platform`](../platform/README.md#服务)，原样返回，含义与 `details` 同它们的定义。保存：`platform.encryption_unavailable`、`platform.unavailable`、`credential.write_failed`。
- `modelProvider/check`、`model/check` 和 `modelProvider/listRemoteModels` 的连接或模型失败不是 RPC 错误，在返回值的 `type: "failed"` 里。GUI 取消等待（JSON-RPC 取消通知）会中止 Host 一侧的请求。
- 接口地址不接受用户名和口令：地址按普通配置保存，会随 `modelProvider/list` 回到界面、写进会话事件里的请求快照，也会出现在网络错误的文本里，而脱敏认不出这种形状。认证信息填在 API Key 或自定义请求头里。
- 批量添加从服务获取到的模型：GUI 对勾选的每一项调用一次 `model/create`，只传 `providerId`、`modelId`、`name` 和列表给出的容量。
- 手动添加时容量字段可以留空，Host 用目录或保守默认补齐，返回的 `Model` 里是补齐后的值。

参数 schema。界面要对齐的上限（名称与模型 ID 的长度、请求头的项数与值的长度、`compat` 的大小）是 `src/protocol.ts` 的常量 `ModelLimits`：

| 字段 | 约束 |
|---|---|
| `name`（服务） | 去掉首尾空白后 1–100 个字符 |
| `name`（模型） | 去掉首尾空白后 1–200 个字符，与 `modelId` 的上限相同：显示名缺省就是 `modelId` |
| `protocol` | 四个协议名之一（`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`） |
| `baseUrl` | 去掉首尾空白后是可解析的 URL，协议为 `http:` 或 `https:`，不带片段和用户名口令，最长 2048 个字符。`fullUrl: false` 时禁止带 `?` 查询串；`fullUrl: true` 时允许带 `?` 查询串。原样保存，不增删路径 |
| `apiKey` | 见上文“API Key”；最长 8192 个字符 |
| `apiKeyEnv` | `null` 或符合 POSIX 环境变量名 `^[A-Za-z_][A-Za-z0-9_]*$`，最长 128 个字符 |
| `authMode` | `"default"` 或 `"bearer"`（模型上可为 `null`） |
| `cacheRetention` | `"none"`、`"short"` 或 `"long"`（模型上可为 `null`） |
| `headers` | 最多 32 项；名称符合 HTTP token 语法；值不含 CR、LF、NUL，最长 8192 个字符 |
| `compat` | JSON 对象或 `null`，序列化后不超过 16 KiB。内容不校验，由适配器解释 |
| `modelId` | 去掉首尾空白后 1–200 个字符 |
| `contextWindow`、`maxOutputTokens` | 正整数；两个都给出时 `maxOutputTokens` 不大于 `contextWindow`。只给一个时与另一个来源的值的关系见[容量的约束](#容量的约束) |
| `reasoningLevels` | 不含 `off`，不重复 |
| `input` | 必须包含 `text` |

### 错误码

| `data.code` | 含义 | `details` |
|---|---|---|
| `model_provider.not_found` | 模型服务 ID 不存在 | `{ providerId }` |
| `model_provider.conflict` | `revision` 不是当前值 | `{ revision }`：当前的 `revision`（[并发修改](../../../docs/subsystems/protocol.md#并发修改)） |
| `model.not_found` | 模型 ID 不存在 | `{ modelId }` |
| `model.provider_not_found` | 新建模型时指定的服务不存在 | `{ providerId }` |
| `model.conflict` | `revision` 不是当前值 | `{ revision }`：当前的 `revision` |
| `model.duplicate` | 同一服务下已有相同的 `modelId` | `{ modelId: ModelId }`：已有的那个模型 |
| `model.invalid_capacity` | 修改之后 `maxOutputTokens` 会大于 `contextWindow` | `{ contextWindow, maxOutputTokens }`：合并后的两个数 |

这些是配置方法的 RPC 错误，在 `src/protocol.ts` 里是两组常量和与常量同名的联合类型：`ModelProviderErrorCode`（`model_provider.*` 的两个）与 `ModelConfigErrorCode`（上表里 `model.*` 的五个）。模型请求失败的分类码 `ModelErrorCode`（`ModelError.code`）是另一组值，出现在 `AssistantOutput`、`CheckResult`、`RemoteModelsResult` 里，不作为 RPC 错误返回。两组里都有 `model.not_found` 这个字面量，含义不同：`ModelConfigErrorCode` 的是配置里没有这个模型 ID，`ModelErrorCode` 的是模型服务回答 404。别的插件约束自己返回的 RPC 错误码时用 `ModelConfigErrorCode`（Host [`sessions`](../sessions/README.md#服务) 的 `session/create`、`session/setModel`）。

### 通知

| 通知 | 载荷 | 何时 |
|---|---|---|
| `modelProvider/updated` | `{ provider: ModelProvider }`，含它当前的全部模型 | 新建或修改服务 |
| `modelProvider/removed` | `{ providerId }` | 删除服务 |
| `model/updated` | `{ model: Model }` | 新建或修改模型 |
| `model/removed` | `{ modelId, providerId }` | 删除模型，包括随服务一起被删 |

`updated` 既表示新增也表示修改，GUI 按 ID 插入或替换。

## 事件

本插件不发进程内事件。v0.1 没有别的 Host 插件需要随模型配置的变化作出反应：会话不改写已记录的模型 ID，模型是否可用在 `turn/start` 时现查。配置的变化经上面的 RPC 通知到达界面。

## 数据

迁移文件在 `src/migrations/`，激活时经 `ctx.storage.migrate("models", …)` 执行。

```sql
CREATE TABLE models_provider (
  id            TEXT PRIMARY KEY,     -- mpr_<ULID>
  name          TEXT NOT NULL,
  protocol      TEXT NOT NULL,
  base_url      TEXT NOT NULL,
  full_url      INTEGER NOT NULL DEFAULT 0,   -- 0/1：是否视为完整 URL（迁移 0003 新增）
  credential_id TEXT,                 -- crd_<ULID>；NULL 表示没有本地 Key
  key_hint      TEXT,                 -- Key 的末四位；Key 不足 16 个字符或没有 Key 时为 NULL
  api_key_env   TEXT,                 -- 环境变量引用名（迁移 0003 新增）
  auth_mode     TEXT NOT NULL DEFAULT 'default', -- 'default' 或 'bearer'（迁移 0003 新增）
  cache_retention TEXT NOT NULL DEFAULT 'short', -- 'none' | 'short' | 'long'（迁移 0005 替换 prompt_cache）
  headers_json  TEXT NOT NULL,        -- {"名称": "值"}
  compat_json   TEXT,                 -- JSON 对象；NULL 表示交给适配器自动判断
  proxy_json    TEXT,                 -- 出站代理覆盖 JSON；NULL 表示跟随全局设置（迁移 0002 新增）
  revision      INTEGER NOT NULL,     -- 从 1 起，每次修改加 1；协议里以十进制字符串出现
  created_at    INTEGER NOT NULL,
  updated_at    INTEGER NOT NULL
) STRICT;

CREATE TABLE models_model (
  id                    TEXT PRIMARY KEY,   -- mdl_<ULID>
  provider_id           TEXT NOT NULL REFERENCES models_provider (id) ON DELETE CASCADE,
  model_id              TEXT NOT NULL,      -- 发给服务的模型名
  name                  TEXT NOT NULL,
  protocol              TEXT,               -- 首选协议覆盖；NULL 继承服务（迁移 0003 新增）
  protocols_json        TEXT,               -- 支持的全部线协议 JSON 数组；NULL 表示单协议（迁移 0004 新增）
  base_url              TEXT,               -- 地址覆盖；NULL 继承服务（迁移 0003 新增）
  full_url              INTEGER NOT NULL DEFAULT 0, -- 0/1：仅 base_url 非空时生效（迁移 0003 新增）
  context_window        INTEGER NOT NULL,
  max_output_tokens     INTEGER NOT NULL,
  reasoning_levels_json TEXT NOT NULL,      -- ["low","medium","high"]
  reasoning_off_param   TEXT,               -- 思考关闭参数覆盖（迁移 0002 新增）
  input_json            TEXT NOT NULL,      -- ["text"] 或 ["text","image"]
  compat_json           TEXT,               -- 模型级 compat 覆盖（迁移 0003 新增）
  auth_mode             TEXT,               -- 认证头模式覆盖（迁移 0003 新增）
  cache_retention       TEXT,               -- 'none' | 'short' | 'long' 覆盖（迁移 0005 替换 prompt_cache）
  revision              INTEGER NOT NULL,
  created_at            INTEGER NOT NULL,
  updated_at            INTEGER NOT NULL,
  UNIQUE (provider_id, model_id)
) STRICT;
```

默认选择的三项设置仅允许本机通过 `model/setDefault` 整体提交。Host 校验模型存在性、协议和思考强度，使用一次 `ctx.settings.setMany` 写入。单协议模型保存的协议覆盖为 `null`。定时任务、渠道和 Git 仍读取原有设置键。

设置键。本插件在 `apply` 里用 `ctx.settings.declare()` 声明 schema 与默认值，类型登记在 `src/protocol.ts` 的 `SettingValues` 里，桌面的 `models` 由此得到同一份类型（[`settings`](../settings/README.md#服务)）：

| 键 | 类型 | 默认值 | 含义 |
|---|---|---|---|
| `models.defaultModel` | `ModelId \| null` | `null` | 新会话默认使用的模型。本地经 `model/setDefault` 提交，模型被删除时重置整组 |
| `models.defaultProtocol` | `ModelProtocol \| null` | `null` | 新会话在多协议模型上默认选用的线协议（单协议模型下不生效、为 `null`） |
| `models.defaultReasoning` | `ReasoningLevel` | `"off"` | 新会话默认的思考强度，写入时机同上。所选模型不支持这个档位时由界面改用 `off` |
| `models.retryMaxAttempts` | `number`（整数 0–100） | `3` | 瞬时错误（限流、5xx、网络、超时）的最大自动重试次数；`0` 表示关闭 |
| `models.retryStrategy` | `"exponential" \| "fixed"` | `"exponential"` | 自动重试等待策略：指数退避或固定间隔 |
| `models.retryBaseDelayMs` | `number`（整数 100–300000） | `2000` | 自动重试基础等待时间（毫秒，界面按秒输入，支持 0.1–300 秒） |
| `models.proxyMode` | `"system" \| "direct" \| "custom"` | `"system"` | 全局出站代理模式：跟随系统代理与环境变量、直连或自定义代理地址 |
| `models.proxyUrl` | `string` | `""` | 全局自定义代理地址（支持 `http://`、`https://`、`socks5://`、`socks5h://`） |
| `models.noProxy` | `string` | `""` | 不经代理的主机规则（逗号或分号分隔，支持后缀域名、通配符、`localhost`、`<local>`） |

其他：

- 凭据：每个有 Key 的服务拥有一个凭据，密文文件由 [`credentials`](../credentials/README.md) 读写，本插件只保存 `credential_id`。
- 适配器注册表是内存里的 `Map<ModelProtocol, ModelAdapter>`，随提供者插件的卸载自动清理。
- 本插件不持有连接或进程。进行中的 `check`、`checkModel`、`listRemoteModels` 在插件卸载时被中止。

## 配置

```ts
export const Config = z.strictObject({
  streamIdleTimeoutMs: z.number().int().min(1000).default(300000),
  abortGraceMs: z.number().int().min(0).default(5000),
  checkTimeoutMs: z.number().int().min(1000).default(30000),
  listTimeoutMs: z.number().int().min(1000).default(30000),
});
```

| 字段 | 默认值 | 含义 |
|---|---|---|
| `streamIdleTimeoutMs` | `300000` | 一次模型请求里，等第一个流事件、以及相邻两个流事件之间的最长间隔。默认值与 Codex 的 `DEFAULT_STREAM_IDLE_TIMEOUT_MS` 相同；本地模型处理很长的输入时第一个事件可能很慢，所以留得足 |
| `abortGraceMs` | `5000` | 中止之后等适配器给出 `end` 的最长时间 |
| `checkTimeoutMs` | `30000` | `check()` 与 `checkModel()` 的最长等待 |
| `listTimeoutMs` | `30000` | `listRemoteModels()` 的最长等待 |

这些是装配时给定的配置，不是设置：改它们要写[用户补丁](../../../profiles/README.md#用户补丁)并重启。模型请求没有总时长上限（[超时与重试](../../../docs/subsystems/models.md#超时与重试)）。

## 测试

有针对性测试，用真实的 `storage`（临时目录里的数据库）、假的 `credentials`、`settings`、`rpc` 和假的适配器：

- 参数 schema（`src/rpc.ts`）：十二个方法各自的合法参数通过；缺字段、类型错、多余字段、超长的名称与模型 ID 被拒绝；接口地址不是 `http:`、`https:`，带片段、用户名或口令、`fullUrl: false` 时带 `?` 查询串被拒绝，`fullUrl: true` 时允许 `?` 查询串；合法的地址原样保存；API Key 含不能放进请求头的字符或非法 `apiKeyEnv` 时被拒绝。
- 迁移文件：在空的数据库上执行后，服务表与模型表的列（含迁移 `0002`、`0003`）、唯一约束与外键的级联同[数据](#数据)一节。
- 配置方法：`revision` 冲突时 `details` 是当前的 `revision`；同一服务下 `modelId` 重复；列表与模型的顺序（`createdAt` 相同时按 `id`）；删除服务时事务回滚保留旧凭据，级联删除和通知在回收密文之前完成；删除默认模型后设置被置空；无密钥导出/导入合并（不导明文、保留既有本地 Key、重复模型跳过、统计 `needsApiKeyCount`）。
- 修改模型服务：更换 Key 写的是新的凭据 ID，成功后旧凭据被删除；写凭据失败时行与旧凭据不变；改行失败时新凭据被删掉；清除 Key 时配置校验失败保留旧凭据，回收失败保留待处理记录；等凭据期间到达的第二个 `updateProvider` 在第一个结束之后才检查 `revision`，得到 `model_provider.conflict`；等凭据期间到达的 `deleteProvider` 在修改完成之后才执行。
- 容量的约束：[那张表](#容量的约束)的每一行。
- API Key 与凭据引用分离：返回值、通知、导出 JSON、数据库的行里都没有明文；`hint` 在没有 Key 和 Key 不足 16 个字符时为 `null`；本地 Key 优先于 `apiKeyEnv`；本地 Key 不可读时 `modelProvider/list` 标记 `unreadable: true` 且请求返回 `model.credential_unavailable`（不静默回落环境变量）；环境变量解析出的 Key 同样进入 `redact` 脱敏。
- 多协议覆盖与跨协议 URL 规范化：`resolveEffectiveBaseUrl()` 在跨协议且未填 `model.baseUrl`、未开 `provider.fullUrl` 时自动转换末尾 `/v1` 与 `/v1beta`；`model.baseUrl` 或 `fullUrl` 原样透传；`provider.fullUrl === true` 时 `check()` / `listRemoteModels()` 返回 `model.invalid_request`。
- `stream()`：模型或适配器不存在；思考强度不被支持；凭据读不出来时是 `model.credential_unavailable` 且适配器没有被调用；适配器抛错、没给 `end` 就结束时补出 `end`；`signal` 中止；两个时限（假的定时器）；`end` 的错误文本与 `error` 日志里的 Key 和请求头的值都被替换。
- `check()`、`checkModel()` 与 `listRemoteModels()`：`check()` 始终走列表检查、`checkModel()` 向指定模型发最小请求；端点各字段在草稿给出与省略时的取值；`apiKey` 的三种取值；凭据读不出来、没有适配器、适配器抛出两种错误时的结果；超时是 `model.timeout`，调用方中止是抛 `AbortError`；`type: "failed"` 不抛异常；列表里 `added` 的标记与容量的收拢。

## 模型可见内容

本插件不生成任何模型可见内容。`stream()` 把调用方给的 `system` 和 `messages` 原样交给适配器；这些内容由 [`sessions`](../sessions/README.md#模型可见内容) 从会话事件构建。适配器对历史消息的转换见 [`model-pi-ai`](../model-pi-ai/README.md#模型可见内容)。

## 限制与后续

- 自定义请求头按普通配置保存在数据库里，不加密，并随 `modelProvider/list` 返回给界面。需要保密的值放 API Key；请求头的值不进日志。
- `compat` 的内容不校验，写错的开关要到请求时才暴露。
- 没有内置的服务预设、OAuth 登录、按用量计费的估算。
- 不做模型的自动路由和失败回退：请求发给指定的模型，失败就报告失败。
- 一种协议只有一个适配器，不能按服务挑选适配器。
- `input` 里的 `image` 已支持在界面切换并持久化保存，待阶段 1 接入图片输入时读取。

### v0.2 起

`ModelRequest` 增加工具声明和工具结果消息，流事件增加工具调用，用量增加费用估算。设计见[工具与 Agent 循环](../../../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)。
