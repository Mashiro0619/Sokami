// Bounded HTTP(S) web fetcher with pinned-IP TCP connections (anti DNS-rebinding), per-hop redirect SSRF & permission checks,
// raw wire-byte + decompressed-byte caps, and MIME validation.

import { request as httpRequest, type IncomingHttpHeaders } from "node:http";
import { request as httpsRequest } from "node:https";
import type { LookupFunction } from "node:net";
import type { Readable } from "node:stream";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { htmlToMarkdown, htmlToText } from "./html-to-markdown.ts";
import type { WebFetchFormat } from "./protocol.ts";
import { type DnsLookupFn, type ResolvedAddress, validateAndResolveUrl, validateUrlSyntaxAndHost } from "./ssrf.ts";

export const MAX_REDIRECTS = 10;
export const MAX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_TIMEOUT_SEC = 30;
export const MAX_TIMEOUT_SEC = 120;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export interface WebFetchOutput {
  readonly finalUrl: string;
  readonly status: number;
  readonly contentType: string;
  readonly title: string | null;
  readonly body: string;
  readonly bytesRead: number;
  readonly truncatedAtByteCap: boolean;
}

export type RedirectHostChecker = (input: {
  url: URL;
  hostname: string;
  hop: number;
}) => Promise<{ allow: true } | { allow: false; reason: string }>;

function normalizeHost(hostname: string): string {
  return hostname
    .replace(/^\[|\]$/g, "")
    .toLowerCase()
    .replace(/\.+$/, "");
}

function isAllowedTextContentType(rawHeader: string): boolean {
  const mime = (rawHeader.split(";")[0] ?? "").trim().toLowerCase();
  if (mime === "") return true;
  if (mime.startsWith("text/")) return true;
  if (
    mime === "application/json" ||
    mime === "application/xml" ||
    mime === "application/xhtml+xml" ||
    mime === "application/javascript" ||
    mime === "application/ecmascript" ||
    mime === "application/yaml" ||
    mime === "application/x-yaml"
  ) {
    return true;
  }
  if (mime.endsWith("+json") || mime.endsWith("+xml")) return true;
  return false;
}

function createPinnedLookup(addresses: readonly ResolvedAddress[]): LookupFunction {
  return ((
    _hostname: string,
    optsOrCb: unknown,
    maybeCb?: (err: NodeJS.ErrnoException | null, address: unknown, family?: number) => void,
  ) => {
    const cb = typeof optsOrCb === "function" ? (optsOrCb as typeof maybeCb) : maybeCb;
    if (cb === undefined) return;
    const opts =
      typeof optsOrCb === "object" && optsOrCb !== null ? (optsOrCb as { all?: boolean; family?: number }) : {};
    const filtered =
      opts.family === 4 || opts.family === 6 ? addresses.filter((a) => a.family === opts.family) : addresses;
    const list = filtered.length > 0 ? filtered : addresses;
    if (opts.all === true) {
      cb(
        null,
        list.map((a) => ({ address: a.address, family: a.family })),
      );
      return;
    }
    const first = list[0];
    if (first === undefined) {
      cb(new Error("No validated IP address available"), "", 4);
      return;
    }
    cb(null, first.address, first.family);
  }) as LookupFunction;
}

function headerFirst(headers: IncomingHttpHeaders, key: string): string | null {
  const value = headers[key];
  if (typeof value === "string") return value;
  if (Array.isArray(value) && value.length > 0) return value[0] ?? null;
  return null;
}

interface RawHttpResult {
  status: number;
  location: string | null;
  contentType: string;
  buffer: Buffer;
  truncated: boolean;
}

/**
 * Performs a single HTTP(S) GET pinned to the pre-validated `addresses` (zero secondary DNS lookup),
 * preserving `Host` and TLS SNI while bounding both raw wire bytes and decompressed output bytes.
 */
function performPinnedRequest(
  url: URL,
  addresses: readonly ResolvedAddress[],
  headers: Record<string, string>,
  maxBytes: number,
  signal: AbortSignal,
): Promise<RawHttpResult> {
  const maxWireBytes = Math.max(maxBytes * 4, 1024 * 1024);
  const requestFn = url.protocol === "https:" ? httpsRequest : httpRequest;
  const servername = url.hostname.replace(/^\[|\]$/g, "");

  return new Promise<RawHttpResult>((resolve, reject) => {
    if (signal.aborted) {
      reject(new Error("Web fetch aborted"));
      return;
    }
    let settled = false;
    const doneResolve = (val: RawHttpResult): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      resolve(val);
    };
    const doneReject = (err: Error): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      reject(err);
    };

    let activeRes: Readable | undefined;
    let activeDecoder: Readable | undefined;

    const req = requestFn(
      url,
      {
        method: "GET",
        headers: {
          ...headers,
          "accept-encoding": "gzip, deflate, br",
        },
        lookup: createPinnedLookup(addresses),
        ...(url.protocol === "https:" ? { servername } : {}),
      },
      (res) => {
        activeRes = res;
        const status = res.statusCode ?? 0;
        const location = headerFirst(res.headers, "location");
        const contentType = headerFirst(res.headers, "content-type") ?? "";

        if (REDIRECT_STATUSES.has(status)) {
          res.resume();
          res.destroy();
          doneResolve({ status, location, contentType, buffer: Buffer.alloc(0), truncated: false });
          return;
        }

        if (!isAllowedTextContentType(contentType)) {
          res.destroy();
          doneReject(new Error(`Unsupported binary/non-text Content-Type: "${contentType}"`));
          return;
        }

        const contentLengthHeader = headerFirst(res.headers, "content-length");
        if (contentLengthHeader !== null) {
          const declared = Number(contentLengthHeader);
          if (Number.isFinite(declared) && declared > maxWireBytes) {
            res.destroy();
            doneReject(
              new Error(`Response Content-Length (${declared} bytes) exceeds wire limit (${maxWireBytes} bytes)`),
            );
            return;
          }
        }

        const encoding = (headerFirst(res.headers, "content-encoding") ?? "").trim().toLowerCase();
        let outputStream: Readable = res;
        if (encoding === "gzip" || encoding === "x-gzip") {
          const gunzip = createGunzip();
          activeDecoder = gunzip;
          res.pipe(gunzip);
          outputStream = gunzip;
        } else if (encoding === "deflate") {
          const inflate = createInflate();
          activeDecoder = inflate;
          res.pipe(inflate);
          outputStream = inflate;
        } else if (encoding === "br") {
          const brotli = createBrotliDecompress();
          activeDecoder = brotli;
          res.pipe(brotli);
          outputStream = brotli;
        } else if (encoding !== "" && encoding !== "identity") {
          res.destroy();
          doneReject(new Error(`Unsupported Content-Encoding: "${encoding}"`));
          return;
        }

        let wireBytes = 0;
        res.on("data", (chunk: Buffer) => {
          wireBytes += chunk.byteLength;
          if (wireBytes > maxWireBytes) {
            res.destroy();
            activeDecoder?.destroy();
            doneReject(new Error(`Response wire size exceeded ${maxWireBytes}-byte cap`));
          }
        });

        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;

        outputStream.on("data", (rawChunk: Buffer | string) => {
          if (settled) return;
          const chunk = typeof rawChunk === "string" ? Buffer.from(rawChunk, "utf8") : rawChunk;
          if (total + chunk.byteLength > maxBytes) {
            const remaining = maxBytes - total;
            if (remaining > 0) {
              chunks.push(chunk.subarray(0, remaining));
              total += remaining;
            }
            truncated = true;
            res.destroy();
            activeDecoder?.destroy();
            doneResolve({
              status,
              location,
              contentType,
              buffer: Buffer.concat(chunks, total),
              truncated: true,
            });
            return;
          }
          chunks.push(chunk);
          total += chunk.byteLength;
        });

        outputStream.once("end", () => {
          doneResolve({
            status,
            location,
            contentType,
            buffer: Buffer.concat(chunks, total),
            truncated,
          });
        });

        outputStream.once("error", (err) => {
          res.destroy();
          doneReject(err instanceof Error ? err : new Error(String(err)));
        });
        res.once("error", (err) => {
          activeDecoder?.destroy();
          doneReject(err instanceof Error ? err : new Error(String(err)));
        });
      },
    );

    const onAbort = (): void => {
      req.destroy();
      activeRes?.destroy();
      activeDecoder?.destroy();
      const reason = signal.reason;
      doneReject(reason instanceof Error ? reason : new Error(typeof reason === "string" ? reason : "Request aborted"));
    };
    signal.addEventListener("abort", onAbort, { once: true });

    req.once("error", (err) => {
      doneReject(err instanceof Error ? err : new Error(String(err)));
    });
    req.end();
  });
}

async function readStreamCapped(
  body: ReadableStream<Uint8Array> | null,
  maxBytes: number,
  signal: AbortSignal,
): Promise<{ buffer: Buffer; truncated: boolean }> {
  if (body === null) return { buffer: Buffer.alloc(0), truncated: false };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    while (true) {
      if (signal.aborted) {
        await reader.cancel().catch(() => {});
        throw new Error("Request aborted");
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined) continue;
      if (total + value.byteLength > maxBytes) {
        const remaining = maxBytes - total;
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
      total += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
  return { buffer: Buffer.concat(chunks, total), truncated };
}

/** Extracts declared charset from HTTP `Content-Type` header or leading HTML `<meta>` tags, falling back to UTF-8. */
export function decodeResponseText(buffer: Buffer, contentType: string, isHtml: boolean): string {
  const headerMatch = /;\s*charset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s;]+))/i.exec(contentType);
  let label = (headerMatch?.[1] ?? headerMatch?.[2] ?? headerMatch?.[3] ?? "").trim();
  if (label === "" && isHtml) {
    const headLatin1 = buffer.subarray(0, 4096).toString("latin1");
    const metaCharset = /<meta\b[^>]*\bcharset\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s"'/>;]+))/i.exec(headLatin1);
    label = (metaCharset?.[1] ?? metaCharset?.[2] ?? metaCharset?.[3] ?? "").trim();
  }
  if (label !== "" && !/^utf-?8$/i.test(label)) {
    try {
      return new TextDecoder(label, { fatal: false }).decode(buffer);
    } catch {
      // Unrecognized encoding label — fall back to UTF-8 lossy decode.
    }
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(buffer);
}

async function consumeFetchResponse(response: Response, maxBytes: number, signal: AbortSignal): Promise<RawHttpResult> {
  const location = response.headers.get("location");
  const contentType = response.headers.get("content-type") ?? "";
  if (REDIRECT_STATUSES.has(response.status)) {
    await response.body?.cancel().catch(() => {});
    return { status: response.status, location, contentType, buffer: Buffer.alloc(0), truncated: false };
  }
  if (!isAllowedTextContentType(contentType)) {
    await response.body?.cancel().catch(() => {});
    throw new Error(`Unsupported binary/non-text Content-Type: "${contentType}"`);
  }
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes * 4) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Response Content-Length (${declared} bytes) far exceeds ${maxBytes}-byte limit`);
    }
  }
  const { buffer, truncated } = await readStreamCapped(response.body, maxBytes, signal);
  return { status: response.status, location, contentType, buffer, truncated };
}

export async function fetchWebDocument(
  input: {
    url: string;
    format?: WebFetchFormat;
    timeoutSec?: number;
  },
  options: {
    allowLocalhost: boolean;
    allowTunFakeIp?: boolean;
    /** Opt-in escape hatch for strict proxy-only networks where local DNS cannot resolve public hosts. */
    skipProxyDnsPrecheck?: boolean;
    signal: AbortSignal;
    lookup?: DnsLookupFn;
    fetchImpl?: typeof fetch;
    /** Optional proxy-aware transport returning `null` when the target URL should be fetched directly. */
    proxyFetch?: (url: string, init: RequestInit) => Promise<Response | null>;
    onRedirectHost?: RedirectHostChecker;
    maxBytes?: number;
  },
): Promise<WebFetchOutput> {
  const format: WebFetchFormat = input.format ?? "markdown";
  const timeoutSec = Math.max(1, Math.min(MAX_TIMEOUT_SEC, input.timeoutSec ?? DEFAULT_TIMEOUT_SEC));
  const maxBytes = options.maxBytes ?? MAX_RESPONSE_BYTES;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timed out after ${timeoutSec}s`)), timeoutSec * 1000);
  timer.unref?.();
  const onParentAbort = (): void => controller.abort(options.signal.reason ?? new Error("Aborted"));
  if (options.signal.aborted) {
    clearTimeout(timer);
    throw new Error("Web fetch aborted");
  }
  options.signal.addEventListener("abort", onParentAbort, { once: true });

  const requestHeaders: Record<string, string> = {
    "user-agent": "Sokami/0.1 (+https://github.com/sokami)",
    accept:
      format === "html"
        ? "text/html, application/xhtml+xml, text/plain;q=0.8, */*;q=0.5"
        : "text/markdown, text/html;q=0.9, text/plain;q=0.8, application/json;q=0.8, */*;q=0.5",
  };

  try {
    let currentUrl = input.url;
    let finalUrl = currentUrl;
    let prevHost: string | undefined;
    let result: RawHttpResult | undefined;

    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      // Validate URL scheme, credentials, literal IP blocks (incl. 198.18.0.0/15), and localhost BEFORE any network I/O.
      const parsedUrl = validateUrlSyntaxAndHost(currentUrl, { allowLocalhost: options.allowLocalhost });
      finalUrl = parsedUrl.toString();
      const currentHost = normalizeHost(parsedUrl.hostname);

      if (hop > 0 && prevHost !== undefined && currentHost !== prevHost && options.onRedirectHost !== undefined) {
        const verdict = await options.onRedirectHost({
          url: parsedUrl,
          hostname: currentHost,
          hop,
        });
        if (!verdict.allow) {
          throw new Error(verdict.reason);
        }
      }
      prevHost = currentHost;

      const allowTunFakeIp = options.allowTunFakeIp === true;
      if (options.fetchImpl !== undefined) {
        // Test/custom fetch: still validate DNS resolution for SSRF coverage.
        await validateAndResolveUrl(finalUrl, {
          allowLocalhost: options.allowLocalhost,
          allowTunFakeIp,
          ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
        });
        const response = await options.fetchImpl(finalUrl, {
          method: "GET",
          redirect: "manual",
          signal: controller.signal,
          headers: requestHeaders,
        });
        result = await consumeFetchResponse(response, maxBytes, controller.signal);
      } else {
        // Pre-validate DNS against SSRF before handing a raw hostname to any outbound proxy so domains like
        // `127.0.0.1.nip.io` / `169.254.169.254.nip.io` cannot bypass private-range blocking via the proxy.
        const preValidated =
          options.proxyFetch !== undefined && options.skipProxyDnsPrecheck === true
            ? null
            : await validateAndResolveUrl(finalUrl, {
                allowLocalhost: options.allowLocalhost,
                allowTunFakeIp,
                ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
              });
        const proxied =
          options.proxyFetch === undefined
            ? null
            : await options.proxyFetch(finalUrl, {
                method: "GET",
                redirect: "manual",
                signal: controller.signal,
                headers: requestHeaders,
              });
        if (proxied !== null) {
          result = await consumeFetchResponse(proxied, maxBytes, controller.signal);
        } else {
          const validated =
            preValidated ??
            (await validateAndResolveUrl(finalUrl, {
              allowLocalhost: options.allowLocalhost,
              allowTunFakeIp,
              ...(options.lookup === undefined ? {} : { lookup: options.lookup }),
            }));
          result = await performPinnedRequest(
            validated.url,
            validated.addresses,
            requestHeaders,
            maxBytes,
            controller.signal,
          );
        }
      }

      if (REDIRECT_STATUSES.has(result.status)) {
        if (result.location === null || result.location.trim() === "") {
          throw new Error(`Redirect response (${result.status}) missing Location header`);
        }
        if (hop >= MAX_REDIRECTS) {
          throw new Error(`Exceeded maximum redirect limit (${MAX_REDIRECTS})`);
        }
        currentUrl = new URL(result.location, finalUrl).toString();
        continue;
      }
      break;
    }

    if (result === undefined) {
      throw new Error("No HTTP response received");
    }

    const lowerMime = (result.contentType.split(";")[0] ?? "").trim().toLowerCase();
    const isHtml = lowerMime === "text/html" || lowerMime === "application/xhtml+xml";
    const rawText = decodeResponseText(result.buffer, result.contentType, isHtml);

    let title: string | null = null;
    let body = rawText;
    if (isHtml) {
      if (format === "markdown") {
        const converted = htmlToMarkdown(rawText);
        title = converted.title;
        body = converted.markdown;
      } else if (format === "text") {
        const converted = htmlToText(rawText);
        title = converted.title;
        body = converted.text;
      }
    }

    return {
      finalUrl,
      status: result.status,
      contentType: lowerMime || "text/plain",
      title,
      body,
      bytesRead: result.buffer.byteLength,
      truncatedAtByteCap: result.truncated,
    };
  } finally {
    clearTimeout(timer);
    options.signal.removeEventListener("abort", onParentAbort);
  }
}
