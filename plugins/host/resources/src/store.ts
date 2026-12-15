// Content-addressed blob store backed by SQLite metadata, many-to-many session refs, and atomic filesystem writes.

import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, realpathSync, type Stats } from "node:fs";
import { mkdir, open, readdir, readFile, rename, stat, unlink, utimes } from "node:fs/promises";
import { basename, isAbsolute, join, normalize, parse, sep, win32 } from "node:path";
import {
  isId,
  type JsonObject,
  KeyedMutex,
  newId,
  type ResourceId,
  type SessionId,
  SokamiError,
} from "@sokami/contracts";
import type { HostScheduler } from "@sokami/host-platform";
import type { StorageService } from "@sokami/host-storage";
import { isWithinPath, sha256Hex } from "@sokami/text-io";
import { guessMimeType, sniffImage } from "./image-meta.ts";
import { type ImageResizer, resizeImageWithPhoton } from "./image-resize.ts";
import {
  type ImageVariantLimits,
  type ImageVariantResult,
  ResourceErrorCode,
  type ResourceKind,
  ResourceLimits,
  type ResourceMeta,
} from "./protocol.ts";

export interface ResourceStoreOptions {
  storage: StorageService;
  /** Root directory for resource blobs, e.g. `<dataDir>/resources`. */
  rootDir: string;
  /** Directories forbidden from RPC `resource/stageFile` reads (e.g. Sokami data, credentials, logs). */
  blockedRoots?: readonly string[];
  now?: () => number;
  resizer?: ImageResizer;
  scheduler?: Pick<HostScheduler, "runBackground" | "yieldForForeground">;
  warn?: (message: string, fields: JsonObject) => void;
}

export interface CreateBufferInput {
  data: Uint8Array;
  kind: ResourceKind;
  mimeType: string;
  filename?: string | null;
  sessionId?: SessionId | null;
  meta?: JsonObject | null;
}

export interface CreateFileInput {
  filePath: string;
  kind: ResourceKind;
  mimeType?: string;
  filename?: string | null;
  sessionId?: SessionId | null;
  meta?: JsonObject | null;
  maxBytes?: number;
  /** When true (RPC boundary), reject relative/UNC/device/ADS/reserved/protected/secret paths before opening. */
  enforceBoundary?: boolean;
}

/** A message can still name a missing attachment after its resource metadata has been lost. */
export type ResourceInput = ResourceId | { readonly resourceId: ResourceId; readonly filename: string | null };

export interface ResourceStore {
  createFromBuffer(input: CreateBufferInput): Promise<ResourceMeta>;
  createFromFile(input: CreateFileInput): Promise<ResourceMeta>;
  get(id: ResourceId): ResourceMeta | undefined;
  getBlobPath(id: ResourceId): string | undefined;
  isOwnedBySession(id: ResourceId, sessionId: SessionId): boolean;
  isBlobOwnedBySession(filePath: string, sessionId: SessionId): boolean;
  readBuffer(id: ResourceId, signal?: AbortSignal): Promise<Buffer>;
  readTextSlice(
    id: ResourceId,
    options?: { offsetBytes?: number; maxBytes?: number },
  ): Promise<{ text: string; totalBytes: number; truncated: boolean }>;
  ensureImageVariant(id: ResourceId, limits: ImageVariantLimits, signal?: AbortSignal): Promise<ImageVariantResult>;
  imageVariantBytes(id: ResourceId, limits: ImageVariantLimits): number | undefined;
  readImageDataUrl(
    id: ResourceId,
    maxDimension?: number,
    signal?: AbortSignal,
  ): Promise<{ dataUrl: string; width: number | null; height: number | null; mimeType: string }>;
  /** Retain all existing metadata, including missing blobs. The result contains only available resources. */
  cloneForSession(ids: readonly ResourceId[], targetSessionId: SessionId): Map<ResourceId, ResourceMeta>;
  assertAvailable(inputs: readonly ResourceInput[]): void;
  attachToSession(inputs: readonly ResourceInput[], sessionId: SessionId): void;
  delete(id: ResourceId): Promise<boolean>;
  deleteForSession(sessionId: SessionId, pending?: ReadonlySet<string>): Promise<number>;
  gcOrphans(
    olderThanMs?: number,
    pending?: ReadonlySet<string>,
  ): Promise<{ removedResources: number; removedFiles: number }>;
}

const VALID_KINDS = new Set<ResourceKind>(["image", "paste", "file", "tool_output", "plan"]);
const MODEL_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const WINDOWS_RESERVED_STEM =
  /^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])$/iu;
const BLOCKED_SEGMENTS = new Set([".sokami", ".ssh", ".aws", ".gnupg"]);
const BLOCKED_SECRET_FILES = new Set([".npmrc", ".pypirc", ".netrc", "id_rsa", "id_ed25519", "id_ecdsa", "id_dsa"]);
const SAFE_ENV_TEMPLATES = new Set([".env.example", ".env.sample", ".env.template", ".env.dist", ".env.schema"]);

interface ResourceRow {
  id: unknown;
  sha256: unknown;
  session_id: unknown;
  kind: unknown;
  filename: unknown;
  mime_type: unknown;
  size_bytes: unknown;
  width: unknown;
  height: unknown;
  meta_json: unknown;
  created_at: unknown;
}

function decodeMeta(row: ResourceRow): ResourceMeta {
  if (
    !isId("res", row.id) ||
    typeof row.sha256 !== "string" ||
    typeof row.kind !== "string" ||
    !VALID_KINDS.has(row.kind as ResourceKind) ||
    typeof row.mime_type !== "string" ||
    typeof row.size_bytes !== "number" ||
    typeof row.created_at !== "number"
  ) {
    throw new Error("Malformed resources_resource row");
  }
  const sessionId = row.session_id === null ? null : isId("ses", row.session_id) ? row.session_id : null;
  let meta: JsonObject | null = null;
  if (typeof row.meta_json === "string") {
    const parsed: unknown = JSON.parse(row.meta_json);
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      meta = parsed as JsonObject;
    }
  }
  return {
    id: row.id,
    sha256: row.sha256,
    sessionId,
    kind: row.kind as ResourceKind,
    filename: typeof row.filename === "string" ? row.filename : null,
    mimeType: row.mime_type,
    sizeBytes: row.size_bytes,
    width: typeof row.width === "number" ? row.width : null,
    height: typeof row.height === "number" ? row.height : null,
    meta,
    createdAt: row.created_at,
  };
}

function sanitizeFilename(name: string | null | undefined): string | null {
  if (name === undefined || name === null) return null;
  const trimmed = name.trim();
  if (trimmed === "") return null;
  return trimmed.slice(0, ResourceLimits.filenameMaxLength);
}

function isInsideRoot(target: string, root: string): boolean {
  let rootReal = root;
  try {
    rootReal = realpathSync.native(root);
  } catch {
    // Keep lexical root.
  }
  return isWithinPath(normalize(target), normalize(rootReal));
}

/** Validates an untrusted RPC file path before any filesystem syscall (prevents arbitrary secret read & SMB NTLM leak). */
function validateStageFilePath(rawPath: string, blockedRoots: readonly string[]): string {
  if (rawPath.includes("\0") || rawPath.trim() === "") {
    throw new SokamiError(ResourceErrorCode.readFailed, "Invalid file path");
  }
  if (process.platform === "win32") {
    if (/^[\\/]{2}\.[\\/]/i.test(rawPath) || /^[\\/]{2}\?[\\/]/i.test(rawPath) || /^[\\/]{2}[^\\/?.\s]/.test(rawPath)) {
      throw new SokamiError(ResourceErrorCode.readFailed, "Device and UNC paths are not allowed");
    }
    if (!/^[a-z]:[\\/]/i.test(rawPath)) {
      throw new SokamiError(ResourceErrorCode.readFailed, "File path must be a full absolute drive path");
    }
    const norm = normalize(rawPath);
    if (/^[\\/]{2}/.test(norm)) {
      throw new SokamiError(ResourceErrorCode.readFailed, "Device and UNC paths are not allowed");
    }
    const parsed = win32.parse(norm);
    const segments = norm
      .slice(parsed.root.length)
      .split(/[\\/]+/)
      .filter((s) => s !== "");
    for (const seg of segments) {
      if (seg.includes(":") || /[. ]$/.test(seg)) {
        throw new SokamiError(ResourceErrorCode.readFailed, "Invalid Windows path segment");
      }
      const stem = seg.split(".")[0] ?? seg;
      if (WINDOWS_RESERVED_STEM.test(stem)) {
        throw new SokamiError(ResourceErrorCode.readFailed, "Reserved Windows device names are not allowed");
      }
    }
  } else if (!isAbsolute(rawPath)) {
    throw new SokamiError(ResourceErrorCode.readFailed, "File path must be absolute");
  }

  let realPath: string;
  try {
    realPath = realpathSync.native(rawPath);
  } catch (error) {
    throw new SokamiError(ResourceErrorCode.readFailed, "Could not resolve source file", {
      details: { filePath: rawPath },
      cause: error,
    });
  }

  if (process.platform === "win32" && /^[\\/]{2}/.test(realPath)) {
    throw new SokamiError(ResourceErrorCode.readFailed, "Resolved UNC or device paths are not allowed");
  }

  for (const candidate of [normalize(rawPath), realPath]) {
    for (const root of blockedRoots) {
      if (isInsideRoot(candidate, root)) {
        throw new SokamiError(
          ResourceErrorCode.readFailed,
          "Staging files inside Sokami internal directories is forbidden",
        );
      }
    }
    const parsed = process.platform === "win32" ? win32.parse(candidate) : parse(candidate);
    const segments = candidate
      .slice(parsed.root.length)
      .split(/[\\/]+/)
      .filter((s) => s !== "")
      .map((s) => s.toLowerCase());
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i] ?? "";
      const isLast = i === segments.length - 1;
      if (BLOCKED_SEGMENTS.has(seg)) {
        throw new SokamiError(ResourceErrorCode.readFailed, `Staging files inside "${seg}" is forbidden`);
      }
      if (isLast) {
        if ((seg === ".env" || seg.startsWith(".env.")) && !SAFE_ENV_TEMPLATES.has(seg)) {
          throw new SokamiError(ResourceErrorCode.readFailed, "Staging environment secret files is forbidden");
        }
        if (
          BLOCKED_SECRET_FILES.has(seg) ||
          seg.endsWith(".pem") ||
          seg.endsWith(".key") ||
          seg.endsWith(".p12") ||
          seg.endsWith(".pfx")
        ) {
          throw new SokamiError(ResourceErrorCode.readFailed, "Staging private key or credential files is forbidden");
        }
      }
    }
  }
  return realPath;
}

/** Trims incomplete leading/trailing UTF-8 continuation bytes from an arbitrary byte slice. */
function decodeUtf8SliceClean(buf: Buffer, trimLeading: boolean, trimTrailing: boolean): string {
  let start = 0;
  let end = buf.length;
  if (trimLeading) {
    while (start < end && ((buf[start] ?? 0) & 0xc0) === 0x80) start += 1;
  }
  if (trimTrailing && end > start) {
    // Walk back at most 3 bytes to inspect the last leading byte.
    let i = end - 1;
    let contCount = 0;
    while (i >= start && contCount < 3 && ((buf[i] ?? 0) & 0xc0) === 0x80) {
      i -= 1;
      contCount += 1;
    }
    if (i >= start) {
      const lead = buf[i] ?? 0;
      const expected =
        (lead & 0x80) === 0
          ? 1
          : (lead & 0xe0) === 0xc0
            ? 2
            : (lead & 0xf0) === 0xe0
              ? 3
              : (lead & 0xf8) === 0xf0
                ? 4
                : 1;
      if (end - i < expected) end = i;
    }
  }
  return buf.subarray(start, end).toString("utf8");
}

/** Creates the content-addressed resource store over `storage` and `rootDir`. */
export function createResourceStore(options: ResourceStoreOptions): ResourceStore {
  const { storage, rootDir } = options;
  const blockedRoots = options.blockedRoots ?? [rootDir];
  const now = options.now ?? Date.now;
  const resizer = options.resizer ?? resizeImageWithPhoton;
  const scheduler = options.scheduler;
  const warn = options.warn ?? (() => {});

  const blobsDir = join(rootDir, "blobs");
  const variantsDir = join(rootDir, "variants");
  const tmpDir = join(rootDir, "tmp");

  /** Per-sha256 async mutex preventing create/unlink races on content-addressed disk blobs. */
  const shaLocks = new KeyedMutex();
  /** Single-flight deduplication for concurrent image variant resize requests. */
  interface Flight {
    controller: AbortController;
    work: Promise<ImageVariantResult>;
    users: number;
  }
  const inFlightVariants = new Map<string, Flight>();
  function joinVariant(flight: Flight, signal?: AbortSignal) {
    flight.users++;
    return new Promise<ImageVariantResult>((resolve, reject) => {
      let finished = false;
      const release = () => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener("abort", cancel);
        flight.users--;
      };
      const cancel = () => {
        release();
        if (!flight.users) flight.controller.abort();
        reject(signal?.reason);
      };
      signal?.addEventListener("abort", cancel, { once: true });
      flight.work.then(
        (value) => {
          release();
          resolve(value);
        },
        (error) => {
          release();
          reject(error);
        },
      );
    });
  }

  const withShaLock = <T>(sha: string, fn: () => Promise<T>): Promise<T> => shaLocks.run(sha, fn);

  const stmtInsertBlob = storage.prepare(
    `INSERT INTO resources_blob (sha256, size_bytes, mime_type, ref_count, created_at)
     VALUES (?, ?, ?, 1, ?)
     ON CONFLICT (sha256) DO UPDATE SET ref_count = ref_count + 1`,
  );
  const stmtDecBlobRef = storage.prepare("UPDATE resources_blob SET ref_count = ref_count - 1 WHERE sha256 = ?");
  const stmtGetBlobRef = storage.prepare("SELECT ref_count FROM resources_blob WHERE sha256 = ?");
  const stmtDeleteBlob = storage.prepare("DELETE FROM resources_blob WHERE sha256 = ?");
  const stmtListAllBlobs = storage.prepare("SELECT sha256 FROM resources_blob");
  const stmtInsertResource = storage.prepare(
    `INSERT INTO resources_resource
      (id, sha256, session_id, kind, filename, mime_type, size_bytes, width, height, meta_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const stmtGetResource = storage.prepare("SELECT * FROM resources_resource WHERE id = ?");
  const stmtInsertSessionRef = storage.prepare(
    `INSERT INTO resources_session_ref (resource_id, session_id, created_at) VALUES (?, ?, ?)
     ON CONFLICT(resource_id, session_id) DO NOTHING`,
  );
  const stmtHasSessionRef = storage.prepare(
    "SELECT 1 AS present FROM resources_session_ref WHERE resource_id = ? AND session_id = ?",
  );
  const stmtIsShaOwnedBySession = storage.prepare(
    `SELECT 1 AS present
     FROM resources_resource r
     JOIN resources_session_ref s ON s.resource_id = r.id
     WHERE r.sha256 = ? AND s.session_id = ?
     LIMIT 1`,
  );
  const stmtListBySessionRef = storage.prepare(
    `SELECT r.id, r.sha256
     FROM resources_session_ref s
     JOIN resources_resource r ON r.id = s.resource_id
     WHERE s.session_id = ?`,
  );
  const stmtDeleteSessionRefsForSession = storage.prepare("DELETE FROM resources_session_ref WHERE session_id = ?");
  const stmtCountSessionRefsForResource = storage.prepare(
    "SELECT COUNT(*) AS cnt FROM resources_session_ref WHERE resource_id = ?",
  );
  const stmtReassignPrimarySession = storage.prepare(
    `UPDATE resources_resource
     SET session_id = (SELECT session_id FROM resources_session_ref WHERE resource_id = ? LIMIT 1)
     WHERE id = ? AND session_id = ?`,
  );
  const stmtListUnattachedOld = storage.prepare(
    `SELECT r.id, r.sha256
     FROM resources_resource r
     LEFT JOIN resources_session_ref s ON s.resource_id = r.id
     WHERE r.session_id IS NULL AND s.resource_id IS NULL AND r.created_at <= ?`,
  );
  const stmtAttachSession = storage.prepare(
    "UPDATE resources_resource SET session_id = ? WHERE id = ? AND session_id IS NULL",
  );
  const stmtDeleteResource = storage.prepare("DELETE FROM resources_resource WHERE id = ?");
  const stmtGetVariant = storage.prepare(
    "SELECT variant_sha256, width, height, mime_type, size_bytes FROM resources_variant WHERE source_sha256 = ? AND profile_key = ?",
  );
  const stmtListVariants = storage.prepare("SELECT variant_sha256 FROM resources_variant WHERE source_sha256 = ?");
  const stmtListAllVariants = storage.prepare("SELECT variant_sha256 FROM resources_variant");
  const stmtCountVariantSha = storage.prepare("SELECT COUNT(*) AS cnt FROM resources_variant WHERE variant_sha256 = ?");
  const stmtUpsertVariant = storage.prepare(
    `INSERT INTO resources_variant
      (source_sha256, profile_key, variant_sha256, width, height, mime_type, size_bytes, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (source_sha256, profile_key) DO UPDATE SET
      variant_sha256 = excluded.variant_sha256,
      width = excluded.width,
      height = excluded.height,
      mime_type = excluded.mime_type,
      size_bytes = excluded.size_bytes,
      created_at = excluded.created_at`,
  );

  function blobPath(sha256: string): string {
    return join(blobsDir, sha256.slice(0, 2), sha256);
  }

  function variantPath(sha256: string): string {
    return join(variantsDir, sha256.slice(0, 2), sha256);
  }

  async function writeContentAddressed(targetPath: string, bytes: Uint8Array): Promise<void> {
    if (existsSync(targetPath)) {
      const touch = new Date();
      await utimes(targetPath, touch, touch).catch(() => {});
      return;
    }
    await mkdir(join(targetPath, ".."), { recursive: true });
    await mkdir(tmpDir, { recursive: true });
    const tempPath = join(tmpDir, `${randomBytes(12).toString("hex")}.tmp`);
    const fh = await open(tempPath, "wx");
    try {
      await fh.writeFile(bytes);
      await fh.sync();
    } finally {
      await fh.close();
    }
    try {
      await rename(tempPath, targetPath);
    } catch (error) {
      await unlink(tempPath).catch(() => {});
      if (!existsSync(targetPath)) throw error;
      const touch = new Date();
      await utimes(targetPath, touch, touch).catch(() => {});
    }
  }

  async function unlinkQuietly(filePath: string): Promise<void> {
    try {
      await unlink(filePath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") {
        warn("failed to remove orphaned resource blob", { filePath, error: String(error) });
      }
    }
  }

  function requireMeta(id: ResourceId): ResourceMeta {
    const row = stmtGetResource.get(id) as ResourceRow | undefined;
    if (row === undefined) {
      throw new SokamiError(ResourceErrorCode.notFound, "Resource does not exist", { details: { resourceId: id } });
    }
    return decodeMeta(row);
  }

  // Only absence is recoverable as a historical placeholder. Surface permission, I/O and integrity failures.
  function blobPresent(meta: ResourceMeta, filename = meta.filename) {
    let file: Stats | undefined;
    try {
      file = lstatSync(blobPath(meta.sha256), { throwIfNoEntry: false });
    } catch (cause) {
      throw new SokamiError(ResourceErrorCode.readFailed, "Could not inspect the resource file", {
        cause,
        details: { resourceId: meta.id, filename },
      });
    }
    if (!file) return false;
    if (!file.isFile() || file.size !== meta.sizeBytes)
      throw new SokamiError(ResourceErrorCode.readFailed, "Unexpected resource file type or size", {
        details: { resourceId: meta.id, filename },
      });
    return true;
  }

  /** Decrements ref_count in SQLite and returns candidate blob/variant hashes that hit zero references. */
  function decrementAndCollectOrphans(shas: readonly string[]): {
    blobShas: string[];
    variantShas: string[];
  } {
    const blobShas: string[] = [];
    const candidateVariants = new Set<string>();
    for (const sha of shas) {
      stmtDecBlobRef.run(sha);
      const refRow = stmtGetBlobRef.get(sha) as { ref_count?: unknown } | undefined;
      if (typeof refRow?.ref_count === "number" && refRow.ref_count <= 0) {
        const variants = stmtListVariants.all(sha) as { variant_sha256?: unknown }[];
        for (const variant of variants) {
          if (typeof variant.variant_sha256 === "string") {
            candidateVariants.add(variant.variant_sha256);
          }
        }
        stmtDeleteBlob.run(sha);
        blobShas.push(sha);
      }
    }
    // Only unlink a variant file when NO other resources_variant row still references the same variant_sha256!
    const variantShas: string[] = [];
    for (const vSha of candidateVariants) {
      const cntRow = stmtCountVariantSha.get(vSha) as { cnt?: unknown } | undefined;
      if (typeof cntRow?.cnt !== "number" || cntRow.cnt === 0) {
        variantShas.push(vSha);
      }
    }
    return { blobShas, variantShas };
  }

  async function unlinkOrphansSafely(orphans: { blobShas: string[]; variantShas: string[] }): Promise<void> {
    for (const sha of orphans.blobShas) {
      await withShaLock(sha, async () => {
        // Re-check inside per-sha lock: a concurrent createFromBuffer may have revived this blob.
        const stillGone = stmtGetBlobRef.get(sha) === undefined;
        if (stillGone) await unlinkQuietly(blobPath(sha));
      });
    }
    for (const vSha of orphans.variantShas) {
      await withShaLock(`var:${vSha}`, async () => {
        const cntRow = stmtCountVariantSha.get(vSha) as { cnt?: unknown } | undefined;
        if (typeof cntRow?.cnt !== "number" || cntRow.cnt === 0) {
          await unlinkQuietly(variantPath(vSha));
        }
      });
    }
  }

  async function readBoundedFile(realPath: string, maxBytes: number): Promise<Buffer> {
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    try {
      handle = await open(realPath, "r");
      const info = await handle.stat();
      if (!info.isFile()) {
        throw new SokamiError(ResourceErrorCode.readFailed, "Source path is not a regular file", {
          details: { filePath: realPath },
        });
      }
      if (info.size > maxBytes) {
        throw new SokamiError(ResourceErrorCode.tooLarge, "File exceeds maximum allowed size", {
          details: { sizeBytes: info.size, maxBytes },
        });
      }
      const chunks: Buffer[] = [];
      let total = 0;
      const chunkSize = Math.min(256 * 1024, Math.max(4096, maxBytes + 1));
      const scratch = Buffer.allocUnsafe(chunkSize);
      while (true) {
        const { bytesRead } = await handle.read(scratch, 0, Math.min(chunkSize, maxBytes - total + 1), null);
        if (bytesRead === 0) break;
        total += bytesRead;
        if (total > maxBytes) {
          throw new SokamiError(ResourceErrorCode.tooLarge, "File exceeds maximum allowed size", {
            details: { sizeBytes: total, maxBytes },
          });
        }
        chunks.push(Buffer.from(scratch.subarray(0, bytesRead)));
      }
      return chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks, total);
    } catch (error) {
      if (error instanceof SokamiError) throw error;
      throw new SokamiError(ResourceErrorCode.readFailed, "Could not read source file", {
        details: { filePath: realPath },
        cause: error,
      });
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  return {
    async createFromBuffer(input) {
      if (input.data.byteLength > ResourceLimits.maxUploadBytes) {
        throw new SokamiError(ResourceErrorCode.tooLarge, "Resource exceeds maximum allowed size", {
          details: { sizeBytes: input.data.byteLength, maxBytes: ResourceLimits.maxUploadBytes },
        });
      }
      let mimeType = input.mimeType.trim() || "application/octet-stream";
      let width: number | null = null;
      let height: number | null = null;
      if (input.kind === "image") {
        const sniffed = sniffImage(input.data);
        if (sniffed === null) {
          throw new SokamiError(
            ResourceErrorCode.invalidImage,
            "Unsupported or corrupted image data (expected PNG, JPEG, GIF or WebP within safe dimensions)",
          );
        }
        mimeType = sniffed.mimeType;
        width = sniffed.width;
        height = sniffed.height;
      }

      const sha256 = sha256Hex(input.data);
      const id = newId("res");
      const createdAt = now();
      const filename = sanitizeFilename(input.filename);
      const sessionId = input.sessionId ?? null;
      const meta = input.meta ?? null;
      const metaJson = meta === null ? null : JSON.stringify(meta);

      await withShaLock(sha256, async () => {
        await writeContentAddressed(blobPath(sha256), input.data);
        storage.transaction(() => {
          stmtInsertBlob.run(sha256, input.data.byteLength, mimeType, createdAt);
          stmtInsertResource.run(
            id,
            sha256,
            sessionId,
            input.kind,
            filename,
            mimeType,
            input.data.byteLength,
            width,
            height,
            metaJson,
            createdAt,
          );
          if (sessionId !== null) {
            stmtInsertSessionRef.run(id, sessionId, createdAt);
          }
        });
      });

      return {
        id,
        sha256,
        sessionId,
        kind: input.kind,
        filename,
        mimeType,
        sizeBytes: input.data.byteLength,
        width,
        height,
        meta,
        createdAt,
      };
    },

    async createFromFile(input) {
      const maxBytes = Math.min(
        ResourceLimits.maxUploadBytes,
        Math.max(1, Math.floor(input.maxBytes ?? ResourceLimits.maxUploadBytes)),
      );
      const realPath = input.enforceBoundary ? validateStageFilePath(input.filePath, blockedRoots) : input.filePath;
      const data = await readBoundedFile(realPath, maxBytes);
      const filename = input.filename === undefined ? basename(realPath) : input.filename;
      const mimeType = input.mimeType ?? guessMimeType(filename);
      return this.createFromBuffer({
        data,
        kind: input.kind,
        mimeType,
        filename,
        sessionId: input.sessionId ?? null,
        meta: input.meta ?? null,
      });
    },

    get(id) {
      const row = stmtGetResource.get(id) as ResourceRow | undefined;
      return row === undefined ? undefined : decodeMeta(row);
    },

    getBlobPath(id) {
      const meta = this.get(id);
      return meta === undefined ? undefined : blobPath(meta.sha256);
    },

    isOwnedBySession(id, sessionId) {
      const ref = stmtHasSessionRef.get(id, sessionId) as { present?: unknown } | undefined;
      return ref?.present === 1;
    },

    isBlobOwnedBySession(filePath, sessionId) {
      const normRoot = normalize(blobsDir).replace(/[\\/]+$/, "");
      const normFile = normalize(filePath);
      const cmpRoot = process.platform === "win32" ? normRoot.toLowerCase() : normRoot;
      const cmpFile = process.platform === "win32" ? normFile.toLowerCase() : normFile;
      if (!cmpFile.startsWith(`${cmpRoot}${sep}`)) return false;
      const rel = normFile.slice(normRoot.length + 1);
      const match = /^([0-9a-f]{2})[\\/]([0-9a-f]{64})$/i.exec(rel);
      if (match === null) return false;
      const prefix = match[1]?.toLowerCase();
      const sha = match[2]?.toLowerCase();
      if (prefix === undefined || sha === undefined || !sha.startsWith(prefix)) return false;
      const row = stmtIsShaOwnedBySession.get(sha, sessionId) as { present?: unknown } | undefined;
      return row?.present === 1;
    },

    async readBuffer(id, signal) {
      const meta = requireMeta(id);
      try {
        return await readFile(blobPath(meta.sha256), { signal });
      } catch (error) {
        signal?.throwIfAborted();
        throw new SokamiError(ResourceErrorCode.readFailed, "Resource blob could not be read", {
          details: { resourceId: id },
          cause: error,
        });
      }
    },

    async readTextSlice(id, sliceOptions) {
      const meta = requireMeta(id);
      const rawOffset = sliceOptions?.offsetBytes ?? 0;
      const rawMax = sliceOptions?.maxBytes ?? ResourceLimits.defaultPreviewMaxBytes;
      const offsetBytes = Number.isFinite(rawOffset) ? Math.max(0, Math.floor(rawOffset)) : 0;
      const maxBytes = Number.isFinite(rawMax)
        ? Math.min(ResourceLimits.maxPreviewBytes, Math.max(1, Math.floor(rawMax)))
        : ResourceLimits.defaultPreviewMaxBytes;
      if (offsetBytes >= meta.sizeBytes) {
        return { text: "", totalBytes: meta.sizeBytes, truncated: false };
      }
      const toRead = Math.min(maxBytes, meta.sizeBytes - offsetBytes);
      let handle: Awaited<ReturnType<typeof open>> | undefined;
      try {
        handle = await open(blobPath(meta.sha256), "r");
        const buf = Buffer.alloc(toRead);
        const { bytesRead } = await handle.read(buf, 0, toRead, offsetBytes);
        const truncated = offsetBytes + bytesRead < meta.sizeBytes;
        return {
          text: decodeUtf8SliceClean(buf.subarray(0, bytesRead), offsetBytes > 0, truncated),
          totalBytes: meta.sizeBytes,
          truncated,
        };
      } catch (error) {
        throw new SokamiError(ResourceErrorCode.readFailed, "Resource text could not be read", {
          details: { resourceId: id },
          cause: error,
        });
      } finally {
        await handle?.close().catch(() => {});
      }
    },

    imageVariantBytes(id, limits) {
      const meta = this.get(id);
      if (meta?.kind !== "image" || meta.width === null || meta.height === null) return undefined;
      if (
        meta.width <= limits.maxDimension &&
        meta.height <= limits.maxDimension &&
        meta.sizeBytes <= limits.maxBytes &&
        MODEL_IMAGE_MIMES.has(meta.mimeType)
      )
        return meta.sizeBytes;
      const cached = stmtGetVariant.get(meta.sha256, `${limits.maxDimension}x${limits.maxBytes}`);
      return typeof cached?.size_bytes === "number" ? cached.size_bytes : undefined;
    },

    async ensureImageVariant(id, limits, signal) {
      signal?.throwIfAborted();
      if (
        !Number.isFinite(limits.maxDimension) ||
        limits.maxDimension <= 0 ||
        !Number.isFinite(limits.maxBytes) ||
        limits.maxBytes <= 0
      ) {
        throw new SokamiError(ResourceErrorCode.invalidImage, "Invalid image variant limits");
      }
      const meta = requireMeta(id);
      if (meta.kind !== "image" || meta.width === null || meta.height === null) {
        throw new SokamiError(ResourceErrorCode.invalidImage, "Resource is not an image", {
          details: { resourceId: id },
        });
      }
      const fitsOriginal =
        meta.width <= limits.maxDimension &&
        meta.height <= limits.maxDimension &&
        meta.sizeBytes <= limits.maxBytes &&
        MODEL_IMAGE_MIMES.has(meta.mimeType);
      if (fitsOriginal) {
        const buffer = await this.readBuffer(id, signal);
        return {
          buffer,
          mimeType: meta.mimeType,
          width: meta.width,
          height: meta.height,
          sizeBytes: buffer.byteLength,
          resized: false,
        };
      }

      const profileKey = `${limits.maxDimension}x${limits.maxBytes}`;
      const flightKey = `${meta.sha256}:${profileKey}`;
      const inflight = inFlightVariants.get(flightKey);
      if (inflight && !inflight.controller.signal.aborted) return joinVariant(inflight, signal);
      const controller = new AbortController();

      const work = (async (): Promise<ImageVariantResult> => {
        const cached = stmtGetVariant.get(meta.sha256, profileKey) as
          | {
              variant_sha256?: unknown;
              width?: unknown;
              height?: unknown;
              mime_type?: unknown;
              size_bytes?: unknown;
            }
          | undefined;
        if (
          cached !== undefined &&
          typeof cached.variant_sha256 === "string" &&
          typeof cached.width === "number" &&
          typeof cached.height === "number" &&
          typeof cached.mime_type === "string"
        ) {
          try {
            const buffer = await readFile(variantPath(cached.variant_sha256), { signal: controller.signal });
            return {
              buffer,
              mimeType: cached.mime_type,
              width: cached.width,
              height: cached.height,
              sizeBytes: buffer.byteLength,
              resized: true,
            };
          } catch (error) {
            if ((error as NodeJS.ErrnoException)?.code !== "ENOENT") throw error;
            // Cached file disappeared; fall through and regenerate cleanly.
          }
        }

        controller.signal.throwIfAborted();
        const original = await this.readBuffer(id, controller.signal);
        controller.signal.throwIfAborted();
        const resized = await resizer(original, meta.mimeType, limits, controller.signal);
        controller.signal.throwIfAborted();
        if (resized.buffer.byteLength > limits.maxBytes) {
          throw new SokamiError(ResourceErrorCode.tooLarge, "Resized image still exceeds maxBytes limit", {
            details: { sizeBytes: resized.buffer.byteLength, maxBytes: limits.maxBytes },
          });
        }
        const variantSha = sha256Hex(resized.buffer);
        const vPath = variantPath(variantSha);
        let supersededVariantSha: string | null = null;

        await withShaLock(meta.sha256, async () => {
          await withShaLock(`var:${variantSha}`, async () => {
            await writeContentAddressed(vPath, resized.buffer);
            let orphanToUnlink: string | null = null;
            storage.transaction(() => {
              const stillExists = stmtGetBlobRef.get(meta.sha256);
              if (stillExists === undefined) {
                const cnt = stmtCountVariantSha.get(variantSha) as { cnt?: unknown } | undefined;
                if (typeof cnt?.cnt !== "number" || cnt.cnt === 0) orphanToUnlink = vPath;
                return;
              }
              const prev = stmtGetVariant.get(meta.sha256, profileKey) as { variant_sha256?: unknown } | undefined;
              const prevSha = typeof prev?.variant_sha256 === "string" ? prev.variant_sha256 : null;
              stmtUpsertVariant.run(
                meta.sha256,
                profileKey,
                variantSha,
                resized.width,
                resized.height,
                resized.mimeType,
                resized.buffer.byteLength,
                now(),
              );
              if (prevSha !== null && prevSha !== variantSha) {
                const cnt = stmtCountVariantSha.get(prevSha) as { cnt?: unknown } | undefined;
                if (typeof cnt?.cnt !== "number" || cnt.cnt === 0) supersededVariantSha = prevSha;
              }
            });
            if (orphanToUnlink !== null) await unlinkQuietly(orphanToUnlink);
          });
        });

        if (supersededVariantSha !== null) {
          const oldSha = supersededVariantSha;
          await withShaLock(`var:${oldSha}`, async () => {
            const cnt = stmtCountVariantSha.get(oldSha) as { cnt?: unknown } | undefined;
            if (typeof cnt?.cnt !== "number" || cnt.cnt === 0) {
              await unlinkQuietly(variantPath(oldSha));
            }
          });
        }

        return {
          buffer: resized.buffer,
          mimeType: resized.mimeType,
          width: resized.width,
          height: resized.height,
          sizeBytes: resized.buffer.byteLength,
          resized: true,
        };
      })().finally(() => {
        if (inFlightVariants.get(flightKey)?.work === work) inFlightVariants.delete(flightKey);
      });
      const flight: Flight = { controller, work, users: 0 };
      inFlightVariants.set(flightKey, flight);
      return joinVariant(flight, signal);
    },

    async readImageDataUrl(id, maxDimension, signal) {
      signal?.throwIfAborted();
      const meta = requireMeta(id);
      if (meta.kind !== "image") {
        throw new SokamiError(ResourceErrorCode.invalidImage, "Resource is not an image", {
          details: { resourceId: id },
        });
      }
      if (maxDimension !== undefined && meta.width !== null && meta.height !== null) {
        const variant = await this.ensureImageVariant(
          id,
          {
            maxDimension,
            maxBytes: 2 * 1024 * 1024,
          },
          signal,
        );
        signal?.throwIfAborted();
        return {
          dataUrl: `data:${variant.mimeType};base64,${Buffer.from(variant.buffer).toString("base64")}`,
          width: variant.width,
          height: variant.height,
          mimeType: variant.mimeType,
        };
      }
      const buffer = await this.readBuffer(id, signal);
      signal?.throwIfAborted();
      return {
        dataUrl: `data:${meta.mimeType};base64,${buffer.toString("base64")}`,
        width: meta.width,
        height: meta.height,
        mimeType: meta.mimeType,
      };
    },

    cloneForSession(ids, targetSessionId) {
      const mapping = new Map<ResourceId, ResourceMeta>();
      if (ids.length === 0) return mapping;
      const present = new Map<string, boolean>();
      const createdAt = now();
      storage.transaction(() => {
        for (const sourceId of new Set(ids)) {
          const source = this.get(sourceId);
          if (source === undefined) continue;
          // Many-to-many session ref: shares the exact same `ResourceId` so verbatim copied fork events stay valid
          // even after the source session is deleted!
          stmtInsertSessionRef.run(sourceId, targetSessionId, createdAt);
          if (source.sessionId === null) {
            stmtAttachSession.run(targetSessionId, sourceId);
          }
          const available = present.get(source.sha256) ?? blobPresent(source);
          present.set(source.sha256, available);
          if (available) mapping.set(sourceId, { ...source, sessionId: targetSessionId });
        }
      });
      return mapping;
    },

    assertAvailable(inputs) {
      for (const input of inputs) {
        const id = typeof input === "string" ? input : input.resourceId;
        const meta = this.get(id);
        const filename = meta?.filename ?? (typeof input === "string" ? null : input.filename);
        if (!meta || !blobPresent(meta, filename))
          throw new SokamiError(
            ResourceErrorCode.notFound,
            meta ? "Attachment file is unavailable" : "Resource does not exist",
            {
              details: { resourceId: id, filename },
            },
          );
      }
    },

    attachToSession(inputs, sessionId) {
      if (inputs.length === 0) return;
      const createdAt = now();
      storage.transaction(() => {
        this.assertAvailable(inputs);
        for (const input of inputs) {
          const id = typeof input === "string" ? input : input.resourceId;
          stmtAttachSession.run(sessionId, id);
          stmtInsertSessionRef.run(id, sessionId, createdAt);
        }
      });
    },

    async delete(id) {
      const orphans = storage.transaction(() => {
        const row = stmtGetResource.get(id) as ResourceRow | undefined;
        if (row === undefined || typeof row.sha256 !== "string" || stmtCountSessionRefsForResource.get(id)?.cnt !== 0)
          return null;
        stmtDeleteResource.run(id);
        return decrementAndCollectOrphans([row.sha256]);
      });
      if (orphans === null) return false;
      await unlinkOrphansSafely(orphans);
      return true;
    },

    async deleteForSession(sessionId, pending) {
      const outcome = storage.transaction(() => {
        const rows = stmtListBySessionRef.all(sessionId) as { id?: unknown; sha256?: unknown }[];
        if (rows.length === 0) return { count: 0, orphans: { blobShas: [] as string[], variantShas: [] as string[] } };
        stmtDeleteSessionRefsForSession.run(sessionId);
        const shasToDec: string[] = [];
        let detached = 0;
        for (const row of rows) {
          if (typeof row.id !== "string" || typeof row.sha256 !== "string") continue;
          detached += 1;
          const rem = stmtCountSessionRefsForResource.get(row.id) as { cnt?: unknown } | undefined;
          if (rem?.cnt === 0 && !pending?.has(row.id)) {
            stmtDeleteResource.run(row.id);
            shasToDec.push(row.sha256);
          } else {
            stmtReassignPrimarySession.run(row.id, row.id, sessionId);
          }
        }
        return { count: detached, orphans: decrementAndCollectOrphans(shasToDec) };
      });
      await unlinkOrphansSafely(outcome.orphans);
      return outcome.count;
    },

    async gcOrphans(olderThanMs = 24 * 60 * 60 * 1000, pending) {
      const runGc = async (signal?: AbortSignal): Promise<{ removedResources: number; removedFiles: number }> => {
        if (scheduler !== undefined) await scheduler.yieldForForeground(signal);
        const cutoff = now() - Math.max(0, olderThanMs);
        const outcome = storage.transaction(() => {
          // Reclaim resources pinned to nonexistent/fabricated sessionIds when sessions_summary is present.
          const hasSessionsTable =
            storage.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'sessions_summary'").get() !==
            undefined;
          if (hasSessionsTable) {
            storage
              .prepare(
                `DELETE FROM resources_session_ref
                 WHERE created_at <= ?
                   AND session_id NOT IN (SELECT session_id FROM sessions_summary)`,
              )
              .run(cutoff);
            storage
              .prepare(
                `UPDATE resources_resource
                 SET session_id = (
                   SELECT session_id FROM resources_session_ref
                   WHERE resource_id = resources_resource.id
                   LIMIT 1
                 )
                 WHERE session_id IS NOT NULL
                   AND created_at <= ?
                   AND session_id NOT IN (SELECT session_id FROM sessions_summary)`,
              )
              .run(cutoff);
          }
          const rows = stmtListUnattachedOld.all(cutoff) as { id?: unknown; sha256?: unknown }[];
          const shas: string[] = [];
          for (const row of rows) {
            if (typeof row.id === "string" && typeof row.sha256 === "string" && !pending?.has(row.id)) {
              stmtDeleteResource.run(row.id);
              shas.push(row.sha256);
            }
          }
          return { removedResources: shas.length, orphans: decrementAndCollectOrphans(shas) };
        });
        await unlinkOrphansSafely(outcome.orphans);

        // Sweep unreferenced files on disk under blobs/ and variants/ (e.g. post-crash remnants).
        const liveBlobs = new Set(
          (stmtListAllBlobs.all() as { sha256?: unknown }[])
            .map((r) => r.sha256)
            .filter((s): s is string => typeof s === "string"),
        );
        const liveVariants = new Set(
          (stmtListAllVariants.all() as { variant_sha256?: unknown }[])
            .map((r) => r.variant_sha256)
            .filter((s): s is string => typeof s === "string"),
        );
        let removedFiles = 0;
        let swept = 0;
        const sweepDir = async (dir: string, kind: "blob" | "variant", live: ReadonlySet<string>): Promise<void> => {
          let prefixes: string[];
          try {
            prefixes = await readdir(dir);
          } catch {
            return;
          }
          for (const prefix of prefixes) {
            signal?.throwIfAborted();
            const sub = join(dir, prefix);
            let names: string[];
            try {
              names = await readdir(sub);
            } catch {
              continue;
            }
            for (const name of names) {
              if (live.has(name)) continue;
              if (scheduler !== undefined && ++swept % 16 === 0) {
                await scheduler.yieldForForeground(signal);
              }
              const filePath = join(sub, name);
              if (kind === "blob") {
                await withShaLock(name, async () => {
                  // Re-check SQLite inside per-sha lock so concurrent createFromBuffer cannot lose a newly written blob.
                  if (stmtGetBlobRef.get(name) !== undefined) return;
                  try {
                    const st = await stat(filePath);
                    if (st.mtimeMs > cutoff) return;
                  } catch {
                    return;
                  }
                  await unlinkQuietly(filePath);
                  removedFiles += 1;
                });
              } else {
                await withShaLock(`var:${name}`, async () => {
                  const cntRow = stmtCountVariantSha.get(name) as { cnt?: unknown } | undefined;
                  if (typeof cntRow?.cnt === "number" && cntRow.cnt > 0) return;
                  try {
                    const st = await stat(filePath);
                    if (st.mtimeMs > cutoff) return;
                  } catch {
                    return;
                  }
                  await unlinkQuietly(filePath);
                  removedFiles += 1;
                });
              }
            }
          }
        };
        await sweepDir(blobsDir, "blob", liveBlobs);
        await sweepDir(variantsDir, "variant", liveVariants);
        // Sweep orphaned `.tmp` staging files older than `cutoff` left behind by interrupted writes.
        if (existsSync(tmpDir)) {
          const tmpEntries = await readdir(tmpDir, { withFileTypes: true }).catch(() => []);
          for (const entry of tmpEntries) {
            if (!entry.isFile() || !entry.name.endsWith(".tmp")) continue;
            const filePath = join(tmpDir, entry.name);
            try {
              const st = await stat(filePath);
              if (st.mtimeMs <= cutoff) {
                await unlinkQuietly(filePath);
                removedFiles += 1;
              }
            } catch {
              // Ignore vanished or locked temp file.
            }
          }
        }
        return { removedResources: outcome.removedResources, removedFiles };
      };
      if (scheduler !== undefined) {
        return scheduler.runBackground("resource-gc", (signal) => runGc(signal));
      }
      return runGc();
    },
  };
}
