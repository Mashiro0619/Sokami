import { randomUUID } from "node:crypto";
import type { Context } from "@deepseek-ai/cordis";
import { type ParamsOf, SokamiError } from "@sokami/contracts";
import type { ConnectionId } from "@sokami/host-rpc";
import { z } from "zod";
import { ResourceErrorCode, ResourceLimits, type UploadLimits } from "./protocol.ts";
import type { ResourceStore } from "./store.ts";

// This is the existing remote MIME policy and decoded size limit. 96 KiB encodes to 128 KiB per frame.
const maxBytes = Math.floor(2.5 * 1024 * 1024);
const maxFiles = 20;
export const remoteUploadLimits: UploadLimits = {
  mimeTypes: [
    "image/jpeg",
    "image/png",
    "image/webp",
    "image/gif",
    "text/plain",
    "application/json",
    "application/pdf",
  ],
  maxBytes,
  maxFiles,
  maxTotalBytes: maxFiles * maxBytes,
  chunkBytes: 96 * 1024,
  filenameMaxLength: ResourceLimits.filenameMaxLength,
};

type Upload = ParamsOf<"resource/beginUpload"> & {
  owner: ConnectionId;
  offset: number;
  data?: Buffer;
  expires: ReturnType<typeof setTimeout>;
};
const uploadId = z.uuid();
const beginSchema: z.ZodType<ParamsOf<"resource/beginUpload">> = z.strictObject({
  filename: z.string().trim().min(1).max(ResourceLimits.filenameMaxLength),
  mimeType: z.string().trim().min(1).max(ResourceLimits.mimeTypeMaxLength).toLowerCase(),
  sizeBytes: z.number().int().min(1).max(maxBytes),
});
const chunkSchema: z.ZodType<ParamsOf<"resource/uploadChunk">> = z.strictObject({
  uploadId,
  offset: z
    .number()
    .int()
    .min(0)
    .max(maxBytes - 1),
  dataBase64: z
    .string()
    .min(4)
    .max((remoteUploadLimits.chunkBytes / 3) * 4),
});

export function registerUploads(ctx: Context, store: ResourceStore): void {
  const pending = new Map<string, Upload>();
  const release = (id: string) => {
    const slot = pending.get(id);
    if (slot) clearTimeout(slot.expires);
    pending.delete(id);
  };
  ctx.on("rpc/disconnected", (owner) => {
    for (const [id, slot] of pending) if (slot.owner === owner && slot.offset < slot.sizeBytes) release(id);
  });
  ctx.effect(() => () => {
    for (const id of pending.keys()) release(id);
  });
  ctx.rpc.method("resource/uploadLimits", {
    allowRemote: true,
    params: z.strictObject({}),
    handler: () => remoteUploadLimits,
  });
  ctx.rpc.method("resource/beginUpload", {
    allowRemote: true,
    params: beginSchema,
    handler: (metadata, call) => {
      if (!remoteUploadLimits.mimeTypes.includes(metadata.mimeType)) {
        throw new SokamiError(ResourceErrorCode.unsupportedFormat, "Unsupported attachment MIME type");
      }
      // Bound both reservation count and peak memory, including slots currently committing to disk.
      if (pending.size >= 32 || [...pending.values()].filter((s) => s.owner === call.connection).length >= 4) {
        throw new SokamiError(ResourceErrorCode.uploadBusy, "Too many concurrent uploads");
      }
      const id = randomUUID();
      const expires = setTimeout(() => release(id), 60_000);
      expires.unref();
      pending.set(id, { ...metadata, owner: call.connection, offset: 0, expires });
      return { uploadId: id };
    },
  });
  ctx.rpc.method("resource/cancelUpload", {
    allowRemote: true,
    params: z.strictObject({ uploadId }),
    handler: ({ uploadId: id }, call) => {
      const slot = pending.get(id);
      if (slot?.owner === call.connection && slot.offset < slot.sizeBytes) release(id);
      return {};
    },
  });
  ctx.rpc.method("resource/uploadChunk", {
    allowRemote: true,
    params: chunkSchema,
    handler: async ({ uploadId: id, offset, dataBase64 }, call) => {
      const slot = pending.get(id);
      if (!slot || slot.owner !== call.connection || slot.offset === slot.sizeBytes) {
        throw new SokamiError(ResourceErrorCode.notFound, "No active upload on this connection");
      }
      if (offset !== slot.offset) {
        throw new SokamiError(ResourceErrorCode.invalidChunk, "Unexpected upload offset");
      }
      const chunk = Buffer.from(dataBase64, "base64");
      if (
        chunk.length !== Math.min(remoteUploadLimits.chunkBytes, slot.sizeBytes - offset) ||
        chunk.toString("base64") !== dataBase64
      ) {
        throw new SokamiError(ResourceErrorCode.invalidChunk, "Invalid attachment chunk");
      }
      slot.data ??= Buffer.alloc(slot.sizeBytes);
      chunk.copy(slot.data, offset);
      slot.offset += chunk.length;
      if (slot.offset < slot.sizeBytes) {
        slot.expires.refresh();
        return { nextOffset: slot.offset };
      }
      clearTimeout(slot.expires);
      try {
        // The draft or turn owns the reference only after it commits. Unclaimed uploads follow orphan GC.
        const resource = await store.createFromBuffer({
          data: slot.data,
          kind: slot.mimeType.startsWith("image/") ? "image" : "file",
          mimeType: slot.mimeType,
          filename: slot.filename,
        });
        return { nextOffset: slot.offset, resource };
      } finally {
        release(id);
      }
    },
  });
}
