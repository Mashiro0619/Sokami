// Shared text format detection (UTF-8 BOM / CRLF-LF), binary sniffing, SHA-256 hashing, and Windows-safe atomic file writes.

import { createHash, randomBytes } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readlinkSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { chmod, link, lstat, mkdir, rename, rmdir, unlink, writeFile } from "node:fs/promises";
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

// The editor, file tools and checkpoint restore share one queue per physical file in this Host.
const pendingWrites = new Map<string, Promise<void>>();

/** Reserve the whole set before awaiting any previous writer. Never re-enter a held path. */
export async function runWithFileLocks<T>(paths: readonly string[], task: () => Promise<T>): Promise<T> {
  const keys = [
    ...new Set(
      paths.map((path) => {
        const key = canonicalPathKey(path);
        if (!key) throw new Error(`Cannot identify write target "${path}"`);
        return process.platform === "darwin" ? key.toLowerCase() : key;
      }),
    ),
  ].sort();
  const predecessors = new Set(keys.map((key) => pendingWrites.get(key)));
  const { promise, resolve: release } = Promise.withResolvers<void>();
  for (const key of keys) pendingWrites.set(key, promise);
  try {
    await Promise.all(predecessors);
    return await task();
  } finally {
    for (const key of keys) {
      if (pendingWrites.get(key) === promise) pendingWrites.delete(key);
    }
    release();
  }
}

export interface AtomicWriteOptions {
  readonly createOnly?: boolean;
  /** Revalidate path and contents after staging, immediately before each publish attempt. */
  readonly beforePublish?: () => Promise<void>;
}

/** Backoff schedule (total 1,075 ms) for transient Windows Defender / AV file locks (`EPERM`/`EBUSY`/`EACCES`, F-P1-87). */
export const WIN32_LOCK_RETRY_DELAYS_MS = [25, 50, 100, 150, 250, 500] as const;

function isRetryableWin32LockError(error: unknown, platform: NodeJS.Platform = process.platform): boolean {
  if (platform !== "win32") return false;
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "EPERM" || code === "EBUSY" || code === "EACCES";
}

/** Async `rename` with transient Windows file-lock backoff retry (up to 1,075 ms). */
export async function renameWithRetry(
  oldPath: string,
  newPath: string,
  options?: { readonly beforeAttempt?: () => Promise<void>; readonly delaysMs?: readonly number[] },
): Promise<void> {
  const delays = options?.delaysMs ?? WIN32_LOCK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    // Revalidate before EVERY attempt so TOCTOU checks stay enforced across retries!
    if (options?.beforeAttempt) await options.beforeAttempt();
    try {
      await rename(oldPath, newPath);
      return;
    } catch (error) {
      const waitMs = delays[attempt];
      if (waitMs === undefined || !isRetryableWin32LockError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/** Synchronous `renameSync` with transient Windows file-lock backoff retry (up to 1,075 ms). */
export function renameWithRetrySync(
  oldPath: string,
  newPath: string,
  options?: { readonly delaysMs?: readonly number[] },
): void {
  const delays = options?.delaysMs ?? WIN32_LOCK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(oldPath, newPath);
      return;
    } catch (error) {
      const waitMs = delays[attempt];
      if (waitMs === undefined || !isRetryableWin32LockError(error)) throw error;
      Atomics.wait(SYNC_RETRY_WAIT_BUF, 0, 0, waitMs);
    }
  }
}

/** Async `unlink` with transient Windows file-lock backoff retry (up to 1,075 ms). */
export async function unlinkWithRetry(
  targetPath: string,
  options?: { readonly delaysMs?: readonly number[] },
): Promise<void> {
  const delays = options?.delaysMs ?? WIN32_LOCK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await unlink(targetPath);
      return;
    } catch (error) {
      const waitMs = delays[attempt];
      if (waitMs === undefined || !isRetryableWin32LockError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/** Synchronous `unlinkSync` with transient Windows file-lock backoff retry (up to 1,075 ms). */
export function unlinkWithRetrySync(targetPath: string, options?: { readonly delaysMs?: readonly number[] }): void {
  const delays = options?.delaysMs ?? WIN32_LOCK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      unlinkSync(targetPath);
      return;
    } catch (error) {
      const waitMs = delays[attempt];
      if (waitMs === undefined || !isRetryableWin32LockError(error)) throw error;
      Atomics.wait(SYNC_RETRY_WAIT_BUF, 0, 0, waitMs);
    }
  }
}

/** Async `rmdir` with transient Windows file-lock backoff retry (up to 1,075 ms). */
export async function rmdirWithRetry(
  targetPath: string,
  options?: { readonly delaysMs?: readonly number[] },
): Promise<void> {
  const delays = options?.delaysMs ?? WIN32_LOCK_RETRY_DELAYS_MS;
  for (let attempt = 0; ; attempt++) {
    try {
      await rmdir(targetPath);
      return;
    } catch (error) {
      const waitMs = delays[attempt];
      if (waitMs === undefined || !isRetryableWin32LockError(error)) throw error;
      await new Promise((resolve) => setTimeout(resolve, waitMs));
    }
  }
}

/** Replace only by rename. A locked file must stay intact, even if disk space runs out during a retry. */
export async function atomicWriteBytes(
  targetPath: string,
  data: Uint8Array,
  options?: AtomicWriteOptions,
): Promise<void> {
  const dir = dirname(targetPath);
  await mkdir(dir, { recursive: true });
  const tempPath = join(dir, `.sokami-tmp-${randomBytes(8).toString("hex")}`);
  try {
    const existing =
      process.platform === "win32"
        ? undefined
        : await lstat(targetPath).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== "ENOENT") throw error;
            return undefined;
          });
    const mode = existing?.isFile() ? existing.mode & 0o777 : undefined;
    await writeFile(tempPath, data, { flag: "wx", mode });
    if (mode !== undefined) await chmod(tempPath, mode);
    if (options?.createOnly) {
      // Link publishes the complete file without replacing a concurrently recreated path.
      if (options.beforePublish) await options.beforePublish();
      await link(tempPath, targetPath);
      await unlink(tempPath);
      return;
    }
    // Preserves `beforePublish` before EVERY retry attempt across the full 1,075 ms Defender lock backoff window!
    await renameWithRetry(tempPath, targetPath, {
      ...(options?.beforePublish === undefined ? {} : { beforeAttempt: options.beforePublish }),
    });
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/** Atomically writes UTF-8 text using `atomicWriteBytes`. */
export async function atomicWriteUtf8(
  targetPath: string,
  content: string,
  options?: AtomicWriteOptions,
): Promise<void> {
  await atomicWriteBytes(targetPath, Buffer.from(content, "utf8"), options);
}

/** Synchronously writes UTF-8 text via a sibling temp file + rename, retrying transient Windows file locks. */
export function atomicWriteUtf8Sync(filePath: string, content: string): void {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const existing = process.platform === "win32" ? undefined : lstatSync(filePath, { throwIfNoEntry: false });
    const mode = existing?.isFile() ? existing.mode & 0o777 : undefined;
    writeFileSync(tmp, content, { flag: "wx", mode });
    if (mode !== undefined) chmodSync(tmp, mode);
    renameWithRetrySync(tmp, filePath);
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
