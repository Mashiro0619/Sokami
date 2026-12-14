# 模型层

用户填一个接口地址和一个 API Key 就能用上模型。本页定义模型服务与模型两个配置对象、一次模型请求从 `sessions` 到模型服务的路径、流事件与助手输出、适配器、历史怎样在模型之间带过去、错误分类、超时与用量。

- `ctx.models` 的方法签名、RPC 方法、表和设置键在 [`models` 的 README](../../plugins/host/models/README.md)；适配器的实现细节与配置在 [`model-pi-ai` 的 README](../../plugins/host/model-pi-ai/README.md)；设置页与输入区的界面在[桌面的 `models`](../../plugins/desktop/models/README.md)。本页给出这些文件共同依赖的对象、字段和规则。
- 哪些历史消息进入请求、系统提示词是什么，由 `sessions` 决定，见[上下文的构成](sessions.md#上下文的构成)。
- 模型请求通过 pi-ai（npm `@earendil-works/pi-ai`）发出。选它的理由、它的局限和探针的结果见 [模型层采用 pi-ai](../../.agents/notes/implemented/architecture/2026-11-16-pi-ai-model-layer.md)，多协议覆盖、Gemini 原生适配、完整 URL 与凭据引用分离的设计见[多协议模型覆盖与凭据引用分离](../../.agents/notes/implemented/architecture/2026-11-25-multi-protocol-models-and-credentials.md)，本页只保留当前契约与规则。
- 下文单说 `models`、`model-pi-ai`、`sessions` 时指 Host 插件；桌面插件写作“桌面的 `models`”。

## 三个角色

模型层是一项可替换的能力，按[定义、提供者、使用者](plugins.md#服务)三个角色拆成三个 Host 插件：

| 角色 | 插件 | 职责 |
|---|---|---|
| 定义 | [`models`](../../plugins/host/models/README.md)（`@sokami/host-models`） | 保存模型服务与模型的配置；提供请求入口 `ctx.models.stream()`、连接检查、模型列表获取与无密钥配置导入导出；持有适配器注册表。不认识任何模型协议，不发 HTTP 请求 |
| 提供者 | [`model-pi-ai`](../../plugins/host/model-pi-ai/README.md)（`@sokami/host-model-pi-ai`） | 用 pi-ai 实现四种模型协议，向 `ctx.models` 注册一个适配器。没有自己的服务键 |
| 使用者 | [`sessions`](../../plugins/host/sessions/README.md) | 构建请求、消费流事件、把助手输出写进会话事件 |

- `sessions` 只认识 `ctx.models` 的类型，不 import pi-ai。仓库里只有 `plugins/host/model-pi-ai` import `@earendil-works/pi-ai`。
- 请求、流事件、内容块、错误、用量都是 Sokami 自己的类型。会话事件里不保存 pi-ai 的消息对象，所以 pi-ai 升级改了消息结构时，只影响适配器。
- 换实现，或者为某家服务加一个直连的适配器，是新写一个向 `ctx.models` 注册适配器的 Host 插件，`models` 与 `sessions` 不动。

## 配置对象

模型服务（model provider）是一个可以访问的接口；模型（model）是某个模型服务下的一个具体模型。精确的类型、增删改的语义和校验规则在 [`models` 的 README](../../plugins/host/models/README.md#服务)。

模型服务：

| 字段 | 含义 |
|---|---|
| `id` | `mpr_` 开头 |
| `name` | 用户起的名字，例如“公司网关” |
| `protocol` | 默认模型协议：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 之一 |
| `baseUrl` | 默认接口地址，原样保存，见[接口地址](#接口地址) |
| `fullUrl` | 是否将 `baseUrl` 视为完整请求地址（不自动拼接协议路径） |
| API Key / `apiKeyEnv` | 可以没有（本地服务不需要）。支持本地系统加密存储与 POSIX 环境变量引用（`apiKeyEnv`），本地已保存的 Key 优先；配置对象里的 `apiKey` 只暴露 `{ set, hint, envVar, envSet, unreadable }` 状态，界面可通过按需 RPC `modelProvider/revealApiKey` 解密查看或复制本地已保存 Key |
| `authMode` | 默认认证头模式：`"default"`（按协议原生头）或 `"bearer"`（强制 `Authorization: Bearer`） |
| `cacheRetention` | 默认提示词缓存保留策略：`"none"`（关闭）、`"short"`（默认，短期 5m）或 `"long"`（1h，仅严格主机白名单默认放行） |
| `headers` | 附加的请求头，每次请求都带上。按普通配置保存，不加密 |
| `compat` | 协议兼容开关，一个 JSON 对象或 `null`，见[兼容开关](#兼容开关) |
| `proxy` | 出站代理覆盖：`{ mode: "inherit" }`（跟随全局）、`{ mode: "direct" }` 或 `{ mode: "custom", url }` |

模型（可空覆盖字段为 `null` 时继承所属模型服务）：

| 字段 | 含义 |
|---|---|
| `id` | `mdl_` 开头 |
| `providerId` | 所属的模型服务 |
| `modelId` | 发给服务的模型名，例如 `gpt-5-mini`。同一个模型服务下不重复 |
| `name` | 显示名，默认与 `modelId` 相同 |
| `protocol` | 首选默认协议覆盖；`null` 继承模型服务默认协议（或 `protocols` 首项） |
| `protocols` | 支持的全部线协议列表（1–4 项去重）；`null` 表示仅跟随服务默认协议（或单个 `protocol`）。配置 ≥ 2 项时，聊天输入区按需显示协议切换器 |
| `baseUrl` | 地址覆盖；`null` 继承模型服务地址（跨协议且服务未开 `fullUrl` 时自动规范化末尾 `/v1`、`/v1beta`） |
| `fullUrl` | 当模型填写了自己的 `baseUrl` 时，是否将其视为完整请求地址 |
| `contextWindow` | 上下文容量，token 数 |
| `maxOutputTokens` | 一次回复的输出上限，token 数 |
| `reasoningLevels` | 这个模型支持的思考强度，不含 `off`；空表示不支持思考 |
| `reasoningOffParam` | 思考强度为 `off` 时的自定义发送参数：`null`（按协议默认）、`""`（强制不发送思考字段）或非空字符串（作为关闭参数值发送） |
| `input` | 支持的输入：`text`，以及可选的 `image`（编辑模型界面可切换，供阶段 1 图片输入读取） |
| `compat` | 模型级兼容开关覆盖；与模型服务里按协议过滤后的 `compat` 合并 |
| `authMode` | 认证头模式覆盖；`null` 继承模型服务 |
| `cacheRetention` | 提示词缓存保留策略覆盖（`"none"` / `"short"` / `"long"`）；`null` 继承模型服务 |

规则：

- 协议名直接采用 pi-ai 的 API 标识，少一层映射。
- 同一个 `modelId` 经两个模型服务接入，是两个独立的模型。两个模型的显示名相同时，界面写成“模型名 · 模型服务名”。
- 会话记录的是模型的 `id`。删除模型或模型服务不改写会话；指向已删除模型的会话可以查看，发送和重试被拒绝，直到另选一个模型（[发送](sessions.md#发送)）。
- 修改或删除配置不影响进行中的请求，从下一次请求起生效（[请求入口](#请求入口)）。
- 新会话默认使用的模型、协议与思考强度是[设置](plugins.md#配置与设置)（`models.defaultModel`、`models.defaultProtocol`、`models.defaultReasoning`，由 `models` 拥有），用户选用模型或切换协议时写入。各种时限是 `models` 的配置，装配时给定。

### 思考强度

思考强度沿用 pi-ai 的档位：`off`、`minimal`、`low`、`medium`、`high`、`xhigh`、`max`。

- 每个模型只列出它支持的档位（`reasoningLevels`）。界面只提供 `off` 和这些档位。
- `off` 表示 Sokami 不请求思考：适配器不带思考参数，或者按该协议的方式明确关闭思考。只会思考的模型在 `off` 下仍可能返回思考内容，照常保存和显示。
- 一次请求的档位必须是 `off` 或在模型的 `reasoningLevels` 里。`sessions` 在接受轮次时校验，`ctx.models.stream()` 在入口再校验一次；不满足时请求不发出。适配器不替调用方换档。

### 接口地址

四种协议对地址的习惯不同，这是用户最容易填错的地方：

| 协议 | 官方地址的写法 |
|---|---|
| `openai-completions`、`openai-responses` | 带版本段：`https://api.openai.com/v1` |
| `anthropic-messages` | 不带版本段：`https://api.anthropic.com` |
| `google-generative-ai` | 带 `/v1beta`：`https://generativelanguage.googleapis.com/v1beta` |

- 默认模式下（`fullUrl: false`）地址不接受 `?` 查询串和 `#` 片段，原样保存。当单个模型覆盖了不同于模型服务默认值的 `protocol`、且未单独填 `model.baseUrl`、且模型服务未开启 `fullUrl` 时，由统一的 `resolveEffectiveBaseUrl()` 自动规范化末尾的一个 `/v1` 或 `/v1beta`（例如 OpenAI 网关的 `https://gw.example.com/v1` 下挂 `anthropic-messages` 模型时自动剥离 `/v1`，挂 `google-generative-ai` 模型时自动换为 `/v1beta`）。界面在编辑模型「高级」区实时预览「实际生效地址」。
- 开启「完整 URL」（`fullUrl: true`）后，允许携带 `?` 查询串（如 Azure `api-version` 或网关查询参数），仍拒绝用户名口令和 `#` 片段；出站请求直接改写为该精确 URL，不再拼接协议默认路径（Gemini 原生流式仅在缺少 `alt=sse` 时补上该参数）。模型服务开启 `fullUrl` 时禁用列表检查与从服务获取。
- 地址里永远不能带用户名和口令：地址不按凭据保存，也不在脱敏的范围里。认证信息填在 API Key、环境变量引用或请求头里（[参数 schema](../../plugins/host/models/README.md#方法)）。
- 表单按所选协议给出占位示例和提示；连接检查得到 `model.not_found` 时提示检查是否多写或少写了 `/v1` 或 `/v1beta`（[桌面的 `models`](../../plugins/desktop/models/README.md)）。

### 添加模型

两条路：

- 从服务获取：`ctx.models.listRemoteModels()` 请求服务的模型列表，用户勾选。OpenAI 的两种协议请求 `{地址}/models`，带 `Authorization: Bearer`（并自动解析 `supported_endpoint_types` 与 `owned_by` 协议元数据，兼容自定义模型别名）；`anthropic-messages` 请求 `{地址去掉末尾的一个 /v1}/v1/models?limit=1000`，默认带 `x-api-key`（`authMode: "bearer"` 时带 `Authorization: Bearer`）和 `anthropic-version`；`google-generative-ai` 请求 `{地址}/models?pageSize=1000`，默认带 `x-goog-api-key`（`authMode: "bearer"` 时带 `Authorization: Bearer`），剥离 `models/` 前缀并过滤支持 `generateContent` 的条目。桌面弹窗优先采用网关返回的权威协议元数据，也提供可选的「按模型名匹配原生协议」开关（默认关闭）作为网关无元数据时的回落。
- 手动填写：有些网关不提供列表接口，或列表不全，或者模型服务开启了 `fullUrl`。

容量和思考档位由适配器的 `describeModel()` 给出：先查 pi-ai 自带的模型目录，优先按协议和精确 `modelId`（并优先主机名匹配）取值；网关场景下同一模型常以跨协议或带前缀/后缀的形式出现（如 `openai/gpt-5.4`、`:thinking`），目录查询会剥离厂商前缀与标签并在跨协议条目里按更高规格与原厂优先选出准确规格，同时严格不跨协议借用 `compat`；匹配不到时用保守默认：`contextWindow` 128000、`maxOutputTokens` 8192、`reasoningLevels` 为空、`input` 只有 `text`。这些值用户都可以改。

### 兼容开关

很多服务自称兼容 OpenAI Chat Completions，但各有差异：是否支持 `developer` 角色、流式里是否带用量、输出上限用哪个字段名、思考内容用什么格式；Anthropic 也有 `forceAdaptiveThinking` 等协议专属开关。pi-ai 把这些做成一组开关，并按接口地址对已知的服务自动判断。

- 默认交给 pi-ai 自动判断（`compat` 为 `null`）。
- 模型服务的“高级”与单个模型的“高级”各有一个 JSON 字段，最终按「目录底值 ← 按目标协议白名单过滤后的模型服务 `compat` ← 模型级 `compat`」逐项合并，防止给 OpenAI 服务写的 `compat` 键泄漏到其名下的 Anthropic 或 Gemini 模型。
- `compat` 的内容由适配器解释，`models` 不校验内部键名。

## 请求入口

一次模型请求经过三个插件：

```text
sessions      构建 ModelRequest：system、messages、modelId、reasoning、maxOutputTokens
   │  ctx.models.stream(request, signal)
models        读出模型与模型服务的配置；取 API Key；按 protocol 选出适配器
   │  adapter.stream({ endpoint, model, request }, signal)
model-pi-ai   把请求转成 pi-ai 的调用，把 pi-ai 的事件转成流事件
   │
sessions      逐个消费流事件，最后一个事件带完整的助手输出
```

`ModelRequest` 的各项：

| 字段 | 含义 |
|---|---|
| `modelId` | 模型的 `id`（`mdl_`），不是发给服务的模型名 |
| `protocol` | 本次请求选用的协议，可省略（省略时用模型的默认协议）；显式传入时必须在该模型支持的协议列表内 |
| `system` | 系统提示词。空串表示不带系统提示词 |
| `messages` | 按先后排列的消息：用户消息 `{ role: "user", text }`，助手消息 `{ role: "assistant", output, source }` |
| `reasoning` | 思考强度 |
| `maxOutputTokens` | 请求的输出上限。实际可用空间还受上下文窗口和协议约束 |
| `estimatedInputTokens` | 会话对最终输入的估算，包含已注入内容和工具声明。只供适配器分配空间，不转发给服务商 |

- 助手消息的 `output` 是会话事件里保存的[助手输出](#助手输出)原样；`source` 说明它是谁产生的：`{ providerId, modelId }`，即模型服务的 `id` 和发给服务的模型名，取自产生它的那一步的请求快照。适配器靠 `source` 判断 `replay` 能不能用，见[历史与换模型](#历史与换模型)。
- 调用方不裁剪 `output`。消息里哪些内容进入报文由适配器决定。

`ctx.models.stream()` 的契约：

- 配置在 `stream()` 被调用、返回之前同步读出：模型、它的模型服务、适配器。读取不推迟到开始迭代的时候，所以 `stream()` 不能直接写成一个异步生成器函数。之后对配置的修改和删除不影响这次请求。调用方在同一个同步步骤里读到的配置，就是这次请求实际使用的配置；`sessions` 靠这一点把请求快照写进 `step.started`（[发送](sessions.md#发送)）。
- 每次调用都重新取 API Key，作为这一次请求的 Key 交给适配器。改了 Key，下一次请求就用新的。
- 流总是以恰好一个 `end` 事件结束，无论成功、被停止还是失败。`stream()` 不抛异常。模型或模型服务不存在、没有适配器、档位不被支持、凭据读不出来，都是以 `failed` 的 `end` 结束的流。
- 流一定会结束，由 `models` 保证，不依赖适配器：相邻两个流事件的间隔有上限，超过时 `models` 中止这次请求，以 `model.timeout` 结束；`signal` 中止之后适配器没有在时限内给出 `end` 时，`models` 自己给出 `interrupted` 的 `end`。两种情况下 `blocks` 都是已经转发的内容。两个时限见[超时与重试](#超时与重试)。
- `signal` 中止时，流以 `outcome` 为 `interrupted` 的 `end` 结束，带上已收到的内容。调用方提前停止迭代等同于中止。
- 入口按用户设置的瞬时错误自动重试策略（`models.retryMaxAttempts`、`models.retryStrategy`、`models.retryBaseDelayMs`）仅在尚未产出任何内容块且错误属于 `model.rate_limited`、`model.server_error`、`model.network`、`model.timeout` 时自动重试，期间发出 `retrying` 事件并遵守 `Retry-After`；已输出部分内容、鉴权/配额/参数错误或手动中止时不自动重试；不换模型、不降级参数。

流事件：

| 事件 | 字段 | 含义 |
|---|---|---|
| `start` | — | 服务开始响应。最多一条，在任何增量之前；请求在此之前就失败时没有它。`sessions` 不使用它 |
| `retrying` | `attempt`、`maxAttempts`、`delayMs`、`error` | 尚未产出内容前的瞬时错误触发自动重试，告知第几次重试、等待毫秒数与上次错误；`sessions` 将其转成 `item/delta` 供界面倒计时显示，不落库 |
| `text.delta` | `index`、`text` | 第 `index` 个块的一段增量，这个块是正文 |
| `thinking.delta` | `index`、`text` | 第 `index` 个块的一段增量，这个块是思考 |
| `toolcall.start` | `index`、`id`、`name` | 工具调用开始，参数尚未完整 |
| `toolcall.delta` | `index`、`delta` | 工具参数增量，完成后由 `block.end` 给出结构化调用 |
| `block.end` | `index`、`block` | 第 `index` 个块结束，`block` 是完整的块 |
| `end` | `output` | 流结束，`output` 是完整的[助手输出](#助手输出)。恰好一条，是最后一条 |

- `index` 是块在 `output.blocks` 里的下标，从 0 起，按块出现的先后分配。流的中途和结束时都不增删、不重排块：增量里的 `index` 与最终 `output.blocks` 的下标一致，空的块也保留。
- 一个块先有零条或多条增量，然后至多一条 `block.end`；`block.end` 之后不再有这个块的增量。被服务端隐去的思考块没有增量，只有 `block.end`。
- `block.end` 的内容是权威的：使用者用它替换自己按增量拼出来的块。
- 流被停止或失败时，还没结束的块没有 `block.end`，它已收到的内容在 `end.output.blocks` 里。
- 不同块的增量可能交错到达。使用者按 `index` 归并，不假设顺序。

`sessions` 把 `text.delta`、`thinking.delta`、`block.end` 原样放进 `item/delta` 通知发给 GUI（[订阅与通知](sessions.md#订阅与通知)）。

## 适配器

适配器把 `ctx.models` 的请求翻译成某种模型协议。提供者插件在启动时调用 `ctx.models.registerAdapter()` 注册，接口的签名在 [`models` 的 README](../../plugins/host/models/README.md#适配器)。

按什么选择：

- 每个适配器声明它实现的协议（`protocols`）。`models` 按模型服务的 `protocol` 找适配器。
- 一种协议只能有一个适配器。注册的协议已被占用时注册失败，提供者插件启动失败。不能按模型服务或模型挑选适配器。
- 注册是可撤销的副作用：提供者插件卸载时适配器随之注销。某种协议没有适配器时，用到它的请求以 `model.unavailable` 结束，`describeModel` 的地方用保守默认。

一个适配器要实现：

| 成员 | 作用 | 要求 |
|---|---|---|
| `id` | 适配器的标识 | 稳定不变。写进它产生的 `replay.adapter` |
| `protocols` | 实现的协议 | 至少一种 |
| `stream(call, signal)` | 发一次模型请求，产出流事件 | 见下 |
| `listRemoteModels(endpoint, signal)` | 向服务请求它提供的模型 | 失败时抛出带[分类码](#错误)的错误，由 `models` 转成正常的返回值 |
| `describeModel(endpoint, modelId)` | 给出一个模型的容量、思考档位和输入类型 | 同步、不联网、不失败：认识就给目录里的值，不认识就给保守默认 |

`stream()` 收到的 `call` 是这次请求的全部输入：`endpoint`（协议、接口地址、已解密的 API Key、请求头、兼容开关、模型服务 ID）、`model`（发给服务的模型名、容量、思考档位、输入类型）、`request`（`ModelRequest` 去掉 `modelId`）。适配器不读数据库、设置和凭据。

`stream()` 的要求：

- 遵守[流事件](#请求入口)的全部规则：恰好一个 `end`、不抛异常、`index` 稳定。
- 一次调用最多发一次 HTTP 请求，不重试（[超时与重试](#超时与重试)）。
- `signal` 中止后尽快以 `interrupted` 结束并释放连接，带上自己已经收到的内容和服务已经报告的用量。`signal` 可能因为调用方停止而中止，也可能因为 `models` 的时限而中止；适配器不区分这两种情况。
- 把失败归到[错误分类](#错误)里的一类，并带上原始错误文本。
- 流正常结束时，把下一次请求需要原样带回的协议原生状态写进 `output.replay`。
- 适配器内部库的类型不出现在流事件和助手输出里。

`models` 在适配器之外兜住它违反契约的情况：适配器抛出异常，或没给 `end` 就结束时，补一个 `failed`、`model.unknown` 的 `end`；迟迟没有事件，或中止之后迟迟不结束时，按[请求入口](#请求入口)的规则自己结束这次流。补出来的 `end` 都带上已经转发的块。

## 助手输出

助手输出是一次模型请求的结果，也是会话事件 `assistant.message` 保存的内容。

```ts
// 示意；精确类型在 @sokami/host-models/protocol
type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; redacted?: boolean; durationMs?: number }
  | ToolCallBlock;

type AssistantOutcome = "completed" | "truncated" | "interrupted" | "failed";

interface AssistantOutput {
  blocks: AssistantBlock[];
  outcome: AssistantOutcome;
  rawFinishReason?: string;       // 服务返回的原始结束原因
  error?: ModelError;             // outcome 为 failed 时一定有，其余没有
  usage?: ModelUsage;             // 服务报告了用量时有
  timing?: ModelTiming;           // 单调时钟记录的本次实际请求耗时、TTFT 与解码耗时
  replay?: { adapter: string; version: number; data: JsonValue };
}

interface ModelTiming {
  durationMs: number;             // 发起单次上游请求至结束的耗时（不含自动重试退避等待）
  ttftMs?: number;                // 收到首个非空输出增量（text.delta / thinking.delta / toolcall.start / toolcall.delta）的耗时
  decodeMs?: number;              // 首个输出增量至请求结束的解码耗时
}
```

| `outcome` | 含义 |
|---|---|
| `completed` | 模型正常说完，并且至少有一个非空白的正文块 |
| `truncated` | 到达输出上限，回复被截断 |
| `interrupted` | 请求被调用方中止；`blocks` 是中止前已收到的内容 |
| `failed` | 请求出错；`blocks` 是出错前已收到的内容，可能为空 |

内容块：

- 内容块是 Sokami 自己的结构。界面渲染、导出、给别的适配器当历史，都只读 `blocks`。
- `AssistantBlock` 按服务给出的顺序记录正文 `text`、思考 `thinking` 和工具调用 `toolCall`。工具执行结果和外部执行器活动见[会话条目](sessions.md#条目)。
- `redacted` 为真表示思考内容被服务端隐去：`text` 是空串，界面显示“思考内容已被隐藏”。
- `durationMs` 是这个思考块从开始到结束的毫秒数，由适配器在块结束时写入。块没有正常结束（流被停止或失败）、或者是被隐去的思考块时没有这个字段。
- 思考块的 `text` 可以是空串：有些服务只返回加密的思考内容，可读的部分为空。这样的块保留在 `blocks` 里，界面不显示它。

其他字段：

- `rawFinishReason` 是服务的原话（例如 `end_turn`、`length`、`content_filter`），只用于排查，不参与分支。
- `error` 见[错误](#错误)，`usage` 见[用量](#用量)。
- `timing` 由 `models` 在 `ctx.models.stream()` 中以单调时钟统一计量并写入终态 `AssistantOutput`：每次自动重试尝试都重置起点，因此限流退避等待不污染 `durationMs` 与 `ttftMs`；未产生输出块即失败时只记录 `durationMs`。
- 正常说完却没有任何非空白的正文，不算 `completed`：`outcome` 是 `failed`，分类码 `model.empty_response`。

### replay

`replay` 是下一次请求需要原样带回的协议原生状态：思考签名、加密的思考内容、各块的签名、响应 ID。

- `replay` 只属于产生它的适配器。`adapter` 是那个适配器的 `id`，`version` 和 `data` 的格式由它自己定义和升级。`sessions`、`models`、界面都不解读它；`sessions` 把它连同助手输出原样保存、原样交回。
- 只有 `outcome` 是 `completed` 或 `truncated` 的输出带 `replay`。被停止或失败的输出里原生状态可能不完整，不保存。
- `replay` 不发给 GUI：会话条目里没有这个字段（[条目](sessions.md#条目)）。
- `data` 是 JSON 值，随会话事件落库。它可以有几十 KB。

## 历史与换模型

构建请求时，适配器把 `messages` 里的每条助手消息转回协议格式。每条消息只有两种转法：

| 转法 | 进入报文的内容 |
|---|---|
| 用 `replay` 还原 | 原生消息：正文、思考、签名都和当初服务给出的一样 |
| 只用正文 | `blocks` 里的正文块，按原来的顺序。思考块全部丢弃 |

用 `replay` 还原要同时满足：

1. 消息带 `replay`，`replay.adapter` 是这个适配器的 `id`，`version` 是它能读的版本，`data` 通过它的校验并与 `blocks` 对得上。
2. 消息的 `source` 与这次请求的目标相同：模型服务的 `id` 相同，发给服务的模型名相同。
3. 模型服务的协议和接口地址与产生这条消息时相同。这两项由适配器在产生 `replay` 时记在 `data` 里，自己比对。

其余情况一律只用正文：换了模型、换了模型服务、模型服务改过协议或地址、`replay` 来自别的适配器、版本不认识、消息没有 `replay`（包括被停止和失败的回复）。

- 思考块丢弃而不是当正文带过去：签名只对产生它的模型有效，把可读的思考当正文发给另一个模型，会让它以为那是回复的一部分。
- 接口地址也算在内：同一个模型服务改指另一个后端之后，旧后端签发的原生状态在新后端上多半无效，带回去会让这个会话此后的每次请求都被拒绝。
- 读不了的 `replay` 不让请求失败：这一条消息退回到只用正文，适配器记一条 `warn` 日志。
- 适配器可以加上协议特有的、更严的条件，写在它自己的 README 里。`model-pi-ai` 对 `anthropic-messages` 多一条：带签名的思考块只在它之前的请求内容（系统提示词和更早的消息）与产生它时相同的时候带回，否则丢弃这条消息的思考块、保留正文。Sokami 的系统提示词带日期和项目信息，会在会话中途变化。做法取自 DSH 的 `prefix-binding.ts`（`.references/dsh/packages/llm/llm-pi-ai/src/prefix-binding.ts`，见[参考项目](../references.md)）。
- 换模型后重试与普通的换模型没有区别：被重试的轮次已被取代，不在 `messages` 里；更早的助手消息来自别的模型，只带正文。
- 服务拒绝带回的原生状态时，请求以 `model.invalid_request` 失败。换一个模型后重试可以绕开：对新模型来说旧消息都只带正文。

## 错误

模型请求的失败归成固定的几类。分类码写在 `ModelError.code` 里，出现在助手输出、连接检查和模型列表获取的结果里。

```ts
// 示意；精确类型在 @sokami/host-models/protocol
interface ModelError {
  code: ModelErrorCode;     // 下表的分类码之一
  message: string;          // 这一类固定的一句英文，见下表；进日志，不显示给用户
  rawMessage?: string;      // 原始错误文本：服务返回的，或本机的网络层、凭据读取给出的
  retryAfterMs?: number;    // 服务端经 Retry-After 头给出的建议等待毫秒数（如 429/503）
}
```

| 分类码 | 何时 | `message` |
|---|---|---|
| `model.unavailable` | 模型、模型服务或它的协议的适配器不存在。由 `models` 给出，请求没有发出 | `Model, provider or protocol adapter is not available` |
| `model.credential_unavailable` | 本机保存的 API Key 读不出来：密文文件丢失，或解密失败（换了系统用户、保护密钥丢失）。由 `models` 给出，请求没有发出 | `Stored API key could not be read` |
| `model.unauthorized` | 服务拒绝了认证：Key 无效、没填或没有权限（401、403） | `Provider rejected the credentials` |
| `model.not_found` | 服务返回 404：模型名不存在，或接口地址的路径不对 | `Provider returned not found` |
| `model.rate_limited` | 请求太频繁（429） | `Provider rate limit reached` |
| `model.quota_exceeded` | 额度或余额用完（402，或服务的措辞表明如此） | `Provider quota exhausted` |
| `model.context_overflow` | 输入超过模型的上下文容量 | `Input exceeds the model context window` |
| `model.invalid_request` | 服务不接受这次请求（400、413、422）；请求的思考强度不被模型支持 | `Provider rejected the request` |
| `model.refused` | 服务以内容策略拒绝生成 | `Provider refused to generate content` |
| `model.network` | 连不上，或连接在回复中途断开 | `Network error while contacting the provider` |
| `model.timeout` | 长时间没有响应 | `Provider did not respond in time` |
| `model.server_error` | 服务端出错（5xx） | `Provider server error` |
| `model.empty_response` | 正常结束，但没有任何非空白的正文 | `Provider returned no content` |
| `model.unknown` | 无法归类 | `Model request failed` |

- `message` 只由分类码决定：同一个码在哪里产生都是同一句，定义成常量 `ModelErrorMessage`（`@sokami/host-models/protocol`），`models` 与适配器都取它，不各写一份。它会随失败的助手消息存进会话事件，所以定下之后不改措辞。
- 分类码不是 RPC 的 `data.code`。模型请求失败不作为 RPC 错误返回：它记录在会话里，或者出现在 `modelProvider/check`、`model/check`、`modelProvider/listRemoteModels` 的正常返回值里。两组值互不相干，即使拼写相同：配置方法的 `model.not_found` 指模型的 `id` 不存在，分类码 `model.not_found` 指服务返回了 404。
- `model.credential_unavailable` 与 `model.unauthorized` 分开，因为下一步不同：前者要在本机重新填写 Key（[凭据](storage.md#凭据)），后者要去检查 Key 本身或服务的账户。
- 界面按分类码选文案和下一步，不解析 `message` 和 `rawMessage`。每一类的文案在 [conversation](../../plugins/desktop/conversation/README.md#错误提示)（对话里）和[桌面的 `models`](../../plugins/desktop/models/README.md)（连接检查）。
- 遇到表里没有的分类码时，界面按 `model.unknown` 处理。新增分类码时同时加界面文案。
- `rawMessage` 供用户在“详情”里查看和复制，不翻译。没有原始文本时省略。
- `ModelError` 不带“能不能重试”的标记：手动“重试”对每个已结束的最后一个轮次都可用；自动重试由 `models` 按错误分类码、是否尚未产出内容以及用户设置统一决策。
- 脱敏：`message` 与 `rawMessage` 在离开 `ctx.models` 之前由 `models` 脱敏一次，规则见[安全](security.md#凭据)，其中这次请求用的 Key 按值替换。`stream()`、`check()`、`checkModel()`、`listRemoteModels()` 给出的错误都经过这一步，适配器不各自实现脱敏，写进会话事件的错误文本因此已经是脱敏后的。
- 同一次失败既有“被调用方中止”又有别的原因时，按中止算：`outcome` 是 `interrupted`，没有 `error`。

## 超时与重试

- 一次适配器调用最多发一次 HTTP 请求。底层库或 SDK 自带的重试一律关掉（`maxRetries: 0`）：静默重试时用户看到的是没有反应。pi-ai 一侧的事实见 [模型层采用 pi-ai](../../.agents/notes/implemented/architecture/2026-11-16-pi-ai-model-layer.md)。
- 可配置的瞬时错误自动重试统一在 Host 的 `models` 层执行（设置键 `models.retryMaxAttempts` 默认 3 次、`models.retryStrategy` 指数退避或固定间隔、`models.retryBaseDelayMs` 默认 2000 毫秒），仅在尚未产出内容且遇到限流、5xx、网络或超时错误时重试；等待期间向界面推送 `retrying` 倒计时并响应立即中止。设为 0 次即完全关闭自动重试。
- 模型请求没有总时长上限：一次回复可以很长。
- 流事件的间隔有上限：从调用 `stream()` 到第一个流事件、以及相邻两个流事件之间，超过时限就中止请求，以 `model.timeout` 结束。本地模型处理很长的输入时，第一个事件可能来得很慢，时限要留足。
- 中止之后的收尾有上限：`signal` 中止后适配器在时限内给出的 `end` 原样转发，超过时限由 `models` 结束这次流。所以“停止”不会因为适配器或底层库不响应中止而一直停不下来。
- 这两个时限，以及连接检查和模型列表获取的时限，都是 `models` 的[配置](plugins.md#配置与设置)，不是设置：装配时给定，改了要重启。字段与默认值见 [`models` 的 README](../../plugins/host/models/README.md#配置)。

## 连接检查

服务连通性检查与单个模型可用性测试分离为两个独立入口：

- 模型服务“检查连接”调用 `ctx.models.check()`（`modelProvider/check`），参数可以是还没保存的表单内容，始终请求服务的模型列表验证协议、地址和 API Key 可用，不消耗 token。
- 模型行“测试模型”调用 `ctx.models.checkModel()`（`model/check`），用该已保存模型发一次最小请求（`ping`、`maxOutputTokens: 16`、`reasoning: "off"`）验证单个模型是否能正常生成回复，会消耗少量 token。
- 两种检查的结果都是连通，或者一个 `ModelError`。检查没通过是正常的业务结果，不是 RPC 错误，也不抛异常。
- 最小请求得到 `completed`、`truncated`，或分类码 `model.empty_response`，都算可用：服务已经接受了请求并作出回应。检查不属于任何会话，不写会话事件。

参数、返回值和时限见 [`models` 的 README](../../plugins/host/models/README.md#check)。

## 用量

```ts
// 示意；精确类型在 @sokami/host-models/protocol
interface ModelUsage {
  inputTokens: number;        // 输入里没有命中缓存、也没有写入缓存的部分
  outputTokens: number;       // 输出，包括思考
  cacheReadTokens: number;    // 输入里从缓存读取的部分
  cacheWriteTokens: number;   // 输入里写入缓存的部分
  reasoningTokens?: number;   // outputTokens 里用于思考的部分；服务提供时才有
}
```

- 这次请求的输入总量是 `inputTokens`、`cacheReadTokens`、`cacheWriteTokens` 三项之和。界面显示“输入”时用这个和，不单用 `inputTokens`：命中缓存时它可以远小于实际的输入。
- 用量随 `assistant.message` 保存在助手输出里。服务没有报告用量时省略 `usage`。
- 被停止或失败的请求，`usage` 是到中断为止服务已经报告的数字，可能不完整；服务还没有报告任何用量时省略。
- 自动标题的用量记在 `session.renamed` 事件里（[自动标题](sessions.md#自动标题)）。连接检查的用量不记录。
- 会话按请求类别汇总服务实际报告的用量，分开记录本分支用量与继承历史。上下文估算不计入实报用量。

## 用 pi-ai 实现

`model-pi-ai` 经 pi-ai 的四个协议入口发请求：`@earendil-works/pi-ai/api/<协议>.lazy` 导出的 `openAICompletionsApi()`、`openAIResponsesApi()`、`anthropicMessagesApi()`、`googleGenerativeAIApi()`，各自的 `streamSimple()`；包根没有 `streamSimple`。下面是它与本页契约之间的对应，以及适配器必须处理的 pi-ai 行为。每一条都对照过 pi-ai 1.5.2 的源码（路径相对 `.references/pi/packages/ai/src/`）；DSH 的 `llm-pi-ai`（`.references/dsh/packages/llm/llm-pi-ai/README.zh.md`）是同一个库的现成适配器。三种协议对真实服务的行为在 v0.1 开发中确认，见[版本记录](../versions/v0.1.0.md)。

事件的对应（pi-ai 的事件见 `types.ts` 的 `AssistantMessageEvent`）：

| pi-ai 的事件 | 流事件 |
|---|---|
| `start` | `start` |
| `text_start`、`thinking_start` | 不产出事件；记下块的开始时间 |
| `text_delta` | `text.delta`，`index` 取 `contentIndex` |
| `thinking_delta` | `thinking.delta`，`index` 取 `contentIndex` |
| `text_end`、`thinking_end` | `block.end` |
| `toolcall_start`、`toolcall_delta`、`toolcall_end` | 分别产生 `toolcall.start`、`toolcall.delta` 和包含 `toolCall` 的 `block.end`。参数解析错误记录在 `argumentsError` |
| `done` | `end` |
| `error` | `end`，`outcome` 是 `interrupted` 或 `failed` |

结束方式的对应（pi-ai 的 `stopReason` 见 `types.ts` 的 `StopReason`），从上到下取第一个成立的：

| 情况 | `outcome` | 分类码 |
|---|---|---|
| `signal` 已中止 | `interrupted` | — |
| `isContextOverflow(message)` 为真 | `failed` | `model.context_overflow` |
| `stopReason` 是 `stop`，有非空白的正文 | `completed` | — |
| `stopReason` 是 `stop`，没有非空白的正文 | `failed` | `model.empty_response` |
| `stopReason` 是 `length` | `truncated` | — |
| `stopReason` 是 `error`，`rawStopReason` 表明是内容策略（`refusal`、`sensitive`、`content_filter`、`incomplete.content_filter`） | `failed` | `model.refused` |
| `stopReason` 是 `error` 或 `aborted`，其他 | `failed` | 按错误文本分类 |
| `stopReason` 是 `toolUse`、`pending`、`deferred` | `failed` | `model.unknown` |

上下文超限用 pi-ai 导出的 `isContextOverflow()` 判断（`utils/overflow.ts`），只传消息、不传容量。传入容量时它还会把“成功返回但输入用量超过容量”判成超限；Sokami 的 `contextWindow` 是用户可改的估计值，对目录里没有的模型只是保守默认，不能用它把一次成功的回复改判成失败。

按错误文本分类：pi-ai 把底层错误压成一个字符串 `errorMessage`（通常是“状态码加响应体”），不保留原始错误对象，所以只能解析文本。先读开头的 HTTP 状态码，再匹配关键词，顺序是：401、403 → `model.unauthorized`；404 → `model.not_found`；402 或额度用完的措辞 → `model.quota_exceeded`；429 或限流的措辞 → `model.rate_limited`；400、413、422 → `model.invalid_request`；5xx → `model.server_error`；超时的措辞 → `model.timeout`；连接、套接字、流提前结束的措辞 → `model.network`；其余 → `model.unknown`。额度排在 429 之前，因为额度用完常常也以 429 返回。规则以 DSH `stream.ts`（`.references/dsh/packages/llm/llm-pi-ai/src/stream.ts`）的 `classifyPiAiError` 为起点；这是纯逻辑，有针对性测试，样例用实际收到的错误文本。

适配器必须处理的 pi-ai 行为：

- 既没有 `apiKey`、请求头里也没有认证信息时，pi-ai 不发请求，以 `No API key for provider` 失败（`api/openai-completions.ts` 的 `getClientApiKey`、`api/anthropic-messages.ts` 的 `assertRequestAuth`）。直接调用协议实现的 `streamSimple()` 时这是同步抛出的异常，经 `*.lazy.ts` 的入口调用时是一个 `error` 事件。模型服务没有 Key、请求头里也没有认证信息时，适配器传一个占位的 Key；本地服务通常不检查它。
- 其余失败都以 `error` 事件交付，不抛异常；`error` 事件带着到那时为止的内容。
- 历史里 `stopReason` 为 `error` 或 `aborted` 的助手消息会被 pi-ai 整条丢弃（`api/transform-messages.ts`）。被停止或失败但有正文的回复要进入上下文，所以适配器把只用正文的消息作为正常结束的消息交给 pi-ai。
- pi-ai 自己也按“是不是同一个模型”处理历史：提供方、协议、模型名三项都相同才保留思考块和签名（同一个文件）。适配器还原消息时让这三项与目标一致；只用正文的消息里没有思考块和签名，这三项是否一致不影响结果，同样填成与目标一致。
- `anthropic-messages` 下，没有签名的思考块会被 pi-ai 当成正文发出去（`api/anthropic-messages.ts` 的消息转换）。适配器在这个协议下不把没有签名的思考块交给 pi-ai。
- 请求的档位不在 pi-ai 的模型描述支持的范围内时，pi-ai 悄悄换成相邻的档位（`models.ts` 的 `clampThinkingLevel`）。适配器按模型的 `reasoningLevels` 构造 pi-ai 的模型描述，使两边支持的档位一致。pi-ai 对缺省的规定不对称：没有写明的 `xhigh`、`max` 算不支持，其余档位算支持，所以每一档都要写明。
- `off` 在各协议下发出的内容不同。`openai-responses` 下，对会思考的模型 pi-ai 默认发送 `reasoning.effort`，值取模型描述里 `off` 一档的映射，缺省是 `none`；把这一档的映射设为 `null` 才什么都不发（`api/openai-responses.ts`）。不接受 `none` 的模型会因此拒绝请求。`anthropic-messages` 下不写这一档的映射时 pi-ai 发 `thinking: { type: "disabled" }`（`api/anthropic-messages.ts`）。适配器在三种协议下都把 `off` 的映射写成 `null`，什么思考参数都不发，是否思考由服务按模型的默认行为决定（[思考强度](../../plugins/host/model-pi-ai/README.md#思考强度)）。
- pi-ai 会把输出上限压到上下文窗口放得下的范围（`api/simple-options.ts` 的 `clampMaxTokensToContext`）；`anthropic-messages` 用预算式思考时，还会把思考预算加到输出上限上（同一个文件的 `adjustMaxTokensForThinking`）。所以发给服务的上限不一定等于 `maxOutputTokens`。
- 部分结束原因被归并：Anthropic 的 `pause_turn` 归为 `stop`，`refusal` 与 `sensitive` 归为 `error`；OpenAI 的 `content_filter` 归为 `error`。原始值在 `rawStopReason` 里，适配器把它写进 `rawFinishReason`。
- 用量的口径与[用量](#用量)一致：pi-ai 的 `input` 已经减去缓存部分，`output` 已经包含思考（`types.ts` 的 `Usage`）。pi-ai 没拿到用量时各项为 0，不是缺失；适配器在各项都为 0 时省略 `usage`。
- pi-ai 默认给 `anthropic-messages` 的请求加提示词缓存标记（`api/anthropic-messages.ts` 的 `resolveCacheRetention` 缺省为 `short`）。适配器根据合并后的 `endpoint.promptCache` 显式传 `cacheRetention: "short"` 或 `"none"`，避免不传时 pi-ai 读环境变量 `PI_CACHE_RETENTION` 改变发出的请求。
- `@google/genai` 仅走 `globalThis.fetch` 且在 `options.fetch` 非默认时抛错，`model-pi-ai` 在插件激活期间安装基于 `AsyncLocalStorage` 的可撤销作用域 `fetch` 钩子，把 Gemini 请求安全路由到本次请求的出站代理、`fullUrl` 改写、Bearer 认证和 `Retry-After` 观测。
- 兼容开关的自动判断既看接口地址，也看 pi-ai 的提供方名称（`api/openai-completions.ts` 的 `detectCompat`）。适配器给 pi-ai 的提供方名称用模型服务的 `id`，所以只有按地址的判断会生效。
- pi-ai 的 `compat` 与档位的原文（`thinkingLevelMap`）是按模型给的。适配器每次请求从 pi-ai 的目录里取这个模型自带的这两项作底值，再按目标协议白名单过滤模型服务 `compat` 并叠加模型级 `compat`。目录里同一个模型名在不同提供方下的 `compat` 常常不同，所以只有接口地址的主机名与条目相同时才取整份；主机名对不上时只取不随提供方变化的那几项。目录里让服务改用别的模型回答的 `allowedFallbackModels` 任何时候都不取（[pi-ai 的模型描述](../../plugins/host/model-pi-ai/README.md#pi-ai-的模型描述)）。
- `anthropic-messages` 的 Key 含 `sk-ant-oat`（Claude 订阅的 OAuth 令牌）时，pi-ai 改用 Bearer 认证，并在系统提示词之前插入一段自称 Claude Code 的文本（`api/anthropic-messages.ts`）。这段文本不在会话事件里，违反“模型能看到的一定有记录”，所以适配器遇到这种 Key 不发请求，以 `failed`、`model.unauthorized` 结束。
- `anthropic-messages` 的请求经 SDK 的 `beta.messages` 发出，最终地址是 `{baseUrl}/v1/messages?beta=true`。若网关不接受此路径，可开启模型或服务的「完整 URL」指定精确端点。

`replay` 里保存的 pi-ai 状态：每个正文块的 `textSignature`、每个思考块的 `thinkingSignature` 与 `redacted`、响应的 `responseId`，以及适配器判断还能不能带回所需要的信息。做法与 DSH 的 `replay.ts`（`.references/dsh/packages/llm/llm-pi-ai/src/replay.ts`）相同：内容块是权威的记录，`replay` 只补上原生的细节。

## 不做的事

- 不内置预设 Key 或 OAuth 登录（桌面端添加模型服务时提供原厂接口地址与协议的一键填充预设）。
- 不做模型的自动路由或失败回退：请求发给用户选的那个模型，失败就报告失败。
- 不用估算的 token 数填补服务未报告的用量。
- 不保存 pi-ai 的消息对象，也不保存服务返回的原始报文。

## 工具调用与图片输入

- `ModelRequest.tools` 声明可用工具。`ModelMessage` 可包含用户图片和 `role: "toolResult"` 的工具结果，工具结果支持文本和图片内容段。
- 跨模型/跨协议历史回放时，`model-pi-ai` 经 `FOREIGN_ORIGIN` 哨兵剥离原厂不兼容思考签名，对 Gemini `thoughtSignature` 与 Anthropic `prefixFingerprint` 分别执行协议原生绑定校验。
- 非视觉模型收到图片附件时由 Host `sessions` 在写入任何事件前以 `turn.images_unsupported` 拒绝；桌面输入区同步拦截并提示切换模型或移除图片。历史被压缩之后原生状态怎样处理，见[上下文与压缩](../../.agents/notes/proposed/feature/2026-11-16-context-and-compaction.md)。
