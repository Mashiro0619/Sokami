// Streaming safe `.zip` (`yauzl`) and `.tgz` / `.tar.gz` / `.tar` (`tar-stream`) plugin archive extractor
// with strict Zip-Slip, symlink, Windows ADS/reserved-name, CRC-32, binary, and decompression-bomb guards.

import { createHash, timingSafeEqual } from "node:crypto";
import {
  createReadStream,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { Readable } from "node:stream";
import { crc32, createGunzip } from "node:zlib";
import { SokamiError } from "@sokami/contracts";
import { isWithinPath } from "@sokami/text-io";
import * as tarStream from "tar-stream";
import yauzl from "yauzl";
import { PluginErrorCode } from "./protocol.ts";

/** Maximum accepted compressed archive file size (50 MiB). */
export const MAX_PLUGIN_ARCHIVE_BYTES = 50 * 1024 * 1024;
/** Maximum total extracted bytes across all files (250 MiB). */
export const MAX_PLUGIN_EXTRACTED_BYTES = 250 * 1024 * 1024;
/** Maximum extracted regular files in one plugin archive. */
export const MAX_PLUGIN_ARCHIVE_FILES = 5_000;

const FORBIDDEN_BINARY_EXTS = new Set([".node", ".dll", ".exe", ".so", ".dylib"]);
const SKIPPED_SEGMENTS = new Set(["__macosx", ".git", "node_modules"]);
const WINDOWS_RESERVED_SEGMENT_RE =
  /^(con|prn|aux|nul|com[0-9\u00b9\u00b2\u00b3]|lpt[0-9\u00b9\u00b2\u00b3])\s*(\.|$)/i;
// biome-ignore lint/suspicious/noControlCharactersInRegex: reject Windows reserved chars, NTFS ADS (`:`), and control chars.
const WINDOWS_ILLEGAL_CHARS_RE = /[<>:"|?*\x00-\x1f]/;

export interface ArchiveEntry {
  readonly path: string;
  readonly data: Buffer;
}

export interface ArchiveLimits {
  readonly maxArchiveBytes?: number;
  readonly maxTotalBytes?: number;
  readonly maxEntries?: number;
  readonly forbidBinaries?: boolean;
  /** Optional expected SHA-256 hex digest (64 hex chars) verified in constant time before extracting (F-P1-56). */
  readonly expectedSha256?: string;
}

export interface ExtractedArchive {
  readonly rootDir: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly sha256: string;
}

/** Computes streaming SHA-256 hex digest of an archive file on disk (F-P1-56). */
export async function computeArchiveSha256(archivePath: string): Promise<string> {
  return await new Promise<string>((resolvePromise, reject) => {
    const hash = createHash("sha256");
    const stream = createReadStream(archivePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("error", reject);
    stream.on("end", () => resolvePromise(hash.digest("hex")));
  });
}

function invalidArchive(message: string): SokamiError {
  return new SokamiError(PluginErrorCode.invalidArchive, message);
}

function normalizeEntryPath(rawName: string, isDirectory: boolean): string | null {
  if (rawName.includes("\0")) {
    throw invalidArchive("archive entry path contains NUL byte");
  }
  let slashed = rawName.replaceAll("\\", "/");
  while (slashed.startsWith("./")) slashed = slashed.slice(2);
  if (slashed === "" || slashed === ".") return null;
  if (slashed.startsWith("/") || /^[a-zA-Z]:/.test(slashed)) {
    throw invalidArchive(`archive contains absolute path: "${rawName}"`);
  }
  if (slashed.endsWith("/") || isDirectory) {
    const trimmed = slashed.replace(/\/+$/, "");
    if (trimmed === "" || trimmed === ".") return null;
    for (const seg of trimmed.split("/")) {
      if (seg === "..") throw invalidArchive(`archive entry escapes destination: "${rawName}"`);
      if (
        seg.endsWith(" ") ||
        seg.endsWith(".") ||
        WINDOWS_RESERVED_SEGMENT_RE.test(seg) ||
        WINDOWS_ILLEGAL_CHARS_RE.test(seg)
      ) {
        throw invalidArchive(`archive directory contains invalid name: "${rawName}"`);
      }
    }
    return null;
  }
  const segments = slashed.split("/");
  for (const seg of segments) {
    if (seg === "" || seg === "." || seg === "..") {
      throw invalidArchive(`archive entry contains unsafe path segment: "${rawName}"`);
    }
    if (
      seg.endsWith(" ") ||
      seg.endsWith(".") ||
      WINDOWS_RESERVED_SEGMENT_RE.test(seg) ||
      WINDOWS_ILLEGAL_CHARS_RE.test(seg)
    ) {
      throw invalidArchive(`archive entry contains invalid filename: "${rawName}"`);
    }
  }
  if (segments.some((seg) => SKIPPED_SEGMENTS.has(seg.toLowerCase()))) return null;
  const base = segments[segments.length - 1] ?? "";
  if (base.toLowerCase() === ".ds_store" || base.startsWith("._")) return null;
  return segments.join("/");
}

function assertNotForbiddenBinary(relPath: string, forbidBinaries: boolean): void {
  if (!forbidBinaries) return;
  const ext = extname(relPath).toLowerCase();
  if (FORBIDDEN_BINARY_EXTS.has(ext)) {
    throw new SokamiError(
      PluginErrorCode.unsafeBinary,
      `archive contains pre-bundled native binary "${relPath}", which is not allowed`,
    );
  }
}

interface CappedStreamLike {
  on(event: "data", listener: (chunk: unknown) => void): unknown;
  on(event: "error", listener: (err: unknown) => void): unknown;
  on(event: "end", listener: () => void): unknown;
  destroy?: () => void;
}

function readStreamCapped(stream: CappedStreamLike, remainingBytes: number, maxTotalBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolveBuf, rejectBuf) => {
    const chunks: Buffer[] = [];
    let read = 0;
    let settled = false;
    const fail = (err: Error): void => {
      if (settled) return;
      settled = true;
      stream.destroy?.();
      rejectBuf(err);
    };
    stream.on("data", (chunk: unknown) => {
      const buf = Buffer.isBuffer(chunk)
        ? chunk
        : chunk instanceof Uint8Array
          ? Buffer.from(chunk)
          : Buffer.from(String(chunk));
      read += buf.length;
      if (read > remainingBytes) {
        fail(invalidArchive(`archive exceeds maximum decompressed size (${maxTotalBytes} bytes)`));
        return;
      }
      chunks.push(buf);
    });
    stream.on("error", (err) =>
      fail(err instanceof SokamiError ? err : invalidArchive(err instanceof Error ? err.message : String(err))),
    );
    stream.on("end", () => {
      if (settled) return;
      settled = true;
      resolveBuf(Buffer.concat(chunks, read));
    });
  });
}

/** Parses and validates all regular file entries from a TAR stream via `tar-stream`. */
async function parseTarStream(
  input: Readable,
  limits?: ArchiveLimits,
): Promise<{ readonly entries: ArchiveEntry[]; readonly totalBytes: number }> {
  const maxEntries = limits?.maxEntries ?? MAX_PLUGIN_ARCHIVE_FILES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_PLUGIN_EXTRACTED_BYTES;
  const forbidBinaries = limits?.forbidBinaries ?? true;

  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  return await new Promise<{ readonly entries: ArchiveEntry[]; readonly totalBytes: number }>(
    (resolveOut, rejectOut) => {
      const extract = tarStream.extract();
      let settled = false;
      const fail = (err: unknown): void => {
        if (settled) return;
        settled = true;
        input.destroy();
        extract.destroy();
        rejectOut(err instanceof SokamiError ? err : invalidArchive(err instanceof Error ? err.message : String(err)));
      };

      extract.on("entry", (header, stream, next) => {
        void (async () => {
          try {
            if (header.type === "symlink" || header.type === "link") {
              throw invalidArchive(`tar contains unsupported link entry: "${header.name}"`);
            }
            if (header.type === "directory") {
              normalizeEntryPath(header.name, true);
              stream.resume();
              next();
              return;
            }
            if (header.type !== "file" && header.type !== "contiguous-file") {
              stream.resume();
              next();
              return;
            }
            const relPath = normalizeEntryPath(header.name, false);
            if (relPath === null) {
              stream.resume();
              next();
              return;
            }
            assertNotForbiddenBinary(relPath, forbidBinaries);
            const key = relPath.toLowerCase();
            if (seen.has(key)) {
              throw invalidArchive(`tar contains duplicate entry "${relPath}"`);
            }
            if (entries.length >= maxEntries) {
              throw invalidArchive(`tar exceeds maximum entry count (${maxEntries})`);
            }
            const data = await readStreamCapped(stream, maxTotalBytes - totalBytes, maxTotalBytes);
            totalBytes += data.length;
            seen.add(key);
            entries.push({ path: relPath, data });
            next();
          } catch (err) {
            stream.resume();
            fail(err);
          }
        })();
      });

      extract.on("finish", () => {
        if (settled) return;
        settled = true;
        resolveOut({ entries, totalBytes });
      });
      extract.on("error", fail);
      input.on("error", fail);
      input.pipe(extract);
    },
  );
}

/** Parses and validates all regular file entries from a TAR buffer (USTAR / PAX / GNU LongName). */
export async function parseTarEntries(
  buf: Buffer,
  limits?: ArchiveLimits,
): Promise<{ readonly entries: ArchiveEntry[]; readonly totalBytes: number }> {
  return parseTarStream(Readable.from(buf), limits);
}

/** Parses and validates all regular file entries from a ZIP buffer or file via `yauzl`. */
async function parseZipWithYauzl(
  openZip: (cb: (err: Error | null, zipfile?: yauzl.ZipFile) => void) => void,
  limits?: ArchiveLimits,
): Promise<{ readonly entries: ArchiveEntry[]; readonly totalBytes: number }> {
  const maxEntries = limits?.maxEntries ?? MAX_PLUGIN_ARCHIVE_FILES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_PLUGIN_EXTRACTED_BYTES;
  const forbidBinaries = limits?.forbidBinaries ?? true;

  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;

  return await new Promise<{ readonly entries: ArchiveEntry[]; readonly totalBytes: number }>(
    (resolveOut, rejectOut) => {
      openZip((openErr, zipfile) => {
        if (openErr !== null || zipfile === undefined) {
          rejectOut(invalidArchive(`invalid zip archive: ${openErr?.message ?? "unable to open"}`));
          return;
        }
        let settled = false;
        const fail = (err: unknown): void => {
          if (settled) return;
          settled = true;
          try {
            zipfile.close();
          } catch {
            // Ignore close errors during failure cleanup.
          }
          rejectOut(
            err instanceof SokamiError ? err : invalidArchive(err instanceof Error ? err.message : String(err)),
          );
        };

        zipfile.on("error", fail);
        zipfile.on("end", () => {
          if (settled) return;
          settled = true;
          resolveOut({ entries, totalBytes });
        });

        zipfile.on("entry", (entry: yauzl.Entry) => {
          try {
            const rawFileName = entry.fileName as unknown;
            const fileName = Buffer.isBuffer(rawFileName) ? rawFileName.toString("utf8") : String(rawFileName);
            const madeByOs = entry.versionMadeBy >> 8;
            const unixMode = (entry.externalFileAttributes >>> 16) & 0xffff;
            const unixType = unixMode & 0o170000;
            const isPosixOs = madeByOs === 3 || madeByOs === 19;
            if (isPosixOs && unixType === 0o120000) {
              throw invalidArchive(`zip contains symbolic link entry: "${fileName}"`);
            }
            const isDosDir = (entry.externalFileAttributes & 0x10) !== 0;
            const isDir =
              fileName.endsWith("/") || fileName.endsWith("\\") || (isPosixOs && unixType === 0o040000) || isDosDir;
            const relPath = normalizeEntryPath(fileName, isDir);
            if (relPath === null) {
              zipfile.readEntry();
              return;
            }
            assertNotForbiddenBinary(relPath, forbidBinaries);
            const key = relPath.toLowerCase();
            if (seen.has(key)) {
              throw invalidArchive(`zip contains duplicate entry "${relPath}"`);
            }
            if (entries.length >= maxEntries) {
              throw invalidArchive(`zip exceeds maximum entry count (${maxEntries})`);
            }
            if (entry.uncompressedSize > maxTotalBytes - totalBytes) {
              throw invalidArchive(`zip exceeds maximum decompressed size (${maxTotalBytes} bytes)`);
            }
            zipfile.openReadStream(entry, (streamErr, readStream) => {
              if (streamErr !== null || readStream === undefined) {
                fail(invalidArchive(`failed to read zip entry "${relPath}": ${streamErr?.message ?? "unknown"}`));
                return;
              }
              void readStreamCapped(readStream, maxTotalBytes - totalBytes, maxTotalBytes)
                .then((data) => {
                  if (data.length !== entry.uncompressedSize) {
                    throw invalidArchive(`zip entry "${relPath}" size mismatch`);
                  }
                  const computedCrc = crc32(data) >>> 0;
                  if (computedCrc !== entry.crc32 >>> 0) {
                    throw invalidArchive(`zip entry "${relPath}" failed CRC-32 verification`);
                  }
                  totalBytes += data.length;
                  seen.add(key);
                  entries.push({ path: relPath, data });
                  zipfile.readEntry();
                })
                .catch(fail);
            });
          } catch (err) {
            fail(err);
          }
        });

        zipfile.readEntry();
      });
    },
  );
}

/** Parses and validates all regular file entries from a ZIP buffer via `yauzl`. */
export async function parseZipEntries(
  buf: Buffer,
  limits?: ArchiveLimits,
): Promise<{ readonly entries: ArchiveEntry[]; readonly totalBytes: number }> {
  return parseZipWithYauzl(
    (cb) => yauzl.fromBuffer(buf, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true }, cb),
    limits,
  );
}

/**
 * Validates and extracts a `.zip`, `.tgz`, `.tar.gz`, or `.tar` plugin archive into `destDir` using streaming parsers.
 * If the archive wraps everything in a single top-level folder containing `package.json`, returns that folder as `rootDir`.
 */
export async function extractPluginArchive(
  archivePath: string,
  destDir: string,
  limits?: ArchiveLimits,
): Promise<ExtractedArchive> {
  const maxArchiveBytes = limits?.maxArchiveBytes ?? MAX_PLUGIN_ARCHIVE_BYTES;
  const maxTotalBytes = limits?.maxTotalBytes ?? MAX_PLUGIN_EXTRACTED_BYTES;
  const maxEntries = limits?.maxEntries ?? MAX_PLUGIN_ARCHIVE_FILES;
  const forbidBinaries = limits?.forbidBinaries ?? true;

  let st: ReturnType<typeof statSync>;
  try {
    st = statSync(archivePath);
  } catch (error) {
    throw new SokamiError(PluginErrorCode.invalidSource, `cannot read archive "${archivePath}"`, { cause: error });
  }
  if (!st.isFile()) throw new SokamiError(PluginErrorCode.invalidSource, `archive path is not a file: ${archivePath}`);
  if (st.size > maxArchiveBytes) {
    throw invalidArchive(`archive exceeds maximum size (${maxArchiveBytes} bytes)`);
  }

  const sha256 = await computeArchiveSha256(archivePath);
  if (limits?.expectedSha256 !== undefined) {
    const expected = limits.expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(expected)) {
      throw invalidArchive("expectedSha256 must be a 64-character SHA-256 hex digest");
    }
    const ok = timingSafeEqual(Buffer.from(sha256, "hex"), Buffer.from(expected, "hex"));
    if (!ok) {
      throw invalidArchive(`archive SHA-256 checksum mismatch (expected ${expected}, got ${sha256})`);
    }
  }

  const lower = archivePath.toLowerCase();
  let parsed: { readonly entries: ArchiveEntry[]; readonly totalBytes: number };

  if (lower.endsWith(".zip")) {
    parsed = await parseZipWithYauzl(
      (cb) => yauzl.open(archivePath, { lazyEntries: true, decodeStrings: false, validateEntrySizes: true }, cb),
      { maxEntries, maxTotalBytes, forbidBinaries },
    );
  } else if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) {
    const fileStream = createReadStream(archivePath);
    const maxTarBytes = maxTotalBytes + maxEntries * 1024 + 65_536;
    const gunzip = createGunzip({ maxOutputLength: maxTarBytes });
    fileStream.on("error", (err) => gunzip.destroy(err));
    gunzip.on("close", () => {
      if (!fileStream.destroyed) fileStream.destroy();
    });
    fileStream.pipe(gunzip);
    try {
      parsed = await parseTarStream(gunzip, { maxEntries, maxTotalBytes, forbidBinaries });
    } finally {
      if (!fileStream.destroyed) fileStream.destroy();
      if (!gunzip.destroyed) gunzip.destroy();
    }
  } else if (lower.endsWith(".tar")) {
    parsed = await parseTarStream(createReadStream(archivePath), { maxEntries, maxTotalBytes, forbidBinaries });
  } else {
    throw invalidArchive("unsupported archive format (expected .zip, .tgz, .tar.gz, or .tar)");
  }

  mkdirSync(destDir, { recursive: true });
  const destReal = realpathSync.native(resolve(destDir));
  for (const entry of parsed.entries) {
    const target = resolve(destReal, entry.path);
    if (!isWithinPath(target, destReal, { strict: true })) {
      throw invalidArchive(`archive entry escapes destination: "${entry.path}"`);
    }
    const parentDir = dirname(target);
    try {
      mkdirSync(parentDir, { recursive: true });
    } catch (error) {
      throw invalidArchive(
        `archive entry conflicts with existing file at "${entry.path}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    let parentReal: string;
    try {
      parentReal = realpathSync.native(parentDir);
    } catch {
      throw invalidArchive(`archive entry parent directory cannot be resolved: "${entry.path}"`);
    }
    if (!isWithinPath(parentReal, destReal)) {
      throw invalidArchive(`refusing to extract through symbolic link directory: "${entry.path}"`);
    }
    try {
      const lst = lstatSync(target);
      if (lst.isSymbolicLink()) {
        throw invalidArchive(`refusing to write through symbolic link: "${entry.path}"`);
      }
      if (!lst.isFile()) {
        throw invalidArchive(`archive entry conflicts with existing non-file path: "${entry.path}"`);
      }
    } catch (error) {
      if (error instanceof SokamiError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw invalidArchive(`cannot inspect archive extraction target "${entry.path}"`);
      }
    }
    writeFileSync(target, entry.data);
  }

  // Unwrap a single common directory (e.g. `package/` from `npm pack` or `repo-main/` from GitHub zipball).
  let rootDir = destReal;
  if (!existsSync(join(destReal, "package.json"))) {
    const top = readdirSync(destReal);
    if (top.length === 1) {
      const only = join(destReal, top[0] as string);
      if (statSync(only).isDirectory() && existsSync(join(only, "package.json"))) {
        rootDir = only;
      }
    }
  }

  return { rootDir, fileCount: parsed.entries.length, totalBytes: parsed.totalBytes, sha256 };
}
