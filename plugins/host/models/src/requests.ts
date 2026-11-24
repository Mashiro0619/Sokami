// Model requests: the guarded run of an adapter's stream, the connection check and the remote model list.

import { type JsonObject, type ModelProviderId, redact, SokamiError } from "@sokami/contracts";
import type { AdapterCall, AdapterEndpoint, AdapterRegistry, AdapterRemoteModel, ModelAdapter } from "./adapter.ts";
import {
  type AssistantBlock,
  type AssistantOutput,
  type CheckResult,
  type Model,
  type ModelError,
  ModelErrorCode,
  ModelErrorMessage,
  type ModelProviderDraft,
  ModelProviderErrorCode,
  type ModelRequest,
  type ModelStreamEvent,
  type RemoteModelsResult,
} from "./protocol.ts";
import { type ConfigStore, type CredentialAccess, type ProviderRecord, settleCapacity } from "./store.ts";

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
  /** Aborted when the plugin unloads: checks and lists under way end with it. */
  unloaded: AbortSignal;
  error(message: string, fields: JsonObject): void;
}

/** The request half of `ctx.models`. */
export interface ModelRequests {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  check(draft: ModelProviderDraft, signal?: AbortSignal): Promise<CheckResult>;
  listRemoteModels(draft: ModelProviderDraft, signal?: AbortSignal): Promise<RemoteModelsResult>;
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
  return secrets;
}

function redactText(text: string, secrets: readonly string[]): string {
  return String(redact(text, { secrets }));
}

function redactError(error: ModelError, secrets: readonly string[]): ModelError {
  return error.rawMessage === undefined
    ? { code: error.code, message: redactText(error.message, secrets) }
    : {
        code: error.code,
        message: redactText(error.message, secrets),
        rawMessage: redactText(error.rawMessage, secrets),
      };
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
        const raw = redactText(messageOf(thrown), secrets);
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
          const raw = redactText(messageOf(step.thrown), secrets);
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
    return thrown instanceof SokamiError ? `${thrown.code}: ${thrown.message}` : messageOf(thrown);
  }

  function adapterModel(model: Model): AdapterCall["model"] {
    return {
      modelId: model.modelId,
      contextWindow: model.contextWindow,
      maxOutputTokens: model.maxOutputTokens,
      reasoningLevels: model.reasoningLevels,
      input: model.input,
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
    let apiKey: string | undefined;
    if (typeof draft.apiKey === "string") {
      apiKey = draft.apiKey.trim();
    } else if (draft.apiKey === undefined && saved !== undefined && saved.credentialId !== null) {
      try {
        apiKey = await credentials.get(saved.credentialId);
      } catch (thrown) {
        return {
          type: "failed",
          error: modelError(ModelErrorCode.credentialUnavailable, credentialFailure(thrown)),
        };
      }
    }
    const providerId: ModelProviderId | null = draft.providerId ?? null;
    return {
      type: "ok",
      adapter,
      saved,
      endpoint: {
        providerId,
        protocol: draft.protocol,
        baseUrl: draft.baseUrl.trim(),
        apiKey,
        headers: draft.headers ?? saved?.provider.headers ?? {},
        compat: draft.compat === undefined ? (saved?.provider.compat ?? null) : draft.compat,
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
      if (thrown instanceof SokamiError && isModelErrorCode(thrown.code)) {
        const raw = thrown.details?.rawMessage;
        const error = modelError(thrown.code, typeof raw === "string" ? raw : undefined);
        return { type: "failed", error: redactError(error, secrets) };
      }
      logAdapterFailure(adapter, thrown, secrets);
      const raw = redactText(messageOf(thrown), secrets);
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
      const adapter = record === undefined ? undefined : adapters.get(record.provider.protocol);
      if (model === undefined || record === undefined || adapter === undefined) {
        return unavailable(ModelErrorCode.unavailable);
      }
      if (request.reasoning !== "off" && !model.reasoningLevels.includes(request.reasoning)) {
        return unavailable(
          ModelErrorCode.invalidRequest,
          `reasoning level "${request.reasoning}" is not supported by the model`,
        );
      }
      const { provider, credentialId } = record;
      const { modelId: _modelId, ...rest } = request;
      return (async function* run(): AsyncGenerator<ModelStreamEvent, void, void> {
        let apiKey: string | undefined;
        if (credentialId !== null) {
          try {
            apiKey = await credentials.get(credentialId);
          } catch (thrown) {
            const error = modelError(ModelErrorCode.credentialUnavailable, credentialFailure(thrown));
            yield { type: "end", output: failedOutput(error) };
            return;
          }
        }
        if (signal.aborted) {
          yield { type: "end", output: { blocks: [], outcome: "interrupted" } };
          return;
        }
        const call: AdapterCall = {
          endpoint: {
            providerId: provider.id,
            protocol: provider.protocol,
            baseUrl: provider.baseUrl,
            apiKey,
            headers: provider.headers,
            compat: provider.compat,
          },
          model: adapterModel(model),
          request: rest,
        };
        yield* guarded(adapter, call, signal);
      })();
    },

    async check(draft, signal) {
      const caller = callerSignal(signal);
      const resolved = await resolveDraft(draft);
      if (caller.aborted) throw abortReason(caller);
      if (resolved.type === "failed") return resolved;
      const { adapter, endpoint, saved } = resolved;
      const model = saved?.provider.models[0];
      if (model === undefined) {
        const listed = await runList(adapter, endpoint, timeouts.checkTimeoutMs, caller);
        return listed.type === "ok" ? { type: "ok", via: "list", latencyMs: listed.latencyMs } : listed;
      }
      const call: AdapterCall = {
        endpoint,
        model: adapterModel(model),
        request: { system: "", messages: [{ role: "user", text: "ping" }], reasoning: "off", maxOutputTokens: 16 },
      };
      const started = clock();
      let output: AssistantOutput | undefined;
      for await (const event of guarded(adapter, call, caller, timeouts.checkTimeoutMs)) {
        if (event.type === "end") output = event.output;
      }
      const latencyMs = Math.round(clock() - started);
      if (caller.aborted) throw abortReason(caller);
      // `guarded` always ends with an `end`; this only satisfies the type.
      if (output === undefined) return { type: "failed", error: modelError(ModelErrorCode.unknown) };
      if (
        output.outcome === "completed" ||
        output.outcome === "truncated" ||
        output.error?.code === ModelErrorCode.emptyResponse
      ) {
        return { type: "ok", via: "request", latencyMs };
      }
      return {
        type: "failed",
        error: output.error ?? modelError(ModelErrorCode.unknown, "the request was interrupted"),
      };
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
          const defaults = adapter.describeModel(endpoint, remote.modelId);
          const capacity = settleCapacity(remote, defaults);
          return {
            modelId: remote.modelId,
            name: remote.name ?? remote.modelId,
            contextWindow: capacity.contextWindow,
            maxOutputTokens: capacity.maxOutputTokens,
            reasoningLevels: [...defaults.reasoningLevels],
            input: [...defaults.input],
            added: added.has(remote.modelId),
          };
        }),
      };
    },
  };
}
