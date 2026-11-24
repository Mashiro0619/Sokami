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
import { initial } from "./migrations/0001-initial.ts";
import { createRequests } from "./requests.ts";
import { registerRpc } from "./rpc.ts";
import { ModelService } from "./service.ts";
import { createConfigStore } from "./store.ts";

export type {
  AdapterCall,
  AdapterEndpoint,
  AdapterRemoteModel,
  ModelAdapter,
  ModelDefaults,
} from "./adapter.ts";
export type {
  AssistantBlock,
  AssistantOutput,
  CheckResult,
  Model,
  ModelError,
  ModelInput,
  ModelMessage,
  ModelPatch,
  ModelProtocol,
  ModelProvider,
  ModelProviderDraft,
  ModelProviderInput,
  ModelProviderPatch,
  ModelRequest,
  ModelStreamEvent,
  ModelUsage,
  ReasoningLevel,
  RemoteModel,
  RemoteModelsResult,
} from "./protocol.ts";
export { ModelConfigErrorCode, ModelErrorCode, ModelErrorMessage, ModelProviderErrorCode } from "./protocol.ts";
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
export function apply(ctx: Context, config: z.output<typeof Config>): void {
  const logger = ctx.logger;
  const rpc = ctx.rpc;
  const settings = ctx.settings;
  // Called through this plugin's context: the credentials belong to `models`.
  const credentials = ctx.credentials;
  ctx.storage.migrate("models", [initial]);
  settings.declare("models.defaultModel", {
    schema: z.custom<ModelId>((value) => isId("mdl", value)).nullable(),
    default: null,
  });
  settings.declare("models.defaultReasoning", {
    schema: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
    default: "off",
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
    notifyProviderUpdated: (provider) => rpc.notify("modelProvider/updated", { provider }),
    notifyProviderRemoved: (providerId) => rpc.notify("modelProvider/removed", { providerId }),
    notifyModelUpdated: (model) => rpc.notify("model/updated", { model }),
    notifyModelRemoved: (modelId, providerId) => rpc.notify("model/removed", { modelId, providerId }),
    defaultModel: () => settings.get("models.defaultModel"),
    clearDefaultModel: () => settings.set("models.defaultModel", null),
    warn: (message, fields) => logger.warn(message, fields),
  });
  const unloaded = new AbortController();
  ctx.effect(() => () => unloaded.abort());
  const requests = createRequests({
    store,
    adapters,
    credentials: { get: (id) => credentials.get(id) },
    timeouts: config,
    clock: () => performance.now(),
    unloaded: unloaded.signal,
    error: (message, fields) => logger.error(message, fields),
  });
  registerRpc(ctx, store, requests);
  new ModelService(ctx, store, requests, adapters);
}
