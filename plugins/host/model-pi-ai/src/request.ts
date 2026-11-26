// From an adapter call to pi-ai's three inputs: the model description, the context and the options.

import type {
  Api,
  AssistantMessage as PiAssistantMessage,
  Context as PiContext,
  Message as PiMessage,
  Model as PiModel,
  Usage as PiUsage,
  SimpleStreamOptions,
  ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import type { JsonObject } from "@sokami/contracts";
import type { AdapterCall, AdapterEndpoint } from "@sokami/host-models";
import type { AssistantOutput, SupportedReasoningLevel } from "@sokami/host-models/protocol";
import { type CatalogMatch, mergeCompat, nativeLevel } from "./catalog.ts";
import { prefixFingerprint, type ReplayData, readReplay } from "./replay.ts";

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

/** The provider name of the model description: the provider's id, so that none of pi-ai's by-name handling applies. */
export function providerName(endpoint: Pick<AdapterEndpoint, "providerId">): string {
  return endpoint.providerId ?? UNSAVED_PROVIDER;
}

/**
 * pi-ai's model description for this call, made from the saved configuration. All seven thinking levels are
 * spelled out so that pi-ai supports exactly the configured ones and never moves to another level.
 */
export function buildModel(call: AdapterCall, match: CatalogMatch | undefined): PiModel<Api> {
  const { endpoint, model } = call;
  const offParam = model.reasoningOffParam;
  const offValue: string | null =
    offParam === undefined || offParam === null
      ? match?.kind === "host" && typeof match.entry.thinkingLevelMap?.off === "string"
        ? match.entry.thinkingLevelMap.off
        : null
      : offParam === ""
        ? null
        : offParam;
  const thinkingLevelMap: ThinkingLevelMap = { off: offValue };
  for (const level of LEVELS) {
    if (!model.reasoningLevels.includes(level)) {
      thinkingLevelMap[level] = null;
      continue;
    }
    // pi-ai's Anthropic effort has no `minimal`.
    const own = endpoint.protocol === "anthropic-messages" && level === "minimal" ? "low" : level;
    thinkingLevelMap[level] = nativeLevel(match, level) ?? own;
  }
  const description: PiModel<Api> = {
    id: model.modelId,
    name: model.modelId,
    api: endpoint.protocol,
    provider: providerName(endpoint),
    baseUrl: endpoint.baseUrl,
    reasoning: model.reasoningLevels.length > 0,
    thinkingLevelMap,
    input: [...model.input],
    contextWindow: model.contextWindow,
    maxTokens: model.maxOutputTokens,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  const compat = mergeCompat(match, endpoint.compat, {
    targetProtocol: endpoint.protocol,
    ...(endpoint.providerProtocol === undefined ? {} : { sourceProtocol: endpoint.providerProtocol }),
    ...(endpoint.modelCompat === undefined ? {} : { modelCompat: endpoint.modelCompat }),
  });
  // When the user explicitly sets a non-empty `reasoningOffParam` on `openai-completions`, ensure pi-ai transmits
  // `reasoning_effort` unless compat already specifies a custom `thinkingFormat` or explicitly disables it.
  if (
    endpoint.protocol === "openai-completions" &&
    typeof offValue === "string" &&
    model.reasoningLevels.length > 0 &&
    compat?.supportsReasoningEffort !== false &&
    compat?.thinkingFormat === undefined
  ) {
    description.compat = { ...compat, supportsReasoningEffort: true };
  } else if (compat !== undefined) {
    // Not validated: pi-ai interprets the switches, and the provider's own are the user's to write.
    description.compat = compat;
  }
  return description;
}

/** The options of the call. Everything pi-ai would otherwise read from the environment is given explicitly. */
export function buildOptions(
  call: AdapterCall,
  signal: AbortSignal,
  fetch: typeof globalThis.fetch | undefined,
): SimpleStreamOptions {
  const { endpoint, model, request } = call;
  const options: SimpleStreamOptions = {
    headers: endpoint.headers,
    signal,
    // One adapter call is one HTTP request; retries belong to the turn and are visible to the user.
    maxRetries: 0,
    maxTokens: request.maxOutputTokens ?? model.maxOutputTokens,
    // pi-ai's default is `"short"`, passed explicitly so `PI_CACHE_RETENTION` cannot change it;
    // `"none"` disables Anthropic `cache_control` markers for gateways that reject them.
    cacheRetention: endpoint.promptCache === false ? "none" : "short",
  };
  if (fetch !== undefined) options.fetch = fetch;
  if (endpoint.apiKey !== undefined) options.apiKey = endpoint.apiKey;
  else if (endpoint.protocol === "google-generative-ai" || !hasAuthHeader(endpoint)) options.apiKey = NO_KEY;
  if (request.reasoning !== "off") options.reasoning = request.reasoning;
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

function isBlank(text: string): boolean {
  return text.trim().length === 0;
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
      if (isBlank(block.text)) return;
      const signature = native?.type === "text" ? native.signature : undefined;
      content.push(
        signature === undefined
          ? { type: "text", text: block.text }
          : { type: "text", text: block.text, textSignature: signature },
      );
      return;
    }
    if (!options.keepThinking || native?.type !== "thinking") return;
    // Without a signature pi-ai would send an Anthropic thinking block as plain text.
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
 * this adapter for the same provider, model, protocol and base URL; otherwise only its text goes in.
 */
export function buildContext(call: AdapterCall, description: PiModel<Api>, logger: AdapterLogger): PiContext {
  const { endpoint, model, request } = call;
  const messages: PiMessage[] = [];
  request.messages.forEach((message, messageIndex) => {
    if (message.role === "user") {
      // The same input always gives the same request: no clock in it.
      messages.push({ role: "user", content: message.text, timestamp: 0 });
      return;
    }
    const { output, source } = message;
    let content: PiAssistantMessage["content"] | undefined;
    let responseId: string | undefined;
    const read = readReplay(output);
    if (read.type === "unreadable") {
      logger.warn("replay discarded", { reason: read.reason, messageIndex });
    } else if (
      read.type === "ok" &&
      source.providerId === endpoint.providerId &&
      source.modelId === model.modelId &&
      read.data.protocol === endpoint.protocol &&
      read.data.baseUrl === endpoint.baseUrl
    ) {
      const anthropic = endpoint.protocol === "anthropic-messages";
      // Anthropic signs thinking against what came before it: with another prefix the blocks are refused.
      const samePrefix =
        !anthropic || read.data.prefix === prefixFingerprint(request.system, request.messages.slice(0, messageIndex));
      content = restoredContent(output, read.data, { keepThinking: samePrefix, requireSignature: anthropic });
      responseId = read.data.responseId;
    }
    content ??= output.blocks.flatMap((block) =>
      block.type === "text" && !isBlank(block.text) ? [{ type: "text" as const, text: block.text }] : [],
    );
    // Nothing to say: the message does not enter the request.
    if (!content.some((block) => block.type === "text")) return;
    const restored: PiAssistantMessage = {
      role: "assistant",
      content,
      api: description.api,
      provider: description.provider,
      model: description.id,
      usage: NO_USAGE,
      // Stopped and failed replies too: pi-ai drops a message whose stop reason is `error` or `aborted`.
      stopReason: "stop",
      timestamp: 0,
    };
    if (responseId !== undefined) restored.responseId = responseId;
    messages.push(restored);
  });
  return request.system === "" ? { messages } : { systemPrompt: request.system, messages };
}
