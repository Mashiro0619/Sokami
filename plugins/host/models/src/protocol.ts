// The Host plugin's contract with the GUI and with adapters' consumers: configuration objects, the model request
// and its result, the RPC methods and four notifications. Types and constants only.

import type { JsonObject, JsonValue, ModelId, ModelProviderId } from "@sokami/contracts";

/** All supported model wire protocols in canonical order. */
export const MODEL_PROTOCOLS = [
  "openai-completions",
  "openai-responses",
  "anthropic-messages",
  "google-generative-ai",
] as const;

/** The wire protocols a model provider or model can speak. */
export type ModelProtocol = (typeof MODEL_PROTOCOLS)[number];

/** How the API key header is sent. `"default"` uses the protocol's native header; `"bearer"` sends `Authorization: Bearer`. */
export type AuthMode = "default" | "bearer";

/** Prompt cache retention policy: `"none"` disables caching, `"short"` uses default TTL (~5m), `"long"` requests extended TTL on whitelisted hosts (Anthropic 1h / OpenAI 24h / GPT-5.6+ 30m). */
export type CacheRetention = "none" | "short" | "long";

/** How hard the model is asked to think. `off` sends no thinking parameter. */
export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** A level a model can be configured to support. */
export type SupportedReasoningLevel = Exclude<ReasoningLevel, "off">;

/** What a model accepts as input. */
export type ModelInputKind = "text" | "image";

/** Per-provider outbound proxy override. `inherit` follows the global proxy setting. */
export type ProviderProxy = { mode: "inherit" } | { mode: "direct" } | { mode: "custom"; url: string };

/** Global outbound proxy mode for Host model requests. */
export type GlobalProxyMode = "system" | "direct" | "custom";

/** Delay strategy between automatic retries of transient model errors. */
export type RetryStrategy = "exponential" | "fixed";

/** Public status of a provider's API key sources. Never carries any secret value. */
export interface ModelProviderApiKey {
  /** Whether a local encrypted key is stored in OS credential storage. */
  set: boolean;
  /** Its last four characters, or `null` without a key or for a short one. */
  hint: string | null;
  /** Environment variable name configured as a credential reference, or `null`. */
  envVar: string | null;
  /** Whether `envVar` currently resolves to a non-empty value in the Host environment. */
  envSet: boolean;
  /** Whether the stored local credential could not be read or decrypted on this machine. */
  unreadable: boolean;
}

/** A configured model provider with its models, oldest first. Never carries the API key. */
export interface ModelProvider {
  id: ModelProviderId;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  /** When `true`, `baseUrl` is treated as the exact endpoint URL without appending protocol paths. */
  fullUrl: boolean;
  apiKey: ModelProviderApiKey;
  /** Default auth header mode for models under this provider. */
  authMode: AuthMode;
  /** Default prompt cache retention policy for models under this provider (`"short"` by default). */
  cacheRetention: CacheRetention;
  headers: Record<string, string>;
  compat: JsonObject | null;
  /** Per-provider outbound proxy override; defaults to `{ mode: "inherit" }`. */
  proxy: ProviderProxy;
  revision: string;
  createdAt: number;
  updatedAt: number;
  models: Model[];
}

/** A configured model of a provider. Nullable override fields inherit from the provider when `null`. */
export interface Model {
  id: ModelId;
  providerId: ModelProviderId;
  /** The model name sent to the provider. */
  modelId: string;
  name: string;
  /** Preferred/default protocol override; `null` inherits the provider's default protocol. */
  protocol: ModelProtocol | null;
  /**
   * Supported wire protocols for this model (1–4 unique values); `null` inherits `[provider.protocol]`
   * (or `[protocol]` when `protocol` is set). When non-null, `protocol` is one of these values.
   */
  protocols: ModelProtocol[] | null;
  /** Base URL override; `null` inherits the provider's URL (auto-normalizing `/v1`/`/v1beta` across protocols). */
  baseUrl: string | null;
  /** When `baseUrl !== null` and `fullUrl === true`, `baseUrl` is used verbatim as the complete endpoint URL. */
  fullUrl: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  /** Empty: the model does not think. */
  reasoningLevels: SupportedReasoningLevel[];
  /**
   * Custom reasoning parameter sent when reasoning is `off`.
   * `null`: follow catalogue/protocol default; `""`: force omit field; non-empty string: send exact value (e.g. `"none"`).
   */
  reasoningOffParam: string | null;
  input: ModelInputKind[];
  /** Per-model compat override merged on top of protocol-compatible provider compat; `null` inherits provider compat. */
  compat: JsonObject | null;
  /** Per-model auth mode override; `null` inherits the provider's `authMode`. */
  authMode: AuthMode | null;
  /** Per-model prompt cache retention override; `null` inherits the provider's `cacheRetention`. */
  cacheRetention: CacheRetention | null;
  revision: string;
  createdAt: number;
  updatedAt: number;
}

export interface ModelProviderInput {
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl?: boolean;
  /** Left out: no local key. */
  apiKey?: string;
  /** POSIX environment variable name fallback when no local key is stored. */
  apiKeyEnv?: string | null;
  authMode?: AuthMode;
  cacheRetention?: CacheRetention;
  headers?: Record<string, string>;
  compat?: JsonObject | null;
  proxy?: ProviderProxy;
}

export interface ModelProviderPatch {
  name?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  fullUrl?: boolean;
  /** Left out: kept. A string: replaced. `null`: cleared. */
  apiKey?: string | null;
  /** Left out: kept. A string: replaced. `null`: cleared. */
  apiKeyEnv?: string | null;
  authMode?: AuthMode;
  cacheRetention?: CacheRetention;
  /** Replaces all headers when given. */
  headers?: Record<string, string>;
  compat?: JsonObject | null;
  proxy?: ProviderProxy;
}

export interface ModelInput {
  providerId: ModelProviderId;
  modelId: string;
  /** Left out: the same as `modelId`. */
  name?: string;
  /** Left out or `null`: inherit the provider's default protocol (or first entry of `protocols`). */
  protocol?: ModelProtocol | null;
  /** Left out or `null`: inherit `[provider.protocol]` (or `[protocol]` when set). */
  protocols?: ModelProtocol[] | null;
  /** Left out or `null`: inherit the provider's base URL. */
  baseUrl?: string | null;
  /** Effective only when `baseUrl` is non-null. */
  fullUrl?: boolean;
  /** The four below are filled in by the adapter's catalogue when left out. */
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningLevels?: SupportedReasoningLevel[];
  reasoningOffParam?: string | null;
  input?: ModelInputKind[];
  compat?: JsonObject | null;
  authMode?: AuthMode | null;
  cacheRetention?: CacheRetention | null;
}

export type ModelPatch = Partial<Omit<ModelInput, "providerId">>;

/** A provider configuration to try out; it may be a form that is not saved yet. */
export interface ModelProviderDraft {
  /** A saved provider. */
  providerId?: ModelProviderId;
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl?: boolean;
  /** Left out: the saved key of `providerId`. `null`: no local key (falls back to `apiKeyEnv` when configured). */
  apiKey?: string | null;
  /** Left out: the saved `apiKeyEnv` of `providerId`. `null`: no environment variable fallback. */
  apiKeyEnv?: string | null;
  authMode?: AuthMode;
  cacheRetention?: CacheRetention;
  /** Left out: the saved ones of `providerId`, or none. */
  headers?: Record<string, string>;
  compat?: JsonObject | null;
  proxy?: ProviderProxy;
}

/** One model entry inside a portable zero-secret configuration export. */
export interface ExportedModelConfig {
  modelId: string;
  name: string;
  protocol: ModelProtocol | null;
  protocols?: ModelProtocol[] | null;
  baseUrl: string | null;
  fullUrl: boolean;
  contextWindow: number;
  maxOutputTokens: number;
  reasoningLevels: SupportedReasoningLevel[];
  reasoningOffParam: string | null;
  input: ModelInputKind[];
  compat: JsonObject | null;
  authMode: AuthMode | null;
  cacheRetention: CacheRetention | null;
}

/** One provider entry inside a portable zero-secret configuration export. Never contains API key secrets. */
export interface ExportedProviderConfig {
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  fullUrl: boolean;
  apiKeyEnv: string | null;
  authMode: AuthMode;
  cacheRetention: CacheRetention;
  headers: Record<string, string>;
  compat: JsonObject | null;
  proxy: ProviderProxy;
  models: ExportedModelConfig[];
}

/** Portable zero-secret JSON document returned by `modelProvider/exportConfig` and accepted by `importConfig`. */
export interface ExportedModelsConfig {
  version: 1;
  providers: ExportedProviderConfig[];
}

/** Summary returned after merging an imported configuration into the local store. */
export interface ImportModelsResult {
  importedProviders: number;
  importedModels: number;
  skippedModels: number;
  /** Newly created providers that currently have no resolved environment variable key. */
  needsApiKeyCount: number;
}

/** The classification of a failed model request. Not an RPC error code. */
export const ModelErrorCode = {
  unavailable: "model.unavailable",
  credentialUnavailable: "model.credential_unavailable",
  unauthorized: "model.unauthorized",
  notFound: "model.not_found",
  rateLimited: "model.rate_limited",
  quotaExceeded: "model.quota_exceeded",
  contextOverflow: "model.context_overflow",
  invalidRequest: "model.invalid_request",
  imageUnavailable: "model.image_unavailable",
  refused: "model.refused",
  network: "model.network",
  timeout: "model.timeout",
  serverError: "model.server_error",
  emptyResponse: "model.empty_response",
  unknown: "model.unknown",
} as const;
export type ModelErrorCode = (typeof ModelErrorCode)[keyof typeof ModelErrorCode];

/** The fixed sentence of each classification. Saved with failed messages: the wording does not change. */
export const ModelErrorMessage = {
  "model.unavailable": "Model, provider or protocol adapter is not available",
  "model.credential_unavailable": "Stored API key could not be read",
  "model.unauthorized": "Provider rejected the credentials",
  "model.not_found": "Provider returned not found",
  "model.rate_limited": "Provider rate limit reached",
  "model.quota_exceeded": "Provider quota exhausted",
  "model.context_overflow": "Input exceeds the model context window",
  "model.invalid_request": "Provider rejected the request",
  "model.image_unavailable":
    "Request not sent. An image could not be read or exceeded the image budget. Check the attachments and retry.",
  "model.refused": "Provider refused to generate content",
  "model.network": "Network error while contacting the provider",
  "model.timeout": "Provider did not respond in time",
  "model.server_error": "Provider server error",
  "model.empty_response": "Provider returned no content",
  "model.unknown": "Model request failed",
} as const satisfies Record<ModelErrorCode, string>;

/** Why a model request failed. */
export interface ModelError {
  code: ModelErrorCode;
  /** The fixed sentence of the classification; for logs, not for the user. */
  message: string;
  /** The original error text, redacted. */
  rawMessage?: string;
  /** Server-requested wait in milliseconds (from `Retry-After` on 429/503), when present. */
  retryAfterMs?: number;
}

export interface ModelUsage {
  /** The part of the input that neither hit nor filled the cache. */
  inputTokens: number;
  /** The output, thinking included. */
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  /** The part of the output spent on thinking, when the provider reports it. */
  reasoningTokens?: number;
}

/** Monotonic wall-clock timing for the final attempt of one model request. */
export interface ModelTiming {
  /** Host timings include preparation, all attempts and retry delays. First text is recorded once per turn. */
  host?: { preparationMs: number; requestMs: number; retries: number; firstTextMs?: number };
  /** Duration from request dispatch to stream end, in milliseconds. */
  durationMs: number;
  /** Time from request dispatch to the first non-empty content delta, in milliseconds. */
  ttftMs?: number;
  /** Decode duration from the first non-empty content delta to stream end, in milliseconds. */
  decodeMs?: number;
}

/** A base64-encoded image passed to a vision-capable model (user input or tool output). */
export interface ModelImagePart {
  type: "image";
  mimeType: string;
  /** Raw base64 payload (no `data:` URI prefix). */
  data: string;
}

/** A plain text content segment inside a multipart model message or tool result. */
export interface ModelTextPart {
  type: "text";
  text: string;
}

/** One content segment inside a tool result. */
export type ModelContentPart = ModelTextPart | ModelImagePart;

/** A tool declaration sent to the model. */
export interface ModelToolDefinition {
  name: string;
  description: string;
  /** JSON Schema object describing the tool's arguments. */
  parameters: JsonObject;
}

/** One active tool-set snapshot aligned to `messages[beforeMessageIndex]` for native mid-conversation tool deltas. */
export interface ModelToolTimelineEntry {
  beforeMessageIndex: number;
  tools: ModelToolDefinition[];
}

/** Provider-neutral tool choice directive. */
export type ToolChoice = "auto" | "none";

/** A tool invocation requested by the model. */
export interface ToolCallBlock {
  type: "toolCall";
  id: string;
  name: string;
  arguments: JsonObject;
  /** Present when the model emitted invalid JSON arguments; fed back as a structured tool error. */
  argumentsError?: string;
}

export type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; redacted?: boolean; durationMs?: number }
  | ToolCallBlock;

export type AssistantOutcome = "completed" | "truncated" | "interrupted" | "failed";

/** The result of one model request. */
export interface AssistantOutput {
  blocks: AssistantBlock[];
  outcome: AssistantOutcome;
  /** The provider's own finish reason; for diagnosis only. */
  rawFinishReason?: string;
  /** Always there with `failed`, never otherwise. */
  error?: ModelError;
  usage?: ModelUsage;
  /** Monotonic timing measured for the final attempt of this request. */
  timing?: ModelTiming;
  /** Protocol-native state the producing adapter needs back on the next request. Nobody else reads it. */
  replay?: { adapter: string; version: number; data: JsonValue };
}

export type ModelMessage =
  | { role: "user"; text: string; images?: ModelImagePart[] }
  | { role: "assistant"; output: AssistantOutput; source: { providerId: ModelProviderId; modelId: string } }
  | {
      role: "toolResult";
      toolCallId: string;
      toolName: string;
      content: ModelContentPart[];
      isError: boolean;
      durationMs?: number;
    };

export interface ModelRequest {
  modelId: ModelId;
  /** Wire protocol to use for this request; defaults to the model's default protocol. */
  protocol?: ModelProtocol;
  system: string;
  /** Optional static system segments (e.g. `[globalBase, projectAndPreset]`) for dual cache breakpoints on Anthropic. */
  systemParts?: readonly string[];
  messages: ModelMessage[];
  /** Tools declared for this request; omitted or empty means plain text generation. */
  tools?: ModelToolDefinition[];
  /**
   * Optional ordered snapshots of `tools` across the active window (`>= 2` entries when tools changed mid-window).
   * Adapters for providers supporting native incremental tool updates emit inline diffs instead of rewriting the leading tool list.
   */
  toolTimeline?: ModelToolTimelineEntry[];
  /** Optional provider-neutral tool choice (`"auto"` or `"none"`). */
  toolChoice?: ToolChoice;
  reasoning: ReasoningLevel;
  /** Optional sampling temperature override (e.g. `0` for deterministic auto-review). */
  temperature?: number;
  /** Optional stable prompt-cache / sticky-routing session key (e.g. root `sessionId` or `guardian:<id>`). */
  cacheKey?: string;
  /**
   * When `true`, sends a 1-token non-continuing replay ping (`maxTokens: 1, disableContinuation: true, maxRetries: 0`)
   * solely to refresh provider prompt cache TTL; adapters skip non-replayable models (e.g. budget-based thinking).
   */
  cacheWarming?: boolean;
  /** Host preflight of the final prompt including tools and attachments. Internal only, never serialized to the provider. */
  estimatedInputTokens?: number;
  /** Left out: the model's `maxOutputTokens`. */
  maxOutputTokens?: number;
}

export type ModelStreamEvent =
  | { type: "start" }
  | { type: "text.delta"; index: number; text: string }
  | { type: "thinking.delta"; index: number; text: string }
  | { type: "toolcall.start"; index: number; id: string; name: string }
  | { type: "toolcall.delta"; index: number; delta: string }
  | { type: "block.end"; index: number; block: AssistantBlock }
  | {
      type: "retrying";
      attempt: number;
      maxAttempts: number;
      delayMs: number;
      retryAt: number;
      errorCode: ModelErrorCode;
    }
  | { type: "end"; output: AssistantOutput };

export type CheckResult =
  | { type: "ok"; via: "request" | "list"; latencyMs: number }
  | { type: "failed"; error: ModelError };

/** A model the provider offers, with the capacity filled in. */
export interface RemoteModel {
  modelId: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  reasoningLevels: SupportedReasoningLevel[];
  input: ModelInputKind[];
  /** Wire protocols advertised by gateway metadata (e.g. `supported_endpoint_types` or `owned_by`), when present. */
  protocols?: ModelProtocol[];
  /** Raw `owned_by` metadata from the gateway, when present. */
  ownedBy?: string;
  /** The saved provider already has a model of this name. */
  added: boolean;
}

export type RemoteModelsResult = { type: "ok"; models: RemoteModel[] } | { type: "failed"; error: ModelError };

declare module "@sokami/contracts" {
  interface Methods {
    "modelProvider/list": { params: Record<string, never>; result: { providers: ModelProvider[] } };
    "modelProvider/create": { params: ModelProviderInput; result: { provider: ModelProvider } };
    "modelProvider/update": {
      params: { providerId: ModelProviderId; revision: string; patch: ModelProviderPatch };
      result: { provider: ModelProvider };
    };
    "modelProvider/delete": { params: { providerId: ModelProviderId }; result: Record<string, never> };
    "modelProvider/check": { params: ModelProviderDraft; result: CheckResult };
    "modelProvider/listRemoteModels": { params: ModelProviderDraft; result: RemoteModelsResult };
    "modelProvider/revealApiKey": { params: { providerId: ModelProviderId }; result: { apiKey: string | null } };
    "modelProvider/exportConfig": { params: Record<string, never>; result: { config: ExportedModelsConfig } };
    "modelProvider/importConfig": { params: { config: ExportedModelsConfig }; result: ImportModelsResult };
    "model/create": { params: ModelInput; result: { model: Model } };
    "model/update": { params: { modelId: ModelId; revision: string; patch: ModelPatch }; result: { model: Model } };
    "model/delete": { params: { modelId: ModelId }; result: Record<string, never> };
    "model/setDefault": {
      params: { modelId: ModelId; protocol: ModelProtocol | null; reasoning: ReasoningLevel };
      result: Record<string, never>;
    };
    "model/check": { params: { modelId: ModelId; protocol?: ModelProtocol }; result: CheckResult };
  }
  interface Notifications {
    /** A provider was created or changed; carries all its models. Insert or replace by id. */
    "modelProvider/updated": { provider: ModelProvider };
    "modelProvider/removed": { providerId: ModelProviderId };
    "model/updated": { model: Model };
    "model/removed": { modelId: ModelId; providerId: ModelProviderId };
  }
  interface SettingValues {
    /** The model new sessions use. */
    "models.defaultModel": ModelId | null;
    /** The wire protocol new sessions prefer when the default model supports multiple protocols. */
    "models.defaultProtocol": ModelProtocol | null;
    /** The reasoning level new sessions use. */
    "models.defaultReasoning": ReasoningLevel;
    /** Max automatic retries on transient errors (`0` disables auto-retry). */
    "models.retryMaxAttempts": number;
    /** Delay strategy between automatic retries. */
    "models.retryStrategy": RetryStrategy;
    /** Base delay in milliseconds before retrying. */
    "models.retryBaseDelayMs": number;
    /** Global outbound proxy mode for Host model requests. */
    "models.proxyMode": GlobalProxyMode;
    /** Custom outbound proxy URL when `models.proxyMode` is `"custom"`. */
    "models.proxyUrl": string;
    /** Comma- or semicolon-separated host bypass patterns (`NO_PROXY`). */
    "models.noProxy": string;
  }
}

/** RPC error codes of the provider configuration methods. */
export const ModelProviderErrorCode = {
  notFound: "model_provider.not_found",
  conflict: "model_provider.conflict",
} as const;
export type ModelProviderErrorCode = (typeof ModelProviderErrorCode)[keyof typeof ModelProviderErrorCode];

/** RPC error codes of the model configuration methods. `model.not_found` here means the id is not configured. */
export const ModelConfigErrorCode = {
  notFound: "model.not_found",
  providerNotFound: "model.provider_not_found",
  conflict: "model.conflict",
  duplicate: "model.duplicate",
  invalidCapacity: "model.invalid_capacity",
} as const;
export type ModelConfigErrorCode = (typeof ModelConfigErrorCode)[keyof typeof ModelConfigErrorCode];

/** What a model gets when no catalogue knows it. */
export const ConservativeModelDefaults: {
  contextWindow: number;
  maxOutputTokens: number;
  reasoningLevels: SupportedReasoningLevel[];
  input: ModelInputKind[];
} = { contextWindow: 128000, maxOutputTokens: 8192, reasoningLevels: [], input: ["text"] };

/** Limits the GUI aligns its inputs with. */
export const ModelLimits = {
  providerNameMaxLength: 100,
  modelNameMaxLength: 200,
  modelIdMaxLength: 200,
  apiKeyEnvMaxLength: 128,
  reasoningOffParamMaxLength: 64,
  proxyUrlMaxLength: 2048,
  noProxyMaxLength: 4096,
  maxHeaders: 32,
  headerValueMaxLength: 8192,
  compatMaxBytes: 16384,
} as const;
export type ModelLimits = typeof ModelLimits;
