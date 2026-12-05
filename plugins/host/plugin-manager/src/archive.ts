// Zero-dependency safe `.zip` and `.tgz` / `.tar.gz` plugin archive extractor with strict security & bomb guards.

import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, extname, join, resolve } from "node:path";
import { crc32, gunzipSync, inflateRawSync } from "node:zlib";
import { SokamiError } from "@sokami/contracts";
import { isWithinPath } from "@sokami/text-io";
import { PluginErrorCode } from "./protocol.ts";

/** Maximum accepted compressed archive file size (50 MiB). */
export const MAX_PLUGIN_ARCHIVE_BYTES = 50 * 1024 * 1024;
/** Maximum total extracted bytes across all files (250 MiB). */
export const MAX_PLUGIN_EXTRACTED_BYTES = 250 * 1024 * 1024;
/** Maximum extracted regular files in one plugin archive. */
export const MAX_PLUGIN_ARCHIVE_FILES = 5_000;

const FORBIDDEN_BINARY_EXTS = new Set([".node", ".dll", ".exe", ".so", ".dylib"]);
const SKIPPED_SEGMENTS = new Set(["__macosx", ".git", "node_modules"]);
const WINDOWS_RESERVED_SEGMENT_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])\s*(\.|$)/i;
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
}

export interface ExtractedArchive {
  readonly rootDir: string;
  readonly fileCount: number;
  readonly totalBytes: number;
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
      if (WINDOWS_ILLEGAL_CHARS_RE.test(seg)) {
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

// ---------- TAR (USTAR + PAX x/g + GNU LongName L) ----------

function isZeroBlock(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 512; i += 1) {
    if (buf[offset + i] !== 0) return false;
  }
  return true;
}

function readTarString(buf: Buffer, start: number, length: number): string {
  let end = start;
  const limit = start + length;
  while (end < limit && buf[end] !== 0) end += 1;
  return buf.subarray(start, end).toString("utf8");
}

function readTarOctal(buf: Buffer, start: number, length: number): number {
  const first = buf[start];
  // GNU base-256 positive integer encoding.
  if (first !== undefined && (first & 0x80) !== 0) {
    let val = BigInt(first & 0x7f);
    for (let i = 1; i < length; i += 1) {
      val = (val << 8n) | BigInt(buf[start + i] ?? 0);
    }
    if (val > BigInt(Number.MAX_SAFE_INTEGER)) {
      throw invalidArchive("TAR header integer overflows safe range");
    }
    return Number(val);
  }
  const raw = readTarString(buf, start, length).trim();
  if (raw === "") return 0;
  if (!/^[0-7]+$/.test(raw)) {
    throw invalidArchive(`invalid TAR octal field: "${raw}"`);
  }
  return Number.parseInt(raw, 8);
}

function verifyTarChecksum(buf: Buffer, offset: number): void {
  const expected = readTarOctal(buf, offset + 148, 8);
  let unsignedSum = 0;
  let signedSum = 0;
  for (let i = 0; i < 512; i += 1) {
    const byte = i >= 148 && i < 156 ? 0x20 : (buf[offset + i] ?? 0);
    unsignedSum += byte;
    signedSum += byte > 127 ? byte - 256 : byte;
  }
  if (expected !== unsignedSum && expected !== signedSum) {
    throw invalidArchive("corrupted TAR archive: header checksum mismatch");
  }
}

const PAX_LEN_RE = /^[1-9][0-9]*$/;
const PAX_SIZE_RE = /^[0-9]+$/;

function parsePaxRecords(data: Buffer): Record<string, string> {
  const records = Object.create(null) as Record<string, string>;
  let pos = 0;
  while (pos < data.length) {
    const spaceIdx = data.indexOf(0x20, pos);
    if (spaceIdx === -1) {
      throw invalidArchive("malformed PAX record in TAR archive: missing length delimiter");
    }
    const lenStr = data.subarray(pos, spaceIdx).toString("ascii");
    if (!PAX_LEN_RE.test(lenStr)) {
      throw invalidArchive(`malformed PAX record length "${lenStr}" in TAR archive`);
    }
    const recLen = Number(lenStr);
    if (!Number.isSafeInteger(recLen) || pos + recLen > data.length || spaceIdx >= pos + recLen - 1) {
      throw invalidArchive("malformed PAX record bounds in TAR archive");
    }
    if (data[pos + recLen - 1] !== 0x0a) {
      throw invalidArchive("malformed PAX record in TAR archive: missing trailing newline");
    }
    const body = data.subarray(spaceIdx + 1, pos + recLen - 1).toString("utf8");
    const eqIdx = body.indexOf("=");
    if (eqIdx <= 0) {
      throw invalidArchive("malformed PAX record in TAR archive: missing key=value separator");
    }
    records[body.slice(0, eqIdx)] = body.slice(eqIdx + 1);
    pos += recLen;
  }
  return records;
}

function mergePax(base: Record<string, string>, override: Record<string, string>): Record<string, string> {
  const out = Object.create(null) as Record<string, string>;
  for (const key of Object.keys(base)) {
    const val = base[key];
    if (val !== undefined) out[key] = val;
  }
  for (const key of Object.keys(override)) {
    const val = override[key];
    // POSIX: empty value removes an inherited global attribute.
    if (val === undefined || val === "") {
      delete out[key];
    } else {
      out[key] = val;
    }
  }
  return out;
}

/** Parses an uncompressed TAR buffer with strict path, symlink/hardlink, duplicate, and size checks. */
export function parseTarEntries(
  tarBuf: Buffer,
  options?: Pick<ArchiveLimits, "maxEntries" | "maxTotalBytes" | "forbidBinaries">,
): { readonly entries: ArchiveEntry[]; readonly totalBytes: number } {
  const maxEntries = options?.maxEntries ?? MAX_PLUGIN_ARCHIVE_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_PLUGIN_EXTRACTED_BYTES;
  const forbidBinaries = options?.forbidBinaries ?? true;

  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let offset = 0;
  let globalPax = Object.create(null) as Record<string, string>;
  let nextPax: Record<string, string> | undefined;
  let nextGnuLongName: string | undefined;
  let consecutiveZeroBlocks = 0;

  while (offset + 512 <= tarBuf.length) {
    if (isZeroBlock(tarBuf, offset)) {
      consecutiveZeroBlocks += 1;
      offset += 512;
      if (consecutiveZeroBlocks >= 2) break;
      continue;
    }
    consecutiveZeroBlocks = 0;
    verifyTarChecksum(tarBuf, offset);
    const typeFlagByte = tarBuf[offset + 156] ?? 0;
    const typeFlag = typeFlagByte === 0 ? "0" : String.fromCharCode(typeFlagByte);
    const headerSize = readTarOctal(tarBuf, offset + 124, 12);

    // Handle extended metadata headers using their own octal header size (before applying PAX `size`!).
    if (typeFlag === "g" || typeFlag === "x" || typeFlag === "X" || typeFlag === "L" || typeFlag === "K") {
      const metaStart = offset + 512;
      const metaEnd = metaStart + headerSize;
      if (metaEnd > tarBuf.length) {
        throw invalidArchive("corrupted TAR archive: metadata entry truncated");
      }
      offset = metaStart + Math.ceil(headerSize / 512) * 512;
      const metaSlice = tarBuf.subarray(metaStart, metaEnd);
      if (typeFlag === "g") {
        globalPax = mergePax(globalPax, parsePaxRecords(metaSlice));
      } else if (typeFlag === "x" || typeFlag === "X") {
        const parsedPax = parsePaxRecords(metaSlice);
        nextPax = nextPax === undefined ? parsedPax : mergePax(nextPax, parsedPax);
      } else if (typeFlag === "L") {
        nextGnuLongName = metaSlice.toString("utf8").replace(/\0+$/, "");
      }
      // `K`: GNU long link target — consume so following link entry gets rejected below.
      continue;
    }

    const rawName = readTarString(tarBuf, offset, 100);
    // Only interpret USTAR prefix bytes [345..500) when strict POSIX `"ustar\0"` magic is present at 257.
    const isPosixUstar = tarBuf
      .subarray(offset + 257, offset + 263)
      .equals(Buffer.from([0x75, 0x73, 0x74, 0x61, 0x72, 0x00]));
    const prefix = isPosixUstar ? readTarString(tarBuf, offset + 345, 155) : "";
    const headerPath = prefix !== "" ? `${prefix}/${rawName}` : rawName;

    const mergedPax = nextPax !== undefined ? mergePax(globalPax, nextPax) : globalPax;
    let size = headerSize;
    if (mergedPax.size !== undefined) {
      if (!PAX_SIZE_RE.test(mergedPax.size)) {
        throw invalidArchive("invalid PAX size attribute in TAR archive");
      }
      const paxSize = Number(mergedPax.size);
      if (!Number.isSafeInteger(paxSize) || paxSize < 0) {
        throw invalidArchive("invalid PAX size attribute in TAR archive");
      }
      size = paxSize;
    }

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuf.length) {
      throw invalidArchive("corrupted TAR archive: entry data truncated");
    }
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    const effectiveName = nextPax?.path || nextGnuLongName || mergedPax.path || headerPath;
    nextPax = undefined;
    nextGnuLongName = undefined;

    if (typeFlag === "1" || typeFlag === "2") {
      throw invalidArchive(`TAR archive contains link entry "${effectiveName}", which is not allowed`);
    }
    if (typeFlag === "3" || typeFlag === "4" || typeFlag === "6") {
      throw invalidArchive(`TAR archive contains device/FIFO entry "${effectiveName}", which is not allowed`);
    }
    if (typeFlag === "5") {
      normalizeEntryPath(effectiveName, true);
      continue;
    }
    if (typeFlag !== "0" && typeFlag !== "7") {
      throw invalidArchive(`unsupported TAR entry type "${typeFlag}" for "${effectiveName}"`);
    }

    const rel = normalizeEntryPath(effectiveName, false);
    if (rel === null) continue;
    assertNotForbiddenBinary(rel, forbidBinaries);

    const dedupeKey = rel.toLowerCase();
    if (seen.has(dedupeKey)) {
      throw invalidArchive(`TAR archive contains duplicate entry "${rel}"`);
    }
    seen.add(dedupeKey);

    if (entries.length >= maxEntries) {
      throw invalidArchive(`archive exceeds maximum file count (${maxEntries})`);
    }
    if (totalBytes + size > maxTotalBytes) {
      throw invalidArchive(`archive exceeds maximum extracted size (${maxTotalBytes} bytes)`);
    }
    totalBytes += size;
    entries.push({ path: rel, data: Buffer.from(tarBuf.subarray(dataStart, dataEnd)) });
  }

  return { entries, totalBytes };
}

// ---------- ZIP (standard + ZIP64) ----------

const EOCD_SIG = 0x06054b50;
const ZIP64_EOCD_SIG = 0x06064b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const ZIP64_EXTRA_ID = 0x0001;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const UNIX_SYMLINK_MODE = 0o120000;
const UNIX_DIR_MODE = 0o040000;
const UNIX_TYPE_MASK = 0o170000;
const DOS_DIR_ATTR = 0x10;
const DOS_REPARSE_ATTR = 0x0400;
const DOS_COMPAT_OS = new Set([0, 10, 11, 14]);

function findZipEocd(buf: Buffer): number {
  const minOffset = Math.max(0, buf.length - 22 - 65535);
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) !== EOCD_SIG) continue;
    if (pos + 22 + buf.readUInt16LE(pos + 20) === buf.length) return pos;
  }
  return -1;
}

/** Parses a ZIP buffer with ZIP64, Zip-Slip, symlink, CRC-32, duplicate, and decompression-bomb checks. */
export function parseZipEntries(
  buf: Buffer,
  options?: Pick<ArchiveLimits, "maxEntries" | "maxTotalBytes" | "forbidBinaries">,
): { readonly entries: ArchiveEntry[]; readonly totalBytes: number } {
  const maxEntries = options?.maxEntries ?? MAX_PLUGIN_ARCHIVE_FILES;
  const maxTotalBytes = options?.maxTotalBytes ?? MAX_PLUGIN_EXTRACTED_BYTES;
  const forbidBinaries = options?.forbidBinaries ?? true;

  if (buf.length < 22) throw invalidArchive("invalid or truncated ZIP archive");
  const eocdPos = findZipEocd(buf);
  if (eocdPos === -1) throw invalidArchive("invalid ZIP archive: missing end-of-central-directory");

  let diskNo = buf.readUInt16LE(eocdPos + 4);
  let cdDisk = buf.readUInt16LE(eocdPos + 6);
  let cdEntries = buf.readUInt16LE(eocdPos + 10);
  let cdSize = buf.readUInt32LE(eocdPos + 12);
  let cdOffset = buf.readUInt32LE(eocdPos + 16);
  let cdLimit = eocdPos;

  if (
    diskNo === 0xffff ||
    cdDisk === 0xffff ||
    cdEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    const locPos = eocdPos - 20;
    if (locPos < 0 || buf.readUInt32LE(locPos) !== ZIP64_LOCATOR_SIG) {
      throw invalidArchive("corrupted ZIP64 archive: missing locator");
    }
    if (buf.readUInt32LE(locPos + 4) !== 0 || buf.readUInt32LE(locPos + 16) > 1) {
      throw invalidArchive("multi-disk ZIP archives are not supported");
    }
    const z64Off = buf.readBigUInt64LE(locPos + 8);
    if (z64Off > BigInt(locPos)) throw invalidArchive("corrupted ZIP64 EOCD offset");
    const z64Pos = Number(z64Off);
    if (z64Pos + 56 > locPos || buf.readUInt32LE(z64Pos) !== ZIP64_EOCD_SIG) {
      throw invalidArchive("corrupted ZIP64 EOCD record");
    }
    diskNo = buf.readUInt32LE(z64Pos + 16);
    cdDisk = buf.readUInt32LE(z64Pos + 20);
    const totalBig = buf.readBigUInt64LE(z64Pos + 32);
    const sizeBig = buf.readBigUInt64LE(z64Pos + 40);
    const offBig = buf.readBigUInt64LE(z64Pos + 48);
    if (totalBig > BigInt(maxEntries * 8 + 1024) || sizeBig > BigInt(buf.length) || offBig > BigInt(buf.length)) {
      throw invalidArchive("ZIP64 archive exceeds supported bounds");
    }
    cdEntries = Number(totalBig);
    cdSize = Number(sizeBig);
    cdOffset = Number(offBig);
    cdLimit = z64Pos;
  }

  if (diskNo !== 0 || cdDisk !== 0) throw invalidArchive("multi-disk ZIP archives are not supported");
  if (cdOffset + cdSize > cdLimit) throw invalidArchive("corrupted ZIP archive: central directory out of bounds");

  const entries: ArchiveEntry[] = [];
  const seen = new Set<string>();
  let totalBytes = 0;
  let offset = cdOffset;
  const cdEnd = cdOffset + cdSize;

  for (let i = 0; i < cdEntries; i += 1) {
    if (offset + 46 > cdEnd || buf.readUInt32LE(offset) !== CD_SIG) {
      throw invalidArchive("corrupted ZIP archive: invalid central directory entry");
    }
    const hostOs = buf.readUInt16LE(offset + 4) >> 8;
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const expectedCrc = buf.readUInt32LE(offset + 16);
    let compSize = buf.readUInt32LE(offset + 20);
    let uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    let diskStart = buf.readUInt16LE(offset + 34);
    const extAttr = buf.readUInt32LE(offset + 38);
    let localOff = buf.readUInt32LE(offset + 42);

    const nextOffset = offset + 46 + nameLen + extraLen + commentLen;
    if (nextOffset > cdEnd) throw invalidArchive("corrupted ZIP archive: entry header truncated");

    if (uncompSize === 0xffffffff || compSize === 0xffffffff || localOff === 0xffffffff || diskStart === 0xffff) {
      let exPos = offset + 46 + nameLen;
      const exEnd = exPos + extraLen;
      let found = false;
      while (exPos + 4 <= exEnd) {
        const id = buf.readUInt16LE(exPos);
        const len = buf.readUInt16LE(exPos + 2);
        const start = exPos + 4;
        const end = start + len;
        if (end > exEnd) break;
        if (id === ZIP64_EXTRA_ID) {
          let cur = start;
          if (uncompSize === 0xffffffff) {
            if (cur + 8 > end) throw invalidArchive("corrupted ZIP64 uncompressedSize");
            const big = buf.readBigUInt64LE(cur);
            if (big > BigInt(maxTotalBytes))
              throw invalidArchive(`archive exceeds maximum extracted size (${maxTotalBytes} bytes)`);
            uncompSize = Number(big);
            cur += 8;
          }
          if (compSize === 0xffffffff) {
            if (cur + 8 > end) throw invalidArchive("corrupted ZIP64 compressedSize");
            const big = buf.readBigUInt64LE(cur);
            if (big > BigInt(buf.length)) throw invalidArchive("corrupted ZIP64 compressed entry out of bounds");
            compSize = Number(big);
            cur += 8;
          }
          if (localOff === 0xffffffff) {
            if (cur + 8 > end) throw invalidArchive("corrupted ZIP64 localHeaderOffset");
            const big = buf.readBigUInt64LE(cur);
            if (big > BigInt(cdOffset)) throw invalidArchive("corrupted ZIP64 local header out of bounds");
            localOff = Number(big);
            cur += 8;
          }
          if (diskStart === 0xffff) {
            if (cur + 4 > end) throw invalidArchive("corrupted ZIP64 diskNumberStart");
            diskStart = buf.readUInt32LE(cur);
          }
          found = true;
          break;
        }
        exPos = end;
      }
      if (!found) throw invalidArchive("corrupted ZIP64 archive: missing extra field");
    }

    if (diskStart !== 0) throw invalidArchive("multi-disk ZIP archives are not supported");
    const rawName = buf.subarray(offset + 46, offset + 46 + nameLen).toString("utf8");
    offset = nextOffset;

    const unixType = (extAttr >>> 16) & UNIX_TYPE_MASK;
    const isUnix = hostOs === 3 || hostOs === 19;
    const isDos = DOS_COMPAT_OS.has(hostOs);
    if (((isUnix || hostOs === 0) && unixType === UNIX_SYMLINK_MODE) || (isDos && (extAttr & DOS_REPARSE_ATTR) !== 0)) {
      throw invalidArchive(`ZIP archive contains symbolic link "${rawName}", which is not allowed`);
    }
    const isDir = (isUnix && unixType === UNIX_DIR_MODE) || (isDos && (extAttr & DOS_DIR_ATTR) !== 0);
    const rel = normalizeEntryPath(rawName, isDir);
    if (rel === null) continue;
    assertNotForbiddenBinary(rel, forbidBinaries);

    if ((flags & 0x0001) !== 0) throw invalidArchive("encrypted ZIP archives are not supported");
    if (method !== 0 && method !== 8) {
      throw invalidArchive(`unsupported ZIP compression method (${method}) for "${rel}"`);
    }

    const dedupeKey = rel.toLowerCase();
    if (seen.has(dedupeKey)) throw invalidArchive(`ZIP archive contains duplicate entry "${rel}"`);
    seen.add(dedupeKey);

    if (entries.length >= maxEntries) throw invalidArchive(`archive exceeds maximum file count (${maxEntries})`);
    const remaining = maxTotalBytes - totalBytes;
    if (uncompSize > remaining) throw invalidArchive(`archive exceeds maximum extracted size (${maxTotalBytes} bytes)`);

    if (localOff + 30 > cdOffset || buf.readUInt32LE(localOff) !== LOCAL_SIG) {
      throw invalidArchive(`corrupted ZIP archive: invalid local header for "${rel}"`);
    }
    const dataStart = localOff + 30 + buf.readUInt16LE(localOff + 26) + buf.readUInt16LE(localOff + 28);
    const dataEnd = dataStart + compSize;
    if (dataEnd > cdOffset) throw invalidArchive(`corrupted ZIP archive: entry data out of bounds for "${rel}"`);

    const compressed = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      if (compressed.length !== uncompSize) throw invalidArchive(`ZIP size mismatch for "${rel}"`);
      data = Buffer.from(compressed);
    } else {
      try {
        data = inflateRawSync(compressed, { maxOutputLength: Math.max(1, remaining) });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
          throw invalidArchive(`archive exceeds maximum extracted size (${maxTotalBytes} bytes)`);
        }
        throw invalidArchive(`failed to inflate "${rel}": ${error instanceof Error ? error.message : String(error)}`);
      }
      if (data.length !== uncompSize) throw invalidArchive(`ZIP uncompressed size mismatch for "${rel}"`);
    }
    if (crc32(data) >>> 0 !== expectedCrc) {
      throw invalidArchive(`ZIP CRC-32 mismatch for "${rel}"`);
    }
    totalBytes += data.length;
    entries.push({ path: rel, data });
  }

  return { entries, totalBytes };
}

/**
 * Extracts a `.zip`, `.tgz`, or `.tar.gz` plugin archive into `destDir` and returns the effective plugin root
 * (automatically unwrapping a single top-level wrapper folder like `package/` when `package.json` resides inside it).
 */
export function extractPluginArchive(archivePath: string, destDir: string, limits?: ArchiveLimits): ExtractedArchive {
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

  const lower = archivePath.toLowerCase();
  const buf = readFileSync(archivePath);
  if (buf.length > maxArchiveBytes) {
    throw invalidArchive(`archive exceeds maximum size (${maxArchiveBytes} bytes)`);
  }
  let parsed: { readonly entries: ArchiveEntry[]; readonly totalBytes: number };

  if (lower.endsWith(".zip")) {
    parsed = parseZipEntries(buf, { maxEntries, maxTotalBytes, forbidBinaries });
  } else if (lower.endsWith(".tgz") || lower.endsWith(".tar.gz")) {
    let tarBuf: Buffer;
    try {
      // Allow extra header blocks alongside file contents, capped tightly to stop gzip bombs.
      const maxTarBytes = maxTotalBytes + maxEntries * 1024 + 65_536;
      tarBuf = gunzipSync(buf, { maxOutputLength: maxTarBytes });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
        throw invalidArchive(`gzip archive exceeds maximum decompressed size (${maxTotalBytes} bytes)`);
      }
      throw invalidArchive(`invalid gzip archive: ${error instanceof Error ? error.message : String(error)}`);
    }
    parsed = parseTarEntries(tarBuf, { maxEntries, maxTotalBytes, forbidBinaries });
  } else if (lower.endsWith(".tar")) {
    parsed = parseTarEntries(buf, { maxEntries, maxTotalBytes, forbidBinaries });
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

  return { rootDir, fileCount: parsed.entries.length, totalBytes: parsed.totalBytes };
}
