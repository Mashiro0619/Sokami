// Host plugin `models`: provider and model configuration, the one entry for model requests, the adapter registry.
// Provides ctx.models, modelProvider/* and model/*.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type ModelId } from "@sokami/contracts";
// Type only: they bring in the declarations of the services this plugin injects.
import type {} from "@sokami/host-credentials";
import type {} from "@sokami/host-rpc";
import type {} from "@sokami/host-settings";
import type {} from "@sokami/host-storage";
import { z } from "zod";
import { createAdapterRegistry } from "./adapter.ts";
import { isValidProxyUrl } from "./endpoint.ts";
import { initial } from "./migrations/0001-initial.ts";
import { proxyAndReasoningOff } from "./migrations/0002-proxy-and-reasoning-off.ts";
import { multiProtocolAndCapabilities } from "./migrations/0003-multi-protocol-and-capabilities.ts";
import { multiProtocolSelection } from "./migrations/0004-multi-protocol-selection.ts";
import { cacheRetentionMigration } from "./migrations/0005-cache-retention.ts";
import { credentialCleanup } from "./migrations/0006-credential-cleanup.ts";
import { MODEL_PROTOCOLS, ModelLimits } from "./protocol.ts";
import { createRequests } from "./requests.ts";
import { registerRpc, sanitizeProviderForRemote } from "./rpc.ts";
import { ModelService } from "./service.ts";
import { createConfigStore } from "./store.ts";

export type {
  AdapterCall,
  AdapterEndpoint,
  AdapterRemoteModel,
  EffectiveProxy,
  ModelAdapter,
  ModelDefaults,
} from "./adapter.ts";
export type {
  AssistantBlock,
  AssistantOutput,
  AuthMode,
  CacheRetention,
  CheckResult,
  ExportedModelConfig,
  ExportedModelsConfig,
  ExportedProviderConfig,
  GlobalProxyMode,
  ImportModelsResult,
  Model,
  ModelContentPart,
  ModelError,
  ModelImagePart,
  ModelInput,
  ModelMessage,
  ModelPatch,
  ModelProtocol,
  ModelProvider,
  ModelProviderApiKey,
  ModelProviderDraft,
  ModelProviderInput,
  ModelProviderPatch,
  ModelRequest,
  ModelStreamEvent,
  ModelTextPart,
  ModelTiming,
  ModelToolDefinition,
  ModelToolTimelineEntry,
  ModelUsage,
  ProviderProxy,
  ReasoningLevel,
  RemoteModel,
  RemoteModelsResult,
  RetryStrategy,
  ToolCallBlock,
  ToolChoice,
} from "./protocol.ts";
export { ModelConfigErrorCode, ModelErrorCode, ModelErrorMessage, ModelProviderErrorCode } from "./protocol.ts";
export {
  computeRetryDelayMs,
  isRetryableErrorCode,
  RETRYABLE_MODEL_ERROR_CODES,
  resolveEffectiveBaseUrl,
  resolveEffectiveProxy,
  resolveModelProtocols,
} from "./requests.ts";
export type { ModelService } from "./service.ts";

declare module "@deepseek-ai/cordis" {
  interface Context {
    models: ModelService;
  }
}

export const name = "models";
export const inject = ["storage", "rpc", "credentials", "settings"];

export const Config = z.strictObject({
  /** The longest wait for the first stream event and between two stream events, in milliseconds. */
  streamIdleTimeoutMs: z.number().int().min(1000).default(300000),
  /** The longest wait for an adapter's `end` after an abort, in milliseconds. */
  abortGraceMs: z.number().int().min(0).default(5000),
  /** The longest wait of `check()`, in milliseconds. */
  checkTimeoutMs: z.number().int().min(1000).default(30000),
  /** The longest wait of `listRemoteModels()`, in milliseconds. */
  listTimeoutMs: z.number().int().min(1000).default(30000),
});

/** Runs the migration, declares the two settings, registers the methods and provides the service. */
export async function apply(ctx: Context, config: z.output<typeof Config>): Promise<void> {
  const logger = ctx.logger;
  const rpc = ctx.rpc;
  const settings = ctx.settings;
  // Called through this plugin's context: the credentials belong to `models`.
  const credentials = ctx.credentials;
  ctx.storage.migrate("models", [
    initial,
    proxyAndReasoningOff,
    multiProtocolAndCapabilities,
    multiProtocolSelection,
    cacheRetentionMigration,
    credentialCleanup,
  ]);
  settings.declare("models.defaultModel", {
    serviceOnly: true,
    schema: z.custom<ModelId>((value) => isId("mdl", value)).nullable(),
    default: null,
  });
  settings.declare("models.defaultProtocol", {
    serviceOnly: true,
    schema: z.enum(MODEL_PROTOCOLS).nullable(),
    default: null,
  });
  settings.declare("models.defaultReasoning", {
    serviceOnly: true,
    schema: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
    default: "off",
  });
  settings.declare("models.retryMaxAttempts", {
    schema: z.number().int().min(0).max(100),
    default: 3,
  });
  settings.declare("models.retryStrategy", {
    schema: z.enum(["exponential", "fixed"]),
    default: "exponential",
  });
  settings.declare("models.retryBaseDelayMs", {
    schema: z.number().int().min(100).max(300_000),
    default: 2000,
  });
  settings.declare("models.proxyMode", {
    schema: z.enum(["system", "direct", "custom"]),
    default: "system",
  });
  settings.declare("models.proxyUrl", {
    schema: z
      .string()
      .max(ModelLimits.proxyUrlMaxLength)
      .refine(
        (value) => isValidProxyUrl(value, { allowEmpty: true }),
        "must be empty or a valid http(s)/socks5(h) proxy URL",
      ),
    default: "",
  });
  settings.declare("models.noProxy", {
    schema: z
      .string()
      .max(4096)
      .refine((value) => !/[\r\n\0]/.test(value), "must not contain control characters"),
    default: "",
  });

  const adapters = createAdapterRegistry();
  const store = createConfigStore({
    storage: ctx.storage,
    credentials: {
      set: (id, secret) => credentials.set(id, secret),
      get: (id) => credentials.get(id),
      delete: (id) => credentials.delete(id),
    },
    adapters,
    now: Date.now,
    notifyProviderUpdated: (provider) => {
      rpc.notifyOrigin("local", "modelProvider/updated", { provider });
      rpc.notifyOrigin("remote", "modelProvider/updated", { provider: sanitizeProviderForRemote(provider) });
    },
    notifyProviderRemoved: (providerId) => rpc.notify("modelProvider/removed", { providerId }),
    notifyModelUpdated: (model) => rpc.notify("model/updated", { model }),
    notifyModelRemoved: (modelId, providerId) => rpc.notify("model/removed", { modelId, providerId }),
    defaultModel: () => settings.get("models.defaultModel"),
    clearDefaultModel: () => {
      settings.setMany({
        "models.defaultModel": null,
        "models.defaultProtocol": null,
        "models.defaultReasoning": "off",
      });
    },
    warn: (message, fields) => logger.warn(message, fields),
  });
  await store.retryCredentialCleanup();
  const unloaded = new AbortController();
  ctx.effect(() => () => unloaded.abort());
  const requests = createRequests({
    store,
    adapters,
    credentials: { get: (id) => credentials.get(id) },
    timeouts: config,
    clock: () => performance.now(),
    retryPolicy: () => ({
      maxAttempts: settings.get("models.retryMaxAttempts"),
      strategy: settings.get("models.retryStrategy"),
      baseDelayMs: settings.get("models.retryBaseDelayMs"),
    }),
    globalProxy: () => ({
      mode: settings.get("models.proxyMode"),
      url: settings.get("models.proxyUrl"),
      noProxy: settings.get("models.noProxy"),
    }),
    unloaded: unloaded.signal,
    error: (message, fields) => logger.error(message, fields),
  });
  registerRpc(ctx, store, requests);
  new ModelService(ctx, store, requests, adapters);
}
