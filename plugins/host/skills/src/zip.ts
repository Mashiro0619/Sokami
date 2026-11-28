// Zero-dependency safe ZIP / `.skill` archive extractor with Zip-Slip, symlink, CRC-32, and decompression-bomb guards.

import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { crc32, inflateRawSync } from "node:zlib";

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIR_SIGNATURE = 0x02014b50;
const LOCAL_HEADER_SIGNATURE = 0x04034b50;
const EOCD_MIN_SIZE = 22;
const EOCD_MAX_COMMENT = 65535;
const UNIX_HOST_OS = 3;
const DARWIN_HOST_OS = 19;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_FILE_TYPE_MASK = 0o170000;

export const MAX_ZIP_ARCHIVE_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

const SKIPPED_SEGMENTS = new Set(["__MACOSX", ".git", "node_modules", "dist", "build", "target", ".references"]);
const WINDOWS_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i;

const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });
const legacyChineseDecoder: TextDecoder | null = (() => {
  try {
    return new TextDecoder("gb18030");
  } catch {
    return null;
  }
})();

export interface ZipEntry {
  readonly path: string;
  readonly data: Buffer;
}

export type ZipExtractResult =
  | { readonly ok: true; readonly fileCount: number; readonly totalBytes: number }
  | { readonly ok: false; readonly code: "invalid_source" | "read_failed"; readonly message: string };

function decodeEntryName(rawBytes: Uint8Array, isUtf8Flag: boolean): string {
  if (isUtf8Flag) {
    return Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString("utf8");
  }
  try {
    return utf8FatalDecoder.decode(rawBytes);
  } catch {
    if (legacyChineseDecoder !== null) {
      return legacyChineseDecoder.decode(rawBytes);
    }
    return Buffer.from(rawBytes.buffer, rawBytes.byteOffset, rawBytes.byteLength).toString("latin1");
  }
}

function normalizeAndValidateEntryPath(
  rawName: string,
): { ok: true; rel: string | null } | { ok: false; message: string } {
  if (rawName.includes("\0")) {
    return { ok: false, message: "ZIP archive entry path contains NUL byte" };
  }
  const slashNormalized = rawName.replaceAll("\\", "/");
  if (slashNormalized.startsWith("/") || /^[a-zA-Z]:/.test(slashNormalized)) {
    return { ok: false, message: `ZIP archive contains absolute path: "${rawName}"` };
  }
  // Pure directory entries carry a trailing slash and do not need file extraction.
  if (slashNormalized.endsWith("/")) {
    const dirSegments = slashNormalized.slice(0, -1).split("/");
    for (const seg of dirSegments) {
      if (seg === "..") {
        return { ok: false, message: `ZIP archive entry escapes destination: "${rawName}"` };
      }
    }
    return { ok: true, rel: null };
  }

  const segments = slashNormalized.split("/");
  if (segments.length === 0) {
    return { ok: false, message: "ZIP archive contains an empty entry path" };
  }
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return { ok: false, message: `ZIP archive entry contains unsafe path segment: "${rawName}"` };
    }
    if (seg.endsWith(" ") || seg.endsWith(".") || WINDOWS_RESERVED_SEGMENT_RE.test(seg)) {
      return { ok: false, message: `ZIP archive entry contains invalid filename: "${rawName}"` };
    }
  }

  // Skip macOS archive metadata and common build/VCS junk directories.
  if (segments.some((seg) => SKIPPED_SEGMENTS.has(seg))) {
    return { ok: true, rel: null };
  }
  const fileName = segments[segments.length - 1] ?? "";
  if (fileName === ".DS_Store" || fileName.startsWith("._")) {
    return { ok: true, rel: null };
  }

  return { ok: true, rel: segments.join("/") };
}

function findEndOfCentralDirectory(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - EOCD_MIN_SIZE - EOCD_MAX_COMMENT);
  for (let pos = buf.length - EOCD_MIN_SIZE; pos >= minOffset; pos--) {
    if (buf.readUInt32LE(pos) !== EOCD_SIGNATURE) continue;
    const commentLen = buf.readUInt16LE(pos + 20);
    if (pos + EOCD_MIN_SIZE + commentLen === buf.length) {
      return pos;
    }
  }
  return -1;
}

/** Parses and inflates all regular file entries from a ZIP buffer with strict safety bounds. */
export function parseZipEntries(
  buf: Buffer,
  options?: {
    maxEntries?: number;
    maxTotalBytes?: number;
  },
):
  | { readonly ok: true; readonly entries: ZipEntry[]; readonly totalBytes: number }
  | { readonly ok: false; readonly message: string } {
  const maxEntries = options?.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES;

  if (buf.length < EOCD_MIN_SIZE) {
    return { ok: false, message: "Invalid or truncated ZIP archive" };
  }
  const eocdPos = findEndOfCentralDirectory(buf);
  if (eocdPos === -1) {
    return { ok: false, message: "Invalid ZIP archive: end-of-central-directory record not found" };
  }

  const diskNumber = buf.readUInt16LE(eocdPos + 4);
  const cdDisk = buf.readUInt16LE(eocdPos + 6);
  const cdEntries = buf.readUInt16LE(eocdPos + 10);
  const cdSize = buf.readUInt32LE(eocdPos + 12);
  const cdOffset = buf.readUInt32LE(eocdPos + 16);

  if (diskNumber !== 0 || cdDisk !== 0) {
    return { ok: false, message: "Multi-disk ZIP archives are not supported" };
  }
  if (cdEntries === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
    return { ok: false, message: "ZIP64 archives are not supported for skill import" };
  }
  if (cdOffset + cdSize > eocdPos) {
    return { ok: false, message: "Corrupted ZIP archive: central directory exceeds archive bounds" };
  }

  const entries: ZipEntry[] = [];
  const seenPaths = new Set<string>();
  let totalBytes = 0;
  let offset = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < cdEntries; i++) {
    if (offset + 46 > cdEnd || buf.readUInt32LE(offset) !== CENTRAL_DIR_SIGNATURE) {
      return { ok: false, message: "Corrupted ZIP archive: invalid central directory entry" };
    }

    const versionMadeBy = buf.readUInt16LE(offset + 4);
    const hostOS = versionMadeBy >> 8;
    const flags = buf.readUInt16LE(offset + 8);
    const compressionMethod = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    const compressedSize = buf.readUInt32LE(offset + 20);
    const uncompressedSize = buf.readUInt32LE(offset + 24);
    const fileNameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    const externalAttr = buf.readUInt32LE(offset + 38);
    const localHeaderOffset = buf.readUInt32LE(offset + 42);

    const nextOffset = offset + 46 + fileNameLen + extraLen + commentLen;
    if (nextOffset > cdEnd) {
      return { ok: false, message: "Corrupted ZIP archive: entry header truncated" };
    }

    const nameBytes = buf.subarray(offset + 46, offset + 46 + fileNameLen);
    const rawName = decodeEntryName(nameBytes, (flags & 0x0800) !== 0);
    offset = nextOffset;

    if (
      (hostOS === UNIX_HOST_OS || hostOS === DARWIN_HOST_OS) &&
      ((externalAttr >>> 16) & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK_MODE
    ) {
      return { ok: false, message: `ZIP archive contains symbolic link "${rawName}", which is not allowed` };
    }

    const validated = normalizeAndValidateEntryPath(rawName);
    if (!validated.ok) return validated;
    if (validated.rel === null) continue;

    if ((flags & 0x0001) !== 0) {
      return { ok: false, message: "Encrypted ZIP archives are not supported" };
    }
    if (compressionMethod !== 0 && compressionMethod !== 8) {
      return { ok: false, message: `Unsupported ZIP compression method (${compressionMethod}) for "${validated.rel}"` };
    }

    const dedupeKey = process.platform === "win32" ? validated.rel.toLowerCase() : validated.rel;
    if (seenPaths.has(dedupeKey)) {
      return { ok: false, message: `ZIP archive contains duplicate entry "${validated.rel}"` };
    }
    seenPaths.add(dedupeKey);

    if (entries.length >= maxEntries) {
      return { ok: false, message: `ZIP archive exceeds maximum file count (${maxEntries})` };
    }
    const remainingBudget = maxTotalBytes - totalBytes;
    if (uncompressedSize > remainingBudget) {
      return { ok: false, message: `ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)` };
    }

    if (localHeaderOffset + 30 > cdOffset || buf.readUInt32LE(localHeaderOffset) !== LOCAL_HEADER_SIGNATURE) {
      return { ok: false, message: `Corrupted ZIP archive: invalid local header for "${validated.rel}"` };
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > cdOffset) {
      return { ok: false, message: `Corrupted ZIP archive: entry data out of bounds for "${validated.rel}"` };
    }

    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (compressionMethod === 0) {
      if (compressed.length !== uncompressedSize) {
        return { ok: false, message: `Corrupted ZIP archive: stored entry size mismatch for "${validated.rel}"` };
      }
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remainingBudget) });
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ERR_BUFFER_TOO_LARGE") {
          return { ok: false, message: `ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)` };
        }
        return {
          ok: false,
          message: `Failed to decompress "${validated.rel}": ${error instanceof Error ? error.message : String(error)}`,
        };
      }
      if (data.length > remainingBudget) {
        return { ok: false, message: `ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)` };
      }
      if (data.length !== uncompressedSize) {
        return { ok: false, message: `Corrupted ZIP archive: uncompressed size mismatch for "${validated.rel}"` };
      }
    }

    const actualCrc = crc32(data) >>> 0;
    if (actualCrc !== expectedCrc) {
      return { ok: false, message: `Corrupted ZIP archive: CRC-32 mismatch for "${validated.rel}"` };
    }

    totalBytes += data.length;
    if (totalBytes > maxTotalBytes) {
      return { ok: false, message: `ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)` };
    }
    entries.push({ path: validated.rel, data });
  }

  return { ok: true, entries, totalBytes };
}

function isInsideRoot(targetPath: string, rootReal: string): boolean {
  const norm = (p: string): string => {
    const s = resolve(p).replaceAll("\\", "/");
    const trimmed = s === "/" || /^[a-zA-Z]:\/$/.test(s) ? s : s.replace(/\/+$/, "");
    return process.platform === "win32" ? trimmed.toLowerCase() : trimmed;
  };
  const t = norm(targetPath);
  const r = norm(rootReal);
  if (t === r) return false;
  return r.endsWith("/") ? t.startsWith(r) : t.startsWith(`${r}/`);
}

/** Extracts a validated ZIP / `.skill` archive file into a fresh directory `destDir`. */
export function extractZipToDirectory(
  archivePath: string,
  destDir: string,
  options?: {
    maxArchiveBytes?: number;
    maxEntries?: number;
    maxTotalBytes?: number;
  },
): ZipExtractResult {
  const maxArchiveBytes = options?.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES;
  let archiveBuf: Buffer;
  try {
    const st = statSync(archivePath);
    if (!st.isFile()) {
      return { ok: false, code: "invalid_source", message: "Archive path is not a regular file" };
    }
    if (st.size > maxArchiveBytes) {
      return {
        ok: false,
        code: "invalid_source",
        message: `Archive exceeds maximum size (${maxArchiveBytes} bytes)`,
      };
    }
    archiveBuf = readFileSync(archivePath);
  } catch (error) {
    return {
      ok: false,
      code: "read_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const parsed = parseZipEntries(archiveBuf, {
    ...(options?.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
    ...(options?.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
  });
  if (!parsed.ok) {
    return { ok: false, code: "invalid_source", message: parsed.message };
  }

  try {
    mkdirSync(destDir, { recursive: true });
    const destReal = realpathSync.native(resolve(destDir));
    for (const entry of parsed.entries) {
      const targetPath = resolve(destReal, entry.path);
      if (!isInsideRoot(targetPath, destReal)) {
        return { ok: false, code: "invalid_source", message: `ZIP entry escapes extraction root: "${entry.path}"` };
      }
      const parentDir = dirname(targetPath);
      mkdirSync(parentDir, { recursive: true });
      if (existsSync(targetPath) && lstatSync(targetPath).isSymbolicLink()) {
        return {
          ok: false,
          code: "invalid_source",
          message: `Refusing to write through symbolic link: "${entry.path}"`,
        };
      }
      writeFileSync(targetPath, entry.data);
    }
    return { ok: true, fileCount: parsed.entries.length, totalBytes: parsed.totalBytes };
  } catch (error) {
    return {
      ok: false,
      code: "read_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }
}
