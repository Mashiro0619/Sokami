// The `modelProvider/*` and `model/*` methods: the params schemas and the handlers.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type JsonObject, type ModelId, type ModelProviderId, type ParamsOf } from "@sokami/contracts";
import { z } from "zod";
import { ModelLimits } from "./protocol.ts";
import type { ModelRequests } from "./requests.ts";
import type { ConfigStore } from "./store.ts";

/** The most characters an API key can have. */
export const API_KEY_MAX_LENGTH = 8192;

/** The most characters a base URL can have. */
export const BASE_URL_MAX_LENGTH = 2048;

const HTTP_TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
// CR, LF and NUL cannot be part of a header value.
const HEADER_VALUE_FORBIDDEN = /[\r\n\0]/;
// What a header can carry: visible ASCII.
const KEY_CHARACTERS = /^[\x21-\x7E]+$/;

const providerId = z.custom<ModelProviderId>((value) => isId("mpr", value));
const modelKey = z.custom<ModelId>((value) => isId("mdl", value));
const revision = z.string().regex(/^[1-9][0-9]*$/);
const protocol = z.enum(["openai-completions", "openai-responses", "anthropic-messages"]);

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

const baseUrl = z
  .string()
  .max(BASE_URL_MAX_LENGTH)
  .refine((value) => {
    const text = value.trim();
    if (!URL.canParse(text)) return false;
    const url = new URL(text);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.username === "" &&
      url.password === "" &&
      // `search` and `hash` are empty for a bare "?" or "#": the text itself is checked too.
      !text.includes("?") &&
      !text.includes("#")
    );
  }, "must be an http(s) URL without credentials, query or fragment");

const apiKey = z
  .string()
  .max(API_KEY_MAX_LENGTH)
  .refine((value) => KEY_CHARACTERS.test(value.trim()), "must be 1 or more characters a header can carry");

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

/** The params schema of `modelProvider/list`. */
export const providerListSchema: z.ZodType<ParamsOf<"modelProvider/list">> = z.strictObject({});

/** The params schema of `modelProvider/create`. */
export const providerCreateSchema: z.ZodType<ParamsOf<"modelProvider/create">> = z.strictObject({
  name: providerName,
  protocol,
  baseUrl,
  apiKey: apiKey.exactOptional(),
  headers: headers.exactOptional(),
  compat: compat.exactOptional(),
});

/** The params schema of `modelProvider/update`. */
export const providerUpdateSchema: z.ZodType<ParamsOf<"modelProvider/update">> = z.strictObject({
  providerId,
  revision,
  patch: z.strictObject({
    name: providerName.exactOptional(),
    protocol: protocol.exactOptional(),
    baseUrl: baseUrl.exactOptional(),
    apiKey: apiKey.nullable().exactOptional(),
    headers: headers.exactOptional(),
    compat: compat.exactOptional(),
  }),
});

/** The params schema of `modelProvider/delete`. */
export const providerDeleteSchema: z.ZodType<ParamsOf<"modelProvider/delete">> = z.strictObject({ providerId });

const draft = z.strictObject({
  providerId: providerId.exactOptional(),
  protocol,
  baseUrl,
  apiKey: apiKey.nullable().exactOptional(),
  headers: headers.exactOptional(),
  compat: compat.exactOptional(),
});

/** The params schema of `modelProvider/check`. */
export const providerCheckSchema: z.ZodType<ParamsOf<"modelProvider/check">> = draft;

/** The params schema of `modelProvider/listRemoteModels`. */
export const providerListRemoteModelsSchema: z.ZodType<ParamsOf<"modelProvider/listRemoteModels">> = draft;

/** The params schema of `model/create`. */
export const modelCreateSchema: z.ZodType<ParamsOf<"model/create">> = z
  .strictObject({
    providerId,
    modelId: upstreamModelId,
    name: modelName.exactOptional(),
    contextWindow: tokens.exactOptional(),
    maxOutputTokens: tokens.exactOptional(),
    reasoningLevels: reasoningLevels.exactOptional(),
    input: input.exactOptional(),
  })
  .refine(fits, FITS_MESSAGE);

/** The params schema of `model/update`. */
export const modelUpdateSchema: z.ZodType<ParamsOf<"model/update">> = z.strictObject({
  modelId: modelKey,
  revision,
  patch: z
    .strictObject({
      modelId: upstreamModelId.exactOptional(),
      name: modelName.exactOptional(),
      contextWindow: tokens.exactOptional(),
      maxOutputTokens: tokens.exactOptional(),
      reasoningLevels: reasoningLevels.exactOptional(),
      input: input.exactOptional(),
    })
    .refine(fits, FITS_MESSAGE),
});

/** The params schema of `model/delete`. */
export const modelDeleteSchema: z.ZodType<ParamsOf<"model/delete">> = z.strictObject({ modelId: modelKey });

/** Registers the nine methods. */
export function registerRpc(ctx: Context, store: ConfigStore, requests: ModelRequests): void {
  ctx.rpc.method("modelProvider/list", {
    params: providerListSchema,
    handler: () => ({ providers: store.listProviders() }),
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
}
