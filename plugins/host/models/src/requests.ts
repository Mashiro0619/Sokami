// Model requests: the guarded run of an adapter's stream, the connection check and the remote model list.

import {
  type CredentialId,
  isSokamiError,
  type JsonObject,
  type ModelId,
  type ModelProviderId,
  redact,
  SokamiError,
} from "@sokami/contracts";
import type {
  AdapterCall,
  AdapterEndpoint,
  AdapterRegistry,
  AdapterRemoteModel,
  EffectiveProxy,
  ModelAdapter,
} from "./adapter.ts";
import { isValidEndpointUrl, resolveEffectiveBaseUrl, resolveModelProtocols } from "./endpoint.ts";
import {
  type AssistantBlock,
  type AssistantOutput,
  type CheckResult,
  type GlobalProxyMode,
  MODEL_PROTOCOLS,
  type Model,
  ModelConfigErrorCode,
  type ModelError,
  ModelErrorCode,
  ModelErrorMessage,
  type ModelProtocol,
  type ModelProviderDraft,
  ModelProviderErrorCode,
  type ModelRequest,
  type ModelStreamEvent,
  type ModelTiming,
  type ProviderProxy,
  type RemoteModelsResult,
  type RetryStrategy,
} from "./protocol.ts";
import { type ConfigStore, type CredentialAccess, type ProviderRecord, settleCapacity } from "./store.ts";

export { resolveEffectiveBaseUrl, resolveModelProtocols };

/** Current retry policy read from settings before a model stream starts. */
export interface RetryPolicy {
  maxAttempts: number;
  strategy: RetryStrategy;
  baseDelayMs: number;
}

/** Global proxy settings read from settings before a model request starts. */
export interface GlobalProxyConfig {
  mode: GlobalProxyMode;
  url: string;
  noProxy: string;
}

/** The maximum computed backoff delay (before any explicit server `Retry-After`). */
export const MAX_BACKOFF_DELAY_MS = 60_000;

/** Error codes eligible for automatic transient retry (before any response blocks have been emitted). */
export const RETRYABLE_MODEL_ERROR_CODES: ReadonlySet<ModelErrorCode> = new Set([
  ModelErrorCode.rateLimited,
  ModelErrorCode.serverError,
  ModelErrorCode.network,
  ModelErrorCode.timeout,
]);

/** Whether a failed model request with this code may be retried automatically. */
export function isRetryableErrorCode(code: ModelErrorCode): boolean {
  return RETRYABLE_MODEL_ERROR_CODES.has(code);
}

/**
 * Computes the wait before retry attempt `attempt` (1-based) given strategy, base delay, and optional server
 * `Retry-After` milliseconds. Always honors `retryAfterMs` when larger.
 */
export function computeRetryDelayMs(
  attempt: number,
  strategy: RetryStrategy,
  baseDelayMs: number,
  retryAfterMs?: number,
  jitterFactor = 0,
  random: () => number = Math.random,
): number {
  const computed =
    strategy === "fixed"
      ? baseDelayMs
      : Math.min(baseDelayMs * 2 ** Math.max(0, attempt - 1), Math.max(MAX_BACKOFF_DELAY_MS, baseDelayMs));
  const jitter =
    jitterFactor > 0 && computed > 0 ? Math.round(computed * Math.min(1, jitterFactor) * Math.max(0, random())) : 0;
  const withJitter = computed + jitter;
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return Math.max(withJitter, Math.round(retryAfterMs));
  }
  return Math.max(0, Math.round(withJitter));
}

/** Combines a provider's proxy override with the global proxy setting into one effective directive. */
export function resolveEffectiveProxy(provider: ProviderProxy, global: GlobalProxyConfig): EffectiveProxy {
  const noProxy = global.noProxy.trim();
  if (provider.mode === "direct") return { mode: "direct" };
  if (provider.mode === "custom") {
    return noProxy === "" ? { mode: "custom", url: provider.url } : { mode: "custom", url: provider.url, noProxy };
  }
  if (global.mode === "direct") return { mode: "direct" };
  if (global.mode === "custom") {
    const url = global.url.trim();
    if (url === "") return { mode: "direct" };
    return noProxy === "" ? { mode: "custom", url } : { mode: "custom", url, noProxy };
  }
  return noProxy === "" ? { mode: "system" } : { mode: "system", noProxy };
}

function defaultSleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  if (ms <= 0) return Promise.resolve(true);
  return new Promise((resolve) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

export interface RequestTimeouts {
  streamIdleTimeoutMs: number;
  abortGraceMs: number;
  checkTimeoutMs: number;
  listTimeoutMs: number;
}

export interface RequestsOptions {
  store: ConfigStore;
  adapters: AdapterRegistry;
  credentials: Pick<CredentialAccess, "get">;
  timeouts: RequestTimeouts;
  /** A monotonic clock in milliseconds. */
  clock(): number;
  /** Wall clock in epoch milliseconds, for `retrying.retryAt`; defaults to `Date.now`. */
  now?: () => number;
  /** Reads the current automatic retry policy; defaults to disabled when omitted. */
  retryPolicy?: () => RetryPolicy;
  /** Reads the global outbound proxy settings; defaults to system proxy when omitted. */
  globalProxy?: () => GlobalProxyConfig;
  /** Reads a process environment variable for `apiKeyEnv`; defaults to `process.env`. */
  readEnv?: (name: string) => string | undefined;
  /** Sleeps for `ms` unless `signal` aborts; returns `true` when completed, `false` when aborted. */
  sleep?: (ms: number, signal: AbortSignal) => Promise<boolean>;
  /** Aborted when the plugin unloads: checks and lists under way end with it. */
  unloaded: AbortSignal;
  error(message: string, fields: JsonObject): void;
}

/** The request half of `ctx.models`. */
export interface ModelRequests {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  check(draft: ModelProviderDraft, signal?: AbortSignal): Promise<CheckResult>;
  checkModel(id: ModelId, signal?: AbortSignal, protocol?: ModelProtocol): Promise<CheckResult>;
  listRemoteModels(draft: ModelProviderDraft, signal?: AbortSignal): Promise<RemoteModelsResult>;
  fetchViaGlobalProxy(url: string, init?: RequestInit): Promise<Response | null>;
}

const MODEL_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(ModelErrorCode));

function isModelErrorCode(code: string): code is ModelErrorCode {
  return MODEL_ERROR_CODES.has(code);
}

function modelError(code: ModelErrorCode, rawMessage?: string): ModelError {
  return rawMessage === undefined
    ? { code, message: ModelErrorMessage[code] }
    : { code, message: ModelErrorMessage[code], rawMessage };
}

function failedOutput(error: ModelError, blocks: AssistantBlock[] = []): AssistantOutput {
  return { blocks, outcome: "failed", error };
}

function messageOf(thrown: unknown): string {
  return thrown instanceof Error ? thrown.message : String(thrown);
}

/** The values that must not leave the plugin inside an error text. */
function secretsOf(endpoint: AdapterEndpoint): string[] {
  const secrets = Object.values(endpoint.headers);
  if (endpoint.apiKey !== undefined) secrets.push(endpoint.apiKey);
  const proxyUrl = endpoint.proxy?.url;
  if (proxyUrl !== undefined && URL.canParse(proxyUrl)) {
    const parsed = new URL(proxyUrl);
    const decode = (value: string): string => {
      try {
        return decodeURIComponent(value);
      } catch {
        return value;
      }
    };
    if (parsed.password !== "") {
      secrets.push(parsed.password);
      const decodedPass = decode(parsed.password);
      if (decodedPass !== parsed.password) secrets.push(decodedPass);
    }
    if (parsed.username !== "" || parsed.password !== "") {
      secrets.push(`${parsed.username}:${parsed.password}`);
      const decodedPair = `${decode(parsed.username)}:${decode(parsed.password)}`;
      if (decodedPair !== `${parsed.username}:${parsed.password}`) secrets.push(decodedPair);
    }
  }
  return secrets;
}

function redactError(error: ModelError, secrets: readonly string[]): ModelError {
  const redacted: ModelError =
    error.rawMessage === undefined
      ? { code: error.code, message: redact(error.message, { secrets }) }
      : {
          code: error.code,
          message: redact(error.message, { secrets }),
          rawMessage: redact(error.rawMessage, { secrets }),
        };
  if (error.retryAfterMs !== undefined) redacted.retryAfterMs = error.retryAfterMs;
  return redacted;
}

/** What a thrown value looks like in a log record, with this request's secrets replaced. */
function loggable(thrown: unknown, secrets: readonly string[]): JsonObject {
  // `redact` turns an Error into a plain object of strings; the round trip drops what JSON cannot carry.
  const plain: unknown = JSON.parse(JSON.stringify(redact({ error: thrown }, { secrets })) ?? "{}");
  return typeof plain === "object" && plain !== null && !Array.isArray(plain) ? (plain as JsonObject) : {};
}

/** The reason a signal carries, or an `AbortError` when it carries none. */
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException("This operation was aborted", "AbortError");
}

/** Creates the request half. Nothing is registered and nothing runs until a method is called. */
export function createRequests(options: RequestsOptions): ModelRequests {
  const { store, adapters, credentials, timeouts, clock } = options;
  const wallNow = options.now ?? Date.now;
  const sleep = options.sleep ?? defaultSleep;
  const readEnv = options.readEnv ?? ((name: string) => process.env[name]);
  const readRetryPolicy =
    options.retryPolicy ?? ((): RetryPolicy => ({ maxAttempts: 0, strategy: "exponential", baseDelayMs: 2000 }));
  const readGlobalProxy = options.globalProxy ?? ((): GlobalProxyConfig => ({ mode: "system", url: "", noProxy: "" }));

  async function runPingProbe(
    adapter: ModelAdapter,
    endpoint: AdapterEndpoint,
    model: Model,
    caller: AbortSignal,
  ): Promise<CheckResult | undefined> {
    const started = clock();
    const call: AdapterCall = {
      endpoint,
      model: adapterModel(model),
      request: { system: "", messages: [{ role: "user", text: "ping" }], reasoning: "off", maxOutputTokens: 16 },
    };
    let output: AssistantOutput | undefined;
    for await (const event of guarded(adapter, call, caller, timeouts.checkTimeoutMs)) {
      if (event.type === "end") output = event.output;
    }
    if (caller.aborted) throw abortReason(caller);
    if (
      output !== undefined &&
      (output.outcome === "completed" ||
        output.outcome === "truncated" ||
        output.error?.code === ModelErrorCode.emptyResponse)
    ) {
      return { type: "ok", via: "request", latencyMs: Math.round(clock() - started) };
    }
    if (output?.error !== undefined) return { type: "failed", error: output.error };
    return undefined;
  }

  function logAdapterFailure(adapter: ModelAdapter, thrown: unknown, secrets: readonly string[]): void {
    options.error("model adapter failed", { adapter: adapter.id, ...loggable(thrown, secrets) });
  }

  /**
   * Runs the adapter's stream under the guarantees of `ctx.models.stream()`: exactly one `end`, the idle limit,
   * the grace after an abort, redacted errors. `deadlineMs` bounds the whole run and counts as a timeout.
   */
  async function* guarded(
    adapter: ModelAdapter,
    call: AdapterCall,
    outer: AbortSignal,
    deadlineMs?: number,
  ): AsyncGenerator<ModelStreamEvent, void, void> {
    const secrets = secretsOf(call.endpoint);
    const inner = new AbortController();
    /** The blocks seen so far by index: text gathered from deltas until the block's own end replaces it. */
    const seen = new Map<number, AssistantBlock>();
    const blocks = (): AssistantBlock[] => [...seen.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);

    let stop: "aborted" | "timeout" | undefined;
    let grace: NodeJS.Timeout | undefined;
    let wake: (() => void) | undefined;
    let expire: (() => void) | undefined;
    const stopped = new Promise<void>((resolve) => {
      wake = resolve;
    });
    /** Settles once the adapter has had `abortGraceMs` after the stop: one period, however many events follow. */
    const expired = new Promise<void>((resolve) => {
      expire = resolve;
    });
    const trigger = (reason: "aborted" | "timeout"): void => {
      if (stop !== undefined) return;
      stop = reason;
      inner.abort();
      grace = setTimeout(() => expire?.(), timeouts.abortGraceMs);
      wake?.();
    };
    const onAbort = (): void => trigger("aborted");
    const deadline = deadlineMs === undefined ? undefined : setTimeout(() => trigger("timeout"), deadlineMs);
    outer.addEventListener("abort", onAbort, { once: true });
    if (outer.aborted) trigger("aborted");

    /** The `end` this plugin gives when the adapter did not give a usable one. */
    const ownEnd = (): ModelStreamEvent => {
      if (stop === "timeout") {
        return { type: "end", output: failedOutput(modelError(ModelErrorCode.timeout), blocks()) };
      }
      return { type: "end", output: { blocks: blocks(), outcome: "interrupted" } };
    };

    let iterator: AsyncIterator<ModelStreamEvent> | undefined;
    try {
      try {
        iterator = adapter.stream(call, inner.signal)[Symbol.asyncIterator]();
      } catch (thrown) {
        logAdapterFailure(adapter, thrown, secrets);
        const raw = redact(messageOf(thrown), { secrets });
        yield { type: "end", output: failedOutput(modelError(ModelErrorCode.unknown, raw)) };
        return;
      }
      while (true) {
        type Step =
          | { kind: "event"; result: IteratorResult<ModelStreamEvent> }
          | { kind: "thrown"; thrown: unknown }
          | { kind: "late" };
        const pending: Promise<Step> = iterator.next().then(
          (result): Step => ({ kind: "event", result }),
          (thrown: unknown): Step => ({ kind: "thrown", thrown }),
        );
        const late = expired.then((): Step => ({ kind: "late" }));
        let idle: NodeJS.Timeout | undefined;
        let step: Step;
        try {
          if (stop === undefined) {
            idle = setTimeout(() => trigger("timeout"), timeouts.streamIdleTimeoutMs);
            // A stop does not end the wait: the adapter has the grace period to wind up with its own `end`.
            const first = await Promise.race([pending, stopped.then(() => undefined)]);
            step = first ?? (await Promise.race([pending, late]));
          } else {
            step = await Promise.race([pending, late]);
          }
        } finally {
          clearTimeout(idle);
        }

        if (step.kind === "late") {
          yield ownEnd();
          return;
        }
        if (step.kind === "thrown") {
          if (stop !== undefined) {
            yield ownEnd();
            return;
          }
          logAdapterFailure(adapter, step.thrown, secrets);
          const raw = redact(messageOf(step.thrown), { secrets });
          yield { type: "end", output: failedOutput(modelError(ModelErrorCode.unknown, raw), blocks()) };
          return;
        }
        if (step.result.done === true) {
          if (stop !== undefined) {
            yield ownEnd();
            return;
          }
          const thrown = new Error("adapter stream ended without an end event");
          logAdapterFailure(adapter, thrown, secrets);
          yield { type: "end", output: failedOutput(modelError(ModelErrorCode.unknown, thrown.message), blocks()) };
          return;
        }

        const event = step.result.value;
        if (event.type === "end") {
          const output: AssistantOutput =
            event.output.error === undefined
              ? event.output
              : { ...event.output, error: redactError(event.output.error, secrets) };
          if (stop === "timeout") {
            // Who stopped the request decides the outcome, not what the adapter made of its aborted signal.
            const { error: _error, ...rest } = output;
            yield { type: "end", output: { ...rest, outcome: "failed", error: modelError(ModelErrorCode.timeout) } };
          } else {
            yield { type: "end", output };
          }
          return;
        }
        if (event.type === "text.delta" || event.type === "thinking.delta") {
          const type = event.type === "text.delta" ? "text" : "thinking";
          const current = seen.get(event.index);
          seen.set(event.index, { type, text: (current?.type === type ? current.text : "") + event.text });
        } else if (event.type === "toolcall.start") {
          seen.set(event.index, { type: "toolCall", id: event.id, name: event.name, arguments: {} });
        } else if (event.type === "block.end") {
          seen.set(event.index, event.block);
        }
        yield event;
      }
    } finally {
      // Reached on every way out, the consumer's early `return()` included: that counts as an abort.
      clearTimeout(deadline);
      clearTimeout(grace);
      outer.removeEventListener("abort", onAbort);
      inner.abort();
      // Not awaited: an adapter that does not answer the abort must not hold up the caller.
      iterator?.return?.().catch(() => {});
    }
  }

  function unavailable(code: ModelErrorCode, rawMessage?: string): AsyncIterable<ModelStreamEvent> {
    const event: ModelStreamEvent = { type: "end", output: failedOutput(modelError(code, rawMessage)) };
    return (async function* once() {
      yield event;
    })();
  }

  /** `code: message` of a credential failure. It carries neither plaintext nor ciphertext. */
  function credentialFailure(thrown: unknown): string {
    return isSokamiError(thrown) ? `${thrown.code}: ${thrown.message}` : messageOf(thrown);
  }

  function adapterModel(model: Model): AdapterCall["model"] {
    return {
      modelId: model.modelId,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      reasoningLevels: model.reasoningLevels,
      reasoningOffParam: model.reasoningOffParam,
      input: model.input,
    };
  }

  type ResolvedKey = { ok: true; apiKey: string | undefined } | { ok: false; error: ModelError };

  async function resolveStoredKey(credentialId: CredentialId | null, envVar: string | null): Promise<ResolvedKey> {
    if (credentialId !== null) {
      try {
        const apiKey = await credentials.get(credentialId);
        store.markCredentialReadable(credentialId);
        return { ok: true, apiKey };
      } catch (thrown) {
        if (!isSokamiError(thrown) || thrown.code !== "platform.unavailable") {
          store.markCredentialUnreadable(credentialId);
        }
        return {
          ok: false,
          error: modelError(ModelErrorCode.credentialUnavailable, credentialFailure(thrown)),
        };
      }
    }
    if (envVar !== null) {
      const value = readEnv(envVar)?.trim();
      if (value === undefined || value === "") {
        return {
          ok: false,
          error: modelError(ModelErrorCode.credentialUnavailable, `environment variable "${envVar}" is not set`),
        };
      }
      return { ok: true, apiKey: value };
    }
    return { ok: true, apiKey: undefined };
  }

  function buildModelEndpoint(
    provider: ProviderRecord["provider"],
    model: Model,
    effective: { protocol: ModelProtocol; baseUrl: string; fullUrl: boolean },
    apiKey: string | undefined,
  ): AdapterEndpoint {
    return {
      providerId: provider.id,
      protocol: effective.protocol,
      baseUrl: effective.baseUrl,
      fullUrl: effective.fullUrl,
      apiKey,
      authMode: model.authMode ?? provider.authMode,
      cacheRetention: model.cacheRetention ?? provider.cacheRetention,
      headers: provider.headers,
      compat: provider.compat,
      ...(model.compat !== null ? { modelCompat: model.compat } : {}),
      ...(effective.protocol !== provider.protocol ? { providerProtocol: provider.protocol } : {}),
      proxy: resolveEffectiveProxy(provider.proxy, readGlobalProxy()),
    };
  }

  type Resolved =
    | { type: "ok"; adapter: ModelAdapter; endpoint: AdapterEndpoint; saved: ProviderRecord | undefined }
    | { type: "failed"; error: ModelError };

  /** From a draft to an adapter and an endpoint. Throws only `model_provider.not_found`. */
  async function resolveDraft(draft: ModelProviderDraft): Promise<Resolved> {
    let saved: ProviderRecord | undefined;
    if (draft.providerId !== undefined) {
      saved = store.getProviderRecord(draft.providerId);
      if (saved === undefined) {
        throw new SokamiError(ModelProviderErrorCode.notFound, "the model provider does not exist", {
          details: { providerId: draft.providerId },
        });
      }
    }
    const adapter = adapters.get(draft.protocol);
    if (adapter === undefined) return { type: "failed", error: modelError(ModelErrorCode.unavailable) };
    const fullUrl = draft.fullUrl ?? saved?.provider.fullUrl ?? false;
    if (fullUrl) {
      return {
        type: "failed",
        error: modelError(ModelErrorCode.invalidRequest, "model list is not available when fullUrl is enabled"),
      };
    }
    if (!isValidEndpointUrl(draft.baseUrl, false)) {
      return {
        type: "failed",
        error: modelError(
          ModelErrorCode.invalidRequest,
          "baseUrl must be an http(s) URL without credentials or fragment (query requires fullUrl)",
        ),
      };
    }
    let apiKey: string | undefined;
    if (typeof draft.apiKey === "string") {
      apiKey = draft.apiKey.trim();
    } else if (draft.apiKey === undefined && saved !== undefined && saved.credentialId !== null) {
      let draftOrigin: string;
      let savedOrigin: string;
      try {
        draftOrigin = new URL(draft.baseUrl.trim()).origin;
        savedOrigin = new URL(saved.provider.baseUrl.trim()).origin;
      } catch {
        return {
          type: "failed",
          error: modelError(ModelErrorCode.invalidRequest, "baseUrl must be a valid http(s) URL"),
        };
      }
      if (draftOrigin !== savedOrigin) {
        return {
          type: "failed",
          error: modelError(
            ModelErrorCode.invalidRequest,
            "cannot reuse saved API key across a different baseUrl origin; re-enter the API key",
          ),
        };
      }
      if (
        draft.proxy !== undefined &&
        draft.proxy.mode === "custom" &&
        (saved.provider.proxy.mode !== "custom" || draft.proxy.url.trim() !== saved.provider.proxy.url.trim())
      ) {
        return {
          type: "failed",
          error: modelError(
            ModelErrorCode.invalidRequest,
            "cannot reuse saved API key with a different custom proxy URL; re-enter the API key",
          ),
        };
      }
      const resolvedKey = await resolveStoredKey(saved.credentialId, null);
      if (!resolvedKey.ok) return { type: "failed", error: resolvedKey.error };
      apiKey = resolvedKey.apiKey;
    } else {
      const envVar = draft.apiKeyEnv === undefined ? (saved?.provider.apiKey.envVar ?? null) : draft.apiKeyEnv;
      const resolvedKey = await resolveStoredKey(null, envVar);
      if (!resolvedKey.ok) return { type: "failed", error: resolvedKey.error };
      apiKey = resolvedKey.apiKey;
    }
    const providerId: ModelProviderId | null = draft.providerId ?? null;
    const proxy = resolveEffectiveProxy(draft.proxy ?? saved?.provider.proxy ?? { mode: "inherit" }, readGlobalProxy());
    return {
      type: "ok",
      adapter,
      saved,
      endpoint: {
        providerId,
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        fullUrl: false,
        apiKey,
        authMode: draft.authMode ?? saved?.provider.authMode ?? "default",
        cacheRetention: draft.cacheRetention ?? saved?.provider.cacheRetention ?? "short",
        headers: draft.headers ?? saved?.provider.headers ?? {},
        compat: draft.compat === undefined ? (saved?.provider.compat ?? null) : draft.compat,
        proxy,
      },
    };
  }

  type Listed = { type: "ok"; models: AdapterRemoteModel[]; latencyMs: number } | { type: "failed"; error: ModelError };

  /** Asks the adapter for the list within `timeoutMs`. Rejects with the signal's reason when `signal` aborts. */
  async function runList(
    adapter: ModelAdapter,
    endpoint: AdapterEndpoint,
    timeoutMs: number,
    signal: AbortSignal,
  ): Promise<Listed> {
    const secrets = secretsOf(endpoint);
    const inner = new AbortController();
    let stop: "aborted" | "timeout" | undefined;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const stopped = new Promise<"stopped">((resolve) => {
      const trigger = (reason: "aborted" | "timeout"): void => {
        if (stop !== undefined) return;
        stop = reason;
        inner.abort();
        resolve("stopped");
      };
      onAbort = () => trigger("aborted");
      timer = setTimeout(() => trigger("timeout"), timeoutMs);
      signal.addEventListener("abort", onAbort, { once: true });
      if (signal.aborted) trigger("aborted");
    });
    const started = clock();
    try {
      const asked = Promise.resolve()
        .then(() => adapter.listRemoteModels(endpoint, inner.signal))
        .then(
          (models) => ({ models }),
          (thrown: unknown) => ({ thrown }),
        );
      const answer = await Promise.race([asked, stopped]);
      const latencyMs = Math.round(clock() - started);
      // Who stopped the call decides, not what the adapter made of its aborted signal.
      if (stop === "aborted") throw abortReason(signal);
      if (stop === "timeout" || answer === "stopped") {
        return { type: "failed", error: modelError(ModelErrorCode.timeout) };
      }
      if ("models" in answer) return { type: "ok", models: answer.models, latencyMs };
      const thrown = answer.thrown;
      if (isSokamiError(thrown) && isModelErrorCode(thrown.code)) {
        const raw = thrown.details?.rawMessage;
        const error = modelError(thrown.code, typeof raw === "string" ? raw : undefined);
        return { type: "failed", error: redactError(error, secrets) };
      }
      logAdapterFailure(adapter, thrown, secrets);
      const raw = redact(messageOf(thrown), { secrets });
      return { type: "failed", error: modelError(ModelErrorCode.unknown, raw) };
    } finally {
      clearTimeout(timer);
      if (onAbort !== undefined) signal.removeEventListener("abort", onAbort);
      inner.abort();
    }
  }

  function callerSignal(signal: AbortSignal | undefined): AbortSignal {
    return signal === undefined ? options.unloaded : AbortSignal.any([signal, options.unloaded]);
  }

  return {
    stream(request, signal) {
      // The snapshot is taken here, before anything is awaited: later changes do not reach this request.
      const model = store.getModel(request.modelId);
      const record = model === undefined ? undefined : store.getProviderRecord(model.providerId);
      if (model === undefined || record === undefined) {
        return unavailable(ModelErrorCode.unavailable);
      }
      const { supported } = resolveModelProtocols(record.provider.protocol, model);
      if (request.protocol !== undefined && !supported.includes(request.protocol)) {
        return unavailable(ModelErrorCode.invalidRequest, `protocol "${request.protocol}" is not enabled on the model`);
      }
      const effective = resolveEffectiveBaseUrl(record.provider, model, request.protocol);
      const adapter = adapters.get(effective.protocol);
      if (adapter === undefined) {
        return unavailable(ModelErrorCode.unavailable);
      }
      if (request.reasoning !== "off" && !model.reasoningLevels.includes(request.reasoning)) {
        return unavailable(
          ModelErrorCode.invalidRequest,
          `reasoning level "${request.reasoning}" is not supported by the model`,
        );
      }
      const { provider, credentialId } = record;
      const { modelId: _modelId, protocol: _protocol, ...rest } = request;
      return (async function* run(): AsyncGenerator<ModelStreamEvent, void, void> {
        const resolvedKey = await resolveStoredKey(credentialId, provider.apiKey.envVar);
        if (!resolvedKey.ok) {
          yield { type: "end", output: failedOutput(resolvedKey.error) };
          return;
        }
        if (signal.aborted) {
          yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
          return;
        }
        const call: AdapterCall = {
          endpoint: buildModelEndpoint(provider, model, effective, resolvedKey.apiKey),
          model: adapterModel(model),
          request: rest,
        };
        const policy = readRetryPolicy();
        const maxAttempts = Math.max(0, Math.floor(policy.maxAttempts));
        let attempt = 0;
        let emittedStart = false;
        while (true) {
          let emittedContent = false;
          const attemptStart = clock();
          let firstTokenAt: number | undefined;
          let terminal: AssistantOutput | undefined;
          for await (const event of guarded(adapter, call, signal)) {
            if (event.type === "start") {
              if (!emittedStart) {
                emittedStart = true;
                yield event;
              }
              continue;
            }
            if (event.type === "end") {
              terminal = event.output;
              break;
            }
            if (
              event.type === "text.delta" ||
              event.type === "thinking.delta" ||
              event.type === "toolcall.start" ||
              event.type === "toolcall.delta" ||
              event.type === "block.end"
            ) {
              emittedContent = true;
            }
            if (
              firstTokenAt === undefined &&
              ((event.type === "text.delta" && event.text !== "") ||
                (event.type === "thinking.delta" && event.text !== "") ||
                event.type === "toolcall.start" ||
                (event.type === "toolcall.delta" && event.delta !== ""))
            ) {
              firstTokenAt = clock();
            }
            yield event;
          }
          const attachTiming = (output: AssistantOutput): AssistantOutput => {
            if (output.timing !== undefined) return output;
            const endClock = clock();
            const durationMs = Math.max(0, Math.round(endClock - attemptStart));
            const timing: ModelTiming =
              firstTokenAt === undefined
                ? { durationMs }
                : {
                    durationMs,
                    ttftMs: Math.max(0, Math.round(firstTokenAt - attemptStart)),
                    decodeMs: Math.max(0, Math.round(endClock - firstTokenAt)),
                  };
            return { ...output, timing };
          };
          if (terminal === undefined) {
            yield { type: "end", output: attachTiming(failedOutput(modelError(ModelErrorCode.unknown))) };
            return;
          }
          const canRetry =
            !signal.aborted &&
            request.cacheWarming !== true &&
            !emittedContent &&
            terminal.blocks.length === 0 &&
            terminal.outcome === "failed" &&
            terminal.error !== undefined &&
            isRetryableErrorCode(terminal.error.code) &&
            attempt < maxAttempts;
          if (!canRetry || terminal.error === undefined) {
            yield { type: "end", output: attachTiming(terminal) };
            return;
          }
          attempt += 1;
          const delayMs = computeRetryDelayMs(
            attempt,
            policy.strategy,
            policy.baseDelayMs,
            terminal.error.retryAfterMs,
            0.25,
          );
          yield {
            type: "retrying",
            attempt,
            maxAttempts,
            delayMs,
            retryAt: wallNow() + delayMs,
            errorCode: terminal.error.code,
          };
          const waited = await sleep(delayMs, signal);
          if (!waited || signal.aborted) {
            yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
            return;
          }
        }
      })();
    },

    async check(draft, signal) {
      const caller = callerSignal(signal);
      const resolved = await resolveDraft(draft);
      if (caller.aborted) throw abortReason(caller);
      if (resolved.type === "failed") return resolved;
      const listed = await runList(resolved.adapter, resolved.endpoint, timeouts.checkTimeoutMs, caller);
      if (listed.type === "ok") return { type: "ok", via: "list", latencyMs: listed.latencyMs };
      // Many third-party Anthropic-compatible gateways (DeepSeek, Zhipu, Kimi, Bailian, etc.) omit `GET /v1/models`
      // and return 404/405 while serving `POST /v1/messages`. Fall back to a lightweight request probe.
      const rawStatus = listed.error.rawMessage?.match(/^(\d{3}):/)?.[1];
      if (resolved.endpoint.protocol === "anthropic-messages" && (rawStatus === "404" || rawStatus === "405")) {
        const savedProvider = resolved.saved?.provider;
        const firstSavedModel = savedProvider?.models.find((m) =>
          (m.protocols ?? [m.protocol ?? savedProvider.protocol]).includes("anthropic-messages"),
        );
        if (firstSavedModel !== undefined) {
          const probed = await runPingProbe(resolved.adapter, resolved.endpoint, firstSavedModel, caller);
          if (probed !== undefined) return probed;
        } else if (resolved.adapter.probeConnection !== undefined) {
          const started = clock();
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(new Error("timeout")), timeouts.checkTimeoutMs);
          timer.unref?.();
          const onCallerAbort = (): void => controller.abort(caller.reason);
          caller.addEventListener("abort", onCallerAbort, { once: true });
          try {
            await resolved.adapter.probeConnection(resolved.endpoint, controller.signal);
            return { type: "ok", via: "request", latencyMs: Math.round(clock() - started) };
          } catch (thrown) {
            if (caller.aborted) throw abortReason(caller);
            if (controller.signal.aborted) return { type: "failed", error: modelError(ModelErrorCode.timeout) };
            if (isSokamiError(thrown) && isModelErrorCode(thrown.code)) {
              const raw = typeof thrown.details?.rawMessage === "string" ? thrown.details.rawMessage : undefined;
              const secrets = secretsOf(resolved.endpoint);
              return { type: "failed", error: redactError(modelError(thrown.code, raw), secrets) };
            }
            return listed;
          } finally {
            clearTimeout(timer);
            caller.removeEventListener("abort", onCallerAbort);
          }
        }
      }
      return listed;
    },

    async fetchViaGlobalProxy(url, init) {
      const global = options.globalProxy?.() ?? { mode: "system", url: "", noProxy: "" };
      const effective = resolveEffectiveProxy({ mode: "inherit" }, global);
      if (effective.mode === "direct") return null;
      for (const protocol of MODEL_PROTOCOLS) {
        const adapter = adapters.get(protocol);
        if (adapter?.fetchViaProxy !== undefined) {
          return adapter.fetchViaProxy(effective, url, init);
        }
      }
      return null;
    },

    async checkModel(id, signal, protocol) {
      const caller = callerSignal(signal);
      const model = store.getModel(id);
      if (model === undefined) {
        throw new SokamiError(ModelConfigErrorCode.notFound, "the model does not exist", {
          details: { modelId: id },
        });
      }
      const record = store.getProviderRecord(model.providerId);
      if (record === undefined) {
        return { type: "failed", error: modelError(ModelErrorCode.unavailable) };
      }
      const { supported } = resolveModelProtocols(record.provider.protocol, model);
      if (protocol !== undefined && !supported.includes(protocol)) {
        return {
          type: "failed",
          error: modelError(ModelErrorCode.invalidRequest, `protocol "${protocol}" is not enabled on the model`),
        };
      }
      const effective = resolveEffectiveBaseUrl(record.provider, model, protocol);
      const adapter = adapters.get(effective.protocol);
      if (adapter === undefined) {
        return { type: "failed", error: modelError(ModelErrorCode.unavailable) };
      }
      const resolvedKey = await resolveStoredKey(record.credentialId, record.provider.apiKey.envVar);
      if (!resolvedKey.ok) return { type: "failed", error: resolvedKey.error };
      if (caller.aborted) throw abortReason(caller);
      const endpoint = buildModelEndpoint(record.provider, model, effective, resolvedKey.apiKey);
      return (
        (await runPingProbe(adapter, endpoint, model, caller)) ?? {
          type: "failed",
          error: modelError(ModelErrorCode.unknown, "the request was interrupted"),
        }
      );
    },

    async listRemoteModels(draft, signal) {
      const caller = callerSignal(signal);
      const resolved = await resolveDraft(draft);
      if (caller.aborted) throw abortReason(caller);
      if (resolved.type === "failed") return resolved;
      const { adapter, endpoint, saved } = resolved;
      const listed = await runList(adapter, endpoint, timeouts.listTimeoutMs, caller);
      if (listed.type === "failed") return listed;
      // Read after the wait: models added in the meantime count as added.
      const current = draft.providerId === undefined ? undefined : store.getProvider(draft.providerId);
      const added = new Set((current ?? saved?.provider)?.models.map((model) => model.modelId));
      return {
        type: "ok",
        models: listed.models.map((remote) => {
          const primaryProtocol = remote.protocols?.[0] ?? endpoint.protocol;
          const descAdapter = adapters.get(primaryProtocol) ?? adapter;
          const descEndpoint =
            primaryProtocol === endpoint.protocol
              ? endpoint
              : resolveEffectiveBaseUrl(
                  { protocol: endpoint.protocol, baseUrl: endpoint.baseUrl, fullUrl: false },
                  { protocol: primaryProtocol, baseUrl: null, fullUrl: false },
                );
          const defaults = descAdapter.describeModel(descEndpoint, remote.modelId);
          const capacity = settleCapacity(remote, defaults);
          return {
            modelId: remote.modelId,
            name: remote.name ?? remote.modelId,
            contextWindow: capacity.contextWindow,
            maxOutputTokens: capacity.maxOutputTokens,
            reasoningLevels: [...defaults.reasoningLevels],
            input: [...defaults.input],
            ...(remote.protocols !== undefined && remote.protocols.length > 0 ? { protocols: remote.protocols } : {}),
            ...(remote.ownedBy !== undefined && remote.ownedBy !== "" ? { ownedBy: remote.ownedBy } : {}),
            added: added.has(remote.modelId),
          };
        }),
      };
    },
  };
}
