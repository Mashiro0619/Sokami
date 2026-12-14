# model-pi-ai

`@sokami/host-model-pi-ai` 是 Host 的模型适配器插件：用 pi-ai（`@earendil-works/pi-ai`）实现 `openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai` 四种模型协议，向 Host 的 `ctx.models` 注册一个适配器。使用者只有 Host 的 [`models`](../models/README.md)；它不提供服务，没有 RPC 方法、通知、进程内事件、表和设置。

- 依赖的服务：`models`。
- 包没有 `./protocol`。根导出是 `name`（`"model-pi-ai"`）、`inject`（`["models"]`）、`Config`、`apply`；另有只给测试用的 `./testing`（见[测试](#测试)）。它没有自己的错误码，用的是 `@sokami/host-models/protocol` 的 `ModelErrorCode` 与 `ModelErrorMessage`。
- 模型层的对象与规则（配置对象、流事件、助手输出、`replay`、错误分类、用量）在[模型层](../../../docs/subsystems/models.md)，适配器接口的签名在 [`models` 的 README](../models/README.md#适配器)。本文件只写这个适配器怎样落实它们。
- 仓库里只有这个包 import `@earendil-works/pi-ai`，pi-ai 的类型不出现在它交出去的任何值里。选用 pi-ai 的理由见[模型层采用 pi-ai](../../../.agents/notes/implemented/architecture/2026-11-16-pi-ai-model-layer.md)。
- pi-ai 的解析版本见本包 [package.json](package.json)。升级时按[测试](#测试)检查真实协议报文、签名回放、缓存和代理行为。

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

- 四个协议入口都返回 pi-ai 的 `ProviderStreams`。适配器直接调用对应入口的 `streamSimple`，不走 pi-ai 的提供方登记和凭据解析。
- 第二个参数来自 `normalizeContext(buildContext(...))`。上下文包括系统提示词、消息和本次请求声明的工具。
- 经这个入口调用时，建立请求阶段的失败（包括缺少认证）是一个 `error` 事件，不是同步抛出的异常（`api/lazy.js` 的 `lazyStream`）。

交给 pi-ai 的选项：

| 选项 | 值 |
|---|---|
| `apiKey` | `endpoint.apiKey`。没有 Key、`endpoint.headers` 里也没有认证信息时传占位值 `"no-key"`，见[认证](#认证) |
| `headers` | 从 `endpoint.headers` 生成。Anthropic 的自定义 beta 标记在发出前合并去重，缓存亲和请求头见下文 |
| `signal` | 第 3 步的信号 |
| `maxRetries` | `0`，每次调用都显式传 |
| `timeoutMs` | 不传。流空闲和取消收尾的时限由 Host `models` 管理，底层 SDK 的传输时限另行生效 |
| `maxTokens` | 取请求上限，缺省用模型上限。短窗口按下方规则分配可用空间 |
| `reasoning` | `request.reasoning` 为 `off` 时不传，其余原样，见[思考强度](#思考强度) |
| `fetch` | 前三种协议传经代理/`fullUrl`/Bearer/`Retry-After` 包装后的 `fetch`；`google-generative-ai` 不传 `fetch` 选项（`@google/genai` 在 `options.fetch` 非默认时抛错），改为在调用 `streamSimple()` 时通过 `AsyncLocalStorage` 作用域路由 `globalThis.fetch` |
| `cacheRetention` | 按 `endpoint.cacheRetention`（缺省 `"short"`）传 `"none"` / `"short"` / `"long"`；`"long"` 仅在官方白名单主机（`api.anthropic.com`、`api.openai.com`、`openrouter.ai` 下 `anthropic/*`）或用户显式 `compat.supportsLongCacheRetention: true` 时生效，其余主机显式注入 `supportsLongCacheRetention: false` 并降级为 `"short"`，同时避免 pi-ai 读环境变量 `PI_CACHE_RETENTION` |
| `sessionId` / `metadata` | 启用缓存且 `request.cacheKey` 去掉首尾空白后非空时传入 `sessionId`。Anthropic 默认使用 [`deriveAnthropicUserId`](src/request.ts) 生成最长 128 个字符的 `metadata.user_id`，可用 `compat.sendMetadataUserId: false` 关闭。`api.x.ai` 未显式指定 `x-grok-conv-id` 时补入缓存键 |
| `onPayload` | 按协议和主机处理 Anthropic 双 `system` 断点与单调 TTL、Responses 工具调用状态和 OpenRouter Qwen 缓存断点。需要一小时 TTL 时合并 `extended-cache-ttl-2025-04-11` 标记 |
| `cacheWarming` | 可预热时用 `getCacheWarmingRequestOptions` 限制输出为 1 个 token，关闭续传和重试 |
| `temperature` | 仅在调用方指定时传入 |
| `toolChoice` | 仅在调用方指定且 `request.tools` 非空时传入 |

保证与边界：

- `pi-ai` 1.5.2 的 `clampMaxTokensToContext` 至少预留 4,096 token，12,000 窗口的正常请求可能被压到 1 token。对带最终输入估算的请求，若窗口的 15% 不足 4,096 且扣除估算与这部分余量后仍能输出至少 16 token，则本次流用剩余空间、模型上限、请求上限三者的最小值。只对这次 `streamSimple` 的描述关闭 SDK 二次估算。预热、未做预检、余量不足和大窗口沿用 SDK 规则。
- 适配器显式关闭 pi-ai 的请求重试。由 Host `models` 决定是否再次尝试。普通请求的测试会检查失败时的 `fetch` 调用次数。缓存预热遇到不支持回放的请求或 Gemini 预算式思考时直接返回空的 `completed`，不发送请求。
- `signal` 中止时不等 pi-ai 的结束事件：立即以 `interrupted` 结束，带上已收到的块和 pi-ai 已经记下的用量，然后放弃 pi-ai 的流。pi-ai 自己收到同一个信号，会中止底层的 `fetch`。
- 转换过程中出现的任何异常都被接住，流以 `failed`、`model.unknown` 的 `end` 结束，`rawMessage` 是异常的 `message`，`blocks` 是已收到的内容。
- 适配器不读取业务数据库、设置或凭据库。进行中的调用、内置模型目录和 Windows 代理查询缓存在进程内维护。
- API Key 只作为 `apiKey` 选项交给 pi-ai，不写日志，不放进流事件和助手输出。服务返回的原始错误文本只放进 `ModelError.rawMessage`，不写日志；脱敏由 `models` 在错误离开它之前做（[`redact`](../../../packages/contracts/README.md#redact)）。

### pi-ai 的模型描述

pi-ai 的每次调用都要一个模型描述对象（`Model`）。适配器不把 pi-ai 的模型目录里的对象直接交出去，每次按 `call` 现造一个，所以容量、档位、输入类型与用户保存的配置一致；目录里这个模型自带的协议细节（`compat` 与档位的原文）作为底值补进来，取哪个条目、取哪些键见[目录的底值](#目录的底值)。

| pi-ai 的字段 | 值 |
|---|---|
| `id`、`name` | `model.modelId` |
| `api` | `endpoint.protocol` |
| `provider` | `endpoint.providerId`；为 `null` 时是 `"sokami"` |
| `baseUrl` | `endpoint.baseUrl`，原样 |
| `reasoning` | 通常取决于 `model.reasoningLevels` 是否非空。Gemini 在需要省略 `thinkingConfig` 时设为 `false` |
| `thinkingLevelMap` | 见[思考强度](#思考强度) |
| `input` | `model.input` |
| `contextWindow` | `model.contextWindow` |
| `maxTokens` | `model.maxOutputTokens` |
| `cost` | 各项为 0 |
| `compat` | 依次合并目录底值、按协议过滤的服务配置和模型覆盖，最后按主机和缓存策略补充默认值 |
| `headers` | 不带；请求头走选项里的 `headers` |
| 目录条目上的其他字段（`promptCache`、`inputLimits`、`headers`） | 不带，理由见[目录的底值](#目录的底值) |

- `provider` 用模型服务的 `id` 而不是 `openai`、`anthropic` 这类 pi-ai 认识的名字：pi-ai 按提供方名称做的特殊处理因此都不生效（`api/openai-completions.js` 的 `detectCompat` 里按名称的兼容判断、`github-copilot` 的请求头、`anthropic` 在没有 Key 时读环境变量的联合身份认证），只有按接口地址的判断生效。协议入口不从环境变量取 Key。
- [`mergeCompat`](src/catalog.ts) 按顶层键合并，同名键取后者。模型切换协议时，服务配置中已知且不适用于目标协议的键会被过滤。自定义键和模型级覆盖保留。

### 目录的底值

pi-ai 的 `compat` 与 `thinkingLevelMap` 是按模型给的（`dist/types.d.ts` 的 `Model`），Sokami 的 `compat` 是按模型服务给的，所以模型自带的那部分从 pi-ai 的目录取：例如只接受自适应思考的 Anthropic 模型在目录里带着 `forceAdaptiveThinking`，用户不必自己写。

同名模型在不同提供方下的协议兼容项和档位映射可能不同。[`findCatalogEntry`](src/catalog.ts) 先按协议和名称查找，再判断主机是否匹配。

1. 候选是 `api` 等于协议、`id` 等于 `modelId` 的全部条目（精确匹配，不做前缀或模糊匹配），按 `getBuiltinProviders()` 的顺序。
2. 候选里 `baseUrl` 的主机名（`new URL(...).host`，小写；条目的地址解析不了时算不相同）与模型服务的 `baseUrl` 相同的第一条，是“主机匹配”。
3. 没有主机匹配时取候选的第一条，是“只有名称匹配”。
4. 没有候选时没有条目。

两种匹配给出的底值不同：

| | 主机匹配 | 只有名称匹配 | 没有条目 |
|---|---|---|---|
| `compat` 的底值 | 条目的 `compat`，去掉 `allowedFallbackModels` | 只取条目里的 `forceAdaptiveThinking`（有才取） | 空 |
| `thinkingLevelMap` 的原文 | 条目的 | 不取，用档位自己的名字（[思考强度](#思考强度)） | 同左 |
| [`describeModel`](#describemodel) 的容量、档位、输入类型 | 条目的 | 优先查跨协议规格，找不到时用同名条目 | 优先查跨协议规格，找不到时用保守默认 |

- 主机名对不上时不取整份 `compat`：`thinkingFormat`、`maxTokensField`、`supportsReasoningEffort`、`sendSessionAffinityHeaders` 这些开关描述的是某个提供方的接口，不是模型；把转售方的开关用在官方接口上，或反过来，都会发错请求。这时只剩 pi-ai 按接口地址的自动判断和用户写的 `compat`，与目录里没有这个模型时相同。
- `forceAdaptiveThinking` 例外：它是模型自身的性质（这个模型只接受自适应思考），不随提供方变化；经自建的中转地址使用这类模型时，没有它任何思考档位都会被服务拒绝。“不随提供方变化的键”写成 `src/catalog.ts` 里的常量 `MODEL_INTRINSIC_COMPAT_KEYS`，现在只有这一项；有一个测试对已安装的目录断言这些键在同名条目之间没有不一致的取值。
- 目录里的 `allowedFallbackModels` 不继承，防止内置目录替用户指定其他模型。服务或模型配置显式提供的兼容项按上述合并规则处理。
- 容量、档位、输入类型在只有名称匹配时也取：它们是添加模型时的默认值，用户看得到、改得了，取错的后果是界面上一个可以改的数。
- 不继承目录的 `headers`、`promptCache` 和 `inputLimits`。请求头取服务配置，缓存按请求选项处理，图片输入取模型配置和实际消息。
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

### 认证

pi-ai 在既没有 `apiKey`、请求头里也没有认证信息时不发请求，以 `No API key for provider: <provider>` 失败。本地服务通常不需要 Key，所以适配器在这种情况下传占位值 `"no-key"`：

- “请求头里有认证信息”指 `endpoint.headers` 里有名字是 `authorization` 或 `cf-aig-authorization`（不分大小写）、值不是空白的一项；`anthropic-messages` 还认 `x-api-key`，`google-generative-ai` 还认 `x-goog-api-key`（各协议实现里的 `getClientApiKey`、`hasRequestAuth`）。`@google/genai` 即使请求头里已有自定义认证也要求非空 `apiKey`，适配器传入占位值 `"no-key"` 并在 `observedFetch` 中仅在用户自定义认证头存在时剥离自动生成的 `x-goog-api-key: no-key`。
- 占位值短于 8 个字符，不会被 `redact` 按值替换。
- 需要 Key 的服务收到占位值时返回 401，归为 `model.unauthorized`。界面知道这个模型服务有没有保存 Key，没有时换一句提示去填写（[检查连接](../../desktop/models/README.md#检查连接)）。
- `anthropic-messages` 下，Key 里含有 `sk-ant-oat` 时 pi-ai 把它当作 OAuth 令牌：认证头改成 `Authorization: Bearer <Key>`，请求头换成 Claude Code 的身份，并在系统提示词最前面加一个内容为 `You are Claude Code, Anthropic's official CLI for Claude.` 的文本块（`api/anthropic-messages.js` 的 `createClient` 与 `buildParams`）。这段文本不在会话事件里，所以适配器不让这种请求发出：`stream()` 在调用 pi-ai 之前检查，`endpoint.protocol` 是 `anthropic-messages` 且 `endpoint.apiKey` 含 `sk-ant-oat` 时，以 `failed`、`model.unauthorized` 的 `end` 结束，`rawMessage` 是 `OAuth access tokens are not supported`。

### 思考强度

`ReasoningLevel` 的七档与 pi-ai 的 `ModelThinkingLevel` 同名；pi-ai 的 `reasoning` 选项（类型 `ThinkingLevel`）只有后六档，没有 `off`。`off` 时适配器不传 `reasoning`；其余档位原样传给 pi-ai，由 pi-ai 换成各协议的参数。

[`buildModel`](src/request.ts) 逐档设置 `thinkingLevelMap`。显式设为 `null` 的档位不可用。关闭思考时是否向服务发送关闭参数，还取决于模型配置、目录和协议。

| 档位 | `thinkingLevelMap` 里的值 |
|---|---|
| 在 `reasoningLevels` 里 | 主机匹配的目录条目（[目录的底值](#目录的底值)）的 `thinkingLevelMap` 给这一档写了字符串时用它；否则是档位自己的名字，例如 `xhigh` 写 `"xhigh"`，其中 `anthropic-messages` 的 `minimal` 写 `"low"`（pi-ai 的 `AnthropicEffort` 没有 `minimal`） |
| 不在 `reasoningLevels` 里 | `null` |
| `off` | `reasoningOffParam` 为空字符串时映射为 `null`，非空字符串通常按原文传递。未指定时优先参考目录和兼容格式，未知模型默认省略。 |

下表是未另设 `compat` 的常见参数。

| 档位 | `openai-completions` | `openai-responses` | `anthropic-messages` |
|---|---|---|---|
| `off` | 由 `reasoningOffParam` 和兼容格式决定 | 由关闭档映射决定 | 由关闭档映射决定 |
| `minimal` … `max` | `reasoning_effort: <映射值>`，只在 `compat.supportsReasoningEffort` 成立时（没写时由 pi-ai 按接口地址判断） | `reasoning: { effort: <映射值>, summary: "auto" }` 与 `include: ["reasoning.encrypted_content"]` | `thinking: { type: "enabled", budget_tokens: <预算>, display: "summarized" }` |

- 关闭档映射为 `null` 时，通常省略思考参数。保留 pi-ai 默认行为时，协议可能发送明确的关闭标记。
- `anthropic-messages` 的预算：`minimal` 1024、`low` 2048、`medium` 8192，`high`、`xhigh`、`max` 都是 16384（`api/simple-options.js` 的 `DEFAULT_THINKING_BUDGETS`），并且不超过发出的输出上限减 1024。`compat.forceAdaptiveThinking` 为 `true` 时不用预算，改发 `thinking: { type: "adaptive", display: "summarized" }` 与 `output_config: { effort: <映射值> }`。
- `openai-completions` 下 `compat.thinkingFormat` 取 `zai`、`qwen`、`openrouter`、`deepseek` 等值时，开和关都按那种格式发，`off` 可能带明确关闭思考的字段。
- `google-generative-ai` 按模型使用思考级别或预算。采用级别的模型若关闭值写成 `off` 或 `none`，适配器省略 `thinkingConfig`。对必须保留思考预算的模型，未配置关闭值时也省略该字段。
- Host `sessions` 和 `models` 校验请求档位。目录只提供映射，用户启用而目录未提供原文的档位按上表处理。

### 历史消息

[`buildContext`](src/request.ts) 将非空 `request.system` 放进 `systemPrompt`，按原顺序转换消息。历史消息的 `timestamp` 固定为 0。通用规则见[历史与换模型](../../../docs/subsystems/models.md#历史与换模型)。

- 用户消息只有正文时直接传字符串。有图片时先放非空正文，再依次放入含 MIME 类型和 Base64 数据的图片块。
- 助手输出只有在 `outcome === "completed"`、[`replay`](#replay) 格式与块匹配，且服务 ID、模型名、协议、接口地址均与本次请求相同时，才还原原生内容。此时恢复正文签名、思考块、工具调用的签名和命名空间、响应 ID。Anthropic 还要求思考块有签名且前缀指纹相同，前缀变化时仍保留正文和工具调用。
- 无法使用原生记录时，保留非空白正文，去掉思考块和签名。只有已完成的输出才保留 ID 和名称非空的工具调用。跨协议调用的 ID 按目标格式规整，配对的结果使用相同 ID。版本、结构或块类型不匹配时记录 `replay discarded` 和消息位置。正常切换服务或模型不记警告。
- Gemini 3 及以上和 `requiresGoogleThoughtSignature` 指定的别名要求原生工具签名。外来调用转为文字说明，参数 JSON 最多保留前 500 个字符并在截断处标注省略号。对应结果转为用户消息，标明工具名和错误状态，只有目标支持图片时才附上结果中的图片。
- 常规工具结果带调用 ID、工具名、内容、错误标记和可选耗时。没有对应调用的结果会跳过。OpenAI 两种协议的错误结果缺少错误前缀时补上 `[Tool Error]`。
- 转换后既没有正文块也没有工具调用的助手消息不进入请求。有工具调用的助手消息使用 `stopReason: "toolUse"`，其余使用 `"stop"`。

### 流事件的转换

[`adapter.ts`](src/adapter.ts) 逐个转换 pi-ai 的 `AssistantMessageEvent`。

| pi-ai 的事件 | 产出 | 说明 |
|---|---|---|
| `start` | `start` | 最多一条 |
| `text_start` | 无 | 分配块序号，记下类型 `text` |
| `text_delta` | `text.delta` | `text` 取 `delta`；空串不产出 |
| `text_end` | `block.end` | `block` 是 `{ type: "text", text: content }` |
| `thinking_start` | 无 | 分配块序号，记下类型 `thinking` 和开始时刻 |
| `thinking_delta` | `thinking.delta` | `text` 取 `delta`；空串不产出 |
| `thinking_end` | `block.end` | `block` 是 `{ type: "thinking", text, redacted?, durationMs? }` |
| `toolcall_start` | `toolcall.start` | 从原生块取得调用 ID、工具名和块序号 |
| `toolcall_delta` | `toolcall.delta` | 传递非空的参数片段 |
| `toolcall_end` | `block.end` | 生成 `toolCall`，保存调用 ID、工具名、克隆后的参数及可选的 `argumentsError` |
| `done` | `end` | 见[助手输出](#助手输出) |
| `error` | `end` | 见[助手输出](#助手输出) |

块序号：

- 正文、思考和工具调用共用序号。适配器首次见到一个 `contentIndex` 时分配下一个序号，从 0 起。
- 分配之后不变。`end.output.blocks` 就是按序号排列的这些块，空的块也保留。
- 增量早于 `*_start` 到达时同样先分配序号。

块的内容：

- `block.end` 的 `text` 取 pi-ai 结束事件的 `content`，不用适配器自己拼的增量。
- 被服务端隐去的思考块（`thinking_end` 事件的 `partial.content[contentIndex].redacted` 为真）：`text` 是空串，`redacted: true`，没有 `durationMs`。
- `durationMs` 是 `thinking_start` 到 `thinking_end` 之间的毫秒数，用单调时钟（`performance.now()`）计量，取整。
- 流停止或失败时，未结束的正文和思考保留已收到的文本。未完成的工具块只保留已知 ID 和工具名，参数为空对象。历史重建不会将这类块作为已完成的调用发回。
- pi-ai 的流没有给出结束事件就结束：以 `failed`、`model.unknown` 结束。
- 签名和命名空间取自最终消息中对应位置的原生块，随 `responseId` 存入 [`replay`](#replay)。

### 助手输出

`end` 事件的 `output` 这样组装：

- `blocks`：按序号排列的块。
- `rawFinishReason`：pi-ai 的 `rawStopReason`，没有时省略。
- `usage`：见下。
- `replay` 来自正常完成的原生消息。`length` 截断且没有工具块时也会生成。含工具块的截断输出和由错误事件判定的截断输出不生成 `replay`。
- `error`：只在 `outcome` 是 `failed` 时有，见[错误分类](#错误分类)。

`outcome` 从上到下取第一个成立的：

| 情况 | `outcome` | 分类码 |
|---|---|---|
| 调用方的 `signal` 已中止 | `interrupted` | — |
| pi-ai 的 `isContextOverflow(message)` 为真 | `failed` | `model.context_overflow` |
| `stop` 或 `toolUse`，有非空白正文、工具调用或属于缓存预热 | `completed` | — |
| `stop` 或 `toolUse`，普通请求没有非空白正文和工具调用 | `failed` | `model.empty_response` |
| `stopReason` 是 `length` | `truncated` | — |
| `error` 或 `aborted`，`rawStopReason` 表明是内容策略 | `failed` | `model.refused` |
| `error` 或 `aborted`，`rawStopReason` 表明是输出上限 | `truncated` | — |
| `error` 或 `aborted`，其他 | `failed` | 按错误文本和 HTTP 状态码分类 |
| `pending`、`deferred` | `failed` | `model.unknown` |

- “非空白”指 `text.trim()` 不为空。
- 表明内容策略的 `rawStopReason`：`anthropic-messages` 的 `refusal`、`sensitive`，`openai-completions` 的 `content_filter`，`openai-responses` 的 `incomplete.content_filter`，以及 `google-generative-ai` 的 `SAFETY`、`RECITATION`、`BLOCKLIST`、`PROHIBITED_CONTENT`、`SPII`、`IMAGE_SAFETY`。
- 部分 Responses 网关将输出上限报告为 `incomplete.length`。适配器将这一错误归为截断。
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
- 各项用量按非负值记录。输入、输出、缓存读取和缓存写入均为 0 时省略 `usage`，避免把缺失用量当成确定的零消耗。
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
  | { type: "thinking"; signature?: string; redacted?: true }
  | { type: "toolCall"; thoughtSignature?: string; namespace?: string };
```

- 内容块是权威的记录，`replay` 只补上原生的细节：正文与思考的文本不在 `data` 里重复保存。做法与 DSH 的 `replay.ts`（`.references/dsh/packages/llm/llm-pi-ai/src/replay.ts`，见[参考项目](../../../docs/references.md)）相同。
- 读取时用 Zod 的 `z.strictObject` 校验一次；它是磁盘上的数据。
- [`prefixFingerprint`](src/replay.ts) 对系统提示词和这条消息之前的规范化内容计算 SHA-256。计算范围包括用户正文、图片 MIME 类型和数据摘要、助手正文、思考及隐藏标记、工具调用与参数错误、工具结果与错误标记。动态工具声明不进入指纹，以免按需加载工具时使进行中的工具链丢失签名。
- 读取时只接受当前版本。格式不兼容时按[历史消息](#历史消息)中的规则处理。

### 错误分类

失败归到[错误](../../../docs/subsystems/models.md#错误)一节的分类码之一。`model.unavailable`、`model.credential_unavailable` 由 `models` 给出，不在这里。

`ModelError.code` 标明类别，`message` 使用 Host `models` 的 `ModelErrorMessage[code]`，`rawMessage` 保留可用的原始错误。限流或服务端错误还可能携带[重试等待时间](#出站代理与-retry-after)。

先处理上下文溢出与内容策略，再由 [`classifyError`](src/classify.ts) 识别协议错误文本中的状态码。它支持开头的数字、`API error (<状态码>)`、`got status: <状态码>` 和 JSON 里的数值型 `error.code`。无法识别时采用适配器实际观测到的 HTTP 错误码。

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

已识别的状态码优先于正文措辞。429 需要进一步区分额度耗尽和临时限流。没有状态码或状态码未列入映射时，依次匹配额度、限流、超时和网络错误。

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
- 请求失败抛出带分类码的 `SokamiError`。非 2xx 响应按[错误分类](#错误分类)处理，传输异常归入 `model.network`，无法解析的列表归入 `model.unknown`。错误详情中的响应正文最多保留前 2000 个字符。
- `signal` 中止时以 `signal.reason` 拒绝，不包成 `SokamiError`；是超时还是调用方中止由 `models` 区分。
- 只发一次列表请求，不重试，不翻页。

[`probeConnection`](src/list.ts) 为 Anthropic 兼容服务提供单独的连通性检查。它向 `/v1/messages` 发送占位模型、`ping` 和 `max_tokens: 1`。2xx 或明确指出占位模型不可用的 400、422 表示端点可达。认证、额度和限流错误仍按失败处理。探测成功不保证用户选定的模型可用。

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

`stream`、`listRemoteModels` 和 `probeConnection` 在调用期间登记 `AbortController`，结束后移除。卸载时 `abortAll()` 中止仍登记的请求。

## 配置

`Config` 是 `z.strictObject({})`，没有字段；组合里给它写任何字段都在加载时失败。各种时限是 [`models` 的配置](../models/README.md#配置)。

## 模型可见内容

[`buildContext`](src/request.ts) 根据 Host 提供的系统提示词、消息、图片与工具声明构造报文。内容来源见[上下文的构成](../../../docs/subsystems/sessions.md#上下文的构成)，转换规则见[历史消息](#历史消息)。协议支持工具增量且 `toolTimeline` 有有效的初始声明和后续变更时，按消息位置插入工具的增删记录。其他情况直接发送 `request.tools`。适配器不执行工具。

## 测试

运行 `node --test "plugins/host/model-pi-ai/src/*.test.ts"`。测试使用本地替身和脱敏录制，不需要真实凭据。

- [适配器测试](src/model-pi-ai.test.ts) 从 `createAdapter` 注入协议入口、目录或 `fetch`，核对请求地址与认证、档位映射、缓存预热、工具参数、截断、取消、错误和切换模型后的历史回放。升级 pi-ai 时检查目录同名条目的兼容差异，尤其是哪些字段允许跨主机继承、哪些会改变实际回答的模型。
- [代理测试](src/proxy-fetch.test.ts) 核对系统代理、绕过规则和传输路径。
- [录制回放](src/recorded-streams.test.ts) 使用[脱敏样本](src/fixtures/recorded-streams.json) 检查分片流、思考签名、工具调用与结果、长度截断、缓存计数、网关错误和模型列表。更新样本时保留协议结构并替换密钥、域名、标识符和签名，运行脱敏断言。

其他 Host 插件可从 [`./testing`](src/testing.ts) 导入 `createFauxAdapter(logger, { findCatalogEntry? })`，将返回的 `adapter` 注册到 `ctx.models`。四种协议共用一个 `faux` 入口，通过 `setResponses()` 安排回复、`state` 检查请求。该入口还导出 `fauxAssistantMessage`、`fauxText`、`fauxThinking`，仅供测试使用。

## 验证过的行为

- 在本机替身上，OpenAI Chat 的 `reasoning_content`、Responses 的 `encrypted_content` 与 Anthropic 的签名思考块可以随第二轮请求带回。切换模型后原签名不再发送，切回来源模型且上下文仍匹配时可以重新使用。签名被替身拒绝时按 HTTP 400 报错，适配器不会自动删去思考再试。
- 2026-12-05 录制的聚合网关与 Vertex Gemini 样本覆盖四种协议的两轮回放和工具调用闭环，也覆盖 Gemini 列表的空字段、错误体丢失 HTTP 状态码时的分类。录制和离线回放不能替代 OpenAI、Anthropic 原厂端点的实时验收。

## 限制与后续

- 模型列表只取服务返回的第一页。通过代理或网关访问时，模型名相同也可能有不同的协议和容量限制。
- 适配器使用 pi-ai 的默认 `User-Agent`。升级依赖时还要复核 [Prompt Cache 设计](../../../.agents/notes/implemented/architecture/2026-12-05-prompt-caching-optimization.md) 中的保留策略和跨主机边界。
