// The `modelProvider/*` and `model/*` methods: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import {
  isId,
  type JsonObject,
  type ModelId,
  type ModelProviderId,
  type ParamsOf,
  SokamiError,
} from "@sokami/contracts";
import { z } from "zod";
import {
  API_KEY_ENV_PATTERN,
  BASE_URL_MAX_LENGTH,
  isValidEndpointUrl,
  isValidProxyUrl,
  resolveModelProtocols,
} from "./endpoint.ts";
import { MODEL_PROTOCOLS, ModelLimits, type ModelProvider, type ProviderProxy } from "./protocol.ts";
import type { ModelRequests } from "./requests.ts";
import type { ConfigStore } from "./store.ts";

/** The most characters an API key can have. */
export const API_KEY_MAX_LENGTH = 8192;

export { BASE_URL_MAX_LENGTH };

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// CR, LF and NUL cannot be part of a header value.
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;
// What a header can carry: visible ASCII.
const KEY_CHARACTERS = /^[\x21-\x7E]+$/;

const providerId = z.custom<ModelProviderId>((value) => isId("mpr", value));
const modelKey = z.custom<ModelId>((value) => isId("mdl", value));
const revision = z.string().regex(/^[1-9][0-9]*$/);
const protocol = z.enum(MODEL_PROTOCOLS);
const protocolsList = z
  .array(protocol)
  .min(1)
  .max(4)
  .refine((value) => new Set(value).size === value.length, "must not repeat a protocol");
const authMode = z.enum(["default", "bearer"]);
const cacheRetention = z.enum(["none", "short", "long"]);

// Checked on the trimmed text, handed on as it came: the store trims again.
function trimmedLength(max: number): z.ZodString {
  return z.string().refine((value) => {
    const length = value.trim().length;
    return length >= 1 && length <= max;
  }, `must be 1 to ${max} characters after trimming`);
}

const providerName = trimmedLength(ModelLimits.providerNameMaxLength);
const modelName = trimmedLength(ModelLimits.modelNameMaxLength);
const upstreamModelId = trimmedLength(ModelLimits.modelIdMaxLength);

// Basic URL syntax check allowing query strings; callers refine query allowance against `fullUrl`.
const anyEndpointUrl = z
  .string()
  .max(BASE_URL_MAX_LENGTH)
  .refine((value) => isValidEndpointUrl(value, true), "must be an http(s) URL without credentials or fragment");

const apiKey = z
  .string()
  .max(API_KEY_MAX_LENGTH)
  .refine((value) => KEY_CHARACTERS.test(value.trim()), "must be 1 or more characters a header can carry");

const apiKeyEnv = z
  .string()
  .max(ModelLimits.apiKeyEnvMaxLength)
  .refine((value) => API_KEY_ENV_PATTERN.test(value.trim()), "must be a valid environment variable name")
  .nullable();

const headers = z
  .record(
    z.string().regex(HTTP_TOKEN),
    z
      .string()
      .max(ModelLimits.headerValueMaxLength)
      .refine((value) => !HEADER_VALUE_FORBIDDEN.test(value), "must not contain CR, LF or NUL"),
  )
  .refine((value) => Object.keys(value).length <= ModelLimits.maxHeaders, `at most ${ModelLimits.maxHeaders} headers`);

const compat = z
  .custom<JsonObject>((value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
    // It arrived as JSON, so it serialises; the size is that of its UTF-8 text.
    return Buffer.byteLength(JSON.stringify(value), "utf8") <= ModelLimits.compatMaxBytes;
  }, `must be a JSON object of at most ${ModelLimits.compatMaxBytes} bytes`)
  .nullable();

const proxyUrl = z
  .string()
  .max(ModelLimits.proxyUrlMaxLength)
  .refine((value) => isValidProxyUrl(value), "must be an http(s) or socks5(h) proxy URL");

const providerProxy = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("inherit") }),
  z.strictObject({ mode: z.literal("direct") }),
  z.strictObject({ mode: z.literal("custom"), url: proxyUrl }),
]);

const reasoningOffParam = z
  .string()
  .max(ModelLimits.reasoningOffParamMaxLength)
  .refine((value) => !/[\r\n\0]/.test(value), "must not contain control characters")
  .nullable();

const tokens = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const reasoningLevels = z
  .array(z.enum(["minimal", "low", "medium", "high", "xhigh", "max"]))
  .refine((value) => new Set(value).size === value.length, "must not repeat a level");
const input = z
  .array(z.enum(["text", "image"]))
  .refine((value) => value.includes("text") && new Set(value).size === value.length, "must contain text once");

function fits(value: { contextWindow?: number | undefined; maxOutputTokens?: number | undefined }): boolean {
  return (
    value.contextWindow === undefined ||
    value.maxOutputTokens === undefined ||
    value.maxOutputTokens <= value.contextWindow
  );
}
const FITS_MESSAGE = "maxOutputTokens must not exceed contextWindow";
const QUERY_MESSAGE = "baseUrl must not include a query string unless fullUrl is enabled";

/** The params schema of `modelProvider/list`. */
export const providerListSchema: z.ZodType<ParamsOf<"modelProvider/list">> = z.strictObject({});

const providerOptionalFields = {
  fullUrl: z.boolean().exactOptional(),
  apiKeyEnv: apiKeyEnv.exactOptional(),
  authMode: authMode.exactOptional(),
  cacheRetention: cacheRetention.exactOptional(),
  headers: headers.exactOptional(),
  compat: compat.exactOptional(),
  proxy: providerProxy.exactOptional(),
};

/** The params schema of `modelProvider/create`. */
export const providerCreateSchema: z.ZodType<ParamsOf<"modelProvider/create">> = z
  .strictObject({
    name: providerName,
    protocol,
    baseUrl: anyEndpointUrl,
    apiKey: apiKey.exactOptional(),
    ...providerOptionalFields,
  })
  .refine((value) => isValidEndpointUrl(value.baseUrl, value.fullUrl ?? false), QUERY_MESSAGE);

/** The params schema of `modelProvider/update`. */
export const providerUpdateSchema: z.ZodType<ParamsOf<"modelProvider/update">> = z.strictObject({
  providerId,
  revision,
  patch: z
    .strictObject({
      name: providerName.exactOptional(),
      protocol: protocol.exactOptional(),
      baseUrl: anyEndpointUrl.exactOptional(),
      apiKey: apiKey.nullable().exactOptional(),
      ...providerOptionalFields,
    })
    .refine(
      (patch) => patch.baseUrl === undefined || patch.fullUrl !== false || isValidEndpointUrl(patch.baseUrl, false),
      QUERY_MESSAGE,
    ),
});

/** The params schema of `modelProvider/delete`. */
export const providerDeleteSchema: z.ZodType<ParamsOf<"modelProvider/delete">> = z.strictObject({ providerId });

const draft = z
  .strictObject({
    providerId: providerId.exactOptional(),
    protocol,
    baseUrl: anyEndpointUrl,
    apiKey: apiKey.nullable().exactOptional(),
    ...providerOptionalFields,
  })
  .refine(
    (value) =>
      value.fullUrl === true ||
      (value.providerId !== undefined && value.fullUrl === undefined) ||
      isValidEndpointUrl(value.baseUrl, false),
    QUERY_MESSAGE,
  );

/** The params schema of `modelProvider/check`. */
export const providerCheckSchema: z.ZodType<ParamsOf<"modelProvider/check">> = draft;

/** The params schema of `modelProvider/listRemoteModels`. */
export const providerListRemoteModelsSchema: z.ZodType<ParamsOf<"modelProvider/listRemoteModels">> = draft;

/** The params schema of `modelProvider/revealApiKey`. */
export const providerRevealApiKeySchema: z.ZodType<ParamsOf<"modelProvider/revealApiKey">> = z.strictObject({
  providerId,
});

const exportedModelSchema = z
  .strictObject({
    modelId: upstreamModelId,
    name: modelName,
    protocol: protocol.nullable(),
    protocols: protocolsList.nullable().exactOptional(),
    baseUrl: anyEndpointUrl.nullable(),
    fullUrl: z.boolean(),
    contextWindow: tokens,
    maxOutputTokens: tokens,
    reasoningLevels,
    reasoningOffParam,
    input,
    compat,
    authMode: authMode.nullable(),
    cacheRetention: cacheRetention.nullable(),
  })
  .refine(fits, FITS_MESSAGE)
  .refine((value) => value.baseUrl === null || isValidEndpointUrl(value.baseUrl, value.fullUrl), QUERY_MESSAGE);

const exportedProviderSchema = z
  .strictObject({
    name: providerName,
    protocol,
    baseUrl: anyEndpointUrl,
    fullUrl: z.boolean(),
    apiKeyEnv,
    authMode,
    cacheRetention,
    headers,
    compat,
    proxy: providerProxy,
    models: z.array(exportedModelSchema).max(1000),
  })
  .refine((value) => isValidEndpointUrl(value.baseUrl, value.fullUrl), QUERY_MESSAGE);

/** The params schema of `modelProvider/exportConfig`. */
export const providerExportConfigSchema: z.ZodType<ParamsOf<"modelProvider/exportConfig">> = z.strictObject({});

/** The params schema of `modelProvider/importConfig`. */
export const providerImportConfigSchema: z.ZodType<ParamsOf<"modelProvider/importConfig">> = z.strictObject({
  config: z.strictObject({
    version: z.literal(1),
    providers: z.array(exportedProviderSchema).max(200),
  }),
});

const modelOptionalFields = {
  name: modelName.exactOptional(),
  protocol: protocol.nullable().exactOptional(),
  protocols: protocolsList.nullable().exactOptional(),
  baseUrl: anyEndpointUrl.nullable().exactOptional(),
  fullUrl: z.boolean().exactOptional(),
  contextWindow: tokens.exactOptional(),
  maxOutputTokens: tokens.exactOptional(),
  reasoningLevels: reasoningLevels.exactOptional(),
  reasoningOffParam: reasoningOffParam.exactOptional(),
  input: input.exactOptional(),
  compat: compat.exactOptional(),
  authMode: authMode.nullable().exactOptional(),
  cacheRetention: cacheRetention.nullable().exactOptional(),
};

/** The params schema of `model/create`. */
export const modelCreateSchema: z.ZodType<ParamsOf<"model/create">> = z
  .strictObject({
    providerId,
    modelId: upstreamModelId,
    ...modelOptionalFields,
  })
  .refine(fits, FITS_MESSAGE)
  .refine(
    (value) =>
      value.baseUrl === undefined ||
      value.baseUrl === null ||
      isValidEndpointUrl(value.baseUrl, value.fullUrl ?? false),
    QUERY_MESSAGE,
  );

/** The params schema of `model/update`. */
export const modelUpdateSchema: z.ZodType<ParamsOf<"model/update">> = z.strictObject({
  modelId: modelKey,
  revision,
  patch: z
    .strictObject({
      modelId: upstreamModelId.exactOptional(),
      ...modelOptionalFields,
    })
    .refine(fits, FITS_MESSAGE)
    .refine(
      (patch) =>
        patch.baseUrl === undefined ||
        patch.baseUrl === null ||
        patch.fullUrl !== false ||
        isValidEndpointUrl(patch.baseUrl, false),
      QUERY_MESSAGE,
    ),
});

/** The params schema of `model/delete`. */
export const modelDeleteSchema: z.ZodType<ParamsOf<"model/delete">> = z.strictObject({ modelId: modelKey });

/** The params schema of `model/check`. */
export const modelCheckSchema: z.ZodType<ParamsOf<"model/check">> = z.strictObject({
  modelId: modelKey,
  protocol: protocol.exactOptional(),
});

function stripProxyUrlCredentials(raw: string): string {
  try {
    const parsed = new URL(raw);
    if (parsed.username !== "" || parsed.password !== "") {
      parsed.username = "";
      parsed.password = "";
      return parsed.toString();
    }
    return raw;
  } catch {
    return "";
  }
}

/** Strips sensitive custom HTTP headers and proxy credentials before exposing provider metadata to remote clients. */
export function sanitizeProviderForRemote(provider: ModelProvider): ModelProvider {
  const proxy: ProviderProxy =
    provider.proxy.mode === "custom"
      ? { mode: "custom", url: stripProxyUrlCredentials(provider.proxy.url) }
      : provider.proxy;
  return {
    ...provider,
    headers: {},
    proxy,
  };
}

/** Registers the provider and model RPC methods. */
export function registerRpc(ctx: Context, store: ConfigStore, requests: ModelRequests): void {
  ctx.rpc.method("modelProvider/list", {
    params: providerListSchema,
    allowRemote: true,
    handler: async (_params, call) => {
      await store.probeCredentials({ notify: false });
      const providers = store.listProviders();
      return {
        providers: call.origin === "remote" ? providers.map(sanitizeProviderForRemote) : providers,
      };
    },
  });
  ctx.rpc.method("modelProvider/create", {
    params: providerCreateSchema,
    handler: async (input) => ({ provider: await store.createProvider(input) }),
  });
  ctx.rpc.method("modelProvider/update", {
    params: providerUpdateSchema,
    handler: async ({ providerId: id, revision: at, patch }) => ({
      provider: await store.updateProvider(id, patch, at),
    }),
  });
  ctx.rpc.method("modelProvider/delete", {
    params: providerDeleteSchema,
    handler: async ({ providerId: id }) => {
      await store.deleteProvider(id);
      return {};
    },
  });
  ctx.rpc.method("modelProvider/check", {
    params: providerCheckSchema,
    // The GUI giving up the wait aborts the request on this side.
    handler: (params, call) => requests.check(params, call.signal),
  });
  ctx.rpc.method("modelProvider/listRemoteModels", {
    params: providerListRemoteModelsSchema,
    handler: (params, call) => requests.listRemoteModels(params, call.signal),
  });
  ctx.rpc.method("modelProvider/revealApiKey", {
    params: providerRevealApiKeySchema,
    handler: async ({ providerId: id }, call) => {
      if (call.origin === "remote") {
        throw new SokamiError("permission.forbidden", "Revealing API keys is only permitted locally");
      }
      return { apiKey: await store.revealApiKey(id) };
    },
  });
  ctx.rpc.method("modelProvider/exportConfig", {
    params: providerExportConfigSchema,
    handler: () => ({ config: store.exportConfig() }),
  });
  ctx.rpc.method("modelProvider/importConfig", {
    params: providerImportConfigSchema,
    handler: ({ config }) => store.importConfig(config),
  });
  ctx.rpc.method("model/create", {
    params: modelCreateSchema,
    handler: (input) => ({ model: store.createModel(input) }),
  });
  ctx.rpc.method("model/update", {
    params: modelUpdateSchema,
    handler: ({ modelId: id, revision: at, patch }) => ({ model: store.updateModel(id, patch, at) }),
  });
  ctx.rpc.method("model/delete", {
    params: modelDeleteSchema,
    handler: ({ modelId: id }) => {
      store.deleteModel(id);
      return {};
    },
  });
  ctx.rpc.method("model/setDefault", {
    params: z.strictObject({
      modelId: modelKey,
      protocol: protocol.nullable(),
      reasoning: z.enum(["off", "minimal", "low", "medium", "high", "xhigh", "max"]),
    }),
    handler: ({ modelId, protocol, reasoning }) => {
      const model = store.getModel(modelId);
      const provider = model && store.getProvider(model.providerId);
      if (!model || !provider) throw new SokamiError("model.not_found", "The selected model is no longer available");
      const { supported } = resolveModelProtocols(provider.protocol, model);
      if (protocol !== null && !supported.includes(protocol))
        throw new SokamiError("model.protocol_unsupported", "The model does not support this protocol");
      if (reasoning !== "off" && !model.reasoningLevels.includes(reasoning))
        throw new SokamiError("model.reasoning_unsupported", "The model does not support this reasoning level");
      ctx.settings.setMany({
        "models.defaultModel": modelId,
        "models.defaultProtocol": supported.length > 1 ? protocol : null,
        "models.defaultReasoning": reasoning,
      });
      return {};
    },
  });
  ctx.rpc.method("model/check", {
    params: modelCheckSchema,
    handler: ({ modelId: id, protocol: chosenProtocol }, call) => requests.checkModel(id, call.signal, chosenProtocol),
  });
}
