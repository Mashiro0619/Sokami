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
  ModelContentPart,
  ModelProtocol,
  SupportedReasoningLevel,
} from "@sokami/host-models/protocol";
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
): SimpleStreamOptions {
  const { endpoint, model, request } = call;
  const options: SimpleStreamOptions = {
    headers: endpoint.headers,
    signal,
    maxRetries: 0,
    maxTokens: request.maxOutputTokens ?? model.maxOutputTokens,
    cacheRetention: endpoint.promptCache === false ? "none" : "short",
  };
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
  options: { keepThinking: boolean; requireSignature: boolean; includeToolCalls: boolean },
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
      if (!options.includeToolCalls || block.id === "" || block.name === "") return;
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

  request.messages.forEach((message, messageIndex) => {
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
      return;
    }
    if (message.role === "toolResult") {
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
      const anthropic = endpoint.protocol === "anthropic-messages";
      const samePrefix =
        !anthropic ||
        read.data.prefix === prefixFingerprint(request.system, request.messages.slice(0, messageIndex), request.tools);
      content = restoredContent(output, read.data, {
        keepThinking: samePrefix,
        requireSignature: anthropic,
        includeToolCalls,
      });
      responseId = read.data.responseId;
    }
    content ??= output.blocks.flatMap((block): PiAssistantMessage["content"] => {
      if (block.type === "text" && !isBlank(block.text)) return [{ type: "text", text: block.text }];
      if (block.type === "toolCall" && includeToolCalls && block.id !== "" && block.name !== "") {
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

  const context: PiContext = request.system === "" ? { messages } : { systemPrompt: request.system, messages };
  if (request.tools !== undefined && request.tools.length > 0) {
    context.tools = request.tools.map((tool) => ({
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    }));
  }
  return context;
}
