# Agent Note: 模型层采用 pi-ai

Status: proposed

## 问题

Sokami 要支持三种模型协议：OpenAI Chat Completions 兼容、OpenAI Responses、Anthropic Messages，每一种都要能填自定义地址。编程 Agent 对模型层的要求比聊天应用高：流事件要区分正文、思考和工具调用参数；中止或失败时要拿到已经收到的部分；思考签名这类协议原生状态要原样带回下一次请求；各家“兼容”服务的差异要有地方处理。

旧稿选择 Vercel AI SDK 的 Provider 包并调用其底层的 `doStream`，同时自己记录了它会丢失协议原生状态（Anthropic 的 `pause_turn` 被映射成普通结束）。这个选择没有留下对比依据。

## 提案

用 `@earendil-works/pi-ai` 1.5.2（Pi 项目的模型层，MIT）发请求，封装在 Host 插件 `model-pi-ai`（`@sokami/host-model-pi-ai`）里。

- `model-pi-ai` 没有自己的服务键，它向 `ctx.models` 的适配器注册表注册三种协议的适配器。协议标识沿用 pi-ai 的 API 名：`openai-completions`、`openai-responses`、`anthropic-messages`；思考强度的档位同样沿用 pi-ai 的标识。
- pi-ai 的类型不出现在 `model-pi-ai` 之外。`ctx.models` 的请求、流事件、内容块是 Sokami 自己的类型；会话事件保存 Sokami 的内容块，外加一个只有适配器读写的 `replay` 字段，用来存放思考签名、加密思考、文本签名、响应 ID 这些要原样带回的数据。不直接保存 pi-ai 的消息对象。
- 一次适配器调用对应一次 HTTP 请求：调用 pi-ai 时显式传 `maxRetries: 0`。重试由轮次一层决定，并且对用户可见。
- 适配器把 pi-ai 的错误文本归类成 Sokami 的错误分类，把流事件转换成 `ctx.models` 的流事件。这两段是纯函数，有针对性测试，测试用 pi-ai 自带的 faux provider 驱动。
- 换实现或者为某家服务增加直连适配器时，新写一个向 `ctx.models` 注册的 Host 插件，其余部分不动。

接口与语义在[模型层](../../../../docs/subsystems/models.md)，适配器的细节在 [model-pi-ai 的 README](../../../../plugins/host/model-pi-ai/README.md)。

选择它的理由：

- 它是为编程 Agent 做的。流事件区分正文、思考、工具调用参数（流式的不完整 JSON）；结束原因有 `aborted`；中止和失败时返回已收到的部分；有跨模型交接的处理（同一模型的助手消息原样保留思考块与签名，换模型时丢弃思考块、保留文字和工具调用）。
- 三种协议各有独立实现，直接基于官方 SDK，支持自定义地址、自定义请求头，以及一组处理各家兼容差异的开关。
- 保留协议原生状态：内容块带签名字段，响应带原始结束原因 `rawStopReason` 和 `responseId`。
- 自带上下文超限的识别和 faux provider。
- 两个参考项目在用：DSH 把它包在自己的模型接口后面，PI-Desktop 整个建在 Pi 上。

## 参考实现

路径相对 `.references/`。Pi 的提交是 `7cc21c24`，`pi/packages/ai/package.json` 的版本是 1.5.2。

- `pi/packages/ai/src/api/openai-completions.ts`、`openai-responses.ts`、`anthropic-messages.ts`：三种协议的实现。`pi/packages/ai/src/types.ts` 的 `KnownApi` 是协议标识的来源，`StopReason` 是 `pending | stop | length | toolUse | error | aborted | deferred`。
- `pi/packages/ai/src/types.ts`：文本块的 `textSignature`、思考块的 `thinkingSignature`、助手消息的 `responseId` 与 `rawStopReason`。
- `pi/packages/ai/src/utils/overflow.ts`：`isContextOverflow(message, contextWindow?)`，用二十多条正则匹配各家服务的超限报错，并在传入 `contextWindow` 时处理两种不报错的情况（成功返回但输入用量超过窗口；以 `length` 结束、输出为零且输入填满窗口）。
- `pi/packages/ai/src/providers/faux.ts`：`fauxProvider()`、`fauxText()`、`fauxThinking()`、`fauxToolCall()`，不需要真实 Key 就能产生流。
- `pi/packages/ai/src/utils/provider-retry.ts` 与三个协议实现：pi-ai 调用官方 SDK 时把 SDK 的 `maxRetries` 固定为 0，重试由自己的 `retryProviderRequest` 负责，次数取调用方传入的 `maxRetries`，不传时为 0。`types.ts` 里 `maxRetries` 的注释仍写着“SDK 默认 2 次”，与代码不一致。
- `dsh/packages/llm/llm-pi-ai/src/adapter.ts`：DSH 的适配器显式传 `maxRetries: 0`，注释是“一次适配器调用就是一次 SDK 请求，可见的重试归 Agent 的恢复层”。
- `dsh/packages/llm/llm-pi-ai/src/stream.ts`：`classifyPiAiError(message)` 用状态码和关键词把错误文本分成认证、配额、限流、请求无效、服务端、超时、传输中断几类；注释记录了 pi-ai 把原始错误压平成文本、丢掉 `cause` 的问题。

## 适配器要处理的局限

读源码确认的三点：

- 错误以文本交付。pi-ai 把底层错误转成 `errorMessage` 字符串（状态码加响应体，或错误的 `message`），不保留原始错误对象。错误分类只能解析这段文本，规则参照 DSH 的 `classifyPiAiError`。
- 部分结束原因被归并。Anthropic 的 `pause_turn` 归为 `stop`；`refusal` 与 `sensitive` 归为 `error` 并带一段说明文字。原始值在 `rawStopReason` 里，需要区分时读它。v0.1 不使用会产生 `pause_turn` 的服务端工具。
- 重试的默认值不作依据。1.5.2 的三个协议实现在不传 `maxRetries` 时不重试，但类型注释与此相反，后续版本可能变化，所以适配器始终显式传 0。

## 验证

联合探针（结果见 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`）确认：pi-ai 1.5.2 能在 Electron 45.3.2 的 Host 进程（`utilityProcess`，Node 24.22.2）里加载，faux provider 流出 6 个事件、文本完整，开发态与打包态一致。pi-ai 带入的 `@google/genai` 和 `protobufjs` 有安装脚本，在 pnpm 的 `allowBuilds` 里设为 `false` 后安装和运行正常。

这只验证了库本身能加载和流式输出。三种协议对真实服务的行为没有验证，列在验收标准里。

## 曾考虑的替代方案

**AI SDK 的 Provider 包（旧稿）。** 落选原因：旧稿自己记录了它会丢失 `pause_turn` 这样的原生状态，而且没有留下任何对比依据；重评没有对它做与 pi-ai 同等深度的源码阅读。pi-ai 一侧有源码层面的正面证据和两个参考项目的实际使用。因为模型层被封在 `ctx.models` 后面，这个选择可以用一个新的适配器插件推翻。

**直接用三家官方 SDK 自己写。** 落选原因：三套流解析、工具参数的增量拼接、各家兼容差异、跨模型的消息转换、超限识别都要自己写和维护，而 pi-ai 已经做完并在两个产品里运行。

**采用 Pi 的整个 Agent 栈（`pi-agent-core`、`pi-coding-agent`）。** 落选原因：Sokami 的循环要支持运行中追加消息、持久事件、确认、子会话、多个界面订阅同一个会话，会话模型以 Codex 为参考。循环自己写，只借用模型层。

## 验收标准

- 三种协议各用一个真实连接完成一次对话，其中至少一个用自定义地址：流式正文正确；模型返回思考内容时思考块单独呈现；下一轮请求带回上一轮的思考签名且服务不报错。
- 流式输出过程中停止：请求被中止，已收到的正文保留在会话里并标为被中断，重开应用后仍在。
- 以下每种情况都被归到正确的错误分类，界面给出对应的下一步：Key 无效、限流、上下文超限、地址不通、请求超时、流中途断开。实际收到的错误文本写进分类测试的样本表并注明来源（[样本的规则](../../../../plugins/host/model-pi-ai/README.md#测试)）；v0.1.0 里触发不了的类别先用按服务文档构造的样本。
- 适配器的流事件转换和错误分类有针对性测试，用 faux provider 驱动，不需要网络。
- 仓库里除 `plugins/host/model-pi-ai` 以外没有任何文件 import `@earendil-works/pi-ai`。
- 对 pi-ai 的每次调用都带 `maxRetries: 0`；断网时发一条消息，Host 日志里只有一次请求。

## 风险

- 真实服务的行为可能与源码阅读的结论不符，尤其是各家“兼容”服务对思考内容和签名回传的处理。验收发现无法绕过的问题时重新评估本提案，退路是为出问题的协议写直连适配器。
- 错误分类依赖解析文本，pi-ai 升级或服务方改报错文案都可能让分类落到兜底类别。pi-ai 锁精确版本，升级时重跑分类测试。
- 有意放弃：不保存 pi-ai 的消息对象意味着适配器要维护 Sokami 内容块与 pi-ai 消息之间的双向转换，pi-ai 新增的块类型不会自动得到支持。
- pi-ai 带入多家供应商的 SDK，增加安装体积和 Host 产物体积；探针里 Host 产物 295 kB 是只用 faux provider 时的数字，接入三种协议后重新测量。
- 模型目录里的默认容量参数来自 pi-ai 的静态数据，自定义地址的模型不在其中，需要用户填写或给出保守的默认值；规则在[模型层](../../../../docs/subsystems/models.md)。
