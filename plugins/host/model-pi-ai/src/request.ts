// From an adapter call to pi-ai's three inputs: the model description, the context and the options.

import { createHash } from "node:crypto";
import type {
  Api,
  ImageContent,
  AssistantMessage as PiAssistantMessage,
  Context as PiContext,
  Message as PiMessage,
  Model as PiModel,
  ToolResultMessage as PiToolResultMessage,
  Usage as PiUsage,
  SimpleStreamOptions,
  TextContent,
  ThinkingLevelMap,
  ToolCall,
} from "@earendil-works/pi-ai";
import type { JsonObject } from "@sokami/contracts";
import type { AdapterCall, AdapterEndpoint } from "@sokami/host-models";
import type {
  AssistantOutput,
  CacheRetention,
  ModelContentPart,
  ModelProtocol,
  ModelToolDefinition,
  SupportedReasoningLevel,
} from "@sokami/host-models/protocol";
import { bareModelId, type CatalogMatch, hostOf, mergeCompat, nativeLevel } from "./catalog.ts";
import { createPrefixFingerprinter, type ReplayData, readReplay } from "./replay.ts";

/** Sent as the key when neither a key nor an auth header is there: pi-ai refuses to send a request without one. */
export const NO_KEY = "no-key";

/** The `provider` of a model description for a draft that is not saved. */
export const UNSAVED_PROVIDER = "sokami";

/** What `stream()` answers when the key is an Anthropic OAuth token. */
export const OAUTH_REJECTED = "OAuth access tokens are not supported";

const LEVELS: readonly SupportedReasoningLevel[] = ["minimal", "low", "medium", "high", "xhigh", "max"];

/** Where the adapter reports a `replay` it had to discard. */
export interface AdapterLogger {
  warn(message: string, fields: JsonObject): void;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.entries(headers).some(([key, value]) => key.toLowerCase() === name && value.trim().length > 0);
}

/** Whether the custom headers authenticate the request, by the rule pi-ai itself applies to the protocol. */
export function hasAuthHeader(endpoint: Pick<AdapterEndpoint, "protocol" | "headers">): boolean {
  return (
    hasHeader(endpoint.headers, "authorization") ||
    hasHeader(endpoint.headers, "cf-aig-authorization") ||
    (endpoint.protocol === "anthropic-messages" && hasHeader(endpoint.headers, "x-api-key")) ||
    (endpoint.protocol === "google-generative-ai" && hasHeader(endpoint.headers, "x-goog-api-key"))
  );
}

/**
 * Whether pi-ai would treat the key as an OAuth token: it would then add an identity text to the system prompt
 * that no session event records.
 */
export function isOAuthKey(endpoint: Pick<AdapterEndpoint, "protocol" | "apiKey">): boolean {
  return endpoint.protocol === "anthropic-messages" && endpoint.apiKey?.includes("sk-ant-oat") === true;
}

const OPENROUTER_ANTHROPIC_RE = /^~?anthropic\//i;
const OPENROUTER_QWEN_RE = /^~?(?:qwen|alibaba\/qwen)/i;
const GATEWAY_GEMINI_RE = /^~?(?:google\/|gemini[.-])/i;

/** Stable, PII-free Anthropic `metadata.user_id` derived from a session cache key for gateway sticky routing. */
export function deriveAnthropicUserId(cacheKey: string): string {
  const cleaned = cacheKey.trim().replace(/[^a-zA-Z0-9_.:-]/g, "_");
  const prefixed = `sokami_session_${cleaned}`;
  return prefixed.length <= 128 ? prefixed : prefixed.slice(0, 128);
}

/** Splits a comma-separated `anthropic-beta` header value into trimmed non-empty feature tokens. */
export function splitBetaFeatures(raw: string): string[] {
  return raw
    .split(",")
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

/** Deduplicates and merges `anthropic-beta` feature lists while preserving registration order. */
export function mergeAnthropicBetaHeader(existing: string | null | undefined, extras: readonly string[]): string {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const push = (token: string): void => {
    const trimmed = token.trim();
    if (trimmed === "" || seen.has(trimmed)) return;
    seen.add(trimmed);
    ordered.push(trimmed);
  };
  if (typeof existing === "string") {
    for (const token of splitBetaFeatures(existing)) push(token);
  }
  for (const token of extras) push(token);
  return ordered.join(",");
}

/**
 * Extracts custom `anthropic-beta` tokens from configured headers and returns a copy without `anthropic-beta`
 * when non-empty so `pi-ai` still generates its automatic beta headers (merged back at fetch time).
 */
export function stripCustomAnthropicBetaHeader(headers: Record<string, string>): {
  headers: Record<string, string>;
  customBetas: string[];
  suppressAll: boolean;
} {
  let matched = false;
  let lastValue = "";
  const cleaned: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "anthropic-beta") {
      matched = true;
      lastValue = value;
      continue;
    }
    cleaned[key] = value;
  }
  if (!matched) return { headers, customBetas: [], suppressAll: false };
  const customBetas = splitBetaFeatures(lastValue);
  if (customBetas.length === 0) {
    // Preserve explicit empty `anthropic-beta` as full suppression intent.
    return { headers, customBetas: [], suppressAll: true };
  }
  return { headers: cleaned, customBetas, suppressAll: false };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function applyEphemeralCacheControlToChatMessage(message: Record<string, unknown>): boolean {
  const marker = { type: "ephemeral" };
  const content = message.content;
  if (typeof content === "string") {
    if (content.trim() === "") return false;
    message.content = [{ type: "text", text: content, cache_control: marker }];
    return true;
  }
  if (Array.isArray(content)) {
    for (let i = content.length - 1; i >= 0; i -= 1) {
      const part = content[i];
      if (isRecord(part) && part.type === "text" && typeof part.text === "string" && part.text.trim() !== "") {
        part.cache_control = marker;
        return true;
      }
    }
  }
  return false;
}

/**
 * Applies Qwen-compatible `cache_control` breakpoints (`system` + last non-empty text message, never `tools`,
 * matching Qwen's implicit tools+system caching behavior on OpenRouter). Mutates a shallow copy of the payload.
 */
export function applyQwenCacheControl(payload: unknown): unknown {
  if (!isRecord(payload)) return undefined;
  if (!Array.isArray(payload.messages) || payload.messages.length === 0) return undefined;
  const messages = payload.messages.map((item) =>
    isRecord(item)
      ? {
          ...item,
          ...(Array.isArray(item.content)
            ? { content: item.content.map((part) => (isRecord(part) ? { ...part } : part)) }
            : {}),
        }
      : item,
  );
  let changed = false;
  let systemIdx = -1;
  for (let i = 0; i < messages.length; i += 1) {
    const msg = messages[i];
    if (isRecord(msg) && (msg.role === "system" || msg.role === "developer")) {
      if (applyEphemeralCacheControlToChatMessage(msg)) {
        changed = true;
        systemIdx = i;
      }
      break;
    }
  }
  for (let i = messages.length - 1; i > systemIdx; i -= 1) {
    const msg = messages[i];
    if (isRecord(msg) && (msg.role === "user" || msg.role === "assistant" || msg.role === "tool")) {
      if (applyEphemeralCacheControlToChatMessage(msg)) {
        changed = true;
        break;
      }
    }
  }
  return changed ? { ...payload, messages } : undefined;
}

/** Audited first-party / gateway hosts proven to accept extended prompt cache retention TTLs (`1h` / `24h` / `30m`). */
export function isWhitelistedLongCacheHost(protocol: ModelProtocol, baseUrl: string, modelId: string): boolean {
  const host = hostOf(baseUrl);
  if (host === "api.anthropic.com") return protocol === "anthropic-messages";
  if (host === "api.openai.com") return protocol === "openai-responses" || protocol === "openai-completions";
  if (host === "openrouter.ai") {
    return (
      protocol === "anthropic-messages" && OPENROUTER_ANTHROPIC_RE.test(modelId) && !GATEWAY_GEMINI_RE.test(modelId)
    );
  }
  return false;
}

/** Derives safe host-aware caching defaults when `provider` is an opaque Sokami `mpr_*` ID. */
function applyHostCacheCompatDefaults(
  protocol: ModelProtocol,
  baseUrl: string,
  modelId: string,
  compat: Record<string, unknown> | undefined,
  cacheRetention: CacheRetention = "short",
): Record<string, unknown> | undefined {
  const host = hostOf(baseUrl);
  const next: Record<string, unknown> = { ...(compat ?? {}) };
  let mutated = false;
  const setDefault = (key: string, value: unknown): void => {
    if (next[key] === undefined) {
      next[key] = value;
      mutated = true;
    }
  };
  if (host === "openrouter.ai") {
    if (protocol === "openai-completions" || protocol === "anthropic-messages") {
      setDefault("sendSessionAffinityHeaders", true);
      setDefault("sessionAffinityFormat", "openrouter");
    } else if (protocol === "openai-responses") {
      setDefault("sessionAffinityFormat", "openrouter");
    }
    if (
      protocol === "openai-completions" &&
      OPENROUTER_ANTHROPIC_RE.test(modelId) &&
      !GATEWAY_GEMINI_RE.test(modelId)
    ) {
      setDefault("cacheControlFormat", "anthropic");
    }
  }
  // `pi-ai@1.5.2` defaults `supportsLongCacheRetention` to `true` on all URLs; block non-whitelisted hosts
  // from leaking `prompt_cache_retention: "24h"` / `ttl: "1h"` unless explicitly enabled in user `compat`.
  if (cacheRetention === "long" && !isWhitelistedLongCacheHost(protocol, baseUrl, modelId)) {
    setDefault("supportsLongCacheRetention", false);
  }
  if (!mutated) return compat;
  return Object.keys(next).length === 0 ? undefined : next;
}

/** Whether the resolved protocol + compat flags support native mid-conversation incremental tool deltas. */
export function supportsNativeToolTimeline(
  protocol: ModelProtocol,
  compat: Record<string, unknown> | undefined,
): boolean {
  if (compat?.supportsMidConvoSystemMessages !== true) return false;
  if (protocol === "anthropic-messages") return compat.supportsMidConvoToolChanges === true;
  if (protocol === "openai-responses") return compat.supportsAdditionalTools === true;
  if (protocol === "openai-completions") return compat.supportsMidConvoToolAdditions === true;
  return false;
}

function serializedTool(tool: ModelToolDefinition): string {
  return JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters });
}

/** Diffs two consecutive tool snapshots; a changed definition appears in both `toolsRemoved` and `toolsAdded`. */
export function diffToolDefinitions(
  previous: readonly ModelToolDefinition[],
  current: readonly ModelToolDefinition[],
): {
  toolsAdded: Array<{ name: string; description: string; parameters: JsonObject }>;
  toolsRemoved: Array<{ name: string }>;
} {
  const prevMap = new Map<string, string>();
  for (const tool of previous) prevMap.set(tool.name, serializedTool(tool));
  const curMap = new Map<string, string>();
  for (const tool of current) curMap.set(tool.name, serializedTool(tool));
  const toolsAdded: Array<{ name: string; description: string; parameters: JsonObject }> = [];
  for (const tool of current) {
    if (prevMap.get(tool.name) !== curMap.get(tool.name)) {
      toolsAdded.push({ name: tool.name, description: tool.description, parameters: tool.parameters });
    }
  }
  const toolsRemoved: Array<{ name: string }> = [];
  for (const tool of previous) {
    if (curMap.get(tool.name) !== prevMap.get(tool.name)) {
      toolsRemoved.push({ name: tool.name });
    }
  }
  return { toolsAdded, toolsRemoved };
}

/**
 * Ensures Anthropic `cache_control` TTLs are monotonically non-increasing across `tools -> system -> messages`
 * (`1h` can never follow a `5m`/bare ephemeral breakpoint). Returns a cloned payload only when modified.
 */
export function enforceAnthropicMonotonicTtl(payload: unknown): unknown {
  if (!isRecord(payload)) return undefined;
  let sawShort = false;
  let changed = false;

  const sanitizeBlock = (item: unknown): unknown => {
    if (!isRecord(item) || !isRecord(item.cache_control)) return item;
    const ccRec = item.cache_control;
    if (ccRec.type !== "ephemeral") return item;
    if (ccRec.ttl === "1h") {
      if (sawShort) {
        const { ttl: _dropped, ...restCc } = ccRec;
        changed = true;
        return { ...item, cache_control: restCc };
      }
      return item;
    }
    sawShort = true;
    return item;
  };

  const tools = Array.isArray(payload.tools) ? payload.tools.map(sanitizeBlock) : payload.tools;
  const system = Array.isArray(payload.system) ? payload.system.map(sanitizeBlock) : payload.system;
  const messages = Array.isArray(payload.messages)
    ? payload.messages.map((msg) => {
        if (!isRecord(msg) || !Array.isArray(msg.content)) return msg;
        let msgChanged = false;
        const content = msg.content.map((block) => {
          const next = sanitizeBlock(block);
          if (next !== block) msgChanged = true;
          return next;
        });
        return msgChanged ? { ...msg, content } : msg;
      })
    : payload.messages;

  if (!changed) return undefined;
  return {
    ...payload,
    ...(tools === undefined ? {} : { tools }),
    ...(system === undefined ? {} : { system }),
    ...(messages === undefined ? {} : { messages }),
  };
}

/**
 * Ensures replayed OpenAI Responses `function_call` items carry `status: "completed"` when omitted
 * (matching `pi-ai` upstream fix for stable prefix hashing & strict Responses gateways).
 */
export function ensureResponsesFunctionCallStatus(payload: unknown): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.input)) return undefined;
  let changed = false;
  const input = payload.input.map((item) => {
    if (
      isRecord(item) &&
      (item.type === "function_call" || item.type === "custom_tool_call") &&
      item.status === undefined
    ) {
      changed = true;
      return { ...item, status: "completed" };
    }
    return item;
  });
  return changed ? { ...payload, input } : undefined;
}

/** Whether `model` on `baseUrl` should receive Qwen-style (`system` + tail, no `tools`) `cache_control`. */
function shouldApplyQwenCacheControl(
  protocol: ModelProtocol,
  baseUrl: string,
  modelId: string,
  compat: Record<string, unknown> | undefined,
): boolean {
  if (protocol !== "openai-completions") return false;
  if (compat?.cacheControlFormat !== undefined) return false;
  if (GATEWAY_GEMINI_RE.test(modelId)) return false;
  return hostOf(baseUrl) === "openrouter.ai" && OPENROUTER_QWEN_RE.test(modelId);
}

/** Strips unmatched UTF-16 surrogate halves (matching `pi-ai`'s `sanitizeSurrogates`). */
function sanitizeLoneSurrogates(text: string): string {
  return text.replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "");
}

const STATIC_BOOTSTRAP_REMINDER_RE =
  /^<system-reminder\s+source="(?:project-rules|skills-catalog|memory-index|mcp-catalog|environment-shell)">/;

function hasMessageThreadsCap(payload: Record<string, unknown>): boolean {
  if (payload.thread !== undefined) return true;
  return Array.isArray(payload.betas) && payload.betas.includes("message-threads-2026-08-12");
}

/** Counts total `cache_control` breakpoints currently present across Anthropic `tools`, `system`, and `messages`. */
export function countAnthropicCacheBreakpoints(payload: unknown): number {
  if (!isRecord(payload)) return 0;
  let count = 0;
  if (Array.isArray(payload.tools)) {
    for (const tool of payload.tools) {
      if (isRecord(tool) && tool.cache_control !== undefined) count += 1;
    }
  }
  if (Array.isArray(payload.system)) {
    for (const block of payload.system) {
      if (isRecord(block) && block.cache_control !== undefined) count += 1;
    }
  }
  if (Array.isArray(payload.messages)) {
    for (const msg of payload.messages) {
      if (!isRecord(msg) || !Array.isArray(msg.content)) continue;
      for (const block of msg.content) {
        if (isRecord(block) && block.cache_control !== undefined) count += 1;
      }
    }
  }
  return count;
}

/**
 * Places a `cache_control` breakpoint on the last contiguous static bootstrap context block
 * (`project-rules`, `skills-catalog`, `memory-index`, `mcp-catalog`, `environment-shell`) inside the leading
 * user turn so cross-session/worktree/fresh-subagent/post-compaction prefixes reuse the cached 5k-25k token catalog
 * while respecting Anthropic's 4-breakpoint limit (or 3 when `message-threads-2026-08-12` is active) — F-P1-86.
 */
export function applyAnthropicStaticBootstrapBreakpoint(payload: unknown): unknown {
  if (!isRecord(payload) || !Array.isArray(payload.messages) || payload.messages.length === 0) return undefined;
  const maxBreakpoints = hasMessageThreadsCap(payload) ? 3 : 4;
  if (countAnthropicCacheBreakpoints(payload) >= maxBreakpoints) return undefined;

  let targetMsgIdx = -1;
  let targetBlockIdx = -1;
  let alreadyCached = false;

  outer: for (let m = 0; m < payload.messages.length; m += 1) {
    const msg = payload.messages[m];
    if (!isRecord(msg) || msg.role !== "user") break;
    if (typeof msg.content === "string") {
      if (STATIC_BOOTSTRAP_REMINDER_RE.test(msg.content)) {
        targetMsgIdx = m;
        targetBlockIdx = -1;
        alreadyCached = false;
        continue;
      }
      break;
    }
    if (!Array.isArray(msg.content)) break;
    for (let b = 0; b < msg.content.length; b += 1) {
      const block = msg.content[b];
      if (
        isRecord(block) &&
        block.type === "text" &&
        typeof block.text === "string" &&
        STATIC_BOOTSTRAP_REMINDER_RE.test(block.text)
      ) {
        targetMsgIdx = m;
        targetBlockIdx = b;
        alreadyCached = block.cache_control !== undefined;
      } else {
        break outer;
      }
    }
  }

  if (targetMsgIdx === -1 || alreadyCached) return undefined;

  // Inherit `cache_control` shape (e.g. `{ type: "ephemeral", ttl: "1h" }`) from `system[0]` when present.
  let cc: unknown = { type: "ephemeral" };
  if (Array.isArray(payload.system) && isRecord(payload.system[0]) && payload.system[0].cache_control !== undefined) {
    cc = payload.system[0].cache_control;
  }

  const targetMsg = payload.messages[targetMsgIdx];
  if (!isRecord(targetMsg)) return undefined;
  const nextMessages = [...payload.messages];
  if (targetBlockIdx === -1 && typeof targetMsg.content === "string") {
    nextMessages[targetMsgIdx] = {
      ...targetMsg,
      content: [{ type: "text", text: targetMsg.content, cache_control: cc }],
    };
  } else if (Array.isArray(targetMsg.content)) {
    const targetBlock = targetMsg.content[targetBlockIdx];
    if (!isRecord(targetBlock)) return undefined;
    const nextContent = [...targetMsg.content];
    nextContent[targetBlockIdx] = { ...targetBlock, cache_control: cc };
    nextMessages[targetMsgIdx] = { ...targetMsg, content: nextContent };
  } else {
    return undefined;
  }
  return { ...payload, messages: nextMessages };
}

/**
 * Splits a single Anthropic `system` text block into two cached blocks (`global` + `project/preset`) when
 * `systemParts` has ≥ 2 non-empty segments and message-threads is absent (keeping total breakpoints ≤ 4:
 * `tools` + `system[0]` + `system[1]` + `messages[tail]`).
 */
export function applyAnthropicDualSystemBreakpoints(payload: unknown, systemParts: readonly string[]): unknown {
  const nonEmpty = systemParts.map((part) => sanitizeLoneSurrogates(part).trim()).filter((part) => part !== "");
  if (nonEmpty.length < 2 || !isRecord(payload)) return undefined;
  // Anthropic message-threads reserves 1 of the 4 cache breakpoints server-side (client cap drops to 3).
  if (hasMessageThreadsCap(payload)) return undefined;
  if (countAnthropicCacheBreakpoints(payload) >= 4) return undefined;
  if (!Array.isArray(payload.system) || payload.system.length !== 1) return undefined;
  const single = payload.system[0];
  if (!isRecord(single) || single.type !== "text") return undefined;
  const cc = single.cache_control;
  const first = nonEmpty[0];
  const rest = nonEmpty.slice(1).join("\n\n");
  if (first === undefined || rest === "") return undefined;
  const ccPart = cc === undefined ? {} : { cache_control: cc };
  return {
    ...payload,
    system: [
      { type: "text", text: first, ...ccPart },
      { type: "text", text: rest, ...ccPart },
    ],
  };
}

/** The provider name of the model description: the provider's id, so that none of pi-ai's by-name handling applies. */
export function providerName(endpoint: Pick<AdapterEndpoint, "providerId">): string {
  return endpoint.providerId ?? UNSAVED_PROVIDER;
}

/** Extracts the integer major version for `gemini-<N>...` model IDs, or `undefined` when not matched. */
function geminiMajorVersion(modelId: string): number | undefined {
  const bare = bareModelId(modelId);
  const match = /^gemini-(\d+)(?:[.-]|$)/.exec(bare);
  if (match?.[1] === undefined) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Whether a Google Gemini model uses `thinkingLevel` rather than numeric `thinkingBudget` (matches pi-ai). */
export function usesGoogleThinkingLevelModel(modelId: string): boolean {
  const bare = bareModelId(modelId);
  const major = geminiMajorVersion(bare);
  if (major !== undefined && major >= 3) return true;
  return (
    bare === "gemini-flash-latest" ||
    bare === "gemini-flash-lite-latest" ||
    bare === "gemini-pro-latest" ||
    bare.startsWith("gemma-4-") ||
    bare.startsWith("gemini-robotics-er-2")
  );
}

/** Google models that reject `thinkingBudget: 0` with HTTP 400 because thinking mode is mandatory. */
function isGoogleMandatoryBudgetThinkingModel(modelId: string): boolean {
  const bare = bareModelId(modelId);
  return bare === "gemini-2.5-pro" || bare.startsWith("gemini-2.5-pro-") || bare.startsWith("deep-research-");
}

/** Whether the target Google model enforces `thoughtSignature` on historical `functionCall` parts. */
function requiresGoogleThoughtSignature(protocol: ModelProtocol, modelId: string): boolean {
  if (protocol !== "google-generative-ai") return false;
  const bare = bareModelId(modelId);
  const major = geminiMajorVersion(bare);
  if (major !== undefined && major >= 3) return true;
  return bare === "gemini-flash-latest" || bare === "gemini-flash-lite-latest" || bare === "gemini-pro-latest";
}

function summarizeToolArgs(args: JsonObject): string {
  try {
    const raw = JSON.stringify(args);
    return raw.length > 500 ? `${raw.slice(0, 500)}…` : raw;
  } catch {
    return "{}";
  }
}

/**
 * pi-ai's model description for this call, made from the saved configuration. Configured thinking levels are
 * spelled out explicitly so pi-ai never shifts levels unexpectedly; `off` preserves `undefined` when the
 * catalogue allows disabling thinking via the protocol's default mechanism (e.g. Anthropic/DeepSeek `{ type: "disabled" }`).
 */
export function buildModel(call: AdapterCall, match: CatalogMatch | undefined): PiModel<Api> {
  const { endpoint, model, request } = call;
  const isGoogle = endpoint.protocol === "google-generative-ai";
  const offParam = model.reasoningOffParam;
  const catalogOff = match?.entry.thinkingLevelMap?.off;
  const omitGoogleThinkingConfig =
    isGoogle &&
    request.reasoning === "off" &&
    (offParam === "" ||
      ((offParam === undefined || offParam === null) && isGoogleMandatoryBudgetThinkingModel(model.modelId)) ||
      (typeof offParam === "string" &&
        usesGoogleThinkingLevelModel(model.modelId) &&
        (offParam.toLowerCase() === "off" || offParam.toLowerCase() === "none")));

  const rawCompat = mergeCompat(match, endpoint.compat, {
    targetProtocol: endpoint.protocol,
    ...(endpoint.providerProtocol === undefined ? {} : { sourceProtocol: endpoint.providerProtocol }),
    ...(endpoint.modelCompat === undefined ? {} : { modelCompat: endpoint.modelCompat }),
  });
  const cacheRetention: CacheRetention = endpoint.cacheRetention ?? "short";
  const compat = applyHostCacheCompatDefaults(
    endpoint.protocol,
    endpoint.baseUrl,
    model.modelId,
    rawCompat,
    cacheRetention,
  );

  let offValue: string | null | undefined;
  if (offParam === undefined || offParam === null) {
    if (catalogOff === null) {
      offValue = null;
    } else if (typeof catalogOff === "string" && (match?.kind === "host" || catalogOff !== "none")) {
      offValue = catalogOff;
    } else if (isGoogle && isGoogleMandatoryBudgetThinkingModel(model.modelId)) {
      offValue = null;
    } else if (
      match !== undefined ||
      compat?.thinkingFormat === "deepseek" ||
      compat?.thinkingFormat === "openrouter" ||
      compat?.thinkingFormat === "string-thinking"
    ) {
      // Preserve catalogue/format default (`undefined`) so pi-ai emits native disable markers
      // (e.g. Anthropic/DeepSeek `{ type: "disabled" }`, OpenRouter `{ effort: "none" }`).
      offValue = undefined;
    } else {
      // Unknown custom model without explicit off parameter or thinkingFormat: omit thinking params conservatively.
      offValue = null;
    }
  } else if (offParam === "") {
    offValue = null;
  } else if (
    isGoogle &&
    usesGoogleThinkingLevelModel(model.modelId) &&
    (offParam.toLowerCase() === "off" || offParam.toLowerCase() === "none")
  ) {
    offValue = null;
  } else {
    offValue = offParam;
  }

  const thinkingLevelMap: ThinkingLevelMap = offValue === undefined ? {} : { off: offValue };
  for (const level of LEVELS) {
    if (!model.reasoningLevels.includes(level)) {
      thinkingLevelMap[level] = null;
      continue;
    }
    const own = endpoint.protocol === "anthropic-messages" && level === "minimal" ? "low" : level;
    thinkingLevelMap[level] = nativeLevel(match, level) ?? own;
  }
  const description: PiModel<Api> = {
    id: model.modelId,
    name: model.modelId,
    api: endpoint.protocol,
    provider: providerName(endpoint),
    baseUrl: endpoint.baseUrl,
    reasoning: omitGoogleThinkingConfig ? false : model.reasoningLevels.length > 0,
    thinkingLevelMap,
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxOutputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  if (
    endpoint.protocol === "openai-completions" &&
    typeof offValue === "string" &&
    model.reasoningLevels.length > 0 &&
    compat?.supportsReasoningEffort !== false &&
    compat?.thinkingFormat === undefined
  ) {
    description.compat = { ...compat, supportsReasoningEffort: true };
  } else if (compat !== undefined) {
    description.compat = compat;
  }
  return description;
}

/** The options of the call. Everything pi-ai would otherwise read from the environment is given explicitly. */
export function buildOptions(
  call: AdapterCall,
  signal: AbortSignal,
  fetch: typeof globalThis.fetch | undefined,
  extra?: { compat?: Record<string, unknown> | undefined },
): SimpleStreamOptions {
  const { endpoint, model, request } = call;
  const requestedRetention: CacheRetention = endpoint.cacheRetention ?? "short";
  const cacheEnabled = requestedRetention !== "none";
  const cacheKey = cacheEnabled && typeof request.cacheKey === "string" ? request.cacheKey.trim() : "";
  const effectiveCompat =
    extra?.compat ??
    applyHostCacheCompatDefaults(
      endpoint.protocol,
      endpoint.baseUrl,
      model.modelId,
      mergeCompat(undefined, endpoint.compat, {
        targetProtocol: endpoint.protocol,
        ...(endpoint.providerProtocol === undefined ? {} : { sourceProtocol: endpoint.providerProtocol }),
        ...(endpoint.modelCompat === undefined ? {} : { modelCompat: endpoint.modelCompat }),
      }),
      requestedRetention,
    );
  const allowLongRetention =
    requestedRetention === "long" &&
    (effectiveCompat?.supportsLongCacheRetention === true ||
      (effectiveCompat?.supportsLongCacheRetention !== false &&
        isWhitelistedLongCacheHost(endpoint.protocol, endpoint.baseUrl, model.modelId)));
  const effectiveRetention: CacheRetention = !cacheEnabled ? "none" : allowLongRetention ? "long" : "short";

  let requestHeaders =
    endpoint.protocol === "anthropic-messages"
      ? stripCustomAnthropicBetaHeader(endpoint.headers).headers
      : endpoint.headers;

  if (cacheKey !== "" && hostOf(endpoint.baseUrl) === "api.x.ai" && !hasHeader(requestHeaders, "x-grok-conv-id")) {
    requestHeaders = { ...requestHeaders, "x-grok-conv-id": cacheKey };
  }

  const options: SimpleStreamOptions = {
    headers: requestHeaders,
    signal,
    maxRetries: 0,
    maxTokens: request.maxOutputTokens ?? model.maxOutputTokens,
    cacheRetention: effectiveRetention,
  };
  if (cacheKey !== "") {
    options.sessionId = cacheKey;
    if (endpoint.protocol === "anthropic-messages" && effectiveCompat?.sendMetadataUserId !== false) {
      options.metadata = { user_id: deriveAnthropicUserId(cacheKey) };
    }
  }
  const systemParts = request.systemParts;
  const needsAnthropicBootstrapCache = cacheEnabled && endpoint.protocol === "anthropic-messages";
  const needsDualSystem =
    cacheEnabled &&
    endpoint.protocol === "anthropic-messages" &&
    effectiveCompat?.supportsMessageThreads !== true &&
    !isOAuthKey(endpoint) &&
    systemParts !== undefined &&
    systemParts.filter((part) => part.trim() !== "").length >= 2;
  const needsMonotonicTtl = effectiveRetention === "long" && endpoint.protocol === "anthropic-messages";
  const needsResponsesStatus = endpoint.protocol === "openai-responses";
  const needsQwenCache =
    cacheEnabled && shouldApplyQwenCacheControl(endpoint.protocol, endpoint.baseUrl, model.modelId, effectiveCompat);
  if (needsAnthropicBootstrapCache || needsDualSystem || needsMonotonicTtl) {
    options.onPayload = (payload) => {
      let current = payload;
      let modified = false;
      // F-P1-86: Prefer spending the 4th Anthropic cache breakpoint on the 5k-25k token static bootstrap user block
      // (tools + system + static_bootstrap[last] + messages[tail] = 4/4, or capped at 3 when message-threads is active).
      if (needsAnthropicBootstrapCache) {
        const withBootstrap = applyAnthropicStaticBootstrapBreakpoint(current);
        if (withBootstrap !== undefined) {
          current = withBootstrap;
          modified = true;
        }
      }
      if (needsDualSystem && systemParts !== undefined) {
        const next = applyAnthropicDualSystemBreakpoints(current, systemParts);
        if (next !== undefined) {
          current = next;
          modified = true;
        }
      }
      if (needsMonotonicTtl) {
        const next = enforceAnthropicMonotonicTtl(current);
        if (next !== undefined) {
          current = next;
          modified = true;
        }
      }
      return modified ? current : undefined;
    };
  } else if (needsResponsesStatus) {
    options.onPayload = (payload) => ensureResponsesFunctionCallStatus(payload);
  } else if (needsQwenCache) {
    options.onPayload = (payload) => applyQwenCacheControl(payload);
  }
  if (fetch !== undefined) options.fetch = fetch;
  if (endpoint.apiKey !== undefined) options.apiKey = endpoint.apiKey;
  else if (endpoint.protocol === "google-generative-ai" || !hasAuthHeader(endpoint)) options.apiKey = NO_KEY;
  if (request.reasoning !== "off") options.reasoning = request.reasoning;
  // Never transmit `toolChoice` when `tools` is absent/empty (OpenAI/Anthropic/Gemini return HTTP 400).
  if (request.toolChoice !== undefined && request.tools !== undefined && request.tools.length > 0) {
    options.toolChoice = request.toolChoice;
  }
  if (request.temperature !== undefined) options.temperature = request.temperature;
  return options;
}

const NO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

const FOREIGN_ORIGIN: Pick<PiAssistantMessage, "api" | "provider" | "model"> = {
  api: "sokami-foreign",
  provider: "sokami-foreign",
  model: "sokami-foreign",
};

function isBlank(text: string): boolean {
  return text.trim().length === 0;
}

function toPiContentParts(parts: readonly ModelContentPart[]): (TextContent | ImageContent)[] {
  return parts.map((part): TextContent | ImageContent =>
    part.type === "text"
      ? { type: "text", text: part.text }
      : { type: "image", mimeType: part.mimeType, data: part.data },
  );
}

/**
 * Deterministically normalizes a foreign `toolCallId` to satisfy the target protocol's length and character
 * constraints (OpenAI Completions: <=40 chars; Anthropic/Gemini/Responses: <=64 chars `[a-zA-Z0-9_-]`),
 * preserving uniqueness via a short SHA-256 suffix whenever sanitization or truncation occurs.
 */
export function normalizeForeignToolCallId(rawId: string, protocol: ModelProtocol): string {
  const maxLen = protocol === "openai-completions" ? 40 : 64;
  const sanitized = rawId.replace(/[^a-zA-Z0-9_-]/g, "_");
  if (sanitized !== "" && sanitized === rawId && sanitized.length <= maxLen) {
    return rawId;
  }
  const hash = createHash("sha256").update(rawId, "utf8").digest("hex").slice(0, 10);
  const prefix = (sanitized === "" ? "call" : sanitized).slice(0, Math.max(1, maxLen - 11));
  return `${prefix}_${hash}`;
}

function buildToolResultContent(
  parts: readonly ModelContentPart[],
  isError: boolean,
  protocol: ModelProtocol,
): (TextContent | ImageContent)[] {
  const converted = toPiContentParts(parts);
  if (!isError || (protocol !== "openai-completions" && protocol !== "openai-responses")) {
    return converted.length > 0 ? converted : [{ type: "text", text: "" }];
  }
  const firstTextIndex = converted.findIndex((part) => part.type === "text");
  if (firstTextIndex === -1) {
    return [{ type: "text", text: "[Tool Error]" }, ...converted];
  }
  const first = converted[firstTextIndex];
  if (first?.type === "text" && !/^(?:\[Tool Error\]|Error:)/i.test(first.text.trimStart())) {
    converted[firstTextIndex] = { type: "text", text: `[Tool Error]\n${first.text}` };
  }
  return converted;
}

/** The content of an assistant message restored with its native details. */
function restoredContent(
  output: AssistantOutput,
  data: ReplayData,
  options: { keepThinking: boolean; requireSignature: boolean },
): PiAssistantMessage["content"] {
  const content: PiAssistantMessage["content"] = [];
  output.blocks.forEach((block, index) => {
    const native = data.blocks[index];
    if (block.type === "text") {
      const signature = native?.type === "text" ? native.signature : undefined;
      if (isBlank(block.text) && signature === undefined) return;
      content.push(
        signature === undefined
          ? { type: "text", text: block.text }
          : { type: "text", text: block.text, textSignature: signature },
      );
      return;
    }
    if (block.type === "toolCall") {
      if (block.id === "" || block.name === "") return;
      const call: ToolCall = {
        type: "toolCall",
        id: block.id,
        name: block.name,
        arguments: block.arguments,
      };
      if (native?.type === "toolCall") {
        if (native.thoughtSignature !== undefined) call.thoughtSignature = native.thoughtSignature;
        if (native.namespace !== undefined) call.namespace = native.namespace;
      }
      if (block.argumentsError !== undefined) call.argumentsError = block.argumentsError;
      content.push(call);
      return;
    }
    if (!options.keepThinking || native?.type !== "thinking") return;
    if (native.signature === undefined && options.requireSignature) return;
    const thinking: PiAssistantMessage["content"][number] = { type: "thinking", thinking: block.text };
    if (native.signature !== undefined) thinking.thinkingSignature = native.signature;
    if (native.redacted === true) thinking.redacted = true;
    content.push(thinking);
  });
  return content;
}

/**
 * pi-ai's context for the call. An assistant message is restored from its `replay` when that was produced by
 * this adapter for the same provider, model, protocol and base URL; otherwise only its text and tool calls go in
 * under a foreign sentinel origin with deterministically normalized tool call IDs.
 */
export function buildContext(call: AdapterCall, description: PiModel<Api>, logger: AdapterLogger): PiContext {
  const { endpoint, model, request } = call;
  const messages: PiMessage[] = [];
  const normalizedIdMap = new Map<string, string>();
  const activeToolCallIds = new Set<string>();
  const downgradedForeignToolCallIds = new Set<string>();
  const downgradeForeignToolsToText = requiresGoogleThoughtSignature(endpoint.protocol, model.modelId);
  const anthropicProtocol = endpoint.protocol === "anthropic-messages";
  const prefixTracker = anthropicProtocol ? createPrefixFingerprinter(request.system) : undefined;
  let lastUserIndex = -1;
  for (let i = request.messages.length - 1; i >= 0; i -= 1) {
    if (request.messages[i]?.role === "user") {
      lastUserIndex = i;
      break;
    }
  }

  const timeline =
    request.toolTimeline !== undefined &&
    request.toolTimeline.length >= 2 &&
    (request.toolTimeline[0]?.tools.length ?? 0) > 0 &&
    supportsNativeToolTimeline(endpoint.protocol, description.compat as Record<string, unknown> | undefined)
      ? request.toolTimeline
      : undefined;
  let timelineCursor = 1;
  let activeTools: readonly ModelToolDefinition[] | undefined =
    timeline !== undefined ? timeline[0]?.tools : request.tools;
  const flushToolDeltasBefore = (index: number): void => {
    if (timeline === undefined) return;
    while (timelineCursor < timeline.length) {
      const entry = timeline[timelineCursor];
      if (entry === undefined || entry.beforeMessageIndex > index) break;
      const diff = diffToolDefinitions(activeTools ?? [], entry.tools);
      if (diff.toolsAdded.length > 0 || diff.toolsRemoved.length > 0) {
        messages.push({
          role: "system",
          content: "",
          ...(diff.toolsAdded.length > 0 ? { toolsAdded: diff.toolsAdded } : {}),
          ...(diff.toolsRemoved.length > 0 ? { toolsRemoved: diff.toolsRemoved } : {}),
          timestamp: 0,
        });
      }
      activeTools = entry.tools;
      timelineCursor += 1;
    }
  };

  request.messages.forEach((message, messageIndex) => {
    flushToolDeltasBefore(messageIndex);
    if (message.role === "user") {
      if (message.images !== undefined && message.images.length > 0) {
        const content: (TextContent | ImageContent)[] = [];
        if (message.text !== "") content.push({ type: "text", text: message.text });
        for (const image of message.images) {
          content.push({ type: "image", mimeType: image.mimeType, data: image.data });
        }
        messages.push({ role: "user", content, timestamp: 0 });
      } else {
        messages.push({ role: "user", content: message.text, timestamp: 0 });
      }
      prefixTracker?.push(message);
      return;
    }
    if (message.role === "toolResult") {
      prefixTracker?.push(message);
      if (downgradedForeignToolCallIds.has(message.toolCallId)) {
        downgradedForeignToolCallIds.delete(message.toolCallId);
        const parts = toPiContentParts(message.content);
        const textParts = parts
          .filter((p): p is TextContent => p.type === "text")
          .map((p) => p.text)
          .join("\n");
        const imageParts = model.input.includes("image")
          ? parts.filter((p): p is ImageContent => p.type === "image")
          : [];
        const label = `[Previous tool result: ${message.toolName}${message.isError ? " (error)" : ""}]`;
        const summary = textParts === "" ? label : `${label}\n${textParts}`;
        if (imageParts.length > 0) {
          messages.push({ role: "user", content: [{ type: "text", text: summary }, ...imageParts], timestamp: 0 });
        } else {
          messages.push({ role: "user", content: summary, timestamp: 0 });
        }
        return;
      }
      const mappedId = normalizedIdMap.get(message.toolCallId) ?? message.toolCallId;
      // Drop orphaned tool results whose owning assistant toolCall was stripped or absent.
      if (!activeToolCallIds.has(mappedId)) return;
      const toolResult: PiToolResultMessage = {
        role: "toolResult",
        toolCallId: mappedId,
        toolName: message.toolName,
        content: buildToolResultContent(message.content, message.isError, endpoint.protocol),
        isError: message.isError,
        timestamp: 0,
        ...(message.durationMs === undefined ? {} : { durationMs: message.durationMs }),
      };
      messages.push(toolResult);
      return;
    }

    const currentPrefixDigest = prefixTracker?.digest();
    prefixTracker?.push(message);
    const { output, source } = message;
    // Strip partial/corrupted toolCalls from interrupted, failed, or truncated outputs so pi-ai never replays open toolUse!
    const includeToolCalls = output.outcome === "completed";
    let content: PiAssistantMessage["content"] | undefined;
    let responseId: string | undefined;
    let sameNative = false;
    const read = readReplay(output);
    if (read.type === "unreadable") {
      logger.warn("replay discarded", { reason: read.reason, messageIndex });
    } else if (
      read.type === "ok" &&
      includeToolCalls &&
      source.providerId === endpoint.providerId &&
      source.modelId === model.modelId &&
      read.data.protocol === endpoint.protocol &&
      read.data.baseUrl === endpoint.baseUrl
    ) {
      sameNative = true;
      const samePrefix = !anthropicProtocol || read.data.prefix === currentPrefixDigest;
      // F-P1-17: Never strip Anthropic signed thinking blocks from an in-progress open tool-use chain
      // after the latest user message (Anthropic requires signed thinking on open tool_use turns, else HTTP 400).
      const inOpenToolLoop =
        anthropicProtocol &&
        messageIndex > lastUserIndex &&
        output.blocks.some((block) => block.type === "toolCall" && block.id !== "" && block.name !== "");
      content = restoredContent(output, read.data, {
        keepThinking: samePrefix || inOpenToolLoop,
        requireSignature: anthropicProtocol,
      });
      responseId = read.data.responseId;
    }
    content ??= output.blocks.flatMap((block): PiAssistantMessage["content"] => {
      if (block.type === "text" && !isBlank(block.text)) return [{ type: "text", text: block.text }];
      if (block.type === "toolCall" && includeToolCalls && block.id !== "" && block.name !== "") {
        // Gemini 3+ strictly requires encrypted `thoughtSignature` on replayed `functionCall` parts.
        // Cross-model / cross-protocol tool calls lack a valid signature for the target model, so
        // serialize them (and their paired `toolResult`s) as plain-text context to prevent HTTP 400.
        if (downgradeForeignToolsToText) {
          downgradedForeignToolCallIds.add(block.id);
          return [{ type: "text", text: `[Previous tool call: ${block.name}(${summarizeToolArgs(block.arguments)})]` }];
        }
        const normalizedId = normalizeForeignToolCallId(block.id, endpoint.protocol);
        normalizedIdMap.set(block.id, normalizedId);
        return [
          {
            type: "toolCall",
            id: normalizedId,
            name: block.name,
            arguments: block.arguments,
            ...(block.argumentsError === undefined ? {} : { argumentsError: block.argumentsError }),
          },
        ];
      }
      return [];
    });

    if (!content.some((block) => block.type === "text" || block.type === "toolCall")) return;
    let hasToolCall = false;
    for (const block of content) {
      if (block.type === "toolCall") {
        hasToolCall = true;
        activeToolCallIds.add(block.id);
        downgradedForeignToolCallIds.delete(block.id);
      }
    }
    const origin = sameNative
      ? { api: description.api, provider: description.provider, model: description.id }
      : FOREIGN_ORIGIN;
    const restored: PiAssistantMessage = {
      role: "assistant",
      content,
      ...origin,
      usage: NO_USAGE,
      stopReason: hasToolCall ? "toolUse" : "stop",
      timestamp: 0,
    };
    if (responseId !== undefined) restored.responseId = responseId;
    messages.push(restored);
  });

  flushToolDeltasBefore(request.messages.length);

  const context: PiContext = request.system === "" ? { messages } : { systemPrompt: request.system, messages };
  const leadingTools = timeline !== undefined ? timeline[0]?.tools : request.tools;
  if (leadingTools !== undefined && leadingTools.length > 0) {
    context.tools = leadingTools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
  return context;
}
