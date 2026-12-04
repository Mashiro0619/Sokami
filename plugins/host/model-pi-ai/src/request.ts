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
import { bareModelId, type CatalogMatch, mergeCompat, nativeLevel } from "./catalog.ts";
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

/** Extracts the integer major version for `gemini-<N>...` model IDs, or `undefined` when not matched. */
function geminiMajorVersion(modelId: string): number | undefined {
  const bare = bareModelId(modelId);
  const match = /^gemini-(\d+)(?:[.-]|$)/.exec(bare);
  if (match?.[1] === undefined) return undefined;
  const parsed = Number.parseInt(match[1], 10);
  return Number.isFinite(parsed) ? parsed : undefined;
}

/** Whether a Google Gemini model uses `thinkingLevel` rather than numeric `thinkingBudget` (matches pi-ai). */
function usesGoogleThinkingLevelModel(modelId: string): boolean {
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

  const compat = mergeCompat(match, endpoint.compat, {
    targetProtocol: endpoint.protocol,
    ...(endpoint.providerProtocol === undefined ? {} : { sourceProtocol: endpoint.providerProtocol }),
    ...(endpoint.modelCompat === undefined ? {} : { modelCompat: endpoint.modelCompat }),
  });

  let offValue: string | null | undefined;
  if (offParam === undefined || offParam === null) {
    if (catalogOff === null) {
      offValue = null;
    } else if (match?.kind === "host" && typeof catalogOff === "string") {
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
  const downgradedForeignToolCallIds = new Set<string>();
  const downgradeForeignToolsToText = requiresGoogleThoughtSignature(endpoint.protocol, model.modelId);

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
      if (downgradedForeignToolCallIds.has(message.toolCallId)) {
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
