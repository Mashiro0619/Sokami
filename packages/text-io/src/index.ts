// Shared text format detection (UTF-8 BOM / CRLF-LF), binary sniffing, SHA-256 hashing, and Windows-safe atomic file writes.

import { createHash, randomBytes } from "node:crypto";
import {
  type BigIntStats,
  constants as fsConstants,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { lstat, mkdir, open, rename, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, join, posix, resolve, win32 } from "node:path";

const SYNC_RETRY_WAIT_BUF = new Int32Array(new SharedArrayBuffer(4));

/** Detected UTF-8 BOM and dominant line-ending metadata of a text string. */
export interface TextFormat {
  readonly hasBom: boolean;
  readonly eol: "\r\n" | "\n";
  readonly mixedEol: boolean;
  /** Original string without a leading UTF-8 BOM. */
  readonly body: string;
}

/** Returns `true` if a NUL byte appears within the first `sampleBytes` bytes (default 8 KiB). */
export function isLikelyBinary(buf: Uint8Array, sampleBytes = 8192): boolean {
  const sampleLen = Math.min(buf.byteLength, sampleBytes);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

/** Detects whether a text string starts with UTF-8 BOM, its dominant EOL (`\r\n` vs `\n`), and whether EOLs are mixed. */
export function detectTextFormat(raw: string): TextFormat {
  const hasBom = raw.startsWith("\uFEFF");
  const body = hasBom ? raw.slice(1) : raw;
  const crlfCount = (body.match(/\r\n/g) ?? []).length;
  const lfOnlyCount = (body.match(/(?<!\r)\n/g) ?? []).length;
  const eol: "\r\n" | "\n" = crlfCount > lfOnlyCount ? "\r\n" : "\n";
  const mixedEol = crlfCount > 0 && lfOnlyCount > 0;
  return { hasBom, eol, mixedEol, body };
}

/** Encodes text (with any mix of `\r\n` / `\n` and optional leading BOM) using the requested BOM and line ending. */
export function encodeTextWithFormat(text: string, format: Pick<TextFormat, "hasBom" | "eol">): string {
  const withoutBom = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const normalizedLf = withoutBom.replaceAll("\r\n", "\n");
  const withEol = format.eol === "\r\n" ? normalizedLf.replaceAll("\n", "\r\n") : normalizedLf;
  return format.hasBom ? `\uFEFF${withEol}` : withEol;
}

/** Computes a lowercase hex SHA-256 digest of bytes or UTF-8 text. */
export function sha256Hex(data: Uint8Array | string): string {
  return createHash("sha256").update(data).digest("hex");
}

/** Atomically writes raw bytes via a sibling temp file + rename, retrying transient Windows `EPERM`/`EBUSY` locks. */
export async function atomicWriteBytes(targetPath: string, data: Uint8Array): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.sokami-tmp-${randomBytes(8).toString("hex")}`);
  try {
    await writeFile(tempPath, data);
    let lastError: unknown;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await rename(tempPath, targetPath);
        return;
      } catch (error) {
        lastError = error;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code !== "EPERM" && code !== "EBUSY") throw error;
        await new Promise((resolve) => setTimeout(resolve, 25 * (attempt + 1)));
      }
    }
    // Fail-closed re-check before non-atomic Windows EPERM/EBUSY fallback: only `ENOENT` maps to `null`.
    let existing: BigIntStats | null;
    try {
      existing = await lstat(targetPath, { bigint: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === "ENOENT") {
        existing = null;
      } else {
        throw lastError ?? error;
      }
    }
    if (existing === null) {
      await rename(tempPath, targetPath);
      return;
    }
    if (existing.isSymbolicLink() || !existing.isFile() || existing.nlink > 1n) {
      throw lastError ?? new Error(`Refusing non-atomic fallback write to unsafe target "${targetPath}"`);
    }
    const noFollow = (fsConstants as { O_NOFOLLOW?: number }).O_NOFOLLOW ?? 0;
    const handle = await open(targetPath, fsConstants.O_WRONLY | noFollow);
    try {
      const fdStat = await handle.stat({ bigint: true });
      if (!fdStat.isFile() || fdStat.nlink > 1n || fdStat.dev !== existing.dev || fdStat.ino !== existing.ino) {
        throw lastError ?? new Error(`Refusing non-atomic fallback write to unsafe target "${targetPath}"`);
      }
      await handle.truncate(0);
      await handle.writeFile(data);
    } finally {
      await handle.close();
    }
    await unlink(tempPath).catch(() => {});
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/** Atomically writes UTF-8 text using `atomicWriteBytes`. */
export async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await atomicWriteBytes(targetPath, Buffer.from(content, "utf8"));
}

/** Synchronously writes UTF-8 text via a sibling temp file + rename, retrying transient Windows file locks. */
export function atomicWriteUtf8Sync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    writeFileSync(tmp, content, "utf8");
    const maxAttempts = process.platform === "win32" ? 6 : 2;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        renameSync(tmp, filePath);
        return;
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (attempt < maxAttempts && (code === "EPERM" || code === "EBUSY" || code === "EACCES")) {
          Atomics.wait(SYNC_RETRY_WAIT_BUF, 0, 0, 15 * attempt);
          continue;
        }
        throw error;
      }
    }
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Ignore temp cleanup failure.
    }
    throw error;
  }
}

/**
 * Normalizes a path for prefix/equality comparisons:
 * - On Windows (`win32`), normalizes `\` -> `/`, unwraps `\\?\` / `\\?\UNC\` extended-length prefixes (keeping
 *   `Volume{...}` and `\\.\` device paths intact), preserves drive roots (`c:/`), rejects bare `//` (`""`), and lowercases.
 * - On POSIX, preserves literal `\` characters in filenames and collapses slash-only roots (`///` -> `/`).
 */
export function pathKey(targetPath: string, platform: NodeJS.Platform = process.platform): string {
  if (targetPath === "") return "";
  if (platform !== "win32") {
    return /^\/+$/.test(targetPath) ? "/" : targetPath.replace(/\/+$/, "");
  }
  let slashed = targetPath.replaceAll("\\", "/");
  if (/^\/\/\?\/unc\//i.test(slashed)) {
    slashed = `//${slashed.slice(8)}`;
  } else if (/^\/\/\?\/[a-zA-Z]:$/.test(slashed)) {
    slashed = `${slashed.slice(4)}/`;
  } else if (/^\/\/\?\/[a-zA-Z]:\//.test(slashed)) {
    slashed = slashed.slice(4);
  }
  if (/^\/\/+$/.test(slashed)) return "";
  const norm = /^[a-zA-Z]:\/+$/.test(slashed)
    ? `${slashed.slice(0, 2)}/`
    : slashed === "/"
      ? "/"
      : slashed.replace(/\/+$/, "");
  return norm.toLowerCase();
}

const MAX_DANGLING_SYMLINK_DEPTH = 16;

function resolveNearestRealpath(absPath: string, depth = 0): string {
  if (depth > MAX_DANGLING_SYMLINK_DEPTH) return "";
  const tail: string[] = [];
  let current = absPath;
  for (;;) {
    try {
      const real = realpathSync.native(current);
      return tail.length === 0 ? real : join(real, ...tail.reverse());
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | null)?.code;
      // Fail closed on access errors, symlink loops, or device failures rather than falling back to lexical path.
      if (code !== "ENOENT" && code !== "ENOTDIR") return "";
      try {
        const lst = lstatSync(current);
        if (lst.isSymbolicLink()) {
          const linkTarget = readlinkSync(current);
          const resolvedTarget = resolve(dirname(current), linkTarget);
          const nextPath = tail.length === 0 ? resolvedTarget : join(resolvedTarget, ...tail.reverse());
          return resolveNearestRealpath(nextPath, depth + 1);
        }
      } catch (lstatErr) {
        const lcode = (lstatErr as NodeJS.ErrnoException | null)?.code;
        if (lcode !== "ENOENT" && lcode !== "ENOTDIR") return "";
      }
      const parent = dirname(current);
      if (parent === current) return absPath;
      tail.push(basename(current));
      current = parent;
    }
  }
}

/** Resolves `targetPath` (dereferencing the target, dangling symlinks, or nearest existing ancestor via `realpathSync.native`) and returns its `pathKey`. Returns `""` on fail-closed errors (`EACCES`/`EPERM`/`ELOOP`). */
export function canonicalPathKey(targetPath: string): string {
  if (targetPath === "") return "";
  const resolved = resolveNearestRealpath(resolve(targetPath));
  return resolved === "" ? "" : pathKey(resolved);
}

/** Returns whether `target` resides within `root` (pass `strict: true` to reject equality; `canonicalize` to resolve symlinks). */
export function isWithinPath(
  target: string,
  root: string,
  options?: { readonly strict?: boolean; readonly canonicalize?: boolean; readonly platform?: NodeJS.Platform },
): boolean {
  const platform = options?.platform ?? process.platform;
  if (pathKey(target, platform) === "" || pathKey(root, platform) === "") return false;
  const pathApi = platform === "win32" ? win32 : posix;
  const toKey =
    options?.canonicalize === true ? canonicalPathKey : (p: string) => pathKey(pathApi.normalize(p), platform);
  const t = toKey(target);
  const r = toKey(root);
  if (t === "" || r === "") return false;
  if (platform === "win32" && r === "/" && t.startsWith("//")) return false;
  if (t === r) return options?.strict !== true;
  return r.endsWith("/") ? t.startsWith(r) : t.startsWith(`${r}/`);
}

/** Slices a string prefix without splitting a UTF-16 surrogate pair. */
export function slicePrefixSafe(text: string, maxLen: number): string {
  const limit = Math.floor(maxLen);
  if (!(limit > 0)) return "";
  if (text.length <= limit) return text;
  let end = limit;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/** Slices a string suffix without splitting a UTF-16 surrogate pair. */
export function sliceSuffixSafe(text: string, maxLen: number): string {
  const limit = Math.floor(maxLen);
  if (!(limit > 0)) return "";
  if (text.length <= limit) return text;
  let start = text.length - limit;
  const firstCode = text.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) start += 1;
  return text.slice(start);
}
