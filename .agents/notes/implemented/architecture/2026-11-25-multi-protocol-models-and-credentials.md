# Agent Note: 多协议模型服务、完整 URL、Gemini 原生与凭据引用分离

Status: implemented

## 问题

阶段 0 完成基础三协议模型层后，真实使用中转站/聚合网关与多协议官方服务（如 OpenAI 同时提供 Responses 与 Chat Completions、New API / OpenRouter 同时提供 GPT / Claude / DeepSeek / Gemini）暴露出五类结构性缺口：

1. **协议与兼容设置绑死在服务层**：`protocol`、`baseUrl`、`compat` 全属于 `ModelProvider`。同一中转站下的 Claude、GPT-5、DeepSeek 无法各自使用最佳原生协议与独立 `compat`，用户被迫把同一网关复制建多个服务并存多份相同 API Key。
2. **缺少「完整 URL」模式**：面对非标准路径或必带查询参数（如 `?api-version=...`）的企业/云网关，SDK 自动拼接 `/chat/completions`、`/responses`、`/v1/messages` 会直接 404。
3. **协议与能力覆盖不完整**：缺少 `google-generative-ai`（Google Gemini 原生协议及官方预设）；缺少 Anthropic 兼容网关所需的 `Authorization: Bearer` 鉴权方式与关闭 `cache_control`（Prompt Cache）开关；`models_model.input_json` 虽已有图片模态字段，但界面无法查看和开关，会阻塞阶段 1 图片粘贴。
4. **跨机迁移与凭据耦合**：仅靠本机 OS 安全存储（Windows DPAPI）加密 API Key 时，跨机复制 `~/.sokami` 后密文无法解密；缺少 DSH / Codex 风格的环境变量名引用（`apiKeyEnv`）与无密钥 JSON 配置导入导出。
5. **跨协议历史转换的阶段 1 前置约束**：同会话随时切换不同协议模型时，历史正文已实时按目标协议翻译且剥离原协议思考签名，后续阶段 1 引入工具调用时还需在适配器层对跨协议历史 `tool_call_id` 做确定性规整以符合 Anthropic 等严格字符集限制。

2026-11-25 经 8 轮 `/grill-me` 访谈并交叉对照 Pi、DSH、CC Switch、Codex、PI-Desktop 与 new-api 真实源码后，定下完整架构方案并一次性落地。

## 决策

### 1. 两层继承配置模型（保持一服务一模型 ID 唯一）

- **Provider（服务层）**持有共享通道与默认值：`name`、`protocol`（默认协议）、`baseUrl`、`fullUrl`、`apiKey`（本地加密凭据）、`apiKeyEnv`（环境变量名引用）、`authMode`（`"default" | "bearer"`）、`promptCache`（默认 `true`）、`headers`、`compat`、`proxy`。
- **Model（模型层）**保持 `UNIQUE (provider_id, model_id)`，新增可空覆写字段（`null` 表示跟随服务）：
  - `protocol: ModelProtocol | null`（首选默认协议）
  - `protocols: ModelProtocol[] | null`（支持的全部协议列表，1–4 项；2026-11-26 补充修订新增，见下文）
  - `baseUrl: string | null` 与 `fullUrl: boolean`（仅在 `baseUrl !== null` 时生效）
  - `compat: JsonObject | null`
  - `authMode: "default" | "bearer" | null`
  - `promptCache: boolean | null`
- **会话按需记录协议**（2026-11-26 补充修订）：当模型仅支持单一协议时，聊天输入区不显示协议控件；仅当模型勾选 ≥ 2 种协议（或会话记录的协议后来被模型取消勾选）时，输入区按需出现协议切换器并把选择记录在会话事件中，每次切换跨协议时自动退回纯正文历史、丢弃旧协议 `replay`。

### 2. 跨协议 URL 自动规整与「完整 URL」模式

- **常规模式（`fullUrl = false`）**：
  - 模型未单独填 `baseUrl` 且生效协议等于服务协议：原样使用 `provider.baseUrl`。
  - 模型未单独填 `baseUrl`、服务未开 `fullUrl` 且生效协议与服务协议不同：只规整末尾版本段（先去末尾 `/` 与 `/v1beta` 或 `/v1` 得根路径：`openai-completions` / `openai-responses` → `{root}/v1`；`anthropic-messages` → `{root}`；`google-generative-ai` → `{root}/v1beta`），并在模型编辑界面实时预览实际生效地址。
  - 模型手填 `baseUrl`：原样使用（开启模型级「完整 URL」时允许查询参数）。
- **完整 URL 模式（`fullUrl = true`，参考 CC Switch `isFullUrl`）**：
  - 允许携带 `?query` 参数（仍禁止 `user:pass@host` 与 `#fragment`）。
  - 请求发送时由 `model-pi-ai` 的 `fetch` 包装层直接改写目标 URL 为用户填写的完整地址，不再拼接 `/chat/completions`、`/responses`、`/v1/messages`（Gemini 原生仅在缺少 `alt=sse` 时补齐流式参数）。
  - 服务级开启「完整 URL」时，不自动拼接 `/models` 路径；「检查连接」与「从服务获取」禁用并提示改为手动添加模型并使用每行的「测试模型」验证。

### 3. 四种核心协议与协议隔离兼容开关

- `ModelProtocol` 扩展为四种：`openai-completions`、`openai-responses`、`anthropic-messages`、`google-generative-ai`。
- 原厂一键预设扩展为：`OpenAI`、`Anthropic`、`Google Gemini`（`https://generativelanguage.googleapis.com/v1beta`）、`DeepSeek`、`Ollama`、`自定义`。
- **Google Gemini 适配（`pi-ai` 1.5.2 边界处理）**：
  - 已核实 `node_modules/@earendil-works/pi-ai/dist/api/google-generative-ai.js` 显式拒绝自定义 `options.fetch`（因为 `@google/genai` 直接调用 `globalThis.fetch`）。
  - `model-pi-ai` 通过 Node `AsyncLocalStorage` 作用域路由（按需挂载、插件卸载经 `ctx.effect` 恢复）将 Gemini 流请求也无感接入代理、`fullUrl` 与 `Retry-After` 捕获，保证四种协议行为完全一致、并发互不干扰。
  - 远端列表（`listRemoteModels`）按 DSH `discovery.ts` 规范请求 `GET {base}/models?pageSize=1000`（带 `x-goog-api-key`），解析 `models[]`，剥离 `models/` 前缀，跳过不支持 `generateContent` 的项，并读入 `displayName`、`inputTokenLimit`、`outputTokenLimit`。
- **Anthropic 网关兼容**：
  - `authMode: "bearer"` 在请求头与列表头中发送 `Authorization: Bearer <key>` 并移除 `x-api-key`。
  - `promptCache: false` 传 `cacheRetention: "none"` 给 `pi-ai`，避免不支持 `cache_control` 的网关报 400。
- **协议隔离的 `compat` 合并**：当模型覆写协议不同于服务协议时，从服务 `compat` 中自动过滤仅属于其他协议的已知字段（参考 DSH `COMPAT_GATES`），再叠加模型自身的 `compat`。

### 4. 凭据引用分离（DSH / Codex 路线）与无密钥配置导入导出

- **API Key 双来源**：模型服务可保存本地加密 Key（`ctx.credentials`），也可填写环境变量名引用 `apiKeyEnv`（校验合法环境变量名 `/^[A-Za-z_][A-Za-z0-9_]*$/`）。
- **解析优先级**：本地已保存加密 Key 优先于 `apiKeyEnv`；读到的环境变量值同样进入 `redact` 脱敏集合、永不落库或进日志。`ModelProvider.apiKey` 同步返回 `{ set, hint, envVar, envSet, unreadable }`，列表页对环境变量未设置或本机凭据不可读的服务显示醒目警告徽章，引导重填或改用环境变量。
- **无密钥 JSON 导入导出**：新增 `modelProvider/exportConfig` 与 `modelProvider/importConfig`（合并模式，不覆盖已有服务的本地 Key）。导出保留全部服务与模型配置及 `apiKeyEnv`（纯环境变量名），严格不含任何明文或密文 API Key；界面在模型服务列表右上角提供「导入 / 导出」入口。

### 5. 桌面端交互分层与批量协议匹配

- **「从服务获取」弹窗**：默认添加的模型全部「跟随服务」协议；弹窗提供可选开关「按模型名匹配原生协议」（`claude-*` → Anthropic、`gpt-5*`/`o1*`/`o3*`/`o4*`/`codex*` → Responses、`gemini-*` → Gemini，其余跟随服务），勾选后在列表中实时预览将分配的协议，透明不暗改。
- **模型列表行**：仅当模型覆写了服务默认协议时，在摘要前展示紧凑协议标签；单模型测试遇到 404/400 且当前服务存在其他协议可能时给出切换协议排查线索。
- **「编辑模型」弹窗两层结构**：
  - 基础区：模型 ID、显示名、协议（默认「跟随服务」）、上下文容量、最大输出、思考档位、支持图片输入开关。
  - 折叠「高级」区（有非默认配置时自动展开）：接口地址覆写（带「实际生效地址」实时预览）与「完整 URL」开关、思考关闭参数、鉴权方式与 Prompt Cache 覆写、模型级 JSON 兼容设置。

### 6. 阶段 1 前置工程不变量

- 阶段 1 实现工具调用时，`model-pi-ai` 必须对跨协议历史中的 `tool_call_id` 做请求内成对确定性规整（满足 Anthropic `[a-zA-Z0-9_-]` 等约束），且工具中途被停止或断网时必须向会话写入合成中止 `tool_result` 保持协议配对合法。

## 参考实现

- **Pi**（`660831bf`，`.references/pi/packages/ai/src/types.ts`、`node_modules/@earendil-works/pi-ai/dist/api/google-generative-ai.js`、`anthropic-messages.js`）：`Model<TApi>` 携带模型级 `api`/`baseUrl`/`compat`；核实 `google-generative-ai` 拒绝 `options.fetch` 与 `anthropic-messages` 的 `cacheRetention: "none"` 及 `createClient` 行为。
- **DSH**（`4b399c39`，`.references/dsh/packages/llm/llm-pi-ai/src/catalog.ts`、`config.ts`、`discovery.ts`、`.references/dsh/docs/subsystems/credentials.zh.md`）：路由默认 + 模型覆写、按协议 `COMPAT_GATES` 隔离、Gemini `/v1beta/models` 发现、`CredentialRef` 环境变量引用分离。
- **CC Switch**（`6da092fa`，`.references/cc-switch/src/i18n/locales/zh.json`、`src-tauri/src/proxy/forwarder.rs`、`gemini_url.rs`）：`isFullUrl`（「完整 URL」）模式及 Gemini 流式参数补齐语义。
- **PI-Desktop**（`eaabecf2`，`.references/pi-desktop/docs/spec/03-runtime/11-provider-model-system.md`、`14-secrets-storage.md`）：Anthropic 网关 Bearer 鉴权踩坑与凭据不可读提示。
- **new-api**（`6627f0e3`，`.references/new-api/relaykit/README.md`）：多协议网关经 OpenAI 中转的损耗矩阵，印证同服务下按模型走原生协议的必要性。

## 曾考虑的替代方案

- **把 Provider 退化为纯账户并在其下按协议建二级分组**：增加一层概念与界面嵌套；两层继承（服务默认 + 模型覆写）既保持单一服务单列表的简单心智，又完整覆盖多协议网关需求。
- **允许同服务同 `modelId` 建多条不同协议记录，或在聊天输入区新增「协议」下拉**：会造成列表重名混乱和输入区控件膨胀；保持一服务一模型 ID 唯一、编辑弹窗内随时换协议配合单模型测试按钮最清爽。
- **为导出包额外做用户口令加密导出 API Key**：增加口令管理与恢复复杂度；遵循 DSH/Codex 的环境变量名引用（`apiKeyEnv`）+ 无密钥 JSON 导入导出即可满足跨机迁移并严格守住零明文落盘底线。
- **给 Gemini 放弃代理与完整 URL 支持（因为 `pi-ai` 拒绝 `options.fetch`）**：违背“追求最优解、不因省事缩水”原则；通过 `AsyncLocalStorage` 作用域路由在 `model-pi-ai` 内部干净打通代理、`fullUrl` 与 `Retry-After`。

## 后果

- 收益：一个中转站/官方账户只需建一个服务、存一份凭据，其下 GPT / Claude / DeepSeek / Gemini 模型均可各自走原生协议、独立兼容开关与完整 URL；视觉开关就位为阶段 1 图片粘贴扫清障碍；环境变量引用与 JSON 导入导出打通跨机配置迁移。
- **代价**：SQLite `models` 模块新增迁移 `0003-multi-protocol-and-capabilities.ts` 与 `0004-multi-protocol-selection.ts`，`sessions` 模块新增迁移 `0002-session-protocol.ts`，`ModelProvider` / `Model` / `AdapterEndpoint` / `SessionSummary` 协议类型及桌面端表单/弹窗/输入区控件同步升级；`model-pi-ai` 新增 `AsyncLocalStorage` 全局 `fetch` 作用域钩子（严格绑定插件生命周期卸载恢复）。

## 2026-11-26 补充修订（实机反馈落地）

项目所有者在实机打开应用体验后提出三项明确需求，拍板落地如下：

1. **单模型多协议支持 + 输入区按需协议切换**：
   - 同一中转站下的单个模型常常同时兼容多种协议（如同时支持 OpenAI Chat、Responses、Anthropic 与 Gemini）。`models_model` 经迁移 `0004-multi-protocol-selection.ts` 新增 `protocols_json`（`Model.protocols: ModelProtocol[] | null`），保留 `Model.protocol` 作为首选默认协议。
   - 「添加/编辑模型」弹窗改用四协议多选 `ToggleGroup`（附带“跟随服务”重置按钮），勾选 ≥ 2 种协议时条件展开「默认协议」`Select`，并在高级区列出各协议去重后的「实际生效地址」。
   - 输入区 `composer.controls` 在 `order: 15`（模型选择器与思考强度之间）注册 `ProtocolControl`：**仅当当前模型支持 ≥ 2 种协议或会话记录了已取消支持的协议（`protocol_unsupported`）时显示**，单协议模型完全不占位。选择经 `session/create`、`session/setModel` 与 `models.defaultProtocol` 记录（`sessions` 新增迁移 `0002-session-protocol.ts` 与错误码 `turn.protocol_unsupported`，并修正 `events.ts` 补齐 `google-generative-ai` 及 `step.started` 记录实际生效协议与规范化地址）。
2. **网关元数据自动识别协议（不依赖模型名）**：
   - 自定义模型别名无法靠模型名匹配协议。核实 `.references/new-api/relaykit/types/endpoint_type.go` 后，`model-pi-ai` 在 `/v1/models` 解析 `supported_endpoint_types`（`openai` / `openai-response` / `anthropic` / `gemini`）及回落 `owned_by`（`anthropic` / `claude` / `google` / `gemini` / `vertex`），透传到 `RemoteModel.protocols` 与 `ownedBy`。
   - 桌面端「从服务获取」弹窗优先使用网关返回的权威 `model.protocols`（即使模型名为任意自定义别名且未开启按名匹配也能自动识别多协议并在添加时写入 `protocols` 与默认 `protocol`）；原有「按模型名匹配原生协议」开关退居为网关不返回元数据时的可选回落。
3. **已保存 API Key 支持按需解密查看与复制**：
   - 磁盘仍严格只存 OS `safeStorage` 密文，`modelProvider/list`、通知、日志与导出 JSON 绝不含明文。
   - 新增按需 RPC `modelProvider/revealApiKey({ providerId }) -> { apiKey: string | null }`；`ApiKeyField` 已保存态升级为只读脱敏 `InputGroup`，右侧提供眼睛（点击按需解密到组件局部状态，隐藏/切换/失载即清空）与复制按钮，保留「更换」「清除」。
