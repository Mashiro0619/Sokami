// The Host plugin's contract with the GUI and with adapters' consumers: configuration objects, the model request
// and its result, the nine methods and four notifications. Types and constants only.

import type { JsonObject, JsonValue, ModelId, ModelProviderId } from "@sokami/contracts";

/** The wire protocols a model provider can speak. */
export type ModelProtocol = "openai-completions" | "openai-responses" | "anthropic-messages";

/** How hard the model is asked to think. `off` sends no thinking parameter. */
export type ReasoningLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/** A level a model can be configured to support. */
export type SupportedReasoningLevel = Exclude<ReasoningLevel, "off">;

/** What a model accepts as input. */
export type ModelInputKind = "text" | "image";

/** A configured model provider with its models, oldest first. Never carries the API key. */
export interface ModelProvider {
  id: ModelProviderId;
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  /** `set`: whether a key is saved. `hint`: its last four characters, `null` without a key or for a short one. */
  apiKey: { set: boolean; hint: string | null };
  headers: Record<string, string>;
  compat: JsonObject | null;
  revision: string;
  createdAt: number;
  updatedAt: number;
  models: Model[];
}

/** A configured model of a provider. */
export interface Model {
  id: ModelId;
  providerId: ModelProviderId;
  /** The model name sent to the provider. */
  modelId: string;
  name: string;
  contextWindow: number;
  maxOutputTokens: number;
  /** Empty: the model does not think. */
  reasoningLevels: SupportedReasoningLevel[];
  input: ModelInputKind[];
  revision: string;
  createdAt: number;
  updatedAt: number;
}

export interface ModelProviderInput {
  name: string;
  protocol: ModelProtocol;
  baseUrl: string;
  /** Left out: no key. */
  apiKey?: string;
  headers?: Record<string, string>;
  compat?: JsonObject | null;
}

export interface ModelProviderPatch {
  name?: string;
  protocol?: ModelProtocol;
  baseUrl?: string;
  /** Left out: kept. A string: replaced. `null`: cleared. */
  apiKey?: string | null;
  /** Replaces all headers when given. */
  headers?: Record<string, string>;
  compat?: JsonObject | null;
}

export interface ModelInput {
  providerId: ModelProviderId;
  modelId: string;
  /** Left out: the same as `modelId`. */
  name?: string;
  /** The four below are filled in by the adapter's catalogue when left out. */
  contextWindow?: number;
  maxOutputTokens?: number;
  reasoningLevels?: SupportedReasoningLevel[];
  input?: ModelInputKind[];
}

export type ModelPatch = Partial<Omit<ModelInput, "providerId">>;

/** A provider configuration to try out; it may be a form that is not saved yet. */
export interface ModelProviderDraft {
  /** A saved provider. */
  providerId?: ModelProviderId;
  protocol: ModelProtocol;
  baseUrl: string;
  /** Left out: the saved key of `providerId`. `null`: no key. */
  apiKey?: string | null;
  /** Left out: the saved ones of `providerId`, or none. */
  headers?: Record<string, string>;
  compat?: JsonObject | null;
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

export type AssistantBlock =
  | { type: "text"; text: string }
  | { type: "thinking"; text: string; redacted?: boolean; durationMs?: number };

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
  /** Protocol-native state the producing adapter needs back on the next request. Nobody else reads it. */
  replay?: { adapter: string; version: number; data: JsonValue };
}

export type ModelMessage =
  | { role: "user"; text: string }
  | { role: "assistant"; output: AssistantOutput; source: { providerId: ModelProviderId; modelId: string } };

export interface ModelRequest {
  modelId: ModelId;
  system: string;
  messages: ModelMessage[];
  reasoning: ReasoningLevel;
  /** Left out: the model's `maxOutputTokens`. */
  maxOutputTokens?: number;
}

export type ModelStreamEvent =
  | { type: "start" }
  | { type: "text.delta"; index: number; text: string }
  | { type: "thinking.delta"; index: number; text: string }
  | { type: "block.end"; index: number; block: AssistantBlock }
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
    "model/create": { params: ModelInput; result: { model: Model } };
    "model/update": { params: { modelId: ModelId; revision: string; patch: ModelPatch }; result: { model: Model } };
    "model/delete": { params: { modelId: ModelId }; result: Record<string, never> };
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
    /** The reasoning level new sessions use. */
    "models.defaultReasoning": ReasoningLevel;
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
  maxHeaders: 32,
  headerValueMaxLength: 8192,
  compatMaxBytes: 16384,
} as const;
export type ModelLimits = typeof ModelLimits;
