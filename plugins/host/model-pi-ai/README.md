# model-pi-ai

`@sokami/host-model-pi-ai` 是 Host 的模型适配器插件：用 pi-ai（npm `@earendil-works/pi-ai`，精确锁定 1.5.2）实现 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 四种模型协议，向 Host 的 `ctx.models` 注册一个适配器。使用者只有 Host 的 [`models`](../models/README.md)；它不提供服务，没有 RPC 方法、通知、进程内事件、表和设置。

- 依赖的服务：`models`。
- 包没有 `./protocol`。根导出是 `name`（`"model-pi-ai"`）、`inject`（`["models"]`）、`Config`、`apply`；另有只给测试用的 `./testing`（见[测试](#测试)）。它没有自己的错误码，用的是 `@sokami/host-models/protocol` 的 `ModelErrorCode` 与 `ModelErrorMessage`。
- 模型层的对象与规则（配置对象、流事件、助手输出、`replay`、错误分类、用量）在[模型层](../../../docs/subsystems/models.md)，适配器接口的签名在 [`models` 的 README](../models/README.md#适配器)。本文件只写这个适配器怎样落实它们。
- 仓库里只有这个包 import `@earendil-works/pi-ai`，pi-ai 的类型不出现在它交出去的任何值里。选用 pi-ai 的理由见[模型层采用 pi-ai](../../../.agents/notes/implemented/architecture/2026-11-16-pi-ai-model-layer.md)。
- 文中对 pi-ai 的陈述以已安装的 1.5.2 为准，来源在[验证过的行为](#验证过的行为)里分开列出。没有核对的地方在正文里写作“实现时确认”。

## 适配器

### 注册

插件启动时向 `ctx.models` 注册一个适配器，覆盖四种协议。

```ts
// 示意：src/index.ts
export const name = "model-pi-ai";
export const inject = ["models"];
export const Config = z.strictObject({});

export function apply(ctx: Context, _config: z.output<typeof Config>) {
  const adapter = createAdapter({ logger: ctx.logger, fetch: globalThis.fetch });
  ctx.models.registerAdapter(adapter);
  ctx.effect(() => () => adapter.abortAll());
}
```

- `id` 是常量 `"model-pi-ai"`，写进它产生的每个 `replay.adapter`。它不随插件改名而变。
- `protocols` 是 `["openai-completions", "openai-responses", "anthropic-messages", "google-generative-ai"]`。其中任何一种已被别的适配器占用时 `registerAdapter()` 抛错，本插件加载失败。
- 登记挂在本插件上，卸载时自动注销，不保存撤销函数。
- 卸载时先中止还在进行的调用（`abortAll()`），它们各自以 `interrupted` 结束；这个清理函数在注册之后登记，所以先于注销执行。`google-generative-ai` 请求期间通过 `src/google-fetch-scope.ts` 对 `globalThis.fetch` 按引用计数挂载/恢复 `AsyncLocalStorage` 作用域路由，零模块顶层副作用。
- `createAdapter()` 的入参是 `{ logger, fetch, apis?, findCatalogEntry? }`。`fetch`、`apis`、`findCatalogEntry` 都是为了测试时能换掉（`findCatalogEntry` 省略时用 pi-ai 自带的目录）：`fetch` 换成假的实现；`apis` 是“协议到 pi-ai 协议入口”的表（`Partial<Record<ModelProtocol, { streamSimple }>>`），省略的协议用下文的真实入口，测试里给的是 pi-ai 的 faux 入口（见[测试](#测试)）。`apply` 不传 `apis`。

### stream

`stream(call, signal)` 发一次模型请求，把 pi-ai 的事件流转换成 `ModelStreamEvent`。它遵守[流事件的全部规则](../../../docs/subsystems/models.md#请求入口)：恰好一个 `end`、不抛异常、`index` 稳定。

过程：

1. `signal` 已经中止：只产出一个 `outcome` 为 `interrupted`、`blocks` 为空的 `end`，不调用 pi-ai。
2. 同步构造 pi-ai 的三个入参：模型描述（[pi-ai 的模型描述](#pi-ai-的模型描述)）、上下文（[历史消息](#历史消息)）、选项（下表）。
3. 新建一个 `AbortController`，让它跟随调用方的 `signal`，把它的信号交给 pi-ai；按 `endpoint.protocol` 取 pi-ai 的协议入口（下表），调用它的 `streamSimple(模型描述, normalizeContext(上下文), 选项)`。
4. 逐个读 pi-ai 的事件并转换（[流事件的转换](#流事件的转换)），同时监听调用方的 `signal`。
5. 收到 pi-ai 的结束事件、或 `signal` 中止、或出现本文件规定的失败时，组装助手输出（[助手输出](#助手输出)），产出 `end`。
6. 无论怎样结束，都中止自己的 `AbortController`（释放连接），并从“进行中的调用”里移除。

pi-ai 的协议入口，`createAdapter()` 里各取一次（`apis` 给了某个协议的入口时，那个协议用给的）：

| 协议 | 模块 | 导出 |
|---|---|---|
| `openai-completions` | `@earendil-works/pi-ai/api/openai-completions.lazy` | `openAICompletionsApi()` |
| `openai-responses` | `@earendil-works/pi-ai/api/openai-responses.lazy` | `openAIResponsesApi()` |
| `anthropic-messages` | `@earendil-works/pi-ai/api/anthropic-messages.lazy` | `anthropicMessagesApi()` |
| `google-generative-ai` | `@earendil-works/pi-ai/api/google-generative-ai.lazy` | `googleGenerativeAIApi()` |

- 三个导出各返回一个带 `stream` 与 `streamSimple` 的对象（pi-ai 的 `ProviderStreams`）。包根没有 `streamSimple`；`@earendil-works/pi-ai/compat` 里的那个按 pi-ai 的提供方登记分派，不用。pi-ai 的 `createModels()`、`createProvider()` 也不用：适配器不需要 pi-ai 的提供方登记和凭据解析。
- `streamSimple` 的第二个参数是 `TranscriptContext`，只能由包根导出的 `normalizeContext()` 从 `{ systemPrompt, messages }` 得到。
- 经这个入口调用时，建立请求阶段的失败（包括缺少认证）是一个 `error` 事件，不是同步抛出的异常（`api/lazy.js` 的 `lazyStream`）。

交给 pi-ai 的选项：

| 选项 | 值 |
|---|---|
| `apiKey` | `endpoint.apiKey`。没有 Key、`endpoint.headers` 里也没有认证信息时传占位值 `"no-key"`，见[认证](#认证) |
| `headers` | `endpoint.headers` 原样 |
| `signal` | 第 3 步的信号 |
| `maxRetries` | `0`，每次调用都显式传 |
| `timeoutMs` | 不传。pi-ai 只在它有值时把它作为这次请求的 `timeout` 交给底层 SDK；不传时用 SDK 的缺省值，pi-ai 的类型注释写的是 10 分钟，长于 `models` 的 `streamIdleTimeoutMs` 的默认值 300000（实现时确认：SDK 的这个时限是否覆盖流式响应体） |
| `maxTokens` | `request.maxOutputTokens ?? model.maxOutputTokens` |
| `reasoning` | `request.reasoning` 为 `off` 时不传，其余原样，见[思考强度](#思考强度) |
| `fetch` | 前三种协议传经代理/`fullUrl`/Bearer/`Retry-After` 包装后的 `fetch`；`google-generative-ai` 不传 `fetch` 选项（`@google/genai` 在 `options.fetch` 非默认时抛错），改为在调用 `streamSimple()` 时通过 `AsyncLocalStorage` 作用域路由 `globalThis.fetch` |
| `cacheRetention` | 按 `endpoint.cacheRetention`（缺省 `"short"`）传 `"none"` / `"short"` / `"long"`；`"long"` 仅在官方白名单主机（`api.anthropic.com`、`api.openai.com`、`openrouter.ai` 下 `anthropic/*`）或用户显式 `compat.supportsLongCacheRetention: true` 时生效，其余主机显式注入 `supportsLongCacheRetention: false` 并降级为 `"short"`，同时避免 pi-ai 读环境变量 `PI_CACHE_RETENTION` |
| `sessionId` / `metadata` / `onPayload` | `cacheRetention !== "none"` 且提供 `request.cacheKey` 时传 `sessionId`、Anthropic `metadata.user_id = "sokami_session_<cacheKey>"`（`compat.sendMetadataUserId === false` 可禁用）及 `api.x.ai` `x-grok-conv-id`；`onPayload` 负责 Anthropic 双 `system` 断点与单调 TTL 校验、OpenAI Responses `function_call.status = "completed"` 补全及 OpenRouter Qwen `system`+尾部断点；自定义 `anthropic-beta` 在 `observedFetch` 与 pi-ai 自动 beta 去重合并并在含 `"ttl":"1h"` 时自动追加 `extended-cache-ttl-2025-04-11` |
| `toolTimeline` / `cacheWarming` | 协议与 `compat` 支持原生增量工具变更时把 `request.toolTimeline` 转为内联 `role: "system"` 增量消息（注：`replay.ts` 中的 Anthropic `prefixFingerprint` 仅哈希 `system` 与前置消息，不哈希 `tools`）；`request.cacheWarming === true` 时复用 pi-ai `isCacheWarmingReplayable` 与 `getCacheWarmingRequestOptions`（`maxTokens: 1, disableContinuation: true, maxRetries: 0`），并跳过 Gemini 2.5 预算式思考模型 |
| 其余（`transport`、`thinkingBudgets`、`deferred`、`env`、`identity`、`telemetry`、`onResponse`、`onProviderStreamEvent`、`samplingParams`、`websocketConnectTimeoutMs`、`maxRetryDelayMs`） | 不传 |

保证与边界：

- 一次调用最多发一次 HTTP 请求。pi-ai 自己的重试次数取选项 `maxRetries`，缺省就是 0（`utils/provider-retry.js` 的 `retryProviderRequest`）；它交给底层 SDK 的每次请求固定带 `maxRetries: 0`，所以 SDK 自带的重试始终关闭，与这个选项无关。适配器仍然显式传 `0`，不依赖缺省值。`anthropic-messages` 的实现里有一个按工具限制与会话线程重发的循环；不声明工具、不传 `sessionId` 时只发一次（运行确认），测试用假 `fetch` 的调用次数断言。
- 两个时限（流事件的间隔、中止后的收尾）由 `models` 执行，本插件不设定时器。
- `signal` 中止时不等 pi-ai 的结束事件：立即以 `interrupted` 结束，带上已收到的块和 pi-ai 已经记下的用量，然后放弃 pi-ai 的流。pi-ai 自己收到同一个信号，会中止底层的 `fetch`。
- 转换过程中出现的任何异常都被接住，流以 `failed`、`model.unknown` 的 `end` 结束，`rawMessage` 是异常的 `message`，`blocks` 是已收到的内容。
- 适配器不读数据库、设置和凭据，不保存跨调用的状态；“进行中的调用”只是一组 `AbortController`。
- API Key 只作为 `apiKey` 选项交给 pi-ai，不写日志，不放进流事件和助手输出。服务返回的原始错误文本只放进 `ModelError.rawMessage`，不写日志；脱敏由 `models` 在错误离开它之前做（[`redact`](../../../packages/contracts/README.md#redact)）。

### pi-ai 的模型描述

pi-ai 的每次调用都要一个模型描述对象（`Model`）。适配器不把 pi-ai 的模型目录里的对象直接交出去，每次按 `call` 现造一个，所以容量、档位、输入类型与用户保存的配置一致；目录里这个模型自带的协议细节（`compat` 与档位的原文）作为底值补进来，取哪个条目、取哪些键见[目录的底值](#目录的底值)。

| pi-ai 的字段 | 值 |
|---|---|
| `id`、`name` | `model.modelId` |
| `api` | `endpoint.protocol` |
| `provider` | `endpoint.providerId`；为 `null` 时是 `"sokami"` |
| `baseUrl` | `endpoint.baseUrl`，原样 |
| `reasoning` | `model.reasoningLevels` 非空 |
| `thinkingLevelMap` | 见[思考强度](#思考强度) |
| `input` | `model.input` |
| `contextWindow` | `model.contextWindow` |
| `maxTokens` | `model.maxOutputTokens` |
| `cost` | 各项为 0 |
| `compat` | 按「目录底值 ← 经 `filterCompatForProtocol()` 按目标协议白名单过滤后的 `endpoint.compat` ← `endpoint.modelCompat`」逐项合并，后者优先；三者都为空时不带这个字段，由 pi-ai 按接口地址自动判断 |
| `headers` | 不带；请求头走选项里的 `headers` |
| 目录条目上的其他字段（`promptCache`、`inputLimits`、`headers`） | 不带，理由见[目录的底值](#目录的底值) |

- `provider` 用模型服务的 `id` 而不是 `openai`、`anthropic` 这类 pi-ai 认识的名字：pi-ai 按提供方名称做的特殊处理因此都不生效（`api/openai-completions.js` 的 `detectCompat` 里按名称的兼容判断、`github-copilot` 的请求头、`anthropic` 在没有 Key 时读环境变量的联合身份认证），只有按接口地址的判断生效。协议入口不从环境变量取 Key。
- 合并只看 `compat` 对象的第一层键：`endpoint.compat` 里出现的键整个取代底值的同名键，值为 `null` 的键也算出现。
- `endpoint.compat` 不校验、不改写。它的字段由 pi-ai 解释（实现时确认：pi-ai 遇到不认识的字段时的行为）。用户自己在里面写 `allowedFallbackModels` 时照样发出：那是用户明确要求的。

### 目录的底值

pi-ai 的 `compat` 与 `thinkingLevelMap` 是按模型给的（`dist/types.d.ts` 的 `Model`），Sokami 的 `compat` 是按模型服务给的，所以模型自带的那部分从 pi-ai 的目录取：例如只接受自适应思考的 Anthropic 模型在目录里带着 `forceAdaptiveThinking`，用户不必自己写。

目录按提供方组织，同一个模型名常在几个提供方下各有一条，内容并不相同（数字见[验证过的行为](#验证过的行为)）。`src/catalog.ts` 的 `findCatalogEntry(protocol, baseUrl, modelId)` 这样选条目，[`describeModel`](#describemodel) 与模型描述共用：

1. 候选是 `api` 等于协议、`id` 等于 `modelId` 的全部条目（精确匹配，不做前缀或模糊匹配），按 `getBuiltinProviders()` 的顺序。
2. 候选里 `baseUrl` 的主机名（`new URL(...).host`，小写；条目的地址解析不了时算不相同）与模型服务的 `baseUrl` 相同的第一条，是“主机匹配”。
3. 没有主机匹配时取候选的第一条，是“只有名称匹配”。
4. 没有候选时没有条目。

两种匹配给出的底值不同：

| | 主机匹配 | 只有名称匹配 | 没有条目 |
|---|---|---|---|
| `compat` 的底值 | 条目的 `compat`，去掉 `allowedFallbackModels` | 只取条目里的 `forceAdaptiveThinking`（有才取） | 空 |
| `thinkingLevelMap` 的原文 | 条目的 | 不取，用档位自己的名字（[思考强度](#思考强度)） | 同左 |
| [`describeModel`](#describemodel) 的容量、档位、输入类型 | 条目的 | 条目的 | 保守默认 |

- 主机名对不上时不取整份 `compat`：`thinkingFormat`、`maxTokensField`、`supportsReasoningEffort`、`sendSessionAffinityHeaders` 这些开关描述的是某个提供方的接口，不是模型；把转售方的开关用在官方接口上，或反过来，都会发错请求。这时只剩 pi-ai 按接口地址的自动判断和用户写的 `compat`，与目录里没有这个模型时相同。
- `forceAdaptiveThinking` 例外：它是模型自身的性质（这个模型只接受自适应思考），不随提供方变化；经自建的中转地址使用这类模型时，没有它任何思考档位都会被服务拒绝。“不随提供方变化的键”写成 `src/catalog.ts` 里的常量 `MODEL_INTRINSIC_COMPAT_KEYS`，现在只有这一项；有一个测试对已安装的目录断言这些键在同名条目之间没有不一致的取值。
- `allowedFallbackModels` 任何时候都不取。它让 `anthropic-messages` 的请求带上 `fallbacks`，服务可以改用另一个模型回答（`api/anthropic-messages.ts` 的 `buildParams`），而 Sokami 的规则是请求发给指定的模型、不做回退（[不做的事](../../../docs/subsystems/models.md#不做的事)）。去掉它之后，服务本来要回退的情况表现为这次请求失败。
- 容量、档位、输入类型在只有名称匹配时也取：它们是添加模型时的默认值，用户看得到、改得了，取错的后果是界面上一个可以改的数。
- 目录条目上的 `headers` 不取：1.5.2 里只有 `github-copilot` 与 `nvidia` 的条目带它，是提供方的请求头，需要时由用户写进自定义请求头。`promptCache`、`inputLimits` 不取：三个协议实现在组请求时不读它们（读源码），`inputLimits` 是图片与请求大小的限制，v0.1 不发图片。
- 目录的值在每次请求时现取，不存进数据库，升级 pi-ai 后随目录变化。升级时重新核对：`compat` 里新出现的键属于模型还是提供方，有没有新的会改变“由谁回答”的键。

### 请求构造

四种协议各由 pi-ai 的一个实现发出请求。下表是适配器依赖的要点。

| | `openai-completions` | `openai-responses` | `anthropic-messages` | `google-generative-ai` |
|---|---|---|---|---|
| 最终地址（`fullUrl: false`） | `{baseUrl}/chat/completions` | `{baseUrl}/responses` | `{baseUrl}/v1/messages?beta=true` | `{baseUrl}/models/{modelId}:streamGenerateContent?alt=sse` |
| 最终地址（`fullUrl: true`） | 直接改写为 `endpoint.baseUrl` 原样 | 直接改写为 `endpoint.baseUrl` 原样 | 直接改写为 `endpoint.baseUrl` 原样 | 直接改写为 `endpoint.baseUrl`（缺少 `alt=sse` 时补上） |
| 默认认证头 | `Authorization: Bearer <Key>` | `Authorization: Bearer <Key>` | `X-Api-Key: <Key>` | `x-goog-api-key: <Key>` |
| `authMode: "bearer"` | 同默认 | 同默认 | 移除 `x-api-key`，改发 `Authorization: Bearer <Key>` | 移除 `x-goog-api-key`，改发 `Authorization: Bearer <Key>` |
| 系统提示词 | 一条消息；模型会思考且 `compat.supportsDeveloperRole` 成立时角色是 `developer`，否则是 `system` | 角色的规则同左（`supportsDeveloperRole` 没有写成 `false` 即成立）；它是 `input` 的第一项 | 顶层的 `system`，一个或两个（传入 `systemParts` 且无 `thread` 时拆为全局 + 项目/预设双断点）文本块（`cacheRetention !== "none"` 时带提示词缓存标记） | `systemInstruction` |
| 输出上限的字段 | `max_completion_tokens`；`compat.maxTokensField` 是 `max_tokens` 时用 `max_tokens` | `max_output_tokens`，小于 16 时发 16 | `max_tokens` | `generationConfig.maxOutputTokens` |
| 思考参数 | 见[思考强度](#思考强度) | 见[思考强度](#思考强度) | 见[思考强度](#思考强度) | `thinkingConfig`（按 `thinkingLevel` 或预算映射） |

- 默认模式下 `baseUrl` 原样交给 pi-ai（跨协议继承时的末尾 `/v1`、`/v1beta` 规范化已在 Host `models` 的 `resolveEffectiveBaseUrl()` 完成）。地址写错时服务返回 404，归为 `model.not_found`。开启 `fullUrl: true` 时由包装层 `observedFetch` 在发包前直接把目标 URL 改写为 `endpoint.baseUrl`（Gemini 仅在缺少 `alt=sse` 时补上该查询参数）。
- 自定义请求头（`endpoint.headers`）经选项 `headers` 传入，与 pi-ai 的默认请求头合并，同名时以自定义的为准；当 `authMode === "bearer"` 且存在 `endpoint.apiKey` 时，出站包装层仅在用户未通过自定义头显式指定 `Authorization` 的情况下移除协议默认头并补发 `Authorization: Bearer <Key>`。
- `system` 为空串时不带系统提示词。
- 请求总是流式的。
- 路径由底层 SDK 接在 `baseUrl` 后面：`openai` 的 `/chat/completions`、`/responses`，`@anthropic-ai/sdk` 的 `/v1/messages?beta=true`（pi-ai 用的是 SDK 的 `beta.messages`）。`baseUrl` 以 `/` 结尾时两个 SDK 都去掉重复的 `/`。`@anthropic-ai/sdk` 不识别地址里已有的 `/v1`：`baseUrl` 写成 `https://主机/v1` 时请求发到 `https://主机/v1/v1/messages`，所以 `anthropic-messages` 的接口地址不带 `/v1`。
- pi-ai 会把输出上限压到上下文窗口放得下的范围（`api/simple-options.js` 的 `clampMaxTokensToContext`，按它估算的输入 token 数留出余量）；`anthropic-messages` 用预算式思考时还会把思考预算加到输出上限上，不超过 `model.maxOutputTokens`（同一个文件的 `adjustMaxTokensForThinking`）。所以发给服务的上限不一定等于 `maxOutputTokens`。

#### 认证

pi-ai 在既没有 `apiKey`、请求头里也没有认证信息时不发请求，以 `No API key for provider: <provider>` 失败。本地服务通常不需要 Key，所以适配器在这种情况下传占位值 `"no-key"`：

- “请求头里有认证信息”指 `endpoint.headers` 里有名字是 `authorization` 或 `cf-aig-authorization`（不分大小写）、值不是空白的一项；`anthropic-messages` 还认 `x-api-key`，`google-generative-ai` 还认 `x-goog-api-key`（各协议实现里的 `getClientApiKey`、`hasRequestAuth`）。`@google/genai` 即使请求头里已有自定义认证也要求非空 `apiKey`，适配器传入占位值 `"no-key"` 并在 `observedFetch` 中仅在用户自定义认证头存在时剥离自动生成的 `x-goog-api-key: no-key`。
- 占位值短于 8 个字符，不会被 `redact` 按值替换。
- 需要 Key 的服务收到占位值时返回 401，归为 `model.unauthorized`。界面知道这个模型服务有没有保存 Key，没有时换一句提示去填写（[检查连接](../../desktop/models/README.md#检查连接)）。
- `anthropic-messages` 下，Key 里含有 `sk-ant-oat` 时 pi-ai 把它当作 OAuth 令牌：认证头改成 `Authorization: Bearer <Key>`，请求头换成 Claude Code 的身份，并在系统提示词最前面加一个内容为 `You are Claude Code, Anthropic's official CLI for Claude.` 的文本块（`api/anthropic-messages.js` 的 `createClient` 与 `buildParams`）。这段文本不在会话事件里，所以适配器不让这种请求发出：`stream()` 在调用 pi-ai 之前检查，`endpoint.protocol` 是 `anthropic-messages` 且 `endpoint.apiKey` 含 `sk-ant-oat` 时，以 `failed`、`model.unauthorized` 的 `end` 结束，`rawMessage` 是 `OAuth access tokens are not supported`。

### 思考强度

`ReasoningLevel` 的七档与 pi-ai 的 `ModelThinkingLevel` 同名；pi-ai 的 `reasoning` 选项（类型 `ThinkingLevel`）只有后六档，没有 `off`。`off` 时适配器不传 `reasoning`；其余档位原样传给 pi-ai，由 pi-ai 换成各协议的参数。

模型描述里的 `thinkingLevelMap` 七个键都写明，使 pi-ai 认为支持的档位与模型配置一致，不会悄悄换档。pi-ai 把值为 `null` 的档位当作不支持，没写的 `xhigh`、`max` 也当作不支持，请求不支持的档位时换成更高的相邻档位（`models.js` 的 `getSupportedThinkingLevels`、`clampThinkingLevel`）。值是字符串时，它就是 pi-ai 发给服务的原文：

| 档位 | `thinkingLevelMap` 里的值 |
|---|---|
| 在 `reasoningLevels` 里 | 主机匹配的目录条目（[目录的底值](#目录的底值)）的 `thinkingLevelMap` 给这一档写了字符串时用它；否则是档位自己的名字，例如 `xhigh` 写 `"xhigh"`，其中 `anthropic-messages` 的 `minimal` 写 `"low"`（pi-ai 的 `AnthropicEffort` 没有 `minimal`） |
| 不在 `reasoningLevels` 里 | `null` |
| `off` | `model.reasoningOffParam === null` 时写 `null`（不发思考参数）；`model.reasoningOffParam === ""` 时同样写 `null`（显式强制省略）；非空字符串时原样写入该字符串（在 `openai-completions` 下同时在未显式配置时启用 `compat.supportsReasoningEffort`） |

各协议发出的参数（`endpoint.compat` 没有另行规定时）：

| 档位 | `openai-completions` | `openai-responses` | `anthropic-messages` |
|---|---|---|---|
| `off` | 不带思考参数 | 不带思考参数 | 不带思考参数 |
| `minimal` … `max` | `reasoning_effort: <映射值>`，只在 `compat.supportsReasoningEffort` 成立时（没写时由 pi-ai 按接口地址判断） | `reasoning: { effort: <映射值>, summary: "auto" }` 与 `include: ["reasoning.encrypted_content"]` | `thinking: { type: "enabled", budget_tokens: <预算>, display: "summarized" }` |

- `off` 一档写 `null` 的作用：`openai-responses` 不发 `reasoning`（不写时 pi-ai 对会思考的模型发 `reasoning: { effort: "none" }`，不接受 `none` 的模型会拒绝请求）；`openai-completions` 不发 `reasoning_effort`；`anthropic-messages` 不发 `thinking`（不写时 pi-ai 发 `thinking: { type: "disabled" }`）。三种协议下是否思考都由服务按模型的默认行为决定。
- `anthropic-messages` 的预算：`minimal` 1024、`low` 2048、`medium` 8192，`high`、`xhigh`、`max` 都是 16384（`api/simple-options.js` 的 `DEFAULT_THINKING_BUDGETS`），并且不超过发出的输出上限减 1024。`compat.forceAdaptiveThinking` 为 `true` 时不用预算，改发 `thinking: { type: "adaptive", display: "summarized" }` 与 `output_config: { effort: <映射值> }`。
- `openai-completions` 下 `compat.thinkingFormat` 取 `zai`、`qwen`、`openrouter`、`deepseek` 等值时，开和关都按那种格式发，`off` 可能带明确关闭思考的字段。
- 支持哪些档位只看 `model.reasoningLevels`，目录只提供档位的原文：目录把某一档写成 `null`、而用户把它加进了 `reasoningLevels` 时，按上表用档位自己的名字。目录里没有的模型若只接受自适应思考，在模型服务的 `compat` 里写 `forceAdaptiveThinking: true`。目录里哪些模型的档位原文与档位名不同，实现时确认。
- 请求的档位是否被模型支持由 `sessions` 和 `models` 校验，适配器不再校验，也不替调用方换档。
- `reasoningLevels` 为空的模型，`reasoning` 字段为 `false`，任何请求都不带思考参数。

### 历史消息

适配器把 `request.system` 和 `request.messages` 转成 pi-ai 的上下文。pi-ai 的消息都要一个 `timestamp`，适配器一律填 `0`：同样的输入总是得到同样的请求。

- `system` 非空时作为 pi-ai 的 `systemPrompt`，原样。
- 用户消息转成 `{ role: "user", content: text, timestamp: 0 }`，`text` 原样。
- 助手消息只有两种转法：用 `replay` 还原，或只用正文。判断的通用条件见[历史与换模型](../../../docs/subsystems/models.md#历史与换模型)，下面是本适配器的具体做法。

用 `replay` 还原，要同时满足：

1. 消息带 `replay`，`replay.adapter` 是 `"model-pi-ai"`，`replay.version` 是 `1`，`replay.data` 通过[格式](#replay)的校验，并且 `data.blocks` 与 `output.blocks` 等长、逐项类型相同。
2. `source.providerId` 等于 `endpoint.providerId`，`source.modelId` 等于 `model.modelId`。
3. `data.protocol` 等于 `endpoint.protocol`，`data.baseUrl` 等于 `endpoint.baseUrl`（按字符串比较）。
4. 只对 `anthropic-messages`：`data.prefix` 等于按这次请求算出的前缀指纹（见 [replay](#replay)）。不相等时这条消息保留正文与正文的签名，丢弃全部思考块。

还原出的 pi-ai 助手消息：`content` 按 `output.blocks` 的顺序，正文块带回 `textSignature`，思考块带回 `thinkingSignature` 与 `redacted`；`api`、`provider`、`model` 与这次请求的模型描述相同；`responseId` 取 `data.responseId`；`stopReason` 是 `stop`；`usage` 各项为 0；`timestamp` 是 `0`。

只用正文：`content` 只有 `output.blocks` 里非空白的正文块，按原来的顺序，不带签名；思考块全部丢弃；`stopReason` 是 `stop`（被停止或失败的回复也这样交给 pi-ai，否则 pi-ai 会把整条消息丢掉）。`api`、`provider`、`model` 与这次请求的模型描述相同：消息里只有不带签名的正文块，pi-ai 按“是不是同一个模型”做的处理（丢弃思考块、去掉正文的签名，`api/transform-messages.js`）对它没有影响。

- 只用正文而一个非空白的正文块都没有的助手消息不进入请求：整条跳过。
- `anthropic-messages` 下，没有签名的思考块不交给 pi-ai（pi-ai 会把它当正文发出去）。还原时遇到这样的块就丢弃它。
- 读不了的 `replay`（版本不认识、校验不通过、与 `blocks` 对不上）不让请求失败：这条消息只用正文，并记一条日志 `ctx.logger.warn("replay discarded", { reason, messageIndex })`，`reason` 是 `version`、`invalid`、`mismatch` 之一。别的条件不满足（没有 `replay`、来自别的适配器、换了模型或地址、前缀不同）是正常情况，不记日志。

### 流事件的转换

pi-ai 的流事件（`AssistantMessageEvent`，共 12 种）逐个转换：

| pi-ai 的事件 | 产出 | 说明 |
|---|---|---|
| `start` | `start` | 最多一条 |
| `text_start` | 无 | 分配块序号，记下类型 `text` |
| `text_delta` | `text.delta` | `text` 取 `delta`；空串不产出 |
| `text_end` | `block.end` | `block` 是 `{ type: "text", text: content }` |
| `thinking_start` | 无 | 分配块序号，记下类型 `thinking` 和开始时刻 |
| `thinking_delta` | `thinking.delta` | `text` 取 `delta`；空串不产出 |
| `thinking_end` | `block.end` | `block` 是 `{ type: "thinking", text, redacted?, durationMs? }` |
| `toolcall_start`、`toolcall_delta`、`toolcall_end` | `end` | v0.1 的请求不声明工具。第一次出现时中止这次请求，以 `failed`、`model.unknown` 结束 |
| `done` | `end` | 见[助手输出](#助手输出) |
| `error` | `end` | 见[助手输出](#助手输出) |

块序号：

- 序号由适配器分配：第一次见到某个 `contentIndex` 时取下一个序号，从 0 起。v0.1 没有工具调用块，所以它与 pi-ai 的 `contentIndex` 相等。
- 分配之后不变。`end.output.blocks` 就是按序号排列的这些块，空的块也保留。
- 增量早于 `*_start` 到达时同样先分配序号。

块的内容：

- `block.end` 的 `text` 取 pi-ai 结束事件的 `content`，不用适配器自己拼的增量。
- 被服务端隐去的思考块（`thinking_end` 事件的 `partial.content[contentIndex].redacted` 为真）：`text` 是空串，`redacted: true`，没有 `durationMs`。
- `durationMs` 是 `thinking_start` 到 `thinking_end` 之间的毫秒数，用单调时钟（`performance.now()`）计量，取整。
- 流被停止或失败时，没结束的块没有 `block.end`，它的 `text` 是已收到的增量拼起来的内容。
- pi-ai 的流没有给出结束事件就结束：以 `failed`、`model.unknown` 结束。
- 签名不在流事件里单独出现：`textSignature`、`thinkingSignature` 取自 `done` 事件的 `message.content` 里同一位置的块，`responseId` 取自 `message.responseId`，只用来组装 [replay](#replay)。

### 助手输出

`end` 事件的 `output` 这样组装：

- `blocks`：按序号排列的块。
- `rawFinishReason`：pi-ai 的 `rawStopReason`，没有时省略。
- `usage`：见下。
- `replay`：只在 `outcome` 是 `completed` 或 `truncated` 时有，见 [replay](#replay)；`truncated` 来自下表“输出上限”那一行时没有：pi-ai 的出错消息不保证带着各块的原生内容。
- `error`：只在 `outcome` 是 `failed` 时有，见[错误分类](#错误分类)。

`outcome` 从上到下取第一个成立的：

| 情况 | `outcome` | 分类码 |
|---|---|---|
| 调用方的 `signal` 已中止 | `interrupted` | — |
| 出现工具调用事件 | `failed` | `model.unknown` |
| pi-ai 的 `isContextOverflow(message)` 为真 | `failed` | `model.context_overflow` |
| `stopReason` 是 `stop`，有非空白的正文块 | `completed` | — |
| `stopReason` 是 `stop`，没有非空白的正文块 | `failed` | `model.empty_response` |
| `stopReason` 是 `length` | `truncated` | — |
| `stopReason` 是 `error`，`rawStopReason` 表明是内容策略 | `failed` | `model.refused` |
| `stopReason` 是 `error`，`rawStopReason` 表明是输出上限 | `truncated` | — |
| `stopReason` 是 `error` 或 `aborted`，其他 | `failed` | 按错误文本分类 |
| `stopReason` 是 `toolUse`、`pending`、`deferred` | `failed` | `model.unknown` |

- “非空白”指 `text.trim()` 不为空。
- 表明内容策略的 `rawStopReason`：`anthropic-messages` 的 `refusal`、`sensitive`，`openai-completions` 的 `content_filter`，`openai-responses` 的 `incomplete.content_filter`，以及 `google-generative-ai` 的 `SAFETY`、`RECITATION`、`BLOCKLIST`、`PROHIBITED_CONTENT`、`SPII`、`IMAGE_SAFETY`。
- 表明输出上限的 `rawStopReason`：`incomplete.length`。`openai-responses` 的回应以 `incomplete` 结束时，pi-ai 只把原因 `max_output_tokens` 当作 `length`，别的原因都报成错误（`Response incomplete: <原因>`）；一个在别的提供方前面提供 Responses 协议的网关给的原因是 `length`（2026-11-24 在真实服务上收到：会思考的模型把 16 个 token 的上限用在了思考上，“检查连接”因此报失败）。
- `isContextOverflow()` 只传消息、不传容量，理由见[用 pi-ai 实现](../../../docs/subsystems/models.md#用-pi-ai-实现)。

用量：

| `ModelUsage` | pi-ai 的 `usage` |
|---|---|
| `inputTokens` | `input` |
| `outputTokens` | `output` |
| `cacheReadTokens` | `cacheRead` |
| `cacheWriteTokens` | `cacheWrite` |
| `reasoningTokens` | `reasoning`；pi-ai 没给时省略 |

- pi-ai 的 `input` 已经减去缓存部分，`output` 已经包含思考，口径与[用量](../../../docs/subsystems/models.md#用量)一致。
- `input`、`output`、`cacheRead`、`cacheWrite` 都是 0 时省略 `usage`：pi-ai 没拿到用量时各项为 0，不是缺失。
- 被停止或失败时，用量取 pi-ai 到那时为止记下的数字。

### replay

`replay` 保存下一次请求要原样带回的协议原生状态。格式由本适配器定义，`adapter` 是 `"model-pi-ai"`，`version` 是 `1`。

```ts
// 示意：replay.data，version 1
interface ReplayDataV1 {
  protocol: ModelProtocol;        // 产生它时的协议
  baseUrl: string;                // 产生它时的接口地址，原样
  responseId?: string;            // pi-ai 的 responseId
  prefix?: string;                // 只有 anthropic-messages：请求前缀的指纹
  blocks: ReplayBlock[];          // 与 output.blocks 等长，逐项对应
}

type ReplayBlock =
  | { type: "text"; signature?: string }                         // pi-ai 的 textSignature
  | { type: "thinking"; signature?: string; redacted?: true };   // pi-ai 的 thinkingSignature
```

- 内容块是权威的记录，`replay` 只补上原生的细节：正文与思考的文本不在 `data` 里重复保存。做法与 DSH 的 [`replay.ts`](../../../.references/dsh/packages/llm/llm-pi-ai/src/replay.ts) 相同。
- 读取时用 Zod 的 `z.strictObject` 校验一次；它是磁盘上的数据。
- 前缀指纹是这条助手消息之前的请求内容的 SHA-256（十六进制小写）：对 `JSON.stringify([system, ...之前的消息])` 的 UTF-8 字节计算，其中用户消息写成 `["user", text]`，助手消息写成 `["assistant", [[type, text], …]]`（按 `output.blocks` 的顺序）。产生 `replay` 时按当时的请求计算并保存；构建请求时按当前的 `system` 与更早的消息重新计算并比较。做法取自 DSH 的 [`prefix-binding.ts`](../../../.references/dsh/packages/llm/llm-pi-ai/src/prefix-binding.ts)。
- `version` 只在格式不兼容时加一。适配器只读自己当前的版本；读不了的按[历史消息](#历史消息)退回只用正文。

### 错误分类

失败归到[错误](../../../docs/subsystems/models.md#错误)一节的分类码之一。`model.unavailable`、`model.credential_unavailable` 由 `models` 给出，不在这里。

`ModelError` 的三个字段：`code` 是分类码；`message` 是这一类固定的一句英文，取 `@sokami/host-models/protocol` 的 `ModelErrorMessage[code]`（句子在[错误](../../../docs/subsystems/models.md#错误)一节的表里），本插件不自己写；`rawMessage` 是 pi-ai 的 `errorMessage` 原文，没有时省略。

pi-ai 把底层错误压成一个字符串，所以只能解析文本。带状态码的文本有几种形状（`utils/error-body.js` 的 `formatProviderError` 与 `@google/genai` 错误包装）：`openai-completions` 是 `<状态码>: <响应体>`；响应体已经在 SDK 的错误文本里时是 SDK 的 `<状态码> <文本>`（`anthropic-messages` 总是这样）；`openai-responses` 是 `<提供方名> API error (<状态码>): <响应体>`；`google-generative-ai` 是 `got status: <状态码>` 或包裹成 JSON 字符串的 `{"error":{"message":"...","code":<状态码>}}`（由 `jsonErrorStatus()` 安全解析 JSON 提取 `error.code`），且限流措辞额外匹配 `resource_exhausted`。没有状态码时是错误对象的 `message`，连接失败时后面接着最深一层 `cause` 的文本（`Connection error.: connect ECONNREFUSED …`）。

文本开头能读出状态码时按状态码分类，读不出时才按措辞；从上到下取第一个成立的：

| 顺序 | 条件 | 分类码 |
|---|---|---|
| 1 | `isContextOverflow(message)` 为真 | `model.context_overflow` |
| 2 | `rawStopReason` 表明内容策略 | `model.refused` |
| 3 | 状态码 401、403 | `model.unauthorized` |
| 4 | 状态码 404 | `model.not_found` |
| 5 | 状态码 402；状态码 429 且有额度用完的措辞；没有状态码而有额度用完的措辞 | `model.quota_exceeded` |
| 6 | 状态码 429；没有状态码而有限流的措辞 | `model.rate_limited` |
| 7 | 状态码 400、413、422 | `model.invalid_request` |
| 8 | 状态码 5xx | `model.server_error` |
| 9 | 没有状态码，超时的措辞 | `model.timeout` |
| 10 | 没有状态码，连接、套接字、域名解析、流提前结束的措辞 | `model.network` |
| 11 | 其余 | `model.unknown` |

- 模式在 `src/classify.ts`，以 DSH [`stream.ts`](../../../.references/dsh/packages/llm/llm-pi-ai/src/stream.ts) 的 `classifyPiAiError` 为起点。状态码只认文本开头的那一个：正文里出现的数字不算。
- 有状态码时不再看措辞，只有 429 例外：额度用完常常也以 429 返回，所以 429 加上额度的措辞归为额度。别的状态码的响应体里出现“rate limit”“connection”这类词不改变分类，状态码比措辞可靠。
- 认不出的状态码（例如 409）按没有状态码处理，看措辞。
- 第 1、2 行看的是 pi-ai 的结束消息（`isContextOverflow()` 的入参是 `AssistantMessage`，不是字符串），在[助手输出](#助手输出)的判断里完成；第 3 行起是纯函数 `classifyError(text, observedStatus?)`：当文本中读不出前导状态码或数字 `error.code` 时（例如 `@google/genai` 遇到聚合网关返回字符串 `error.code` 的 `401`/`404` JSON 并丢弃 HTTP 状态码），回落到 `observedFetch` 观测到的非 2xx `observedStatus`（`429` 仍优先匹配额度措辞）。样本来源见[测试](#测试)。

### listRemoteModels

`listRemoteModels(endpoint, signal)` 用 `fetch` 直接请求服务的模型列表，不经过 pi-ai。

| 协议 | 地址 | 请求头 |
|---|---|---|
| `openai-completions`、`openai-responses` | `{baseUrl 去掉末尾的 /}/models` | 有 Key 时 `Authorization: Bearer <Key>` |
| `anthropic-messages` | `{baseUrl 去掉末尾的 / 与一个 /v1}/v1/models?limit=1000` | 有 Key 时按 `authMode` 发 `x-api-key` 或 `Authorization: Bearer`；`anthropic-version: 2023-06-01` |
| `google-generative-ai` | `{baseUrl 去掉末尾的 /}/models?pageSize=1000` | 有 Key 时按 `authMode` 发 `x-goog-api-key` 或 `Authorization: Bearer` |

- 所有协议都带 `Accept: application/json` 和 `endpoint.headers`；同名时以 `endpoint.headers` 为准。
- 只有这里规整地址；模型请求用的仍是 `endpoint.baseUrl`。
- OpenAI / Anthropic 响应体为 `{ data: [...] }`（`id` 与可选/可 `null` 的 `display_name`、`owned_by`、`supported_endpoint_types`）：对聚合网关返回的 `supported_endpoint_types`（如 `new-api` 的 `openai`、`openai-response`、`anthropic`、`gemini`）按顺序去重映射为 `protocols`；未提供 `supported_endpoint_types` 但 `owned_by` 明确指向 `anthropic`/`claude` 或 `google`/`gemini`/`vertex` 时作为回落写入对应原生协议，使自定义模型别名不依赖名称即可准确识别协议。Gemini 响应体为 `{ models: [...] }`，同样接受显式 JSON `null`（`new-api` 网关常返回 `supportedGenerationMethods: null`、`inputTokenLimit: null`、`outputTokenLimit: null`），仅在 `supportedGenerationMethods` 为数组时过滤含 `generateContent` 的条目，剥离 `models/` 前缀，取非空 `displayName` 与正整数 `inputTokenLimit`/`outputTokenLimit`。保持服务给出的顺序，重复的 `modelId` 只留第一个；缺失的容量与思考档位由 [`describeModel`](#describemodel) 补。
- 失败时抛 `SokamiError(分类码, ModelErrorMessage[分类码], { details: { rawMessage } })`：状态码不是 2xx 时按[错误分类](#错误分类)的状态码规则；`fetch` 抛出时是 `model.network`；响应体不是 JSON 或没有 `data` 数组时是 `model.unknown`。`rawMessage` 是状态码加响应体的前 2000 个字符。
- `signal` 中止时以 `signal.reason` 拒绝，不包成 `SokamiError`；是超时还是调用方中止由 `models` 区分。
- 只发一次请求，不重试，不翻页。

### describeModel

`describeModel(endpoint, modelId)` 同步给出一个模型的容量、思考档位和输入类型，不联网、不失败。

- 目录用 `@earendil-works/pi-ai/providers/all` 的 `getBuiltinProviders()` 与 `getBuiltinModels(provider)` 读，`createAdapter()` 时建出精确目录表与跨协议规格表（`createModelSpecLookup`）。
- 查询顺序：先按[目录的底值](#目录的底值)做精确协议 + `modelId` 匹配（主机名匹配优先）；若没有主机名匹配，再用剥离厂商前缀（如 `openai/`）和后缀标签（如 `:free`、`:thinking`）后的裸模型 ID（`bareModelId`）做跨协议规格查询，挑选最高 `(contextWindow, maxTokens)` 的条目（同规格优先同协议与原厂提供方），从而解决网关跨协议转接或带前缀 ID 退回保守默认值的问题。跨协议查询仅用于容量、思考档位和输入类型，严禁借用另一协议的 `compat`。
- 找到时：`contextWindow` 取条目的 `contextWindow`，`maxOutputTokens` 取 `maxTokens`（大于 `contextWindow` 时取 `contextWindow`：目录不受“输出上限不大于上下文窗口”这条约束），`reasoningLevels` 取包根导出的 `getSupportedThinkingLevels(条目)` 去掉 `off`，`input` 取条目的 `input` 里的 `text` 与 `image`。
- 找不到时给保守默认：`contextWindow` 128000、`maxOutputTokens` 8192、`reasoningLevels` 为空、`input` 只有 `text`。

### 出站代理与 `Retry-After`

- `src/proxy-fetch.ts` 使用 Node.js 内置模块实现出站代理传输（不引入额外 npm 依赖）：根据 `endpoint.proxy` 支持 `system`（读取 `HTTP_PROXY`/`HTTPS_PROXY`/`ALL_PROXY` 环境变量及 Windows 注册表 `HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings` 系统代理，带 5 秒异步缓存）、`direct`（直连）与 `custom`（支持 `http://`、`https://` 转发与 `CONNECT` 隧道、`socks5://` / `socks5h://` 含可选账号密码认证），并处理 `NO_PROXY` / Windows `ProxyOverride` 绕过规则。
- `stream()` 对底层 `fetch` 做一次性观测包装，捕获 429 / 503 响应头里的 `Retry-After`（秒数或 HTTP 日期）解析成 `ModelError.retryAfterMs`，供 Host `models` 的自动重试逻辑遵守服务端退避建议。

## 数据

本插件没有表、设置键和凭据。

- 拥有的资源只有进行中调用的 HTTP 连接：每次 `stream()` 或 `listRemoteModels()` 一个，调用结束（正常、失败、被中止）时释放。
- “进行中的调用”是 `apply` 闭包里的一组 `AbortController`，插件卸载时全部中止。

## 配置

`Config` 是 `z.strictObject({})`，没有字段；组合里给它写任何字段都在加载时失败。各种时限是 [`models` 的配置](../models/README.md#配置)。

## 模型可见内容

本插件不往请求里添加任何自己的内容。它决定的是 `sessions` 给出的内容以什么形式进入报文：

| 输入 | 进入报文的形式 | 依据的会话事件 |
|---|---|---|
| `request.system` | 原样，位置随协议 | 见[上下文的构成](../../../docs/subsystems/sessions.md#上下文的构成) |
| 用户消息 | `text` 原样 | 同上 |
| 助手消息，用 `replay` 还原 | 正文、思考与签名，和当初服务给出的一样 | `assistant.message` 的 `output`（含 `replay`） |
| 助手消息，只用正文 | 非空白的正文块；思考块丢弃 | `assistant.message` 的 `output.blocks` |

- 每条助手消息用哪种转法，由 `output`、`source`、这次请求的 `endpoint` 和 `model` 完全决定，这些都能从会话事件重建。
- pi-ai 自己改动报文文本的地方，读源码见到两处：`anthropic-messages` 的系统提示词经过 `sanitizeSurrogates()`（具体改写实现时确认）；Key 是 OAuth 令牌时加一段身份文本，适配器不让这种请求发出（[认证](#认证)）。其余协议的改写实现时确认。

## 测试

转换与分类是纯逻辑，有针对性测试，全部不联网（[测试](../../../docs/testing.md)）。

- 流事件的转换与助手输出的组装：把 pi-ai 的 faux 入口经 `apis` 交给 `createAdapter()`，从适配器的 `stream()` 进去。`@earendil-works/pi-ai/providers/faux` 的 `createFauxCore()` 给出 `streamSimple` 与 `setResponses()`，它接受任意的模型描述并响应 `signal`（运行确认）。排好的回复覆盖：只有正文、思考加正文、中途出错、中途中止、工具调用、没有正文的正常结束。
- 请求构造：给 `createAdapter()` 一个假的 `fetch`，断言它收到的地址、请求头和请求体；每种协议、每个思考档位各一例，另有没有 Key 时的占位值、`cacheRetention` 不随环境变量 `PI_CACHE_RETENTION` 变化、OAuth 令牌被拒绝而 `fetch` 没有被调用。假的 `fetch` 返回一份手写的最小流（每种协议一份，一段正文后正常结束，放在 `src/sse-fixtures.ts`，以 DSH [`mock-server.ts`](../../../.references/dsh/packages/llm/llm-pi-ai/tests/mock-server.ts) 里的事件表为起点），够 pi-ai 走完一次请求即可。假的 `fetch` 被调用的次数用来断言“只发一次请求”，包括它返回 500 和抛出网络错误的时候。
- 错误分类：`classifyError(text)` 的每个分类至少一个样本，认不出的文本归入 `model.unknown`。样本写在测试文件的一张表里，每条注明来源：实际收到的写服务与日期，按服务文档里的错误体构造的写 `constructed`。v0.1.0 W06 里用检查连接能触发的几类（Key 无效、地址的路径不对、主机连不上）用实际收到的文本；之后在真实服务上遇到别的类别时，把收到的文本补进这张表，替换构造的样本。
- 目录：`findCatalogEntry()` 的三种结果（主机匹配、只有名称匹配、没有条目）；底值表的每一格；`allowedFallbackModels` 不进入模型描述；对已安装的目录，`MODEL_INTRINSIC_COMPAT_KEYS` 里的键在同名条目之间取值一致。
- `replay` 的编码、校验与历史消息的两种转法。
- `listRemoteModels()` 的地址规整与响应解析；`describeModel()` 的保守默认。

- 脱敏真实流离线重放（`src/fixtures/recorded-streams.json` + `src/recorded-streams.test.ts`）：2026-12-05 通过真实 `createAdapter()` 在 `new-api` 聚合网关与 Vertex Gemini 通道录制全部四种协议的纯文本/思考与两轮 `replay` 往返、工具调用与 `toolResult` 回填、长度截断（含 `length`、`incomplete.max_output_tokens`、`incomplete.length`、`max_tokens`、`MAX_TOKENS` + `continuationToken`）、Prompt Cache 命中（`cacheReadTokens`）、`401`/`404` `new_api_error` 与三端 `listRemoteModels` 响应（含 64 字节分片流重装）。所有密钥、域名、请求/响应/工具调用 ID、时间戳、UUID 签名及 Gemini `thoughtSignature`/`continuationToken` 均替换为保持格式合法的确定性占位符，并由单测断言无密钥与长不透明令牌残留。

`./testing` 导出 `createFauxAdapter(logger, { findCatalogEntry? })`，返回 `{ adapter, faux }`：`adapter` 是三种协议都接在同一个 faux 入口上的真实适配器，`faux` 是 `createFauxCore()` 的句柄（`setResponses()`、`state`）。同一个入口还原样导出 pi-ai 排回复用的 `fauxAssistantMessage`、`fauxText`、`fauxThinking`，别的插件的测试不用为它们自己依赖 pi-ai。别的 Host 插件的测试要让真实的 `models` 与本适配器一起工作时用它，自己登记到 `ctx.models.registerAdapter()`（Host [`sessions`](../sessions/README.md#测试) 的一个测试这样做）。产品代码不导入这个入口。

## 验证过的行为

下面是对已安装的 `@earendil-works/pi-ai` 1.5.2 核对过的事实，路径相对包目录。升级 pi-ai 时逐条重新核对。

读类型声明确认的（`dist/types.d.ts`）：

- 包是纯 ESM，根导出之外还有 `./models`、`./compat`、`./api/*`、`./providers/*`、`./utils/*` 等子路径（`package.json` 的 `exports`）。包根没有 `streamSimple`；`dist/api/<协议>.lazy.d.ts` 导出 `openAICompletionsApi`、`openAIResponsesApi`、`anthropicMessagesApi`，各返回 `ProviderStreams`。
- 选项 `signal`、`apiKey`、`fetch`、`headers`、`timeoutMs`、`maxRetries` 在 `ProviderRequestOptions` 上；`maxTokens`、`cacheRetention` 在 `StreamOptions` 上；`reasoning` 在 `SimpleStreamOptions` 上。
- 流事件 `AssistantMessageEvent` 有 12 种：`start`、`text_start`、`text_delta`、`text_end`、`thinking_start`、`thinking_delta`、`thinking_end`、`toolcall_start`、`toolcall_delta`、`toolcall_end`、`done`、`error`。`done` 的 `reason` 是 `stop`、`length`、`toolUse`、`deferred` 之一，`error` 的 `reason` 是 `aborted` 或 `error`。块事件带 `contentIndex`，增量带 `delta`，`text_end`、`thinking_end` 带 `content`；`done` 带 `message`，`error` 带 `error`，两者都是 `AssistantMessage`。
- `StopReason` 是 `pending`、`stop`、`length`、`toolUse`、`error`、`aborted`、`deferred`。`AssistantMessage` 有 `errorMessage`、`rawStopReason`、`responseId`。
- `reasoning` 的类型 `ThinkingLevel` 是 `minimal` 到 `max` 六档；`thinkingLevelMap` 七个键的值是字符串或 `null`（`dist/providers/model-schema.d.ts`）。
- `isContextOverflow(message: AssistantMessage, contextWindow?: number)`（`dist/utils/overflow.d.ts`）。
- `Usage` 的 `reasoning` 是 `output` 的子集，服务不提供时是 `undefined`。

读 `dist` 里的实现确认的：

- 重试与时限：三个协议实现交给 SDK 的请求选项固定是 `maxRetries: 0`，`timeoutMs` 有值时才带 `timeout`；`utils/provider-retry.js` 的 `maxRetries` 缺省为 0。
- 认证：`api/openai-completions.js`、`api/openai-responses.js` 的 `getClientApiKey`，`api/anthropic-messages.js` 的 `hasRequestAuth`、`isOAuthToken`、`createClient`。
- 地址与认证头：`openai` 7.19.0 的 `resources/chat/completions/completions.js`、`resources/responses/responses.js`、`client.js`；`@anthropic-ai/sdk` 0.129.0 的 `resources/beta/messages/messages.js`、`client.js`。
- 请求字段与思考参数：三个协议实现的 `buildParams` 与 `streamSimple`，`api/simple-options.js`，`models.js`。
- 历史消息：`api/transform-messages.js` 丢弃 `stopReason` 为 `error` 或 `aborted` 的助手消息，并按提供方、协议、模型名三项是否相同处理思考块与签名。
- 入口与错误文本：`api/lazy.js`、`utils/error-body.js`。

运行确认的（2026-11-19，Node 26.13.1，探针在 `F:\work\sokami\probe-toolchain-2026-11-16` 的 `probe-catalog*.mjs`）：

- 目录：`getBuiltinProviders()` 给出 43 个提供方，按名称的字母顺序（`amazon-bedrock`、`ant-ling`、`anthropic`、`azure` …），官方提供方不排在前面。三种协议共 1275 个条目、1030 个不同的“协议加模型名”；127 个名字在不止一个提供方下出现，其中 `compat` 不同的 97 个，`thinkingLevelMap` 不同的 56 个，容量不同的 54 个。`openai` 提供方下只有 `openai-responses` 的条目。
- 同名条目之间 `forceAdaptiveThinking` 的取值没有不一致的（25 组一致，0 组不一致）；`thinkingFormat`、`maxTokensField`、`supportsReasoningEffort`、`sendSessionAffinityHeaders`、`allowEmptySignature` 等都有不一致的。
- `allowedFallbackModels` 出现在 `anthropic` 提供方的 2 个条目上。条目上的 `headers` 只有 `github-copilot`（27 条）与 `nvidia`（20 条）有；三种协议的条目都没有 `samplingParams`。
- `@earendil-works/pi-ai/providers/faux` 可以按子路径导入，`createFauxCore()` 与 `fauxProvider()` 都在；`fauxProvider()` 返回的 `provider` 上有 `stream` 与 `streamSimple`。

读 pi-ai 源码（`.references/pi/packages/ai/src/`，同为 1.5.2）确认的：

- `cacheRetention` 没传时读 `PI_CACHE_RETENTION`（三个协议实现各自的 `resolveCacheRetention`）；取环境变量的函数在调用方传了 `env` 时仍会回落到 `process.env`（`utils/provider-env.ts` 的 `getProviderEnvValue`），所以挡住它的办法是显式传 `cacheRetention`，不是传一个空的 `env`。
- `createFauxCore()` 的 `stream` 不检查模型描述的 `api` 与提供方，回复里的这两项取自请求的模型描述；它在每个增量之间检查 `signal`（`providers/faux.ts`）。
- 三个协议实现与 `api/simple-options.ts` 里没有读 `promptCache`、`inputLimits` 的地方。

运行确认的（2026-11-21，Node 24.22.2，适配器接假的 `fetch`，测试与 `F:\work\sokami\w06-models` 的 `probe-adapter.mjs`、`probe-faux.mjs`）：

- 三种协议各发一次 `POST`：`{baseUrl}/chat/completions`、`{baseUrl}/responses`、`{baseUrl}/v1/messages?beta=true`；认证头是 `authorization: Bearer <Key>`（前两种）与 `x-api-key: <Key>`。请求体的字段见[请求构造](#请求构造)与[思考强度](#思考强度)的两张表，七个档位逐一核对过。
- `fetch` 返回 500、401、404、429 或抛出网络错误时，三种协议都只调用 `fetch` 一次。
- 没有 Key 时发出的是占位值；请求头里有认证信息时不带占位值。
- `anthropic-messages` 的预算：输出上限 64000 时 `medium` 是 8192、`high` 及以上是 16384；输出上限 8192 时 `medium` 及以上是 7168。
- 设了 `PI_CACHE_RETENTION=long` 之后请求体不变。
- 默认的 `User-Agent` 是 `pi/1.5.2 (<平台>; node/<版本>; <架构>)`；`anthropic-messages` 的请求带 `x-stainless-timeout: 600`。
- faux 入口：正文、思考加正文、中途出错、中途中止、工具调用、没有正文的结束都按[流事件的转换](#流事件的转换)给出事件。它不产生被隐去的思考块，那一种用手写的事件流测。

运行确认的（2026-11-23，构建后的应用，请求从输入区经 Host `sessions`、`models` 到本适配器；对端是本机的替身，`F:\work\sokami\w08-picker` 的 `fake9.mjs`）。替身的三个入口各按协议的原生形式流出思考再流出正文，帧是照上面读到的解析代码手写的，不是任何服务的录制；它给每段思考一个签名，带回来的思考只认自己签过的，否则回 400。它说明适配器发出了什么，不说明真实服务接受什么：

- 思考强度是“关闭”时三种协议的请求都不带思考参数，第二轮的请求里是上一轮的用户消息、只有正文的助手消息和新的用户消息。
- 思考强度是“高”时发出的参数与[思考强度](#思考强度)的表一致：`reasoning_effort: "high"`；`reasoning: { effort: "high", summary: "auto" }` 加 `include`；`thinking: { type: "enabled", budget_tokens: 7168, display: "summarized" }`（输出上限 8192）。标题请求不带思考参数。
- 同一个模型的第二轮请求里，上一轮的助手消息：`openai-completions` 是 `reasoning_content` 字段加正文（pi-ai 把思考文本放回它来时的那个字段）；`openai-responses` 是一个带着 `encrypted_content` 的 `reasoning` 条目加一条消息；`anthropic-messages` 是带签名的 `thinking` 块加 `text` 块。被隐去的思考以 `redacted_thinking` 原样带回。替身都没有拒绝。
- 换成另一个模型服务的模型之后，早先的助手消息在请求里只有正文。再换回原来的模型：它自己产生的那些消息又带上思考与签名，别的模型产生的仍然只有正文。
- 思考强度改成“关闭”后请求不带思考参数，这个模型早先的思考块与签名照样在历史里。真实服务是否接受这样的请求没有验证。
- 重启应用之后发出的请求同样带着重启之前的思考与签名：它们从会话事件里读回。
- 替身换了签名的密钥之后（它早先签过的都不再认）：请求被回 400，轮次失败，分类是 `model.invalid_request`；原样重试得到同样的结果；换一个模型后重试，历史只带正文，请求被接受。

运行确认的（2026-12-05，Node 24.22.2，经真实 `createAdapter()` 对 `new-api` 网关录制四协议并离线固化至 `src/fixtures/recorded-streams.json`）：`openai-completions` / `openai-responses` / `anthropic-messages`（`deepseek-v4.1-flash`）与 `google-generative-ai`（原生 Vertex `gemini-4-hydrogen`）均完成两轮思考/签名 `replay` 往返与工具调用 + `toolResult` 闭环，实测捕获并修复两处真实网关兼容缺陷（`/v1beta/models` 显式 JSON `null` 字段静默丢弃全部模型；`@google/genai` 在字符串 `error.code` 下丢失 HTTP 状态码导致 `401`/`404` 误判 `model.unknown`）。OpenAI 与 Anthropic 官方原厂接口的思考内容与签名带回仍待有原厂凭据时单独验证。

## 限制与后续

- 不支持图片消息实际发送和工具调用；服务返回工具调用时这次请求失败。
- 服务拒绝带回去的思考内容时，适配器不改用只带正文的历史再发一次：这次请求按 `model.invalid_request` 失败。用户换一个模型后历史只带正文，可以继续。
- Prompt Cache 支持三态 `cacheRetention`（`"none"` / `"short"` / `"long"`，带主机白名单与 Anthropic 单调 TTL 校验）、`sessionId` / `metadata.user_id` / `x-grok-conv-id` 亲和路由、OpenRouter 宿主感知 `compat` 默认值、Gemini 非负 `inputTokens` 钳制与原生 `toolTimeline` / `cacheWarming`（详见 [Prompt Cache 优化决策](../../../.agents/notes/implemented/architecture/2026-12-05-prompt-caching-optimization.md)）。
- 出站代理支持 HTTP/HTTPS/SOCKS5、`NO_PROXY` 与 Windows 系统代理（`src/proxy-fetch.ts`），对全部四种协议生效（Gemini 通过 `AsyncLocalStorage` 作用域 `fetch` 钩子路由）。
- 不设置 `User-Agent`，用 pi-ai 的默认值。
- `listRemoteModels()` 不翻页。
- pi-ai 锁精确版本。升级时重跑测试，并重新核对[验证过的行为](#验证过的行为)。

### v0.2 起

图片输入与工具调用：`ModelRequest` 增加工具声明和工具结果消息，流事件和内容块增加工具调用，`replay` 的格式随之升级。设计见[工具与 Agent 循环](../../../.agents/notes/proposed/feature/2026-11-16-tools-and-agent-loop.md)。
