# Agent Note: Prompt Cache 全链路命中率优化

Status: implemented

## 问题

Sokami 早期实现虽然对 Anthropic 打开了默认 `cacheRetention: "short"`，但在四协议模型适配、系统提示词拼装、工具与 MCP 声明、子 Agent 委派、上下文压缩与图片回放上存在多处隐性前缀破坏与路由缺失：

1. **缺少稳定缓存键与网关粘性路由**：适配器不传 `sessionId`、Anthropic `metadata.user_id` 与 `x-grok-conv-id`，导致 OpenAI / OpenRouter / xAI 与多渠道中转网关无法把同会话及其分叉/子会话路由到同一热 KV 副本。
2. **Host 感知 `compat` 缺失与 `long` TTL 泄漏风险**：`model-pi-ai` 将 `provider` 设为不透明 `mpr_*` ID，导致 `pi-ai` 按名称判断 OpenRouter 等路由规则失效；同时 `@earendil-works/pi-ai@1.5.2` 在 `anthropic-messages`、`openai-responses`、`openai-completions` 上将 `supportsLongCacheRetention` 默认视为 `true`，直接传 `"long"` 会把 `prompt_cache_retention: "24h"` / `ttl: "1h"` 泄漏给不兼容的第三方地址。
3. **动态字段与非确定性声明污染静态前缀**：系统提示词混入日期/工作目录/Shell 等易变字段；`shell` 工具描述动态拼接当前 Shell；工具列表按 `localeCompare` 排序且中途新增工具插队；`AGENTS.md` 使用绝对路径头导致主仓库与 Worktree 无法共享前缀；MCP `toolLoading: "auto"` 随后台连接时序抖动。
4. **子 Agent 与压缩重置破坏缓存复用**：父子会话工具集不一致（子会话隐藏 `memory_save`/`memory_delete` 及超深 `spawn_agent`），且 `spawn_agent` 无法继承父会话平衡前缀；`prefix_replay` 压缩首试强制带 `toolChoice: "none"` 导致 Anthropic `messages` 缓存失效；压缩/清空计划后的静态引导上下文排在合成摘要之后，无法继续复用静态前缀。
5. **可观测性与长会话护栏缺位**：缓存命中率骤降时缺少归因诊断；多张大图累积没有滞回淘汰；达到阈值时才同步压缩造成额外等待。

## 决策

按 5 个原子功能切片及配套文档/锁文件落地四层 Prompt Cache 架构：

1. **缓存键、亲和路由与请求规范化**（`host-models`、`model-pi-ai`、`host-sessions`、`host-permissions`）：
   - `ModelRequest` 新增 `cacheKey`、`systemParts`、`toolTimeline`、`cacheWarming`。
   - `resolveSessionCacheKey` 沿 `parentSessionId` 与最早 `session.forked` 向上追溯至根 `sessionId`（带环检测，上限 32 跳），供主会话、分叉、子 Agent 与 `prefix_replay` 共享；Guardian 审查使用 `guardian:<sessionId>`。
   - `model-pi-ai` 将 `cacheKey` 映射为 `options.sessionId`，Anthropic 附带 PII-free `metadata.user_id = "sokami_session_<cacheKey>"`（`compat.sendMetadataUserId === false` 可关闭），`api.x.ai` 附带 `x-grok-conv-id`。
   - `model-pi-ai` 补齐基于 `hostOf(baseUrl)` 的 OpenRouter 默认值（`sendSessionAffinityHeaders: true`、`sessionAffinityFormat: "openrouter"`、`anthropic/*` 启用 `cacheControlFormat: "anthropic"`、Qwen 经 `onPayload` 仅标 `system` + 尾部文本而不标 `tools`、Gemini 保持无内联断点）；自定义 `anthropic-beta` 先剥离再在 `observedFetch` 中与 `pi-ai` 自动 beta 去重合并，检测到 `"ttl":"1h"` 自动追加 `extended-cache-ttl-2025-04-11`；`usageOf()` 对 `inputTokens` 做非负钳制修正 Gemini 负值。
   - `prefix_replay` 压缩首试省略 `toolChoice`（改为尾部提示禁止调用工具），仅在模型只返回 `toolCall` 且正文为空时以 `toolChoice: "none"` 回退一次并合并用量；压缩与 `plan.adopted(clearContext: true)` 后首次写入的 `turnId === null` 静态引导 `context.message` 提前至合成摘要之前。
   - `run-turn.ts` 首步同步路径与后续步骤统一走 `historyProjection()`，保证 Step 1 与 Step 2+ 字节一致。
2. **静态分层系统提示词与稳定工具/MCP 声明**（`host-prompts`、`host-tools`、`host-tool-shell`、`host-mcp`、`host-sessions`）：
   - `renderSystem()` 仅输出静态 `{ content, parts, revision }`，在 Anthropic 非 OAuth 且 `supportsMessageThreads !== true` 且无冲突 beta 时拆分为 2 个带 `cache_control` 的 `system` 文本块（`[全局, 项目+预设]`，保持总断点 ≤ 4）；`environment` 与 `environment-shell` 改为会话窗口内首次全量、发生漂移时分别追加最小 `Environment updated:` 增量（`environment-shell` 随激活 Shell 变化刷新）。
   - `AGENTS.md` / `CLAUDE.md` 规则头改用 POSIX 仓库相对路径，主仓库与 Git Worktree 共享同一前缀。
   - 工具排序改用区域无关 UTF-16 码点比较，支持 `baselineOrder` 锚定已声明顺序、新工具一律追加至尾部；窗口内锁定既有 `tool:<name>` 描述直至显式 `session/refreshPrompt`。
   - `shell` 工具描述改为常量 `STATIC_SHELL_TOOL_DESCRIPTION`，动态 Shell 信息经可选 `sessions` 上下文源 `environment-shell` 注入。
   - `host-mcp` 在用户消息前置钩子内短暂等待在途连接（上限 1800ms，无连接锁时 0ms 快路径），按会话锁定 `toolLoading === "auto"` 模式，并稳定声明 `mcp_load_tools` 与资源工具。
3. **子 Agent 工具统一与 Fork 上下文共享**（`host-sessions`、`host-memory`、`host-subagents`）：
   - 父子会话与各委派深度声明完全一致的 `memory_*` 与子 Agent 核心协作工具；`memory_save`/`memory_delete` 及超深 `spawn_agent` 在 `execute()` 内硬拒绝，并通过尾部 `subagent-policy` 上下文消息告知约束。
   - 新增 `findLatestBalancedPrefixSeq` 与 `SessionService.createSubagentFork`；`spawn_agent` 支持 `inheritContext: "fresh" | "fork"`（默认 `"fresh"`），`"fork"` 复制父会话在当前步之前的平衡历史前缀（仅改写 `seq 1` 元数据并闭合未完轮次），共享根 `cacheKey` 与热 KV。
4. **三态 `cacheRetention`、原生增量工具变更、Responses 状态护栏与图片滞回淘汰**（`host-models`、`model-pi-ai`、`host-sessions`、`desktop-models`）：
   - 迁移 `0005-cache-retention` 将 `prompt_cache` 升级为三态 `cache_retention`（`"none" | "short" | "long"`，默认 `"short"`，模型可 `null` 继承服务），同步零密钥导入导出与桌面端三态 `Select` 及成本说明。
   - `model-pi-ai` 对 `cacheRetention: "long"` 实施严格主机白名单（仅 `api.anthropic.com`、`api.openai.com`、`openrouter.ai` 下 `anthropic-messages` 协议的 `anthropic/*` 默认放行，其余主机显式注入 `supportsLongCacheRetention: false` 并降级为 `"short"`，除非用户在 `compat` 中显式设置 `supportsLongCacheRetention: true`）；Anthropic 侧经 `enforceAnthropicMonotonicTtl` 保证 `tools -> system -> messages` TTL 单调非增（不写入显式 `undefined` 键）；`desktop-models` 在非官方地址经 OpenAI 协议配置 Claude 模型时给出跨协议中转剥离缓存提示。
   - `historyProjection()` 追踪窗口内 `tools.declared` 变化生成单调 `toolTimeline`（工具批次进行中延迟落点，避免撕裂 `toolCall`/`toolResult`）；`model-pi-ai` 在协议与 `compat` 支持原生增量工具变更时输出内联 `role: "system"` 增量消息（Anthropic `prefixFingerprint` 仅哈希 `system` 与前置消息，不哈希 `tools`）。
   - OpenAI Responses `onPayload` 通过 `ensureResponsesFunctionCallStatus` 为缺少 `status` 的回放 `function_call` 与 `custom_tool_call` 补齐 `status: "completed"`。
   - `evictImagesWithHysteresis` 在内联 base64 图片总字节超过 `25 MiB` 时将最旧图片替换为确定性占位文本，直到降至 `<= 15 MiB`，把前缀变动均摊到每 ~10 MiB 一次。
5. **缓存击穿归因诊断、后台热前缀预压缩与可选自适应保活**（`host-sessions`、`model-pi-ai`、`desktop-conversation`、`desktop-context`）：
   - `cache-diagnostics.ts` 计算 4 维 SHA-256 指纹（`params`、`tools`、`system`、`messages[]`），当上步 `promptTokens >= 4096`、`cacheRetention !== "none"` 且本步 `cacheReadTokens < prevPromptTokens * 0.5` 时按固定优先级归因（`params_changed` / `tools_changed` / `system_changed` / `prefix_mutated` / `ttl_or_upstream_evicted`），写入 `assistant.message.body.cacheBreak` 并在 `TurnUsagePopover` 与上下文检查器展示；主动压缩、刷新提示词、重试/编辑回退时清理指纹避免误报。
   - `precomputeWarmCompaction` 在同模型自动压缩启用且上下文处于 `[max(0.45, threshold - 0.12), threshold)` 且 `>= 16_000` token 时于后台静默执行只读 `prefix_replay` 摘要（240s TTL，不写事件日志）；触发 `threshold` 自动压缩时直接提交并设 `firstKeptSeq = upToSeq + 1`，保留更新的尾部轮次。
   - `sessions.cacheWarmingEnabled`（默认 `false`）启用空闲自适应 1-token 保活，复用 `pi-ai` 的 `isCacheWarmingReplayable`（跳过 Anthropic 预算式思考）与 `getCacheWarmingRequestOptions`，受三道硬止损门禁约束：仅限 `cacheRetention === "short"` 且 `promptTokens >= 20_000`、每次空闲最多 2 次（270s 间隔，`.unref()` 定时器）、出错或 `cacheReadTokens < cacheWriteTokens` 立即停止。

## 参考实现

以下结论基于 2026-11-25 检出版本实读源码（详见 [参考项目](../../../../docs/references.md#本地版本)）：

- **Pi**（`660831bf`，并对照实际安装的 `node_modules/@earendil-works/pi-ai@1.5.2/dist/`）：
  - [`anthropic-messages.ts`](../../../../.references/pi/packages/ai/src/api/anthropic-messages.ts)、[`openai-responses.ts`](../../../../.references/pi/packages/ai/src/api/openai-responses.ts)、[`openai-completions.ts`](../../../../.references/pi/packages/ai/src/api/openai-completions.ts)：核实 `supportsLongCacheRetention` 默认 `true`、断点上限（4 断点，`thread` 占 1 个）、`metadata.user_id`、`sessionId` 与内联 `tool_addition`/`tool_removal` 协议。
  - [`openai-responses-shared.ts`](../../../../.references/pi/packages/ai/src/api/openai-responses-shared.ts)：核实 `additional_tools` 增量声明及 1.5.2 缺少回放 `function_call.status = "completed"` 的差异。
  - [`transcript.ts`](../../../../.references/pi/packages/ai/src/utils/transcript.ts)：核实 `normalizeContext`、`SystemMessage.toolsAdded`/`toolsRemoved` 形状。
  - [`cache-warming.ts`](../../../../.references/pi/packages/ai/src/cache-warming.ts)：直接复用 `isCacheWarmingReplayable` 与 `getCacheWarmingRequestOptions` 策略常量与选项构造。
- **Codex**（`ebd0765a`）：[`turn.rs`](../../../../.references/codex/codex-rs/core/src/session/turn.rs) — 轮次内稳定工具排序、环境增量注入与子会话上下文继承思路。
- **DSH**（`4b399c39`）：[`packages/llm/llm-pi-ai/src`](../../../../.references/dsh/packages/llm/llm-pi-ai/src) — 适配器边界隔离与 `pi-ai` `compat` 合并约束。
- **OpenCode**（`acce96c3`）：[`specs/v2/session.md`](../../../../.references/opencode/specs/v2/session.md) — 会话窗口与只追加事件边界。
- **new-api**（`6627f0e3`，AGPL-3.0，仅读行为未搬运代码）：[`relaykit/README.md`](../../../../.references/new-api/relaykit/README.md) — 确认跨协议转换会剥离 `cache_control`、缺少 Anthropic `thread` 字段，以及 `/v1/messages` 通过 `metadata.user_id` 做粘性路由。
- **CLIProxyAPI**（`dd543d09`）：[`internal/thinking`](../../../../.references/CLIProxyAPI/internal/thinking) — 核实上游思考配置与 `metadata.user_id` 粘性路由行为。

## 对当前版本的要求

无额外远期预留；所有协议字段、SQLite 迁移 `0005-cache-retention`、设置键 `sessions.cacheWarmingEnabled` 与桌面端展示均已在当前版本同步落盘。

## 曾考虑的替代方案

- **会话中途原地微压缩旧 `tool.result`**：落选。原地改写历史消息会直接破坏前序 KV Cache 前缀，反而放大每次请求的缓存重建费用；保留只追加历史并交由滞回图片淘汰与热前缀 `prefix_replay` 压缩处理。
- **默认开启 Gemini 显式 `cachedContent`**：落选。Gemini 2.5+/3+/4 已提供免费隐式缓存，而显式缓存不仅按小时收存储费，且新代模型与 Interactions API 不再依赖它。
- **在 OpenRouter / 网关上对 Gemini 模型注入内联 `cache_control`**：落选。Gemini 仅尊重最后一个断点，尾部逐轮打标会导致每步整段重写。
- **在非官方主机上默认放行 `cacheRetention: "long"` 或 `message-threads`**：落选。第三方兼容端点普遍拒绝 `prompt_cache_retention: "24h"`、`ttl: "1h"` 或 `thread` DTO，改为严格主机白名单 + 用户显式 `compat` 覆写。
- **默认开启空闲缓存保活（Cache Warming）**：落选。长空闲下盲目保活会产生额外账单，改为默认关闭（`false`）并附带 20K/短期、最多 2 次与冷缓存即止损 3 道硬护栏。

## 后果

- **收益**：消除多步工具链、Worktree、MCP 延迟加载、子 Agent 委派与 `prefix_replay` 压缩中的主要前缀抖动；在 Anthropic、OpenAI、OpenRouter、xAI 及兼容中转网关上自动启用安全路由与缓存标记；提供可落盘、可回看的缓存击穿归因，并用后台热预压缩缩短阈值压缩停顿。
- **代价与注意**：
  - 数据库 `models` 迁移至版本 5（不可自动降级回 `prompt_cache` 布尔列），零密钥导入导出 JSON 字段由 `promptCache` 变更为 `cacheRetention`（符合首个公开版本前不做向后兼容的原则）。
  - 选择 Anthropic `cacheRetention: "long"` 时 1h 缓存写入单价为 2× 基础输入（短期 5m 为 1.25×），界面已给出明确提示。
  - `cleanup_agent_worktree` 仍按当前会话是否存在 Worktree 子会话动态显隐（由现有契约测试约束），出现时经 `baselineOrder` 追加至尾部；在支持原生增量工具变更的模型上走内联增量消息。
  - 真实上游各厂商长对话命中率数值依赖真 API Key 实测，本轮仅通过单元测试、契约检查与假 `fetch` 校验线协议载荷。
