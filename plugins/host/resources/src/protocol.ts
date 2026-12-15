// The Host plugin's contract with the GUI and other Host plugins: resource metadata, limits, RPC methods and errors.
// Types and constants only.

import type { JsonObject, ResourceId, SessionId } from "@sokami/contracts";

/** Why a resource exists in the content-addressed store. */
export type ResourceKind = "image" | "paste" | "file" | "tool_output" | "plan";

/** The remote policy is returned by the Host. Clients do not maintain a separate MIME allowlist. */
export interface UploadLimits {
  mimeTypes: readonly string[];
  maxBytes: number;
  maxFiles: number;
  maxTotalBytes: number;
  chunkBytes: number;
  filenameMaxLength: number;
}

/** Public metadata of a stored resource. Never carries raw blob bytes. */
export interface ResourceMeta {
  id: ResourceId;
  sha256: string;
  sessionId: SessionId | null;
  kind: ResourceKind;
  filename: string | null;
  mimeType: string;
  sizeBytes: number;
  width: number | null;
  height: number | null;
  meta: JsonObject | null;
  createdAt: number;
}

/** Target envelope when lazily downscaling an image for a model request or UI preview. */
export interface ImageVariantLimits {
  /** Maximum width or height in pixels. */
  maxDimension: number;
  /** Maximum encoded payload size in bytes. */
  maxBytes: number;
}

/** A ready-to-send image payload (original blob if within limits, or cached resized variant). */
export interface ImageVariantResult {
  buffer: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
  sizeBytes: number;
  resized: boolean;
}

type TextRange = { offsetBytes?: number; maxBytes?: number };
type TextSlice = { text: string; totalBytes: number; truncated: boolean };

declare module "@sokami/contracts" {
  interface Methods {
    "resource/uploadLimits": { params: Record<string, never>; result: UploadLimits };
    "resource/beginUpload": {
      params: { filename: string; mimeType: string; sizeBytes: number };
      result: { uploadId: string };
    };
    "resource/uploadChunk": {
      params: { uploadId: string; offset: number; dataBase64: string };
      result: { nextOffset: number; resource?: ResourceMeta };
    };
    "resource/cancelUpload": { params: { uploadId: string }; result: Record<string, never> };
    "resource/getMeta": { params: { resourceId: ResourceId }; result: { resource: ResourceMeta } };
    "resource/readText": {
      params: { resourceId: ResourceId } & TextRange;
      result: TextSlice;
    };
    /** Desktop only. Older tool results can carry other attachments alongside the saved output. */
    "resource/readToolOutput": {
      params: { sessionId: SessionId; resourceIds: ResourceId[] } & TextRange;
      result: TextSlice;
    };
    "resource/readImageDataUrl": {
      params: { resourceId: ResourceId; sessionId?: SessionId; maxDimension?: number };
      result: { dataUrl: string; width: number | null; height: number | null; mimeType: string };
    };
    "resource/stageUpload": {
      params: {
        dataBase64: string;
        kind: "image" | "paste" | "file";
        mimeType: string;
        filename?: string;
        meta?: JsonObject;
      };
      result: { resource: ResourceMeta };
    };
    "resource/stageFile": {
      params: {
        filePath: string;
        kind: "image" | "file";
      };
      result: { resource: ResourceMeta };
    };
  }
}

/** `code` values of `SokamiError` thrown by `resources`. */
export const ResourceErrorCode = {
  notFound: "resource.not_found",
  invalidImage: "resource.invalid_image",
  tooLarge: "resource.too_large",
  readFailed: "resource.read_failed",
  unsupportedFormat: "resource.unsupported_format",
  uploadBusy: "resource.upload_busy",
  invalidChunk: "resource.invalid_chunk",
} as const;
export type ResourceErrorCode = (typeof ResourceErrorCode)[keyof typeof ResourceErrorCode];

/** Shared size limits enforced at the RPC and store boundaries. */
export const ResourceLimits = {
  /** Maximum single upload or staged file size (25 MiB). */
  maxUploadBytes: 25 * 1024 * 1024,
  /** Default text slice returned by `resource/readText` (64 KiB). */
  defaultPreviewMaxBytes: 64 * 1024,
  /** Hard cap for one `resource/readText` RPC call (512 KiB). */
  maxPreviewBytes: 512 * 1024,
  /** Maximum filename length stored in metadata. */
  filenameMaxLength: 255,
  /** Maximum MIME type length stored in metadata. */
  mimeTypeMaxLength: 128,
} as const;
export type ResourceLimits = typeof ResourceLimits;
