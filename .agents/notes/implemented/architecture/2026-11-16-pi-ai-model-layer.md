# Agent Note: 模型层采用 pi-ai

Status: implemented

## 问题

Sokami 要支持三种模型协议：OpenAI Chat Completions 兼容、OpenAI Responses、Anthropic Messages，每一种都要能填自定义地址。编程 Agent 对模型层的要求比聊天应用高：流事件要区分正文、思考和工具调用参数；中止或失败时要拿到已经收到的部分；思考签名这类协议原生状态要原样带回下一次请求；各家“兼容”服务的差异要有地方处理。

旧稿选择 Vercel AI SDK 的 Provider 包并调用其底层的 `doStream`，同时自己记录了它会丢失协议原生状态（Anthropic 的 `pause_turn` 被映射成普通结束）。这个选择没有留下对比依据。

## 决策

模型请求用 `@earendil-works/pi-ai`（Pi 项目的模型层，MIT，精确锁定 1.5.2）发出，封装在 Host 插件 `model-pi-ai`（`@sokami/host-model-pi-ai`）里。

- `model-pi-ai` 没有自己的服务键。它向 Host `models` 的适配器注册表登记一个适配器，覆盖三种协议。协议标识沿用 pi-ai 的 API 名：`openai-completions`、`openai-responses`、`anthropic-messages`；思考强度的档位同样沿用 pi-ai 的标识。
- pi-ai 的类型不出现在 `model-pi-ai` 之外，仓库里也只有这个包导入它。`ctx.models` 的请求、流事件、内容块是 Sokami 自己的类型；会话事件保存 Sokami 的内容块，外加一个只有适配器读写的 `replay` 字段，存放要原样带回的协议原生状态：正文与思考的签名、被隐去的思考的标记、响应 ID、`anthropic-messages` 的请求前缀指纹。不保存 pi-ai 的消息对象。
- 一次适配器调用最多发一次 HTTP 请求：调用 pi-ai 时每次显式传 `maxRetries: 0`。重试由轮次一层决定，并且对用户可见。
- 适配器把 pi-ai 的流事件转换成 `ctx.models` 的流事件，把 pi-ai 的错误文本归到 Sokami 的错误分类。
- pi-ai 的模型描述由适配器每次按用户保存的配置现造，不把 pi-ai 目录里的对象直接交出去。目录只提供底值：新添加的模型的容量、档位和输入类型，以及模型自带的协议细节。目录里没有的模型用保守的默认值。
- 取模型列表不经 pi-ai，适配器用 `fetch` 直接请求服务的列表接口。
- 注册表按协议登记，一种协议只有一个适配器。整体换实现时写一个新的 Host 插件向 `ctx.models` 登记，组合里换掉 `model-pi-ai`；只给某一种协议换实现时，`model-pi-ai` 要先让出那种协议，现在它登记的三种协议是写在代码里的。

接口与语义在[模型层](../../../../docs/subsystems/models.md)，适配器的细节在 [`model-pi-ai` 的 README](../../../../plugins/host/model-pi-ai/README.md)。

选择它的理由：

- 它是为编程 Agent 做的。流事件区分正文、思考、工具调用参数（流式的不完整 JSON）；结束原因有 `aborted`；中止和失败时返回已收到的部分；有跨模型交接的处理（同一模型的助手消息原样保留思考块与签名，换模型时丢弃思考块、保留文字和工具调用）。
- 三种协议各有独立实现，直接基于官方 SDK，支持自定义地址、自定义请求头，以及一组处理各家兼容差异的开关。
- 保留协议原生状态：内容块带签名字段，响应带原始结束原因 `rawStopReason` 和 `responseId`。
- 自带上下文超限的识别和 faux provider。
- 两个参考项目在用：DSH 把它包在自己的模型接口后面，PI-Desktop 整个建在 Pi 上。

## 参考实现

路径相对 `.references/`。Pi 的提交是 `7cc21c24`，`pi/packages/ai/package.json` 的版本是 1.5.2，与安装的版本相同。

- `pi/packages/ai/src/api/openai-completions.ts`、`openai-responses.ts`、`anthropic-messages.ts`：三种协议的实现。`pi/packages/ai/src/types.ts` 的 `KnownApi` 是协议标识的来源，`StopReason` 是 `pending | stop | length | toolUse | error | aborted | deferred`。
- `pi/packages/ai/src/types.ts`：文本块的 `textSignature`、思考块的 `thinkingSignature`、助手消息的 `responseId` 与 `rawStopReason`。
- `pi/packages/ai/src/utils/overflow.ts`：`isContextOverflow(message, contextWindow?)`，用 27 条正则匹配各家服务的超限报错（另有 3 条排除），并在传入 `contextWindow` 时处理两种不报错的情况（成功返回但输入用量超过窗口；以 `length` 结束、输出为零且输入填满窗口）。
- `pi/packages/ai/src/providers/faux.ts`：`fauxProvider()`、`fauxText()`、`fauxThinking()`、`fauxToolCall()`，不需要真实 Key 就能产生流。
- `pi/packages/ai/src/utils/provider-retry.ts` 与三个协议实现：pi-ai 调用官方 SDK 时把 SDK 的 `maxRetries` 固定为 0，重试由自己的 `retryProviderRequest` 负责，次数取调用方传入的 `maxRetries`，不传时为 0。`types.ts` 里 `maxRetries` 的注释仍写着 SDK 默认 2 次，与代码不一致。
- `dsh/packages/llm/llm-pi-ai/src/adapter.ts`：DSH 的适配器显式传 `maxRetries: 0`，注释是“一次适配器调用就是一次 SDK 请求，可见的重试归 Agent 的恢复层”。
- `dsh/packages/llm/llm-pi-ai/src/stream.ts`：`classifyPiAiError(message)` 用状态码和关键词把错误文本分成认证、配额、限流、请求无效、服务端、超时、传输中断几类；注释记录了 pi-ai 把原始错误压平成文本、丢掉 `cause` 的问题。

## 适配器处理的局限

决定时读源码确认了三点，适配器都按它们写：

- 错误以文本交付。pi-ai 把底层错误转成 `errorMessage` 字符串（状态码加响应体，或错误的 `message`），不保留原始错误对象。错误分类解析这段文本，规则以 DSH 的 `classifyPiAiError` 为起点。
- 部分结束原因被归并。Anthropic 的 `pause_turn` 归为 `stop`；`refusal` 与 `sensitive` 归为 `error` 并带一段说明文字。原始值在 `rawStopReason` 里，适配器把它写进助手输出的 `rawFinishReason`，并用它认出内容策略的拒绝。`pause_turn` 没有单独处理：v0.1 不声明工具，收不到它。
- 重试的默认值不作依据。1.5.2 的三个协议实现在不传 `maxRetries` 时不重试，但类型注释与此相反，后续版本可能变化，所以适配器始终显式传 0。

实现过程中又遇到十几处要绕开或对齐的行为（没有认证信息时不发请求、被中止与失败的助手消息被整条丢弃、档位被悄悄换成相邻的、环境变量改变缓存设置、OAuth 令牌时插入一段身份文本等），清单在[模型层的“用 pi-ai 实现”](../../../../docs/subsystems/models.md#用-pi-ai-实现)，那里是它们的归属。

## 验证

- 库能在目标运行时里工作：联合探针（结果见 `F:\work\sokami\rebaseline-2026-11-16\probe-results.md`）确认 pi-ai 1.5.2 能在 Electron 45.3.2 的 Host 进程（`utilityProcess`，Node 24.22.2）里加载，faux provider 流出 6 个事件、文本完整，开发态与打包态一致。pi-ai 带入的 `@google/genai` 和 `protobufjs` 有安装脚本，在 pnpm 的 `allowBuilds` 里设为 `false`，安装和运行正常。
- 适配器的测试 23 条，全部不联网，在开发用的 Node 和 Electron 内嵌的 Node 上都通过：流事件的转换与助手输出的组装由 pi-ai 的 faux 入口驱动；请求构造用假的 `fetch` 断言地址、请求头和请求体，三种协议、七个思考档位各一例；“只发一次请求”用假 `fetch` 的调用次数断言，包括它返回 500、401、404、429 和抛出网络错误的时候；错误分类的每个类别至少一个样本。
- 错误分类的样本里有 7 条是 2026-11-22 从真实服务收到的文本（`api.openai.com` 的两种协议、`api.anthropic.com`、`api.deepseek.com`，以及一个不存在的主机名）：Key 无效四条、地址的路径不对两条、主机连不上一条。其余样本是按服务文档里的错误体构造的，测试里逐条注明。
- 构建后的应用对本机的替身（v0.1.0 的 [W06](../../../../docs/versions/v0.1.0.md#w06-模型服务与模型)、[W07](../../../../docs/versions/v0.1.0.md#w07-会话与对话)、[W08](../../../../docs/versions/v0.1.0.md#w08-输入区的模型选择)）：三种协议各完成对话；思考块单独呈现；同一个模型的下一轮请求带回上一轮的思考与签名，换模型后只带正文，重启应用后仍然带回；流式过程中停止，已输出的部分保留，替身那边的连接被关闭；替身关掉连接、回 500 时轮次显示对应的提示和下一步，回 400 时轮次以 `model.invalid_request` 失败。替身的帧是照 pi-ai 的解析代码手写的，不是任何服务的录制：这些检查说明适配器发出了什么、应用怎样表现，不说明真实服务接受什么。
- 对真实服务只发过会被拒绝的请求（不带 Key、带一个编造的 Key、写错路径）。**没有任何一次请求被真实服务接受过。**

各项的细目在 [`model-pi-ai` 的“验证过的行为”](../../../../plugins/host/model-pi-ai/README.md#验证过的行为)。

## 曾考虑的替代方案

**AI SDK 的 Provider 包（旧稿）。** 落选原因：旧稿自己记录了它会丢失 `pause_turn` 这样的原生状态，而且没有留下任何对比依据；重评没有对它做与 pi-ai 同等深度的源码阅读。pi-ai 一侧有源码层面的正面证据和两个参考项目的实际使用。因为模型层被封在 `ctx.models` 后面，这个选择可以用一个新的适配器插件推翻。

**直接用三家官方 SDK 自己写。** 落选原因：三套流解析、工具参数的增量拼接、各家兼容差异、跨模型的消息转换、超限识别都要自己写和维护，而 pi-ai 已经做完并在两个产品里运行。

**采用 Pi 的整个 Agent 栈（`pi-agent-core`、`pi-coding-agent`）。** 落选原因：Sokami 的循环要支持运行中追加消息、持久事件、确认、子会话、多个界面订阅同一个会话，会话模型以 Codex 为参考。循环自己写，只借用模型层。

## 后果

- 三套流解析、兼容开关、跨模型的消息转换和超限识别没有自己写。适配器的产品代码是 `plugins/host/model-pi-ai/src` 下的七个文件，做的是两边类型之间的转换、请求构造、错误分类、`replay`、目录的取值和取模型列表。
- 真实服务上的行为没有验证，这是这个决定眼下最大的未知：三种协议对真实服务的对话、真实服务给出的思考内容与签名的带回、限流、额度用完、上下文超限、超时在真实服务上的报错文本都没有见过。各家“兼容”服务对思考内容和签名回传的处理最可能与源码阅读的结论不符。等到有真实的 Key（[当时的问题记录](https://github.com/Mashiro0619/Sokami/blob/36f65663583f439bb13d8532acf72407f8acf455/docs/STATUS.md#等项目所有者回答)第 1 条）时按 v0.1.0 的 W06 到 W08 补做；发现绕不过去的问题时重新评估这个决定，退路是为出问题的协议写直连适配器。
- 没有断过网。“一次调用只发一次请求”由测试断言；应用里做过的是替身关掉连接，轮次失败并给出“重试”，替身一侧收到几次请求当时没有记。
- 错误分类依赖解析文本，pi-ai 升级或服务方改报错文案都可能让分类落到兜底的 `model.unknown`。pi-ai 锁精确版本；升级时重跑测试，并逐条重新核对 README 的“验证过的行为”。在真实服务上遇到新的报错文本时补进样本表，替换构造的样本。
- 适配器维护 Sokami 内容块与 pi-ai 消息之间的双向转换，pi-ai 新增的块类型不会自动得到支持。这是不保存 pi-ai 消息对象的代价；换来的是会话事件不随 pi-ai 的版本变，换实现时已有的会话还能读。
- 适配器要跟住 pi-ai 的十几处行为，其中几处是读源码才看得出来的（环境变量、按提供方名称的特殊处理、OAuth 令牌时改写系统提示词）。升级 pi-ai 时这份清单要重新过一遍，漏掉的后果是发出的请求与会话事件对不上。
- pi-ai 带入多家供应商的 SDK，增加安装体积和产物体积。v0.1.0 的构建产物里，主进程一侧的脚本（`apps/desktop/out/main`，含 Host）共 3.2 MB：`host.js` 1.4 MB，里面是 Cordis、全部 Host 插件和 pi-ai 的模型目录，没有细分；三种协议的实现与 OpenAI、Anthropic 两家 SDK 在按需加载的分块里，共 1.3 MB。探针里只用 faux provider 时 Host 产物是 295 kB。
- 模型目录是 pi-ai 的静态数据，随 pi-ai 的版本更新，Sokami 不单独维护。目录按提供方组织，同名模型在不同提供方下的条目常常不同，所以适配器只在接口地址的主机名对得上时才取整份协议细节（[目录的底值](../../../../plugins/host/model-pi-ai/README.md#目录的底值)）。自定义地址上的模型多半不在目录里，容量用保守默认，用户可以改。
- 不支持图片输入和工具调用：服务返回工具调用时这次请求失败。两者随 v0.2 加入，`replay` 的格式随之升级。
