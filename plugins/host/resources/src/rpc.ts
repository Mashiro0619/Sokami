// The `resource/*` RPC methods: Zod parameter schemas and handlers.

import type { Context } from "@deepseek-ai/cordis";
import { isId, type JsonObject, type ParamsOf, type ResourceId, type SessionId, SokamiError } from "@sokami/contracts";
import { z } from "zod";
import { ResourceErrorCode, ResourceLimits } from "./protocol.ts";
import type { ResourceStore } from "./store.ts";

const resourceId = z.custom<ResourceId>((value) => isId("res", value));
const sessionId = z.custom<SessionId>((value) => isId("ses", value));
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
// Remote WebSocket frame cap is 4 MiB, so decoded remote uploads are bounded strictly to 2.5 MiB.
const MAX_REMOTE_UPLOAD_BYTES = Math.floor(2.5 * 1024 * 1024);
const REMOTE_ALLOWED_MIME_RE = /^(?:image\/(?:jpeg|png|webp|gif)|text\/plain|application\/json|application\/pdf)$/i;

export const resourceGetMetaSchema: z.ZodType<ParamsOf<"resource/getMeta">> = z.strictObject({
  resourceId,
});

export const resourceReadTextSchema: z.ZodType<ParamsOf<"resource/readText">> = z.strictObject({
  resourceId,
  offsetBytes: z.number().int().min(0).exactOptional(),
  maxBytes: z.number().int().min(1).max(ResourceLimits.maxPreviewBytes).exactOptional(),
});

export const resourceReadImageDataUrlSchema: z.ZodType<ParamsOf<"resource/readImageDataUrl">> = z.strictObject({
  resourceId,
  maxDimension: z.number().int().min(64).max(8192).exactOptional(),
});

export const resourceStageUploadSchema: z.ZodType<ParamsOf<"resource/stageUpload">> = z.strictObject({
  dataBase64: z.string().min(1).max(MAX_BASE64_LENGTH),
  kind: z.enum(["image", "paste", "file"]),
  mimeType: z.string().min(1).max(ResourceLimits.mimeTypeMaxLength),
  filename: z.string().min(1).max(ResourceLimits.filenameMaxLength).exactOptional(),
  sessionId: sessionId.nullable().exactOptional(),
  meta: jsonObject.exactOptional(),
});

export const resourceStageFileSchema: z.ZodType<ParamsOf<"resource/stageFile">> = z.strictObject({
  filePath: z.string().min(1).max(32767),
  kind: z.enum(["image", "file"]),
  sessionId: sessionId.nullable().exactOptional(),
});

/** Registers the five `resource/*` RPC methods on `ctx.rpc`. */
export function registerRpc(ctx: Context, store: ResourceStore): void {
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
    handler: ({ resourceId: id, offsetBytes, maxBytes }) =>
      store.readTextSlice(id, {
        ...(offsetBytes === undefined ? {} : { offsetBytes }),
        ...(maxBytes === undefined ? {} : { maxBytes }),
      }),
  });
  ctx.rpc.method("resource/readImageDataUrl", {
    params: resourceReadImageDataUrlSchema,
    allowRemote: true,
    handler: ({ resourceId: id, maxDimension }, call) => {
      const effectiveMax = call.origin === "remote" ? Math.min(maxDimension ?? 1024, 1600) : maxDimension;
      return store.readImageDataUrl(id, effectiveMax);
    },
  });
  ctx.rpc.method("resource/stageUpload", {
    params: resourceStageUploadSchema,
    allowRemote: true,
    handler: async ({ dataBase64, kind, mimeType, filename, sessionId: sid, meta }, call) => {
      if (call.origin === "remote" && !REMOTE_ALLOWED_MIME_RE.test(mimeType.trim())) {
        throw new SokamiError(
          ResourceErrorCode.unsupportedFormat,
          `Unsupported remote upload MIME type: "${mimeType}"`,
        );
      }
      const compact = dataBase64.replace(/\s+/g, "");
      if (compact.length === 0 || compact.length % 4 === 1 || !BASE64_RE.test(compact)) {
        throw new SokamiError(ResourceErrorCode.unsupportedFormat, "Invalid base64 payload");
      }
      const data = Buffer.from(compact, "base64");
      if (data.byteLength === 0) {
        throw new SokamiError(ResourceErrorCode.unsupportedFormat, "Empty upload payload");
      }
      if (call.origin === "remote" && data.byteLength > MAX_REMOTE_UPLOAD_BYTES) {
        throw new SokamiError(
          ResourceErrorCode.tooLarge,
          `Remote upload exceeds ${MAX_REMOTE_UPLOAD_BYTES} bytes limit`,
        );
      }
      const resource = await store.createFromBuffer({
        data,
        kind,
        mimeType,
        ...(filename === undefined ? {} : { filename }),
        ...(sid === undefined ? {} : { sessionId: sid }),
        ...(meta === undefined ? {} : { meta }),
      });
      return { resource };
    },
  });
  ctx.rpc.method("resource/stageFile", {
    params: resourceStageFileSchema,
    handler: async ({ filePath, kind, sessionId: sid }) => {
      const resource = await store.createFromFile({
        filePath,
        kind,
        enforceBoundary: true,
        ...(sid === undefined ? {} : { sessionId: sid }),
      });
      return { resource };
    },
  });
}
