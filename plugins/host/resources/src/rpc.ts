// The `resource/*` RPC methods: Zod parameter schemas and handlers.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type JsonObject, type ParamsOf, type ResourceId, type SessionId, SokamiError } from "@sokami/contracts";
import { z } from "zod";
import { ResourceErrorCode, ResourceLimits } from "./protocol.ts";
import type { ResourceStore } from "./store.ts";
import { registerUploads } from "./uploads.ts";

const resourceId = z.custom<ResourceId>((value) => isId("res", value));
const BASE64_RE = /^[A-Za-z0-9+/]*={0,2}$/;

const jsonObject = z.custom<JsonObject>((value) => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  try {
    return JSON.stringify(value).length <= 32_768;
  } catch {
    return false;
  }
});

// Base64 length ceiling corresponding to ResourceLimits.maxUploadBytes (+ padding slack).
const MAX_BASE64_LENGTH = Math.ceil((ResourceLimits.maxUploadBytes * 4) / 3) + 16;
export const resourceGetMetaSchema: z.ZodType<ParamsOf<"resource/getMeta">> = z.strictObject({
  resourceId,
});

const textRange = {
  offsetBytes: z.number().int().min(0).exactOptional(),
  maxBytes: z.number().int().min(1).max(ResourceLimits.maxPreviewBytes).exactOptional(),
};
export const resourceReadTextSchema: z.ZodType<ParamsOf<"resource/readText">> = z.strictObject({
  resourceId,
  ...textRange,
});
const readToolOutputSchema: z.ZodType<ParamsOf<"resource/readToolOutput">> = z.strictObject({
  sessionId: z.custom<SessionId>((value) => isId("ses", value)),
  resourceIds: z.array(resourceId).min(1).max(64),
  ...textRange,
});

export const resourceReadImageDataUrlSchema: z.ZodType<ParamsOf<"resource/readImageDataUrl">> = z.strictObject({
  resourceId,
  sessionId: z.custom<SessionId>((value) => isId("ses", value)).exactOptional(),
  maxDimension: z.number().int().min(64).max(8192).exactOptional(),
});

export const resourceStageUploadSchema: z.ZodType<ParamsOf<"resource/stageUpload">> = z.strictObject({
  dataBase64: z.string().min(1).max(MAX_BASE64_LENGTH),
  kind: z.enum(["image", "paste", "file"]),
  mimeType: z.string().min(1).max(ResourceLimits.mimeTypeMaxLength),
  filename: z.string().min(1).max(ResourceLimits.filenameMaxLength).exactOptional(),
  meta: jsonObject.exactOptional(),
});

export const resourceStageFileSchema: z.ZodType<ParamsOf<"resource/stageFile">> = z.strictObject({
  filePath: z.string().min(1).max(32767),
  kind: z.enum(["image", "file"]),
});

/** Registers the `resource/*` RPC methods on `ctx.rpc`. */
export function registerRpc(ctx: Context, store: ResourceStore): void {
  registerUploads(ctx, store);
  ctx.rpc.method("resource/getMeta", {
    params: resourceGetMetaSchema,
    handler: ({ resourceId: id }) => {
      const resource = store.get(id);
      if (resource === undefined) {
        throw new SokamiError(ResourceErrorCode.notFound, "Resource does not exist", { details: { resourceId: id } });
      }
      return { resource };
    },
  });
  ctx.rpc.method("resource/readText", {
    params: resourceReadTextSchema,
    handler: ({ resourceId: id, ...range }) => store.readTextSlice(id, range),
  });
  ctx.rpc.method("resource/readToolOutput", {
    params: readToolOutputSchema,
    handler: ({ sessionId, resourceIds, ...range }) => {
      const outputs = [...new Set(resourceIds)].filter((id) => store.get(id)?.kind === "tool_output");
      const id = outputs[0];
      if (outputs.length !== 1 || !id || !store.isOwnedBySession(id, sessionId)) {
        throw new SokamiError(ResourceErrorCode.notFound, "No unique tool output for this session");
      }
      return store.readTextSlice(id, range);
    },
  });
  ctx.rpc.method("resource/readImageDataUrl", {
    params: resourceReadImageDataUrlSchema,
    allowRemote: true,
    handler: ({ resourceId: id, sessionId, maxDimension }, call) => {
      if (sessionId !== undefined && !store.isOwnedBySession(id, sessionId)) {
        throw new SokamiError(ResourceErrorCode.notFound, "Image resource does not belong to this session", {
          details: { resourceId: id, sessionId },
        });
      }
      const effectiveMax = call.origin === "remote" ? Math.min(maxDimension ?? 1024, 1600) : maxDimension;
      return store.readImageDataUrl(id, effectiveMax, call.signal);
    },
  });
  ctx.rpc.method("resource/stageUpload", {
    params: resourceStageUploadSchema,
    handler: async ({ dataBase64, kind, mimeType, filename, meta }) => {
      const compact = dataBase64.replace(/\s+/g, "");
      if (compact.length === 0 || compact.length % 4 === 1 || !BASE64_RE.test(compact)) {
        throw new SokamiError(ResourceErrorCode.unsupportedFormat, "Invalid base64 payload");
      }
      const data = Buffer.from(compact, "base64");
      if (data.byteLength === 0) {
        throw new SokamiError(ResourceErrorCode.unsupportedFormat, "Empty upload payload");
      }
      const resource = await store.createFromBuffer({
        data,
        kind,
        mimeType,
        ...(filename === undefined ? {} : { filename }),
        ...(meta === undefined ? {} : { meta }),
      });
      return { resource };
    },
  });
  ctx.rpc.method("resource/stageFile", {
    params: resourceStageFileSchema,
    handler: async ({ filePath, kind }) => {
      const resource = await store.createFromFile({
        filePath,
        kind,
        enforceBoundary: true,
      });
      return { resource };
    },
  });
}
