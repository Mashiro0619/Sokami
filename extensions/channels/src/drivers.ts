// Pure-Node zero-SDK IM channel drivers (Feishu, WeChat iLink, DingTalk, Telegram, Discord, QQ)
// with full SSRF/DNS protection, OAuth2 token exchange caches, Telegram long-polling, and ImApprovalRelay.

import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type EffectiveProxy, safeFetch } from "@sokami/safe-net";
import { type ChannelAccessPolicy, evaluateAccessPolicy } from "./policy.ts";

export type ChannelPlatform = "feishu" | "wechat" | "dingtalk" | "telegram" | "discord" | "qq";
export type ChannelPermissionMode = "plan" | "ask" | "workspace_auto" | "auto_review";

export interface ChannelConfigRecord {
  readonly id: string;
  readonly name: string;
  readonly platform: ChannelPlatform;
  readonly enabled: boolean;
  readonly credentialId: string | null;
  readonly appId: string;
  readonly baseUrl: string;
  readonly accessPolicy: ChannelAccessPolicy;
  readonly permissionMode: ChannelPermissionMode;
  readonly projectId: string | null;
  readonly updatedAt: number;
  readonly inbox?: {
    readonly queued: number;
    readonly waiting: number;
    readonly failed: number;
    readonly unsent: number;
    readonly unconfirmed: number;
    readonly rejected: number;
  };
}

export interface OutboundImMessage {
  readonly peerId: string;
  readonly text: string;
  readonly isGroup?: boolean;
  readonly replyToMessageId?: string;
  readonly contextToken?: string;
  /** For Discord DMs when `peerId` is a raw user snowflake (without `user:` prefix), opens `/users/@me/channels`. */
  readonly openDmChannel?: boolean;
}

export interface DriverSendResult {
  readonly ok: boolean;
  readonly externalMessageId?: string;
  readonly error?: string;
}

export interface ChannelDriverRequest {
  readonly url: string;
  readonly method: "GET" | "POST";
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
}

export type DnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

export interface DriverNetworkOptions {
  readonly fetchFn?: typeof fetch;
  readonly lookupFn?: DnsLookupFn;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  /** Test-only opt-out when a mock `fetchFn` intercepts requests without real DNS resolution. */
  readonly skipDnsCheck?: boolean;
  readonly tokenCache?: ChannelTokenCache;
  readonly maxResponseBytes?: number;
  /** Optional live outbound proxy resolver (reads Sokami global proxy settings). */
  readonly getProxy?: () => EffectiveProxy;
  /** Max retries for HTTP 429 / 5xx outbound responses (default 3). */
  readonly maxSendRetries?: number;
  /** Base exponential backoff delay in ms for outbound retries when `Retry-After` is absent (default 500ms). */
  readonly retryBaseDelayMs?: number;
}

export const PLATFORM_MAX_MESSAGE_CHARS: Readonly<Record<ChannelPlatform, number>> = {
  feishu: 4000,
  wechat: 4000,
  dingtalk: 4000,
  telegram: 4096,
  discord: 2000,
  qq: 2000,
};

/** Slices at most `maxChars` UTF-16 code units without splitting a UTF-16 surrogate pair. */
function slicePrefixSafeUtf16(text: string, maxChars: number): string {
  if (maxChars <= 0) return "";
  if (text.length <= maxChars) return text;
  let end = maxChars;
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

/** Splits an outbound IM message into surrogate-pair-safe chunks within each platform's character limit. */
export function splitPlatformMessage(platform: ChannelPlatform, text: string): string[] {
  const limit = PLATFORM_MAX_MESSAGE_CHARS[platform];
  if (text.length <= limit) return [text];
  const chunks: string[] = [];
  let offset = 0;
  const minNaturalCut = Math.floor(limit * 0.75);
  while (offset < text.length) {
    const remaining = text.length - offset;
    if (remaining <= limit) {
      chunks.push(text.slice(offset));
      break;
    }
    let end = offset + limit;
    // Prefer a clean newline or space boundary inside the final 25% of the chunk.
    const windowSlice = text.slice(offset, end);
    const lastNl = windowSlice.lastIndexOf("\n");
    if (lastNl >= minNaturalCut) {
      end = offset + lastNl + 1;
    } else {
      const lastSp = windowSlice.lastIndexOf(" ");
      if (lastSp >= minNaturalCut) {
        end = offset + lastSp + 1;
      }
    }
    // Never tear a UTF-16 surrogate pair (high surrogate 0xD800..0xDBFF at end - 1).
    if (end > offset && end < text.length) {
      const code = text.charCodeAt(end - 1);
      if (code >= 0xd800 && code <= 0xdbff) {
        end -= 1;
      }
    }
    if (end <= offset) {
      // Degenerate single surrogate pair if limit === 1; advance safely by 2.
      end = Math.min(text.length, offset + 2);
    }
    chunks.push(text.slice(offset, end));
    offset = end;
  }
  return chunks;
}

const DEFAULT_ENDPOINTS: Readonly<Record<ChannelPlatform, string>> = {
  feishu: "https://open.feishu.cn/open-apis",
  wechat: "https://ilinkai.weixin.qq.com",
  dingtalk: "https://api.dingtalk.com/v1.0",
  telegram: "https://api.telegram.org",
  discord: "https://discord.com/api/v10",
  qq: "https://api.sgroup.qq.com",
};

const QQ_OAUTH_ENDPOINT = "https://bots.qq.com/app/getAppAccessToken";
const ILINK_APP_ID = "bot";
const ILINK_CHANNEL_VERSION = "2.4.3";
const ILINK_APP_CLIENT_VERSION = (2 << 16) | (4 << 8) | 3;
const ILINK_BOT_AGENT = "Sokami/1.0";
const DEFAULT_HTTP_TIMEOUT_MS = 15_000;
const MAX_RESPONSE_BYTES = 64 * 1024;

export function defaultBaseUrlForPlatform(platform: ChannelPlatform): string {
  return DEFAULT_ENDPOINTS[platform];
}

// ── Strict IPv4/IPv6 SSRF & Public-HTTPS Guard ───────────────────────────────

function parseIpv4(raw: string): readonly [number, number, number, number] | null {
  const parts = raw.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  return [nums[0] as number, nums[1] as number, nums[2] as number, nums[3] as number];
}

function parseIpv6(raw: string): readonly number[] | null {
  const lower = raw.toLowerCase();
  const halves = lower.split("::");
  if (halves.length > 2) return null;
  const parsePart = (part: string): number[] | null => {
    if (part === "") return [];
    const tokens = part.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i] as string;
      if (tok.includes(".") && i === tokens.length - 1) {
        const v4 = parseIpv4(tok);
        if (v4 === null) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/u.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };
  const left = parsePart(halves[0] as string);
  if (left === null) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const right = parsePart(halves[1] as string);
  if (right === null) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function isBlockedIpv4(v4: readonly [number, number, number, number]): boolean {
  const [a, b, c, d] = v4;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 100 && b === 100 && c === 100 && d === 200) return true;
  if (a === 168 && b === 63 && c === 129 && d === 16) return true;
  if (a === 192 && b === 0 && c === 0 && d === 192) return true;
  if (a >= 224) return true;
  return false;
}

function extractEmbeddedIpv4s(groups: readonly number[]): Array<readonly [number, number, number, number]> {
  const g0 = groups[0] as number;
  const g1 = groups[1] as number;
  const g2 = groups[2] as number;
  const g3 = groups[3] as number;
  const g4 = groups[4] as number;
  const g5 = groups[5] as number;
  const g6 = groups[6] as number;
  const g7 = groups[7] as number;
  const out: Array<readonly [number, number, number, number]> = [];
  // IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, IPv4-translated `::ffff:0:0:0/96`
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0))
  ) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  // NAT64 well-known `64:ff9b::/96`
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  // 6to4 `2002::/16`
  if (g0 === 0x2002) {
    out.push([(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff]);
  }
  // Teredo `2001:0000::/32`
  if (g0 === 0x2001 && g1 === 0x0000) {
    out.push([(g2 >> 8) & 0xff, g2 & 0xff, (g3 >> 8) & 0xff, g3 & 0xff]);
    const inv6 = g6 ^ 0xffff;
    const inv7 = g7 ^ 0xffff;
    out.push([(inv6 >> 8) & 0xff, inv6 & 0xff, (inv7 >> 8) & 0xff, inv7 & 0xff]);
  }
  // ISATAP `::[0000|0100|0200|0300]:5efe:a.b.c.d`
  if ((g4 & 0xfcff) === 0 && g5 === 0x5efe) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  return out;
}

/** Returns `true` when an IP literal or hostname is loopback, private, link-local, metadata, or reserved. */
export function isBlockedChannelHost(rawHost: string): boolean {
  const h = rawHost
    .trim()
    .replace(/^\[|\]$/gu, "")
    .replace(/\.+$/u, "")
    .toLowerCase();
  if (h === "" || h.includes("%")) return true;
  if (
    h === "localhost" ||
    h.endsWith(".localhost") ||
    h.endsWith(".internal") ||
    h.endsWith(".local") ||
    h === "metadata.google.internal"
  ) {
    return true;
  }
  const family = isIP(h);
  if (family === 4) {
    const v4 = parseIpv4(h);
    return v4 === null || isBlockedIpv4(v4);
  }
  if (family === 6) {
    const groups = parseIpv6(h);
    if (groups === null) return true;
    const allZero = groups.every((g) => g === 0);
    if (allZero) return true;
    const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
    if (isLoopback) return true;
    const g0 = groups[0] as number;
    const g1 = groups[1] as number;
    const g2 = groups[2] as number;
    if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((g0 & 0xffc0) === 0xfec0) return true; // deprecated site-local fec0::/10
    if ((g0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((g0 & 0xff00) === 0xff00) return true; // multicast ff00::/8
    if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0x0001) return true; // local-use NAT64 64:ff9b:1::/48 (RFC 8215)
    for (const embedded of extractEmbeddedIpv4s(groups)) {
      if (isBlockedIpv4(embedded)) return true;
    }
    return false;
  }
  return false;
}

/** Synchronously validates an IM channel `baseUrl` (requires HTTPS, no embedded credentials, public non-private host). */
export function validateChannelBaseUrl(rawUrl: string): { readonly ok: boolean; readonly reason?: string } {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return { ok: true };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid channel base URL syntax." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Channel base URL must use https://." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "Channel base URL must not embed credentials." };
  }
  if (isBlockedChannelHost(parsed.hostname)) {
    return { ok: false, reason: `Channel host "${parsed.hostname}" is blocked by SSRF policy.` };
  }
  return { ok: true };
}

/** Validates URL syntax + public host + resolved DNS records so Bot Tokens can NEVER be sent to private/metadata IPs. */
export async function assertPublicChannelUrl(
  rawUrl: string,
  options?: Pick<DriverNetworkOptions, "lookupFn" | "skipDnsCheck">,
): Promise<URL> {
  const check = validateChannelBaseUrl(rawUrl);
  if (!check.ok) {
    throw new Error(check.reason ?? "Blocked channel URL.");
  }
  const parsed = new URL(rawUrl.trim());
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "");
  if (options?.skipDnsCheck === true || isIP(bareHost) !== 0) {
    return parsed;
  }
  const resolver: DnsLookupFn = options?.lookupFn ?? ((host, opts) => dnsLookup(host, opts));
  const records = await resolver(bareHost, { all: true });
  if (records.length === 0) {
    throw new Error(`Channel host "${bareHost}" resolved to no IP addresses.`);
  }
  for (const rec of records) {
    if (isBlockedChannelHost(rec.address)) {
      throw new Error(`Channel host "${bareHost}" resolved to blocked IP "${rec.address}".`);
    }
  }
  return parsed;
}

/** Removes raw bot tokens / Telegram `bot<token>` URL segments from error messages before logging or returning to UI. */
export function scrubChannelSecret(message: string, secret: string): string {
  let out = message;
  const trimmed = secret.trim();
  if (trimmed.length >= 6) {
    out = out.split(trimmed).join("[REDACTED]");
  }
  return out.replace(/\/bot[^/\s?]+/gi, "/bot[REDACTED]");
}

async function readBoundedText(
  res: Response,
  maxBytes = MAX_RESPONSE_BYTES,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (res.body === null) {
    return { text: "", truncated: false };
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let truncated = false;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value === undefined || value.byteLength === 0) continue;
      const remaining = maxBytes - total;
      if (value.byteLength <= remaining) {
        chunks.push(value);
        total += value.byteLength;
      } else {
        if (remaining > 0) {
          chunks.push(value.subarray(0, remaining));
          total += remaining;
        }
        truncated = true;
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    throw err;
  } finally {
    reader.releaseLock();
  }
  return { text: Buffer.concat(chunks, total).toString("utf8"), truncated };
}

function buildTimeoutSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  return callerSignal === undefined ? timeout : AbortSignal.any([timeout, callerSignal]);
}

const MAX_RETRY_AFTER_MS = 60_000;

function parseRetryAfterMs(headers: Headers | undefined, rawBody: string): number | undefined {
  const headerVal = headers?.get("retry-after")?.trim();
  if (headerVal !== undefined && headerVal !== "") {
    const seconds = Number(headerVal);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(seconds * 1000));
    }
    const parsedDate = Date.parse(headerVal);
    if (Number.isFinite(parsedDate)) {
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, parsedDate - Date.now()));
    }
  }
  if (rawBody.trim().startsWith("{")) {
    try {
      const parsed = JSON.parse(rawBody) as {
        readonly retry_after?: unknown;
        readonly parameters?: { readonly retry_after?: unknown };
      };
      const candidate =
        typeof parsed.parameters?.retry_after === "number"
          ? parsed.parameters.retry_after
          : typeof parsed.retry_after === "number"
            ? parsed.retry_after
            : undefined;
      if (candidate !== undefined && Number.isFinite(candidate) && candidate >= 0) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.ceil(candidate * 1000));
      }
    } catch {
      // Ignore non-JSON body.
    }
  }
  return undefined;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason ?? Object.assign(new Error("Aborted"), { name: "AbortError" }));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    timer.unref?.();
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

async function safeImFetch(
  url: string,
  init: RequestInit,
  secretToScrub: string,
  options?: DriverNetworkOptions,
): Promise<{
  readonly status: number;
  readonly ok: boolean;
  readonly text: string;
  readonly truncated: boolean;
  readonly retryAfterMs?: number;
}> {
  const check = validateChannelBaseUrl(url);
  if (!check.ok) {
    throw new Error(scrubChannelSecret(check.reason ?? "Blocked channel URL.", secretToScrub));
  }
  const signal = buildTimeoutSignal(options?.timeoutMs ?? DEFAULT_HTTP_TIMEOUT_MS, options?.signal);
  try {
    const proxy = options?.getProxy?.();
    const res = await safeFetch(
      url,
      {
        ...init,
        redirect: "manual",
        signal,
      },
      {
        httpsOnly: true,
        allowProxyDnsFallback: true,
        ...(proxy !== undefined ? { proxy } : {}),
        ...(options?.lookupFn !== undefined ? { lookup: options.lookupFn } : {}),
        ...(options?.skipDnsCheck === true ? { skipDnsCheck: true } : {}),
        ...(options?.fetchFn !== undefined ? { fetchImpl: options.fetchFn } : {}),
      },
    );
    if (res.status >= 300 && res.status < 400) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`Refused HTTP ${res.status} redirect from IM endpoint.`);
    }
    const { text, truncated } = await readBoundedText(res, options?.maxResponseBytes ?? MAX_RESPONSE_BYTES);
    const retryAfterMs = res.status === 429 || res.status === 503 ? parseRetryAfterMs(res.headers, text) : undefined;
    return {
      status: res.status,
      ok: res.ok,
      text,
      truncated,
      ...(retryAfterMs === undefined ? {} : { retryAfterMs }),
    };
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    throw new Error(scrubChannelSecret(raw, secretToScrub));
  }
}

// ── OAuth2 Token & Discord DM Channel Cache ──────────────────────────────────

export class ChannelTokenCache {
  private readonly tokens = new Map<string, { token: string; expiresAt: number }>();
  private readonly discordDmChannels = new Map<string, string>();
  private readonly qqMsgSeqs = new Map<string, number>();

  getToken(key: string, now = Date.now()): string | null {
    const hit = this.tokens.get(key);
    if (hit !== undefined && now < hit.expiresAt - 60_000) {
      return hit.token;
    }
    return null;
  }

  setToken(key: string, token: string, ttlSec: number, now = Date.now()): void {
    const boundedTtl = Math.max(120, Math.min(ttlSec, 86_400));
    this.tokens.set(key, { token, expiresAt: now + boundedTtl * 1000 });
  }

  getDiscordDmChannel(key: string): string | undefined {
    return this.discordDmChannels.get(key);
  }

  setDiscordDmChannel(key: string, channelId: string): void {
    if (this.discordDmChannels.size >= 512) {
      const oldest = this.discordDmChannels.keys().next().value;
      if (oldest !== undefined) this.discordDmChannels.delete(oldest);
    }
    this.discordDmChannels.set(key, channelId);
  }

  nextQqMsgSeq(msgId: string): number {
    const next = (this.qqMsgSeqs.get(msgId) ?? 0) + 1;
    if (this.qqMsgSeqs.size >= 512 && !this.qqMsgSeqs.has(msgId)) {
      const oldest = this.qqMsgSeqs.keys().next().value;
      if (oldest !== undefined) this.qqMsgSeqs.delete(oldest);
    }
    this.qqMsgSeqs.set(msgId, next);
    return next;
  }

  invalidateChannel(channelId: string): void {
    for (const key of [...this.tokens.keys()]) {
      if (key.startsWith(`${channelId}:`)) this.tokens.delete(key);
    }
    for (const key of [...this.discordDmChannels.keys()]) {
      if (key.startsWith(`${channelId}:`)) this.discordDmChannels.delete(key);
    }
  }
}

const defaultTokenCache = new ChannelTokenCache();

function randomWechatUin(): string {
  const uint32 = randomBytes(4).readUInt32BE(0);
  return Buffer.from(String(uint32), "utf8").toString("base64");
}

function telegramTarget(peerId: string): { readonly chat_id: string; readonly message_thread_id?: number } {
  const topic = /^(-\d+):topic:(\d+)$/.exec(peerId);
  const threadId = topic !== null ? Number(topic[2]) : undefined;
  return {
    chat_id: topic?.[1] ?? peerId,
    ...(threadId !== undefined && Number.isFinite(threadId) && threadId !== 1 ? { message_thread_id: threadId } : {}),
  };
}

/** Exchanges OAuth2 app credentials for a 2-hour bearer/access token on Feishu, DingTalk, and QQ. */
export async function resolvePlatformAccessToken(
  config: ChannelConfigRecord,
  secretToken: string,
  options?: DriverNetworkOptions,
): Promise<string> {
  const cache = options?.tokenCache ?? defaultTokenCache;
  const appId = config.appId.trim();
  const secret = secretToken.trim();
  const base = (config.baseUrl.trim() || defaultBaseUrlForPlatform(config.platform)).replace(/\/+$/, "");

  if (config.platform === "feishu") {
    if (appId === "") return secret;
    const cacheKey = `${config.id}:feishu:${appId}`;
    const cached = cache.getToken(cacheKey);
    if (cached !== null) return cached;
    const origin = new URL(base).origin;
    const url = `${origin}/open-apis/auth/v3/tenant_access_token/internal`;
    const res = await safeImFetch(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ app_id: appId, app_secret: secret }),
      },
      secret,
      options,
    );
    const data = JSON.parse(res.text || "{}") as Record<string, unknown>;
    if (!res.ok || data.code !== 0 || typeof data.tenant_access_token !== "string" || data.tenant_access_token === "") {
      throw new Error(`Feishu OAuth2 token failed: ${String(data.msg ?? `HTTP ${res.status}`)}`);
    }
    cache.setToken(cacheKey, data.tenant_access_token, Number(data.expire ?? 7200));
    return data.tenant_access_token;
  }

  if (config.platform === "dingtalk") {
    if (appId === "") return secret;
    const cacheKey = `${config.id}:dingtalk:${appId}`;
    const cached = cache.getToken(cacheKey);
    if (cached !== null) return cached;
    const origin = new URL(base).origin;
    const url = `${origin}/v1.0/oauth2/accessToken`;
    const res = await safeImFetch(
      url,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appKey: appId, appSecret: secret }),
      },
      secret,
      options,
    );
    const data = JSON.parse(res.text || "{}") as Record<string, unknown>;
    if (!res.ok || typeof data.accessToken !== "string" || data.accessToken === "") {
      throw new Error(`DingTalk OAuth2 token failed: ${String(data.message ?? `HTTP ${res.status}`)}`);
    }
    cache.setToken(cacheKey, data.accessToken, Number(data.expireIn ?? 7200));
    return data.accessToken;
  }

  if (config.platform === "qq") {
    if (appId === "") return secret;
    const cacheKey = `${config.id}:qq:${appId}`;
    const cached = cache.getToken(cacheKey);
    if (cached !== null) return cached;
    const res = await safeImFetch(
      QQ_OAUTH_ENDPOINT,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ appId, clientSecret: secret }),
      },
      secret,
      options,
    );
    const data = JSON.parse(res.text || "{}") as Record<string, unknown>;
    if (!res.ok || typeof data.access_token !== "string" || data.access_token === "") {
      throw new Error(`QQ OAuth2 token failed: HTTP ${res.status}`);
    }
    cache.setToken(cacheKey, data.access_token, Number(data.expires_in ?? 7200));
    return data.access_token;
  }

  return secret;
}

/** Opens or resolves a cached Discord DM channel ID for a user target via `POST /users/@me/channels`. */
async function resolveDiscordTargetChannel(
  config: ChannelConfigRecord,
  botToken: string,
  msg: OutboundImMessage,
  options?: DriverNetworkOptions,
): Promise<string> {
  const rawPeer = msg.peerId.trim();
  const isUserTarget = msg.isGroup !== true && (msg.openDmChannel === true || /^(?:discord|user):/i.test(rawPeer));
  if (!isUserTarget) {
    return rawPeer.replace(/^(?:discord|guild|server|channel|group):/i, "");
  }
  const userId = rawPeer.replace(/^(?:discord|user):/i, "");
  const cache = options?.tokenCache ?? defaultTokenCache;
  const cacheKey = `${config.id}:dm:${userId}`;
  const cached = cache.getDiscordDmChannel(cacheKey);
  if (cached !== undefined) return cached;

  const base = (config.baseUrl.trim() || defaultBaseUrlForPlatform("discord")).replace(/\/+$/, "");
  const res = await safeImFetch(
    `${base}/users/@me/channels`,
    {
      method: "POST",
      headers: {
        Authorization: `Bot ${botToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ recipient_id: userId }),
    },
    botToken,
    options,
  );
  const data = JSON.parse(res.text || "{}") as Record<string, unknown>;
  if (!res.ok || typeof data.id !== "string" || data.id === "") {
    throw new Error(
      `Discord open DM channel failed (HTTP ${res.status}): ${String(data.message ?? res.text.slice(0, 200))}`,
    );
  }
  cache.setDiscordDmChannel(cacheKey, data.id);
  return data.id;
}

/** Builds a pure-Node HTTP send request for any of the 6 supported IM platforms (zero external SDK dependencies). */
export function buildOutboundRequest(
  config: ChannelConfigRecord,
  accessToken: string,
  msg: OutboundImMessage,
  extras?: { readonly resolvedDiscordChannelId?: string; readonly qqMsgSeq?: number },
): ChannelDriverRequest {
  const base = (config.baseUrl.trim() || defaultBaseUrlForPlatform(config.platform)).replace(/\/+$/, "");

  switch (config.platform) {
    case "feishu": {
      const recipient = msg.peerId
        .trim()
        .replace(/^(?:[^:]+:)?direct:/i, "")
        .replace(/^user:(?=ou_)/i, "");
      const receiveIdType = msg.isGroup === true || recipient.startsWith("oc_") ? "chat_id" : "open_id";
      return {
        url: `${base}/im/v1/messages?receive_id_type=${receiveIdType}`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          "Content-Type": "application/json; charset=utf-8",
        },
        body: JSON.stringify({
          receive_id: recipient,
          msg_type: "text",
          content: JSON.stringify({ text: msg.text }),
        }),
      };
    }

    case "wechat": {
      const clientId = `sokami-weixin-${randomUUID()}`;
      return {
        url: `${base}/ilink/bot/sendmessage`,
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
          AuthorizationType: "ilink_bot_token",
          "Content-Type": "application/json",
          "X-WECHAT-UIN": randomWechatUin(),
          "iLink-App-Id": ILINK_APP_ID,
          "iLink-App-ClientVersion": String(ILINK_APP_CLIENT_VERSION),
        },
        body: JSON.stringify({
          msg: {
            from_user_id: "",
            to_user_id: msg.peerId.trim().replace(/^(?:[^:]+:)?direct:/i, ""),
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: [{ type: 1, text_item: { text: msg.text } }],
            ...(msg.contextToken !== undefined && msg.contextToken.trim() !== ""
              ? { context_token: msg.contextToken.trim() }
              : {}),
          },
          base_info: {
            channel_version: ILINK_CHANNEL_VERSION,
            bot_agent: ILINK_BOT_AGENT,
          },
        }),
      };
    }

    case "dingtalk":
      return {
        url: msg.isGroup ? `${base}/robot/groupMessages/send` : `${base}/robot/oToMessages/batchSend`,
        method: "POST",
        headers: {
          "x-acs-dingtalk-access-token": accessToken,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(
          msg.isGroup
            ? {
                robotCode: config.appId,
                openConversationId: msg.peerId,
                msgKey: "sampleMarkdown",
                msgParam: JSON.stringify({ title: "Sokami", text: msg.text }),
              }
            : {
                robotCode: config.appId,
                userIds: [msg.peerId],
                msgKey: "sampleMarkdown",
                msgParam: JSON.stringify({ title: "Sokami", text: msg.text }),
              },
        ),
      };

    case "telegram":
      return {
        url: `${base}/bot${accessToken}/sendMessage`,
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          ...telegramTarget(msg.peerId),
          text: slicePrefixSafeUtf16(msg.text, PLATFORM_MAX_MESSAGE_CHARS.telegram),
          ...(msg.replyToMessageId !== undefined ? { reply_to_message_id: msg.replyToMessageId } : {}),
        }),
      };

    case "discord": {
      const targetChannelId =
        extras?.resolvedDiscordChannelId ??
        msg.peerId.trim().replace(/^(?:discord|guild|server|channel|group|user):/i, "");
      return {
        url: `${base}/channels/${encodeURIComponent(targetChannelId)}/messages`,
        method: "POST",
        headers: {
          Authorization: `Bot ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          content: slicePrefixSafeUtf16(msg.text, PLATFORM_MAX_MESSAGE_CHARS.discord),
          ...(msg.replyToMessageId !== undefined ? { message_reference: { message_id: msg.replyToMessageId } } : {}),
        }),
      };
    }

    case "qq": {
      const peer = msg.peerId
        .trim()
        .replace(/^qqbot:/i, "")
        .replace(/^(?:c2c|user|direct|group):/i, "");
      return {
        url: msg.isGroup
          ? `${base}/v2/groups/${encodeURIComponent(peer)}/messages`
          : `${base}/v2/users/${encodeURIComponent(peer)}/messages`,
        method: "POST",
        headers: {
          Authorization: `QQBot ${accessToken}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          content: msg.text,
          msg_type: 0,
          ...(msg.replyToMessageId !== undefined
            ? { msg_id: msg.replyToMessageId, msg_seq: extras?.qqMsgSeq ?? 1 }
            : {}),
        }),
      };
    }
  }
}

const DINGTALK_MAX_TIMESTAMP_SKEW_MS = 60 * 60_000;

/**
 * Verifies DingTalk HMAC-SHA256 webhook callback signature using constant-time comparison
 * and enforces DingTalk's ±1 hour millisecond timestamp replay window.
 */
export function verifyDingTalkSignature(
  timestamp: string,
  secret: string,
  receivedSign: string,
  options?: { readonly nowMs?: number; readonly maxSkewMs?: number },
): boolean {
  if (secret.trim() === "") return false;
  const trimmedTs = timestamp.trim();
  if (!/^\d{10,16}$/u.test(trimmedTs)) return false;
  const tsMs = Number(trimmedTs);
  if (!Number.isSafeInteger(tsMs)) return false;
  const nowMs = options?.nowMs ?? Date.now();
  const maxSkewMs = options?.maxSkewMs ?? DINGTALK_MAX_TIMESTAMP_SKEW_MS;
  if (Math.abs(nowMs - tsMs) > maxSkewMs) return false;
  const expected = createHmac("sha256", secret).update(`${trimmedTs}\n${secret}`, "utf8").digest("base64");
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(receivedSign.trim(), "utf8");
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

function parsePlatformSendResponse(platform: ChannelPlatform, rawText: string): DriverSendResult {
  const trimmed = rawText.trim();
  if (trimmed === "") {
    return platform === "wechat" ? { ok: true } : { ok: false, error: `${platform} returned empty response body.` };
  }
  let json: Record<string, unknown>;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return { ok: false, error: `${platform} returned non-object JSON response.` };
    }
    json = parsed as Record<string, unknown>;
  } catch {
    return { ok: false, error: `${platform} returned invalid JSON: ${trimmed.slice(0, 160)}` };
  }

  switch (platform) {
    case "feishu": {
      if (json.code !== 0) {
        return { ok: false, error: `Feishu error (${String(json.code ?? "unknown")}): ${String(json.msg ?? "")}` };
      }
      const messageId = (json.data as Record<string, unknown> | undefined)?.message_id;
      return { ok: true, ...(typeof messageId === "string" ? { externalMessageId: messageId } : {}) };
    }
    case "wechat": {
      const ret = typeof json.ret === "number" ? json.ret : 0;
      const errcode = typeof json.errcode === "number" ? json.errcode : 0;
      if (ret !== 0 || errcode !== 0) {
        return {
          ok: false,
          error: `WeChat iLink error (ret=${ret}, errcode=${errcode}): ${String(json.errmsg ?? "")}`,
        };
      }
      const id = json.message_id !== undefined ? String(json.message_id) : undefined;
      return { ok: true, ...(id !== undefined ? { externalMessageId: id } : {}) };
    }
    case "dingtalk": {
      if (typeof json.errcode === "number" && json.errcode !== 0) {
        return { ok: false, error: `DingTalk error (${json.errcode}): ${String(json.errmsg ?? "")}` };
      }
      if (typeof json.code === "string" && json.code !== "" && json.code !== "0") {
        return { ok: false, error: `DingTalk error (${json.code}): ${String(json.message ?? "")}` };
      }
      if (Array.isArray(json.invalidStaffIdList) && json.invalidStaffIdList.length > 0) {
        return { ok: false, error: "DingTalk rejected invalid staff recipient." };
      }
      if (Array.isArray(json.flowControlledStaffIdList) && json.flowControlledStaffIdList.length > 0) {
        return { ok: false, error: "DingTalk flow-controlled recipient." };
      }
      const id = typeof json.processQueryKey === "string" ? json.processQueryKey : undefined;
      return { ok: true, ...(id !== undefined ? { externalMessageId: id } : {}) };
    }
    case "telegram": {
      if (json.ok !== true) {
        return {
          ok: false,
          error: `Telegram error (${String(json.error_code ?? "unknown")}): ${String(json.description ?? "")}`,
        };
      }
      const msgId = (json.result as Record<string, unknown> | undefined)?.message_id;
      return { ok: true, ...(msgId !== undefined ? { externalMessageId: String(msgId) } : {}) };
    }
    case "discord": {
      if (typeof json.code === "number" && json.code !== 0) {
        return { ok: false, error: `Discord error (${json.code}): ${String(json.message ?? "")}` };
      }
      const id = typeof json.id === "string" ? json.id : undefined;
      return { ok: true, ...(id !== undefined ? { externalMessageId: id } : {}) };
    }
    case "qq": {
      if (typeof json.code === "number" && json.code !== 0) {
        return { ok: false, error: `QQ error (${json.code}): ${String(json.message ?? "")}` };
      }
      const id = typeof json.id === "string" ? json.id : undefined;
      return { ok: true, ...(id !== undefined ? { externalMessageId: id } : {}) };
    }
  }
}

/** Sends an outbound IM message over native Node `fetch` with SSRF guards, surrogate-safe chunking, and 429/5xx backoff retries. */
export async function sendImMessage(
  config: ChannelConfigRecord,
  secretToken: string,
  msg: OutboundImMessage,
  optionsOrFetch?: typeof fetch | DriverNetworkOptions,
): Promise<DriverSendResult> {
  const options: DriverNetworkOptions =
    typeof optionsOrFetch === "function" ? { fetchFn: optionsOrFetch, skipDnsCheck: true } : (optionsOrFetch ?? {});
  try {
    const accessToken = await resolvePlatformAccessToken(config, secretToken, options);
    const cache = options.tokenCache ?? defaultTokenCache;
    let resolvedDiscordChannelId: string | undefined;
    if (config.platform === "discord") {
      resolvedDiscordChannelId = await resolveDiscordTargetChannel(config, accessToken, msg, options);
    }
    const chunks = splitPlatformMessage(config.platform, msg.text);
    const maxRetries = Math.max(0, options.maxSendRetries ?? 3);
    const baseDelayMs = Math.max(1, options.retryBaseDelayMs ?? 500);
    let lastResult: DriverSendResult = { ok: true };

    for (let idx = 0; idx < chunks.length; idx += 1) {
      const chunkText = chunks[idx] ?? "";
      const { replyToMessageId, ...restMsg } = msg;
      const chunkMsg: OutboundImMessage = {
        ...restMsg,
        text: chunkText,
        // Keep `replyToMessageId` on QQ (required for passive replies with incrementing `msg_seq`) and chunk 0 elsewhere.
        ...(replyToMessageId !== undefined && (idx === 0 || config.platform === "qq") ? { replyToMessageId } : {}),
      };
      const qqMsgSeq =
        config.platform === "qq" && chunkMsg.replyToMessageId !== undefined
          ? cache.nextQqMsgSeq(chunkMsg.replyToMessageId)
          : undefined;
      const req = buildOutboundRequest(config, accessToken, chunkMsg, {
        ...(resolvedDiscordChannelId !== undefined ? { resolvedDiscordChannelId } : {}),
        ...(qqMsgSeq !== undefined ? { qqMsgSeq } : {}),
      });

      let attempt = 0;
      for (;;) {
        const res = await safeImFetch(
          req.url,
          {
            method: req.method,
            headers: req.headers,
            ...(req.body !== undefined ? { body: req.body } : {}),
          },
          accessToken,
          options,
        );
        const retryable = res.status === 429 || (res.status >= 500 && res.status <= 599);
        if (retryable && attempt < maxRetries) {
          const delayMs = res.retryAfterMs ?? Math.min(8_000, baseDelayMs * 2 ** attempt);
          attempt += 1;
          await sleepAbortable(delayMs, options.signal);
          continue;
        }
        if (!res.ok) {
          return {
            ok: false,
            error: scrubChannelSecret(`HTTP ${res.status}: ${res.text.slice(0, 240)}`, accessToken),
          };
        }
        const parsed = parsePlatformSendResponse(config.platform, res.text);
        if (!parsed.ok) return parsed;
        lastResult = parsed;
        break;
      }
    }
    return lastResult;
  } catch (error) {
    const raw = error instanceof Error ? error.message : String(error);
    return { ok: false, error: scrubChannelSecret(raw, secretToken) };
  }
}

// ── Live Telegram Long-Polling Inbound Driver ────────────────────────────────

export interface NormalizedInboundMessage {
  readonly channelId: string;
  readonly peerId: string;
  readonly senderId: string;
  readonly isGroup: boolean;
  readonly groupId?: string;
  readonly mentionedBot?: boolean;
  readonly text: string;
  readonly messageId?: string;
  readonly replyToMessageId?: string;
  readonly sourceId?: string;
  readonly contextToken?: string;
}

interface TelegramUpdate {
  readonly update_id?: number;
  readonly message?: {
    readonly message_id?: number;
    readonly text?: string;
    readonly caption?: string;
    readonly message_thread_id?: number;
    readonly is_topic_message?: boolean;
    readonly from?: { readonly id?: number; readonly is_bot?: boolean; readonly username?: string };
    readonly chat?: { readonly id?: number; readonly type?: string; readonly is_forum?: boolean };
    readonly reply_to_message?: { readonly message_id?: number; readonly from?: { readonly id?: number } };
    readonly entities?: ReadonlyArray<{
      readonly type?: string;
      readonly offset?: number;
      readonly length?: number;
      readonly user?: { readonly id?: number };
    }>;
    readonly caption_entities?: ReadonlyArray<{
      readonly type?: string;
      readonly offset?: number;
      readonly length?: number;
      readonly user?: { readonly id?: number };
    }>;
  };
}

function detectTelegramMention(
  msg: NonNullable<TelegramUpdate["message"]>,
  botId: number | null,
  botUsername: string | null,
): boolean {
  if (botId !== null && msg.reply_to_message?.from?.id === botId) return true;
  const text = msg.text ?? msg.caption ?? "";
  const entities = msg.entities ?? msg.caption_entities ?? [];
  if (botId !== null && entities.some((e) => e.type === "text_mention" && e.user?.id === botId)) {
    return true;
  }
  if (botUsername !== null) {
    const lowerUser = botUsername.toLowerCase();
    for (const e of entities) {
      if (e.type === "mention" && typeof e.offset === "number" && typeof e.length === "number") {
        if (text.slice(e.offset, e.offset + e.length).toLowerCase() === `@${lowerUser}`) return true;
      }
      if (e.type === "bot_command" && e.offset === 0 && typeof e.length === "number") {
        const target = /^\/\w+@(\w+)$/.exec(text.slice(0, e.length))?.[1];
        if (target?.toLowerCase() === lowerUser) return true;
      }
    }
    const escapedUser = lowerUser.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
    if (new RegExp(`(?:^|[^\\w])@${escapedUser}(?![\\w])`, "i").test(text)) return true;
  }
  return false;
}

function extractOversizedUpdateId(text: string): number | null {
  const match = /"update_id"\s*:\s*(\d+)/u.exec(text);
  if (match?.[1] === undefined) return null;
  const id = Number(match[1]);
  return Number.isSafeInteger(id) && id >= 0 ? id : null;
}

/** Pure-Node Telegram Bot API long-polling loop (`getMe` + `getUpdates`) with AbortController & exponential backoff. */
export class TelegramPoller {
  private readonly config: ChannelConfigRecord;
  private readonly token: string;
  private readonly onMessage: (msg: NormalizedInboundMessage) => Promise<void> | void;
  private readonly options: {
    readonly pollTimeoutSec?: number;
    readonly baseBackoffMs?: number;
    readonly maxBackoffMs?: number;
    readonly initialOffset?: number;
    readonly onOffsetChange?: (offset: number, skipped?: "oversized" | "malformed") => void;
    readonly onError?: (err: string) => void;
    readonly network?: DriverNetworkOptions;
  };
  private readonly controller = new AbortController();
  private offset = 0;
  private botId: number | null = null;
  private botUsername: string | null = null;
  private loopPromise: Promise<void> | null = null;
  private lastError: string | null = null;

  constructor(
    config: ChannelConfigRecord,
    token: string,
    onMessage: (msg: NormalizedInboundMessage) => Promise<void> | void,
    options: {
      readonly pollTimeoutSec?: number;
      readonly baseBackoffMs?: number;
      readonly maxBackoffMs?: number;
      readonly initialOffset?: number;
      readonly onOffsetChange?: (offset: number, skipped?: "oversized" | "malformed") => void;
      readonly onError?: (err: string) => void;
      readonly network?: DriverNetworkOptions;
    } = {},
  ) {
    this.config = config;
    this.token = token;
    this.onMessage = onMessage;
    this.options = options;
    this.offset =
      typeof options.initialOffset === "number" &&
      Number.isSafeInteger(options.initialOffset) &&
      options.initialOffset > 0
        ? options.initialOffset
        : 0;
  }

  get error(): string | null {
    return this.lastError;
  }

  start(): void {
    if (this.loopPromise !== null) return;
    this.loopPromise = this.run();
  }

  stop(): void {
    this.controller.abort();
  }

  async waitStopped(): Promise<void> {
    this.controller.abort();
    await this.loopPromise?.catch(() => {});
  }

  private acknowledge(next: number, skipped?: "oversized" | "malformed") {
    if (next <= this.offset || this.controller.signal.aborted) return;
    this.options.onOffsetChange?.(next, skipped);
    this.offset = next;
  }

  private async sleepAbortable(ms: number): Promise<void> {
    if (this.controller.signal.aborted) return;
    await new Promise<void>((resolve) => {
      const onAbort = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        this.controller.signal.removeEventListener("abort", onAbort);
        resolve();
      }, ms);
      timer.unref?.();
      this.controller.signal.addEventListener("abort", onAbort, { once: true });
    });
  }

  private async ensureBotIdentity(base: string): Promise<void> {
    if (this.botId !== null) return;
    try {
      const meRes = await safeImFetch(`${base}/bot${this.token}/getMe`, { method: "GET" }, this.token, {
        ...this.options.network,
        signal: this.controller.signal,
        timeoutMs: 15_000,
      });
      if (meRes.ok) {
        const parsed = JSON.parse(meRes.text || "{}") as { ok?: boolean; result?: { id?: number; username?: string } };
        if (parsed.ok === true && parsed.result !== undefined) {
          this.botId = typeof parsed.result.id === "number" ? parsed.result.id : null;
          this.botUsername = typeof parsed.result.username === "string" ? parsed.result.username : null;
        }
      }
      if (this.botId === null && this.config.accessPolicy.groupPolicy === "mention_only") {
        throw new Error(
          `Telegram getMe failed (HTTP ${meRes.status}); deferring getUpdates so group mentions are not dropped.`,
        );
      }
    } catch (error) {
      if (this.controller.signal.aborted) return;
      const msg = scrubChannelSecret(error instanceof Error ? error.message : String(error), this.token);
      this.lastError = msg;
      this.options.onError?.(msg);
      if (this.config.accessPolicy.groupPolicy === "mention_only") {
        throw new Error(msg);
      }
    }
  }

  private async run(): Promise<void> {
    const base = (this.config.baseUrl.trim() || defaultBaseUrlForPlatform("telegram")).replace(/\/+$/, "");
    const pollTimeoutSec = this.options.pollTimeoutSec ?? 25;
    const baseBackoffMs = this.options.baseBackoffMs ?? 2_000;
    const maxBackoffMs = this.options.maxBackoffMs ?? 30_000;
    let backoffMs = baseBackoffMs;
    let batchLimit = 20;

    while (!this.controller.signal.aborted) {
      try {
        // Lazily resolve or retry bot identity so transient boot network errors don't permanently disable group @mentions.
        await this.ensureBotIdentity(base);
        if (this.controller.signal.aborted) return;

        const res = await safeImFetch(
          `${base}/bot${this.token}/getUpdates`,
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              offset: this.offset,
              limit: batchLimit,
              timeout: pollTimeoutSec,
              allowed_updates: ["message"],
            }),
          },
          this.token,
          {
            ...this.options.network,
            maxResponseBytes: 1024 * 1024,
            signal: this.controller.signal,
            timeoutMs: (pollTimeoutSec + 10) * 1000,
          },
        );
        if (res.truncated) {
          if (batchLimit > 1) {
            batchLimit = Math.max(1, Math.floor(batchLimit / 2));
            throw new Error(
              `Telegram getUpdates response exceeded 1 MiB limit; shrinking batch limit to ${batchLimit}.`,
            );
          }
          const skippedId = extractOversizedUpdateId(res.text);
          if (skippedId !== null && skippedId + 1 > this.offset) {
            this.acknowledge(skippedId + 1, "oversized");
            this.options.onError?.(`Skipped oversized Telegram update ${skippedId} exceeding 1 MiB response budget.`);
            continue;
          }
          throw new Error(
            "Telegram getUpdates single update exceeded 1 MiB limit and update_id could not be extracted.",
          );
        }
        let parsed: {
          ok?: boolean;
          description?: string;
          result?: TelegramUpdate[];
        };
        try {
          parsed = JSON.parse(res.text || "{}") as typeof parsed;
        } catch (parseErr) {
          if (batchLimit > 1) {
            batchLimit = Math.max(1, Math.floor(batchLimit / 2));
            throw parseErr;
          }
          const skippedId = extractOversizedUpdateId(res.text);
          if (skippedId !== null && skippedId + 1 > this.offset) {
            this.acknowledge(skippedId + 1, "malformed");
            this.options.onError?.(`Skipped malformed Telegram update ${skippedId}: ${String(parseErr)}`);
            continue;
          }
          throw parseErr;
        }
        if (!res.ok || parsed.ok !== true || !Array.isArray(parsed.result)) {
          if (res.retryAfterMs !== undefined && res.retryAfterMs > 0) {
            backoffMs = Math.min(maxBackoffMs, Math.max(baseBackoffMs, res.retryAfterMs));
          }
          throw new Error(`Telegram getUpdates failed: ${parsed.description ?? `HTTP ${res.status}`}`);
        }
        this.lastError = null;
        backoffMs = baseBackoffMs;
        if (batchLimit < 20 && (parsed.result.length < batchLimit || res.text.length < 128 * 1024)) {
          batchLimit = Math.min(20, batchLimit * 2);
        }

        for (const update of parsed.result) {
          if (this.controller.signal.aborted) return;
          if (typeof update.update_id !== "number" || !Number.isSafeInteger(update.update_id)) {
            throw new Error("Telegram update has no valid update_id.");
          }
          const next = update.update_id + 1;
          if (next <= this.offset) continue;
          const msg = update.message;
          const senderId = msg?.from?.id !== undefined ? String(msg.from.id) : "";
          const rawChatId = msg?.chat?.id !== undefined ? String(msg.chat.id) : "";
          const text = (msg?.text ?? msg?.caption ?? "").trim();
          if (!msg || msg.from?.is_bot === true || !senderId || !rawChatId || !text) {
            this.acknowledge(next);
            continue;
          }

          const isGroup = msg.chat?.type !== "private";
          const isForum = isGroup && (msg.chat?.is_forum === true || msg.is_topic_message === true);
          const topicId = msg.message_thread_id ?? 1;
          const peerId = isForum ? `${rawChatId}:topic:${topicId}` : rawChatId;
          const mentionedBot = isGroup ? detectTelegramMention(msg, this.botId, this.botUsername) : true;

          await this.onMessage({
            channelId: this.config.id,
            peerId,
            senderId,
            isGroup,
            ...(isGroup ? { groupId: rawChatId } : {}),
            mentionedBot,
            text,
            ...(msg.message_id !== undefined
              ? { messageId: String(msg.message_id) }
              : { sourceId: `update:${update.update_id}` }),
            ...(msg.reply_to_message?.message_id !== undefined
              ? { replyToMessageId: String(msg.reply_to_message.message_id) }
              : {}),
          });
          // The callback resolves only after durable acceptance. On either failure retry from the same cursor.
          this.acknowledge(next);
        }
      } catch (error) {
        if (this.controller.signal.aborted) return;
        const msg = scrubChannelSecret(error instanceof Error ? error.message : String(error), this.token);
        this.lastError = msg;
        this.options.onError?.(msg);
        await this.sleepAbortable(backoffMs);
        backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
      }
    }
  }
}

// ── Bidirectional Mobile Approval Relay ──────────────────────────────────────

export interface PendingRelayApproval {
  readonly shortCode: string;
  readonly approvalId: string;
  readonly sessionId: string;
  readonly channelId: string;
  readonly peerId: string;
  readonly title: string;
  readonly expiresAt: number;
}

const APPROVAL_REPLY_RE =
  /^(?:@[\w.-]+\s+)*(?:\/?(approve|deny)(?:@[\w.-]+)?|(允许|同意|拒绝))\s+([a-zA-Z0-9_-]+)\s*$/iu;
const APPROVAL_CODE_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** Generates an unguessable 40-bit CSPRNG Crockford Base32 approval code (8 chars). */
function generateApprovalShortCode(): string {
  const bytes = randomBytes(8);
  let out = "";
  for (let i = 0; i < 8; i += 1) {
    out += APPROVAL_CODE_ALPHABET[(bytes[i] ?? 0) & 31] ?? "0";
  }
  return out;
}

/**
 * Bidirectional IM approval relay: issues unguessable 40-bit CSPRNG `/approve <code>` & `/deny <code>` codes
 * (also accepting `approve`/`deny`/`允许`/`拒绝`), requires explicit allowlisted approver identity + exact
 * `(channelId, peerId)` binding before resolving, and automatically prunes codes resolved elsewhere.
 */
export class ImApprovalRelay {
  private readonly pendingByCode = new Map<string, PendingRelayApproval>();
  private readonly codeByApprovalId = new Map<string, string>();

  register(input: {
    readonly approvalId: string;
    readonly sessionId?: string;
    readonly channelId: string;
    readonly peerId: string;
    readonly title: string;
    readonly ttlMs?: number;
  }): PendingRelayApproval {
    const existingCode = this.codeByApprovalId.get(input.approvalId);
    if (existingCode !== undefined) {
      const existing = this.pendingByCode.get(existingCode);
      if (existing !== undefined) return existing;
    }
    let shortCode = generateApprovalShortCode();
    while (this.pendingByCode.has(shortCode.toLowerCase())) {
      shortCode = generateApprovalShortCode();
    }
    const record: PendingRelayApproval = {
      shortCode,
      approvalId: input.approvalId,
      sessionId: input.sessionId ?? "",
      channelId: input.channelId,
      peerId: input.peerId,
      title: input.title,
      expiresAt: Date.now() + (input.ttlMs ?? 10 * 60_000),
    };
    const key = shortCode.toLowerCase();
    this.pendingByCode.set(key, record);
    this.codeByApprovalId.set(input.approvalId, key);
    return record;
  }

  /** Removes pending codes for `sessionId` whose `approvalId` is no longer pending in `ctx.permissions`. */
  pruneForSession(sessionId: string, stillPendingApprovalIds: ReadonlySet<string>): void {
    for (const [key, rec] of this.pendingByCode) {
      if (rec.sessionId === sessionId && !stillPendingApprovalIds.has(rec.approvalId)) {
        this.pendingByCode.delete(key);
        this.codeByApprovalId.delete(rec.approvalId);
      }
    }
  }

  listPending(): readonly PendingRelayApproval[] {
    const now = Date.now();
    const out: PendingRelayApproval[] = [];
    for (const [key, rec] of this.pendingByCode) {
      if (now > rec.expiresAt) {
        this.pendingByCode.delete(key);
        this.codeByApprovalId.delete(rec.approvalId);
        continue;
      }
      out.push(rec);
    }
    return out;
  }

  /**
   * Parses `/approve <code>`, `/deny <code>`, `允许 <code>`, or `拒绝 <code>` and validates strict approver
   * authorization + exact `(channelId, peerId)` conversation binding without leaking code existence to unauthorized senders.
   */
  consumeReply(input: {
    readonly channelId: string;
    readonly peerId: string;
    readonly senderId: string;
    readonly isGroup: boolean;
    readonly groupId?: string;
    readonly mentionedBot?: boolean;
    readonly text: string;
    readonly policy: ChannelAccessPolicy;
  }):
    | { readonly matched: false }
    | { readonly matched: true; readonly authorized: false; readonly silent: boolean; readonly reason: string }
    | {
        readonly matched: true;
        readonly authorized: true;
        readonly decision: "allow" | "deny";
        readonly approvalId: string;
        readonly shortCode: string;
      } {
    const m = APPROVAL_REPLY_RE.exec(input.text.trim());
    if (m === null) return { matched: false };

    // 1. Validate approver identity BEFORE consulting pending codes so unauthorized callers cannot probe code existence.
    const sender = input.senderId.trim();
    const access = evaluateAccessPolicy(input.policy, {
      isGroup: input.isGroup,
      senderId: sender,
      ...(input.groupId !== undefined ? { groupId: input.groupId } : {}),
      ...(input.mentionedBot !== undefined ? { mentionedBot: input.mentionedBot } : {}),
    });
    // High-privilege tool approvals ALWAYS require an explicit entry in `allowFrom` (forbids `dmPolicy: "open"` and
    // arbitrary group members under `groupPolicy: "mention_only"`).
    if (!access.allowed || sender === "" || !input.policy.allowFrom.includes(sender)) {
      const reason = !access.allowed
        ? `Unauthorized approval attempt: ${access.reason}`
        : `Unauthorized approval attempt: sender "${sender}" is not explicitly listed in allowFrom.`;
      return { matched: true, authorized: false, silent: true, reason };
    }

    const rawVerb = (m[1] ?? m[2] ?? "").toLowerCase();
    const action: "allow" | "deny" =
      rawVerb === "approve" || rawVerb === "允许" || rawVerb === "同意" ? "allow" : "deny";
    const code = (m[3] ?? "").toLowerCase();
    const record = this.pendingByCode.get(code);
    if (
      record === undefined ||
      record.channelId !== input.channelId ||
      record.peerId !== input.peerId ||
      Date.now() > record.expiresAt
    ) {
      if (record !== undefined && Date.now() > record.expiresAt) {
        this.pendingByCode.delete(code);
        this.codeByApprovalId.delete(record.approvalId);
      }
      return { matched: true, authorized: false, silent: false, reason: "Approval code not found or expired." };
    }

    this.pendingByCode.delete(code);
    this.codeByApprovalId.delete(record.approvalId);
    return {
      matched: true,
      authorized: true,
      decision: action,
      approvalId: record.approvalId,
      shortCode: record.shortCode,
    };
  }
}
