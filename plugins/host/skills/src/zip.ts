// Streaming safe ZIP / `.skill` archive extractor built on `yauzl` with Zip-Slip, symlink, Windows ADS/reserved-name,
// CRC-32, and decompression-bomb guards (F-P3-04).

import { existsSync, lstatSync, mkdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Readable } from "node:stream";
import { crc32 } from "node:zlib";
import { isWithinPath } from "@sokami/text-io";
import yauzl from "yauzl";

const UNIX_HOST_OS = 3;
const DARWIN_HOST_OS = 19;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_DIR_MODE = 0o040000;
const UNIX_FILE_TYPE_MASK = 0o170000;
const DOS_DIR_ATTR = 0x10;
const DOS_REPARSE_POINT_ATTR = 0x0400;
const DOS_COMPAT_HOST_OS = new Set([0, 10, 11, 14]);

export const MAX_ZIP_ARCHIVE_BYTES = 10 * 1024 * 1024;
export const MAX_ZIP_ENTRIES = 500;
export const MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES = 20 * 1024 * 1024;

const SKIPPED_SEGMENTS = new Set(["__MACOSX", ".git", "node_modules", "dist", "build", "target", ".references"]);
const WINDOWS_RESERVED_SEGMENT_RE =
  /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject Windows reserved chars, NTFS ADS (`:`), and ASCII control chars.
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*\x00-\x1f]/;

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
  isDirectoryAttr = false,
): { ok: true; rel: string | null } | { ok: false; message: string } {
  if (rawName.includes("\0")) {
    return { ok: false, message: "ZIP archive entry path contains NUL byte" };
  }
  const slashNormalized = rawName.replaceAll("\\", "/");
  if (slashNormalized.startsWith("/") || /^[a-zA-Z]:/.test(slashNormalized)) {
    return { ok: false, message: `ZIP archive contains absolute path: "${rawName}"` };
  }
  if (slashNormalized.endsWith("/") || isDirectoryAttr) {
    const trimmed = slashNormalized.replace(/\/+$/, "");
    const dirSegments = trimmed === "" ? [] : trimmed.split("/");
    for (const seg of dirSegments) {
      if (seg === "..") {
        return { ok: false, message: `ZIP archive entry escapes destination: "${rawName}"` };
      }
      if (
        seg.endsWith(" ") ||
        seg.endsWith(".") ||
        WINDOWS_RESERVED_SEGMENT_RE.test(seg) ||
        WINDOWS_ILLEGAL_CHARS_RE.test(seg)
      ) {
        return { ok: false, message: `ZIP archive directory contains invalid filename: "${rawName}"` };
      }
    }
    return { ok: true, rel: null };
  }

  const segments = slashNormalized.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      return { ok: false, message: `ZIP archive contains unsafe path segment: "${rawName}"` };
    }
    if (
      seg.endsWith(" ") ||
      seg.endsWith(".") ||
      WINDOWS_RESERVED_SEGMENT_RE.test(seg) ||
      WINDOWS_ILLEGAL_CHARS_RE.test(seg)
    ) {
      return { ok: false, message: `ZIP archive contains invalid filename: "${rawName}"` };
    }
  }
  if (segments.some((seg) => SKIPPED_SEGMENTS.has(seg))) {
    return { ok: true, rel: null };
  }
  const base = segments[segments.length - 1] ?? "";
  if (base === ".DS_Store" || base.startsWith("._")) {
    return { ok: true, rel: null };
  }
  return { ok: true, rel: segments.join("/") };
}

function readStreamCapped(stream: Readable, remainingBudget: number, maxTotalBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = [];
    let read = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      stream.destroy();
      rejectBuf(err);
    };
    stream.on("data", (chunk: Buffer | Uint8Array | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      read += buf.length;
      if (read > remainingBudget) {
        fail(new Error(`ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)`));
        return;
      }
      chunks.push(buf);
    });
    stream.on("error", (err) => fail(err instanceof Error ? err : new Error(String(err))));
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBuf(Buffer.concat(chunks, read));
    });
  });
}

function readYauzlZip(
  openZip: (cb: (err: Error | null, zipfile?: yauzl.ZipFile) => void) => void,
  options?: {
    maxEntries?: number;
    maxTotalBytes?: number;
  },
): Promise<{ ok: true; entries: ZipEntry[]; totalBytes: number } | { ok: false; message: string }> {
  const maxEntries = options?.maxEntries ?? MAX_ZIP_ENTRIES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_ZIP_TOTAL_UNCOMPRESSED_BYTES;

  return new Promise((resolveResult) => {
    openZip((openErr, zipfile) => {
      if (openErr !== null || zipfile === undefined) {
        resolveResult({
          ok: false,
          message: openErr instanceof Error ? openErr.message : "Invalid ZIP archive",
        });
        return;
      }

      const entries: ZipEntry[] = [];
      let totalBytes = 0;
      let seenEntries = 0;
      let done = false;

      const finish = (
        result: { ok: true; entries: ZipEntry[]; totalBytes: number } | { ok: false; message: string },
      ): void => {
        if (done) return;
        done = true;
        try {
          zipfile.close();
        } catch {
          // Ignore double-close errors.
        }
        resolveResult(result);
      };

      zipfile.on("error", (err) => {
        finish({ ok: false, message: err instanceof Error ? err.message : String(err) });
      });

      zipfile.on("end", () => {
        finish({ ok: true, entries, totalBytes });
      });

      zipfile.on("entry", (entry: yauzl.Entry) => {
        if (done) return;
        seenEntries += 1;
        if (seenEntries > maxEntries) {
          finish({ ok: false, message: `ZIP archive exceeds maximum entry count (${maxEntries})` });
          return;
        }
        if ((entry.generalPurposeBitFlag & 0x01) !== 0) {
          finish({ ok: false, message: "Encrypted ZIP archives are not supported" });
          return;
        }
        if (entry.compressionMethod !== 0 && entry.compressionMethod !== 8) {
          finish({ ok: false, message: `Unsupported ZIP compression method (${entry.compressionMethod})` });
          return;
        }

        const rawNameBuf = entry.fileName as unknown as Buffer;
        const isUtf8 = (entry.generalPurposeBitFlag & 0x0800) !== 0;
        const rawName = Buffer.isBuffer(rawNameBuf) ? decodeEntryName(rawNameBuf, isUtf8) : String(entry.fileName);

        const hostOs = (entry.versionMadeBy >> 8) & 0xff;
        const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
        const dosAttr = entry.externalFileAttributes & 0xff;
        const hasUnixMode = (hostOs === UNIX_HOST_OS || hostOs === DARWIN_HOST_OS) && unixMode !== 0;
        const isSymlink =
          (hasUnixMode && (unixMode & UNIX_FILE_TYPE_MASK) === UNIX_SYMLINK_MODE) ||
          (DOS_COMPAT_HOST_OS.has(hostOs) && (entry.externalFileAttributes & DOS_REPARSE_POINT_ATTR) !== 0);
        if (isSymlink) {
          finish({ ok: false, message: `ZIP archive contains symbolic link entry: "${rawName}"` });
          return;
        }
        const isDirectoryAttr =
          (hasUnixMode && (unixMode & UNIX_FILE_TYPE_MASK) === UNIX_DIR_MODE) ||
          (DOS_COMPAT_HOST_OS.has(hostOs) && (dosAttr & DOS_DIR_ATTR) !== 0);

        const validated = normalizeAndValidateEntryPath(rawName, isDirectoryAttr);
        if (!validated.ok) {
          finish({ ok: false, message: validated.message });
          return;
        }
        if (validated.rel === null) {
          zipfile.readEntry();
          return;
        }
        const relPath = validated.rel;
        const remainingBudget = maxTotalBytes - totalBytes;
        if (entry.uncompressedSize > remainingBudget) {
          finish({ ok: false, message: `ZIP archive exceeds maximum uncompressed size (${maxTotalBytes} bytes)` });
          return;
        }

        zipfile.openReadStream(entry, (streamErr, stream) => {
          if (done) return;
          if (streamErr !== null || stream === undefined) {
            finish({
              ok: false,
              message: `Failed to decompress "${relPath}": ${streamErr instanceof Error ? streamErr.message : String(streamErr)}`,
            });
            return;
          }
          void readStreamCapped(stream, remainingBudget, maxTotalBytes).then(
            (data) => {
              if (done) return;
              if (data.length !== entry.uncompressedSize) {
                finish({ ok: false, message: `Corrupted ZIP archive: uncompressed size mismatch for "${relPath}"` });
                return;
              }
              const actualCrc = crc32(data) >>> 0;
              if (actualCrc !== entry.crc32 >>> 0) {
                finish({ ok: false, message: `Corrupted ZIP archive: CRC-32 mismatch for "${relPath}"` });
                return;
              }
              totalBytes += data.length;
              entries.push({ path: relPath, data });
              zipfile.readEntry();
            },
            (readErr: unknown) => {
              finish({ ok: false, message: readErr instanceof Error ? readErr.message : String(readErr) });
            },
          );
        });
      });

      zipfile.readEntry();
    });
  });
}

/** Parses and validates all entries from an in-memory ZIP buffer using `yauzl`. */
export function parseZipEntries(
  buf: Buffer,
  options?: {
    maxEntries?: number;
    maxTotalBytes?: number;
  },
): Promise<{ ok: true; entries: ZipEntry[]; totalBytes: number } | { ok: false; message: string }> {
  return readYauzlZip(
    (cb) =>
      yauzl.fromBuffer(
        buf,
        {
          lazyEntries: true,
          autoClose: false,
          decodeStrings: false,
          strictFileNames: false,
          validateEntrySizes: false,
        },
        cb,
      ),
    options,
  );
}

const isInsideRoot = (targetPath: string, rootReal: string): boolean =>
  isWithinPath(resolve(targetPath), resolve(rootReal), { strict: true });

/** Extracts a validated ZIP / `.skill` archive file into a fresh directory `destDir` using `yauzl`. */
export async function extractZipToDirectory(
  archivePath: string,
  destDir: string,
  options?: {
    maxArchiveBytes?: number;
    maxEntries?: number;
    maxTotalBytes?: number;
  },
): Promise<ZipExtractResult> {
  const maxArchiveBytes = options?.maxArchiveBytes ?? MAX_ZIP_ARCHIVE_BYTES;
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
  } catch (error) {
    return {
      ok: false,
      code: "read_failed",
      message: error instanceof Error ? error.message : String(error),
    };
  }

  const parsed = await readYauzlZip(
    (cb) =>
      yauzl.open(
        archivePath,
        {
          lazyEntries: true,
          autoClose: false,
          decodeStrings: false,
          strictFileNames: false,
          validateEntrySizes: false,
        },
        cb,
      ),
    {
      ...(options?.maxEntries === undefined ? {} : { maxEntries: options.maxEntries }),
      ...(options?.maxTotalBytes === undefined ? {} : { maxTotalBytes: options.maxTotalBytes }),
    },
  );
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
