// Shared text format detection (UTF-8 BOM / CRLF-LF), binary sniffing, SHA-256 hashing, and Windows-safe atomic file writes.

import { createHash, randomBytes } from "node:crypto";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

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
  await writeFile(tempPath, data);
  try {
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
    await writeFile(targetPath, data);
    await unlink(tempPath).catch(() => {});
    if (lastError !== undefined) return;
  } catch (error) {
    await unlink(tempPath).catch(() => {});
    throw error;
  }
}

/** Atomically writes UTF-8 text using `atomicWriteBytes`. */
export async function atomicWriteUtf8(targetPath: string, content: string): Promise<void> {
  await atomicWriteBytes(targetPath, Buffer.from(content, "utf8"));
}
