// The adapter: one model request through pi-ai as `ModelStreamEvent`s, the remote model list, the catalogue.

import {
  type AssistantMessageEvent,
  getCacheWarmingRequestOptions,
  isCacheWarmingReplayable,
  isContextOverflow,
  normalizeContext,
  type AssistantMessage as PiAssistantMessage,
  type Usage as PiUsage,
  type ProviderStreams,
} from "@earendil-works/pi-ai";
import { anthropicMessagesApi } from "@earendil-works/pi-ai/api/anthropic-messages.lazy";
import { googleGenerativeAIApi } from "@earendil-works/pi-ai/api/google-generative-ai.lazy";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { openAIResponsesApi } from "@earendil-works/pi-ai/api/openai-responses.lazy";
import type { JsonObject } from "@sokami/contracts";
import type { AdapterCall, ModelAdapter } from "@sokami/host-models";
import {
  type AssistantBlock,
  type AssistantOutput,
  MODEL_PROTOCOLS,
  ModelErrorCode,
  type ModelProtocol,
  type ModelStreamEvent,
  type ModelUsage,
} from "@sokami/host-models/protocol";
import {
  createCatalogLookup,
  createModelSpecLookup,
  describeEntry,
  describeFromCatalog,
  type FindCatalogEntry,
  type FindModelSpec,
  readCatalog,
} from "./catalog.ts";
import { classifyError, modelError } from "./classify.ts";
import { acquireScopedFetch, runWithScopedFetch, unwrapRoutedFetch } from "./google-fetch-scope.ts";
import { listRemoteModels, probeAnthropicConnection } from "./list.ts";
import { createProxyAwareFetch, createWindowsProxyReader, fetchViaResolvedProxy } from "./proxy-fetch.ts";
import { ADAPTER_ID, prefixFingerprint, writeReplay } from "./replay.ts";
import {
  type AdapterLogger,
  buildContext,
  buildModel,
  buildOptions,
  hasAuthHeader,
  isOAuthKey,
  mergeAnthropicBetaHeader,
  NO_KEY,
  OAUTH_REJECTED,
  stripCustomAnthropicBetaHeader,
  usesGoogleThinkingLevelModel,
} from "./request.ts";
import {
  collectOutboundThoughtSignatures,
  createOpenAiThoughtSignatureTap,
  injectOpenAiThoughtSignaturesJson,
} from "./thought-signature.ts";

/** Inspects parsed Anthropic request payload blocks so `"ttl":"1h"` inside `tool_use.input` never triggers beta headers. */
function payloadUsesAnthropicLongCacheTtl(rawBody: string): boolean {
  if (!rawBody.includes('"1h"')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawBody);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return false;
  const rec = parsed as Record<string, unknown>;
  const has1h = (item: unknown): boolean => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const cc = (item as Record<string, unknown>).cache_control;
    if (cc === null || typeof cc !== "object" || Array.isArray(cc)) return false;
    const ccRec = cc as Record<string, unknown>;
    return ccRec.type === "ephemeral" && ccRec.ttl === "1h";
  };
  if (Array.isArray(rec.tools) && rec.tools.some(has1h)) return true;
  if (Array.isArray(rec.system) && rec.system.some(has1h)) return true;
  if (Array.isArray(rec.messages)) {
    for (const msg of rec.messages) {
      if (msg === null || typeof msg !== "object" || Array.isArray(msg)) continue;
      const content = (msg as Record<string, unknown>).content;
      if (Array.isArray(content) && content.some(has1h)) return true;
    }
  }
  return false;
}

/** Maximum `Retry-After` wait respected from a provider response (2 minutes). */
export const MAX_RETRY_AFTER_MS = 120_000;

/** Parses an HTTP `Retry-After` header (delta seconds or HTTP-date) into clamped milliseconds. */
export function parseRetryAfterMs(header: string | null | undefined, nowMs = Date.now()): number | undefined {
  if (header === null || header === undefined) return undefined;
  const text = header.trim();
  if (text === "") return undefined;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const ms = Math.round(Number(text) * 1000);
    return Number.isFinite(ms) ? Math.min(MAX_RETRY_AFTER_MS, Math.max(0, ms)) : undefined;
  }
  const dateMs = Date.parse(text);
  if (Number.isNaN(dateMs)) return undefined;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, dateMs - nowMs));
}

/** The entry of one protocol into pi-ai. */
export type ProtocolApi = Pick<ProviderStreams, "streamSimple">;

export interface AdapterOptions {
  logger: AdapterLogger;
  fetch: typeof globalThis.fetch;
  /** Entries to use instead of pi-ai's real ones; for tests. */
  apis?: Partial<Record<ModelProtocol, ProtocolApi>>;
  /** The catalogue lookup to use instead of pi-ai's built-in catalogue; for tests. */
  findCatalogEntry?: FindCatalogEntry;
}

/** The adapter with what the plugin needs to shut it down. */
export interface PiAiAdapter extends ModelAdapter {
  /** Aborts every call under way; each ends as `interrupted`. */
  abortAll(): void;
}

const REFUSAL_REASONS: ReadonlySet<string> = new Set([
  "refusal",
  "sensitive",
  "content_filter",
  "incomplete.content_filter",
  "SAFETY",
  "RECITATION",
  "BLOCKLIST",
  "PROHIBITED_CONTENT",
  "SPII",
  "IMAGE_SAFETY",
]);

const TRUNCATION_REASONS: ReadonlySet<string> = new Set(["incomplete.length"]);

interface OpenBlock {
  type: "text" | "thinking" | "toolCall";
  contentIndex: number;
  text: string;
  toolCallId?: string;
  toolCallName?: string;
  startedAt: number;
  ended: AssistantBlock | undefined;
}

function nonNegToken(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function usageOf(usage: PiUsage | undefined): ModelUsage | undefined {
  if (usage === undefined) return undefined;
  const inputTokens = nonNegToken(usage.input);
  const outputTokens = nonNegToken(usage.output);
  const cacheReadTokens = nonNegToken(usage.cacheRead);
  const cacheWriteTokens = nonNegToken(usage.cacheWrite);
  if (inputTokens === 0 && outputTokens === 0 && cacheReadTokens === 0 && cacheWriteTokens === 0) return undefined;
  const result: ModelUsage = {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
  };
  if (usage.reasoning !== undefined) result.reasoningTokens = nonNegToken(usage.reasoning);
  return result;
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}

function rewriteFullUrl(protocol: ModelProtocol, baseUrl: string): string {
  if (protocol !== "google-generative-ai") return baseUrl;
  const parsed = new URL(baseUrl);
  if (!parsed.searchParams.has("alt")) parsed.searchParams.set("alt", "sse");
  return parsed.toString();
}

function cloneToolArguments(raw: unknown): { args: JsonObject; error?: string } {
  if (raw === null || raw === undefined) return { args: {} };
  if (typeof raw !== "object" || Array.isArray(raw)) {
    return { args: {}, error: "Tool call arguments must be a JSON object" };
  }
  try {
    const cloned: unknown = JSON.parse(JSON.stringify(raw));
    if (cloned !== null && typeof cloned === "object" && !Array.isArray(cloned)) {
      return { args: cloned as JsonObject };
    }
    return { args: {}, error: "Tool call arguments must be a JSON object" };
  } catch (error) {
    return { args: {}, error: `Invalid tool call arguments: ${messageOf(error)}` };
  }
}

/** Creates the adapter. Reads pi-ai's catalogue once; nothing is sent until a method is called. */
export function createAdapter(options: AdapterOptions): PiAiAdapter {
  const { logger } = options;
  const baseFetch = unwrapRoutedFetch(options.fetch);
  const apis: Record<ModelProtocol, ProtocolApi> = {
    "openai-completions": options.apis?.["openai-completions"] ?? openAICompletionsApi(),
    "openai-responses": options.apis?.["openai-responses"] ?? openAIResponsesApi(),
    "anthropic-messages": options.apis?.["anthropic-messages"] ?? anthropicMessagesApi(),
    "google-generative-ai": options.apis?.["google-generative-ai"] ?? googleGenerativeAIApi(),
  };
  const findCatalogEntry = options.findCatalogEntry ?? createCatalogLookup(readCatalog());
  const findModelSpec: FindModelSpec | undefined =
    options.findCatalogEntry === undefined ? createModelSpecLookup() : undefined;
  const readWindowsProxy = createWindowsProxyReader();
  const active = new Set<AbortController>();

  async function* stream(call: AdapterCall, signal: AbortSignal): AsyncGenerator<ModelStreamEvent, void, void> {
    if (signal.aborted) {
      yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
      return;
    }
    const { endpoint, model, request } = call;
    if (isOAuthKey(endpoint)) {
      const error = modelError(ModelErrorCode.unauthorized, OAUTH_REJECTED);
      yield { type: "end", output: { blocks: [], outcome: "failed", error } };
      return;
    }

    const blocks: OpenBlock[] = [];
    const indexes = new Map<number, number>();
    let partial: PiAssistantMessage | undefined;
    let started = false;
    let lastRetryAfterMs: number | undefined;
    let lastHttpStatus: number | undefined;
    const inboundThoughtTap =
      endpoint.protocol === "openai-completions" ? createOpenAiThoughtSignatureTap() : undefined;

    const indexOf = (contentIndex: number, type: OpenBlock["type"]): number => {
      const known = indexes.get(contentIndex);
      if (known !== undefined) return known;
      const index = blocks.length;
      blocks.push({ type, contentIndex, text: "", startedAt: performance.now(), ended: undefined });
      indexes.set(contentIndex, index);
      return index;
    };
    const blockList = (): AssistantBlock[] =>
      blocks.map((block): AssistantBlock => {
        if (block.ended !== undefined) return block.ended;
        if (block.type === "toolCall") {
          return {
            type: "toolCall",
            id: block.toolCallId ?? "",
            name: block.toolCallName ?? "",
            arguments: {},
          };
        }
        return { type: block.type, text: block.text };
      });
    const withUsage = (output: AssistantOutput, usage: PiUsage | undefined): AssistantOutput => {
      const converted = usageOf(usage);
      return converted === undefined ? output : { ...output, usage: converted };
    };
    const failed = (code: ModelErrorCode, rawMessage: string | undefined, message?: PiAssistantMessage) => {
      const error = modelError(code, rawMessage);
      if (
        lastRetryAfterMs !== undefined &&
        (code === ModelErrorCode.rateLimited || code === ModelErrorCode.serverError)
      ) {
        error.retryAfterMs = lastRetryAfterMs;
      }
      const output: AssistantOutput = { blocks: blockList(), outcome: "failed", error };
      if (message?.rawStopReason !== undefined) output.rawFinishReason = message.rawStopReason;
      return withUsage(output, (message ?? partial)?.usage);
    };

    const finish = (message: PiAssistantMessage): AssistantOutput => {
      const raw = message.errorMessage;
      if (isContextOverflow(message)) return failed(ModelErrorCode.contextOverflow, raw, message);
      const list = blockList();
      if (message.stopReason === "stop" || message.stopReason === "toolUse" || message.stopReason === "length") {
        const hasContent = list.some(
          (block) => (block.type === "text" && block.text.trim() !== "") || block.type === "toolCall",
        );
        if (
          (message.stopReason === "stop" || message.stopReason === "toolUse") &&
          !hasContent &&
          request.cacheWarming !== true
        ) {
          return failed(ModelErrorCode.emptyResponse, raw, message);
        }
        const isTruncated = message.stopReason === "length";
        const hasToolCalls = list.some((b) => b.type === "toolCall");
        let toolCallOrdinal = 0;
        const nativeBlocks = blocks.map((block) => {
          const native = message.content[block.contentIndex];
          if (native?.type === "toolCall") {
            const ordinal = toolCallOrdinal;
            toolCallOrdinal += 1;
            if (native.thoughtSignature === undefined && inboundThoughtTap !== undefined) {
              const captured = inboundThoughtTap.resolve(native.id, ordinal);
              if (captured !== undefined) {
                return { ...native, thoughtSignature: captured };
              }
            }
          }
          return native;
        });
        const output: AssistantOutput = {
          blocks: list,
          outcome: isTruncated ? "truncated" : "completed",
          // Omit native replay for truncated outputs containing open/partial tool calls.
          ...(isTruncated && hasToolCalls
            ? {}
            : {
                replay: writeReplay(list, nativeBlocks, message.responseId, {
                  protocol: endpoint.protocol,
                  baseUrl: endpoint.baseUrl,
                  prefix:
                    endpoint.protocol === "anthropic-messages"
                      ? prefixFingerprint(request.system, request.messages)
                      : undefined,
                }),
              }),
        };
        if (message.rawStopReason !== undefined) output.rawFinishReason = message.rawStopReason;
        return withUsage(output, message.usage);
      }
      if (message.stopReason === "error" || message.stopReason === "aborted") {
        if (message.rawStopReason !== undefined && REFUSAL_REASONS.has(message.rawStopReason)) {
          return failed(ModelErrorCode.refused, raw, message);
        }
        if (message.rawStopReason !== undefined && TRUNCATION_REASONS.has(message.rawStopReason)) {
          const output: AssistantOutput = {
            blocks: list,
            outcome: "truncated",
            rawFinishReason: message.rawStopReason,
          };
          return withUsage(output, message.usage);
        }
        return failed(classifyError(raw ?? "", lastHttpStatus), raw, message);
      }
      return failed(ModelErrorCode.unknown, raw ?? `unexpected stop reason: ${message.stopReason}`, message);
    };

    const convert = (event: AssistantMessageEvent): ModelStreamEvent[] => {
      if ("partial" in event) partial = event.partial;
      switch (event.type) {
        case "start": {
          if (started) return [];
          started = true;
          return [{ type: "start" }];
        }
        case "text_start":
          indexOf(event.contentIndex, "text");
          return [];
        case "thinking_start":
          indexOf(event.contentIndex, "thinking");
          return [];
        case "text_delta":
        case "thinking_delta": {
          const type = event.type === "text_delta" ? "text" : "thinking";
          const index = indexOf(event.contentIndex, type);
          const block = blocks[index];
          if (block === undefined || event.delta === "") return [];
          block.text += event.delta;
          return [{ type: `${type}.delta`, index, text: event.delta }];
        }
        case "text_end": {
          const index = indexOf(event.contentIndex, "text");
          const block = blocks[index];
          if (block === undefined) return [];
          block.ended = { type: "text", text: event.content };
          return [{ type: "block.end", index, block: block.ended }];
        }
        case "thinking_end": {
          const index = indexOf(event.contentIndex, "thinking");
          const block = blocks[index];
          if (block === undefined) return [];
          const native = event.partial.content[event.contentIndex];
          block.ended =
            native?.type === "thinking" && native.redacted === true
              ? { type: "thinking", text: "", redacted: true }
              : {
                  type: "thinking",
                  text: event.content,
                  durationMs: Math.round(performance.now() - block.startedAt),
                };
          return [{ type: "block.end", index, block: block.ended }];
        }
        case "toolcall_start": {
          const index = indexOf(event.contentIndex, "toolCall");
          const block = blocks[index];
          const native = event.partial.content[event.contentIndex];
          const id = native?.type === "toolCall" ? native.id : "";
          const name = native?.type === "toolCall" ? native.name : "";
          if (block !== undefined) {
            block.toolCallId = id;
            block.toolCallName = name;
          }
          return [{ type: "toolcall.start", index, id, name }];
        }
        case "toolcall_delta": {
          const index = indexOf(event.contentIndex, "toolCall");
          const block = blocks[index];
          if (block === undefined || event.delta === "") return [];
          block.text += event.delta;
          return [{ type: "toolcall.delta", index, delta: event.delta }];
        }
        case "toolcall_end": {
          const index = indexOf(event.contentIndex, "toolCall");
          const block = blocks[index];
          if (block === undefined) return [];
          const tc = event.toolCall;
          block.toolCallId = tc.id;
          block.toolCallName = tc.name;
          const cloned = cloneToolArguments(tc.arguments);
          const argsError = tc.argumentsError ?? cloned.error;
          block.ended = {
            type: "toolCall",
            id: tc.id,
            name: tc.name,
            arguments: cloned.args,
            ...(argsError === undefined ? {} : { argumentsError: argsError }),
          };
          return [{ type: "block.end", index, block: block.ended }];
        }
        case "done":
          return [{ type: "end", output: finish(event.message) }];
        case "error":
          return [{ type: "end", output: finish(event.error) }];
      }
    };

    const controller = new AbortController();
    const onAbort = (): void => controller.abort();
    signal.addEventListener("abort", onAbort, { once: true });
    active.add(controller);
    const interrupted = new Promise<"interrupted">((resolve) => {
      controller.signal.addEventListener("abort", () => resolve("interrupted"), { once: true });
    });
    let iterator: AsyncIterator<AssistantMessageEvent> | undefined;
    let releaseFetchScope: (() => void) | undefined;
    try {
      const match = findCatalogEntry(endpoint.protocol, endpoint.baseUrl, model.modelId);
      const description = buildModel(call, match);
      const context = normalizeContext(buildContext(call, description, logger));
      const outboundThoughtSignatures =
        endpoint.protocol === "openai-completions" ? collectOutboundThoughtSignatures(context.messages) : undefined;
      const baseTransportFetch = createProxyAwareFetch(endpoint.proxy, baseFetch, { readWindowsProxy });
      const hasCustomAuth = Object.keys(endpoint.headers).some((key) => key.toLowerCase() === "authorization");
      const needsBearerRewrite =
        endpoint.authMode === "bearer" &&
        endpoint.apiKey !== undefined &&
        (endpoint.protocol === "anthropic-messages" || endpoint.protocol === "google-generative-ai");
      const needsGoogleNoKeyStrip =
        endpoint.protocol === "google-generative-ai" && endpoint.apiKey === undefined && hasAuthHeader(endpoint);
      const customAnthropicBetas =
        endpoint.protocol === "anthropic-messages" ? stripCustomAnthropicBetaHeader(endpoint.headers) : undefined;
      const observedFetch: typeof globalThis.fetch = async (input, init) => {
        let nextInput = input;
        let nextInit = init;
        if (endpoint.fullUrl === true) {
          const target = rewriteFullUrl(endpoint.protocol, endpoint.baseUrl);
          if (nextInput instanceof Request) {
            // Copy explicit Request properties (prototype getters are non-enumerable and lost by Object.assign!).
            const reqInit: RequestInit & { duplex?: "half" } = {
              method: nextInput.method,
              headers: new Headers(nextInput.headers),
              body: nextInput.body,
              signal: nextInput.signal,
              ...(nextInput.body !== null ? { duplex: "half" } : {}),
            };
            nextInput = new Request(target, reqInit);
          } else {
            nextInput = target;
          }
        }
        const extraAnthropicBetas: string[] = [];
        if (
          endpoint.protocol === "anthropic-messages" &&
          customAnthropicBetas !== undefined &&
          !customAnthropicBetas.suppressAll
        ) {
          extraAnthropicBetas.push(...customAnthropicBetas.customBetas);
          const rawBody = nextInit?.body;
          if (typeof rawBody === "string" && payloadUsesAnthropicLongCacheTtl(rawBody)) {
            extraAnthropicBetas.push("extended-cache-ttl-2025-04-11");
          }
        }
        if (needsBearerRewrite || needsGoogleNoKeyStrip || extraAnthropicBetas.length > 0) {
          const headers = new Headers(
            nextInit?.headers ?? (nextInput instanceof Request ? nextInput.headers : undefined),
          );
          if (needsBearerRewrite && endpoint.apiKey !== undefined) {
            if (endpoint.protocol === "anthropic-messages") headers.delete("x-api-key");
            if (endpoint.protocol === "google-generative-ai") headers.delete("x-goog-api-key");
            if (!hasCustomAuth) headers.set("authorization", `Bearer ${endpoint.apiKey}`);
          }
          if (needsGoogleNoKeyStrip && headers.get("x-goog-api-key") === NO_KEY) {
            headers.delete("x-goog-api-key");
          }
          if (extraAnthropicBetas.length > 0) {
            const merged = mergeAnthropicBetaHeader(headers.get("anthropic-beta"), extraAnthropicBetas);
            if (merged !== "") headers.set("anthropic-beta", merged);
          }
          nextInit = { ...nextInit, headers };
        }
        if (
          outboundThoughtSignatures !== undefined &&
          outboundThoughtSignatures.size > 0 &&
          typeof nextInit?.body === "string"
        ) {
          const patchedBody = injectOpenAiThoughtSignaturesJson(nextInit.body, outboundThoughtSignatures);
          if (patchedBody !== undefined) {
            nextInit = { ...nextInit, body: patchedBody };
          }
        }
        const response = await baseTransportFetch(nextInput, nextInit);
        lastHttpStatus = response.status >= 400 ? response.status : undefined;
        lastRetryAfterMs =
          response.status === 429 || response.status === 503
            ? parseRetryAfterMs(response.headers.get("retry-after"))
            : undefined;
        return inboundThoughtTap !== undefined ? inboundThoughtTap.tapResponse(response) : response;
      };
      const isGoogle = endpoint.protocol === "google-generative-ai";
      const baseOptions = buildOptions(call, controller.signal, isGoogle ? undefined : observedFetch, {
        compat: description.compat as Record<string, unknown> | undefined,
      });
      // pi-ai 1.5.2 reserves at least 4,096 tokens even on a 12k window. A checked
      // prompt can then get max_tokens=1. Use the Host estimate with a margin
      // of 15% of the entire window only when that fixed reserve is excessive.
      const input = request.estimatedInputTokens;
      const reserve = Math.ceil(model.contextWindow * 0.15);
      if (input !== undefined && request.cacheWarming !== true && reserve < 4096) {
        const room = model.contextWindow - Math.ceil(input) - reserve;
        if (room >= 16) {
          const limit = Math.min(room, model.maxOutputTokens, baseOptions.maxTokens ?? model.maxOutputTokens);
          // Zero opts out of pi-ai's second estimate for this stream only. Bound
          // both fields so reasoning adaptation cannot expand the reserved output.
          description.contextWindow = 0;
          description.maxTokens = limit;
          baseOptions.maxTokens = limit;
        }
      }
      const isGoogleBudgetThinking =
        isGoogle && baseOptions.reasoning !== undefined && !usesGoogleThinkingLevelModel(call.model.modelId);
      if (
        request.cacheWarming === true &&
        (isGoogleBudgetThinking || !isCacheWarmingReplayable(description, baseOptions))
      ) {
        yield { type: "end", output: { blocks: [], outcome: "completed" } };
        return;
      }
      const streamOptions =
        request.cacheWarming === true ? getCacheWarmingRequestOptions(baseOptions, controller.signal) : baseOptions;
      const events = isGoogle
        ? (() => {
            releaseFetchScope = acquireScopedFetch();
            return runWithScopedFetch(observedFetch, () =>
              apis["google-generative-ai"].streamSimple(description, context, streamOptions),
            );
          })()
        : apis[endpoint.protocol].streamSimple(description, context, streamOptions);
      iterator = events[Symbol.asyncIterator]();
      while (true) {
        const next = await Promise.race([iterator.next(), interrupted]);
        if (next === "interrupted" || controller.signal.aborted) {
          yield { type: "end", output: withUsage({ blocks: blockList(), outcome: "interrupted" }, partial?.usage) };
          return;
        }
        if (next.done === true) {
          yield { type: "end", output: failed(ModelErrorCode.unknown, "pi-ai stream ended without a terminal event") };
          return;
        }
        for (const event of convert(next.value)) {
          yield event;
          if (event.type === "end") return;
        }
      }
    } catch (thrown) {
      yield controller.signal.aborted
        ? { type: "end", output: withUsage({ blocks: blockList(), outcome: "interrupted" }, partial?.usage) }
        : { type: "end", output: failed(ModelErrorCode.unknown, messageOf(thrown)) };
    } finally {
      signal.removeEventListener("abort", onAbort);
      active.delete(controller);
      controller.abort();
      iterator?.return?.().catch(() => {});
      releaseFetchScope?.();
    }
  }

  async function runWithProxyAbort<T>(
    endpoint: AdapterCall["endpoint"],
    signal: AbortSignal,
    fn: (abortSignal: AbortSignal, fetchImpl: typeof globalThis.fetch) => Promise<T>,
  ): Promise<T> {
    const controller = new AbortController();
    const onAbort = (): void => controller.abort(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    active.add(controller);
    try {
      return await fn(controller.signal, createProxyAwareFetch(endpoint.proxy, baseFetch, { readWindowsProxy }));
    } finally {
      signal.removeEventListener("abort", onAbort);
      active.delete(controller);
    }
  }

  return {
    id: ADAPTER_ID,
    protocols: [...MODEL_PROTOCOLS],
    stream,
    listRemoteModels(endpoint, signal) {
      return runWithProxyAbort(endpoint, signal, (sig, fetchImpl) => listRemoteModels(endpoint, sig, fetchImpl));
    },
    probeConnection(endpoint, signal) {
      return runWithProxyAbort(endpoint, signal, (sig, fetchImpl) =>
        probeAnthropicConnection(endpoint, sig, fetchImpl),
      );
    },
    fetchViaProxy(proxy, url, init) {
      return fetchViaResolvedProxy(proxy, url, init, { readWindowsProxy });
    },
    describeModel(endpoint, modelId) {
      const match = findCatalogEntry(endpoint.protocol, endpoint.baseUrl, modelId);
      if (match?.kind === "host") return describeFromCatalog(match);
      const spec = findModelSpec?.(endpoint.protocol, modelId);
      if (spec !== undefined) return describeEntry(spec);
      return describeFromCatalog(match);
    },
    abortAll() {
      for (const controller of [...active]) controller.abort();
    },
  };
}
