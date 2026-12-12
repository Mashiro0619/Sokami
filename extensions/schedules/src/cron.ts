// Zero-dependency 5-field Cron parser with overshoot-proof DST-safe IANA timezone computation
// and full IPv4/IPv6 + DNS SSRF-safe webhook validation.

import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

export interface ParsedCron {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly domWildcard: boolean;
  readonly dowWildcard: boolean;
}

const CRON_MACROS: Readonly<Record<string, string>> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 0",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const STRICT_INT_RE = /^\d+$/u;
const MAX_DAYS_PER_MONTH = [0, 31, 29, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31] as const;

function parseStrictInt(raw: string, context: string): number {
  if (!STRICT_INT_RE.test(raw)) {
    throw new Error(`Invalid cron integer "${raw}" in "${context}"`);
  }
  return Number.parseInt(raw, 10);
}

function parseField(raw: string, min: number, max: number, normalizeSevenToZero = false): Set<number> {
  const out = new Set<number>();
  for (const segment of raw.split(",")) {
    const part = segment.trim();
    if (part === "") throw new Error(`Empty cron segment in "${raw}"`);
    const slashParts = part.split("/");
    if (slashParts.length > 2) {
      throw new Error(`Invalid cron step syntax "${part}" in "${raw}"`);
    }
    const [rangePart, stepPart] = slashParts as [string, string | undefined];
    const step = stepPart === undefined ? 1 : parseStrictInt(stepPart, raw);
    if (step <= 0) {
      throw new Error(`Invalid cron step "${stepPart ?? ""}" in "${raw}"`);
    }
    let start = min;
    let end = max;
    if (rangePart !== "*") {
      const dashParts = rangePart.split("-");
      if (dashParts.length > 2) {
        throw new Error(`Invalid cron range "${part}" in "${raw}"`);
      }
      if (dashParts.length === 2) {
        start = parseStrictInt(dashParts[0] ?? "", raw);
        end = parseStrictInt(dashParts[1] ?? "", raw);
      } else {
        start = parseStrictInt(rangePart, raw);
        end = stepPart !== undefined ? max : start;
      }
    }
    if (start < min || end > max || start > end) {
      throw new Error(`Out-of-range cron value "${part}" (allowed ${min}..${max})`);
    }
    for (let v = start; v <= end; v += step) {
      out.add(normalizeSevenToZero && v === 7 ? 0 : v);
    }
  }
  if (out.size === 0) throw new Error(`Cron field "${raw}" matched no values`);
  return out;
}

/** Validates an IANA time zone identifier cleanly via `Intl.DateTimeFormat`. */
export function validateTimeZone(timeZone: string): string {
  const trimmed = timeZone.trim();
  if (trimmed === "") {
    throw new Error("Time zone must not be empty.");
  }
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: trimmed });
  } catch {
    throw new Error(`Invalid IANA time zone: "${trimmed}"`);
  }
  return trimmed;
}

/** Parses a standard 5-field Cron expression (`min hour dom month dow`) or macro (`@daily`, etc.). */
export function parseCronExpression(expr: string): ParsedCron {
  const trimmed = expr.trim();
  const expanded = CRON_MACROS[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`Cron expression must have exactly 5 fields ("min hour dom month dow"): "${expr}"`);
  }
  const [minF, hourF, domF, monF, dowF] = fields as [string, string, string, string, string];
  const parsed: ParsedCron = {
    minutes: parseField(minF, 0, 59),
    hours: parseField(hourF, 0, 23),
    daysOfMonth: parseField(domF, 1, 31),
    months: parseField(monF, 1, 12),
    daysOfWeek: parseField(dowF, 0, 7, true),
    domWildcard: domF === "*",
    dowWildcard: dowF === "*",
  };
  // Fast-fail impossible calendar dates (e.g. Feb 31, Apr 31) when day-of-week is unrestricted.
  if (parsed.dowWildcard && !parsed.domWildcard) {
    let anyPossible = false;
    for (const month of parsed.months) {
      const maxDay = MAX_DAYS_PER_MONTH[month] ?? 31;
      for (const dom of parsed.daysOfMonth) {
        if (dom <= maxDay) {
          anyPossible = true;
          break;
        }
      }
      if (anyPossible) break;
    }
    if (!anyPossible) {
      throw new Error(`Cron expression "${expr}" cannot match any calendar date.`);
    }
  }
  return parsed;
}

interface WallClockParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly weekday: number;
}

const WEEKDAY_MAP: Readonly<Record<string, number>> = {
  Sun: 0,
  Mon: 1,
  Tue: 2,
  Wed: 3,
  Thu: 4,
  Fri: 5,
  Sat: 6,
};

function getWallClock(epochMs: number, dtf: Intl.DateTimeFormat): WallClockParts {
  const parts = dtf.formatToParts(new Date(epochMs));
  let year = 0;
  let month = 0;
  let day = 0;
  let hour = 0;
  let minute = 0;
  let weekday = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number.parseInt(p.value, 10);
    else if (p.type === "month") month = Number.parseInt(p.value, 10);
    else if (p.type === "day") day = Number.parseInt(p.value, 10);
    else if (p.type === "hour") hour = Number.parseInt(p.value, 10) % 24;
    else if (p.type === "minute") minute = Number.parseInt(p.value, 10);
    else if (p.type === "weekday") weekday = WEEKDAY_MAP[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

function daysInCalendarMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function sameWallClockMinute(a: WallClockParts, b: WallClockParts): boolean {
  return a.year === b.year && a.month === b.month && a.day === b.day && a.hour === b.hour && a.minute === b.minute;
}

/**
 * Returns `true` if `cursor` is the SECOND (repeated) UTC occurrence of a wall-clock minute during an autumn DST
 * fall-back transition (supports 30-min, 60-min, and 120-min IANA DST shifts).
 */
function isRepeatedFallBackOccurrence(cursor: number, wall: WallClockParts, dtf: Intl.DateTimeFormat): boolean {
  for (const shiftMs of [30 * 60_000, 60 * 60_000, 120 * 60_000]) {
    if (sameWallClockMinute(getWallClock(cursor - shiftMs, dtf), wall)) {
      return true;
    }
  }
  return false;
}

function matchesDay(parsed: ParsedCron, w: WallClockParts): boolean {
  if (parsed.domWildcard && parsed.dowWildcard) return true;
  if (parsed.domWildcard) return parsed.daysOfWeek.has(w.weekday);
  if (parsed.dowWildcard) return parsed.daysOfMonth.has(w.day);
  return parsed.daysOfMonth.has(w.day) || parsed.daysOfWeek.has(w.weekday);
}

/**
 * Computes the next UTC epoch timestamp strictly after `afterMs` matching `expr` in `timeZone`.
 * - Overshoot-proof coarse jumps across months, days, and hours (never skips `00:00` or `00:05` after late-day `afterMs`).
 * - 8-year leap-year search horizon (handles non-leap century boundaries like 2096 -> 2104).
 * - DST-safe: skips nonexistent spring-forward times and never double-fires on autumn fall-back repeated wall-clock minutes.
 */
export function computeNextCronRun(expr: string, afterMs: number, timeZone = "UTC"): number {
  return findCronRun(expr, timeZone, afterMs, 1);
}

/** Select only the latest due minute at or above the previously committed target. */
export function computeDueCronRun(expr: string, scheduledAt: number, now: number, timeZone = "UTC") {
  if (!Number.isFinite(scheduledAt) || !Number.isFinite(now) || now < scheduledAt) {
    throw new Error("A scheduled slot cannot be accepted before its committed target");
  }
  return {
    scheduledAt: findCronRun(expr, timeZone, now, -1, scheduledAt),
    nextRunAt: computeNextCronRun(expr, now, timeZone),
  };
}

function findCronRun(expr: string, timeZone: string, fromMs: number, direction: 1 | -1, floor?: number): number {
  const parsed = parseCronExpression(expr);
  const validTz = validateTimeZone(timeZone);
  const dtf = new Intl.DateTimeFormat("en-US", {
    timeZone: validTz,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    weekday: "short",
    hourCycle: "h23",
  });

  // Forward is strict, backward includes the current minute. Skip only whole calendar spans
  // with enough room for daylight-saving changes at their boundaries.
  const minute = 60_000;
  const forward = direction === 1;
  let cursor = Math.floor(fromMs / minute) * minute + (forward ? minute : 0);
  const horizon = cursor + direction * (8 * 366 + 2) * 24 * 60 * minute;

  while (forward ? cursor <= horizon : cursor >= horizon) {
    if (floor !== undefined && cursor <= floor) return floor;
    const w = getWallClock(cursor, dtf);
    const hourEdge = forward ? 60 - w.minute : w.minute + 1;
    let step = 1;
    if (!parsed.months.has(w.month) || !matchesDay(parsed, w)) {
      const days = forward ? daysInCalendarMonth(w.year, w.month) - w.day : w.day - 1;
      const hours = forward ? 21 - w.hour : w.hour - 3;
      if (!parsed.months.has(w.month) && days >= 2) step = (days - 1) * 24 * 60;
      else if (hours > 0) step = hours * 60;
      else step = Math.min(hourEdge, 15);
    } else if (!parsed.hours.has(w.hour)) {
      step = Math.min(hourEdge, 30);
    } else if (parsed.minutes.has(w.minute) && !isRepeatedFallBackOccurrence(cursor, w, dtf)) {
      return cursor;
    }
    cursor += direction * step * minute;
  }

  throw new Error(`No matching run time found within 8 years for cron "${expr}" (${validTz})`);
}

// ── Strict IPv4/IPv6 + DNS SSRF Webhook Guard ────────────────────────────────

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
  if (
    g0 === 0 &&
    g1 === 0 &&
    g2 === 0 &&
    g3 === 0 &&
    ((g4 === 0 && (g5 === 0xffff || g5 === 0)) || (g4 === 0xffff && g5 === 0))
  ) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  if (g0 === 0x2002) {
    out.push([(g1 >> 8) & 0xff, g1 & 0xff, (g2 >> 8) & 0xff, g2 & 0xff]);
  }
  if (g0 === 0x2001 && g1 === 0x0000) {
    out.push([(g2 >> 8) & 0xff, g2 & 0xff, (g3 >> 8) & 0xff, g3 & 0xff]);
    const inv6 = g6 ^ 0xffff;
    const inv7 = g7 ^ 0xffff;
    out.push([(inv6 >> 8) & 0xff, inv6 & 0xff, (inv7 >> 8) & 0xff, inv7 & 0xff]);
  }
  if ((g4 & 0xfcff) === 0 && g5 === 0x5efe) {
    out.push([(g6 >> 8) & 0xff, g6 & 0xff, (g7 >> 8) & 0xff, g7 & 0xff]);
  }
  return out;
}

export function isPrivateOrBlockedHost(hostname: string): boolean {
  const h = hostname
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
  const ipKind = isIP(h);
  if (ipKind === 4) {
    const v4 = parseIpv4(h);
    return v4 === null || isBlockedIpv4(v4);
  }
  if (ipKind === 6) {
    const groups = parseIpv6(h);
    if (groups === null) return true;
    if (groups.every((g) => g === 0)) return true;
    if (groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1) return true;
    const g0 = groups[0] as number;
    const g1 = groups[1] as number;
    const g2 = groups[2] as number;
    if ((g0 & 0xffc0) === 0xfe80) return true; // link-local fe80::/10 (covers fe80..febf)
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

/** Validates an optional webhook URL against SSRF (requires HTTPS and blocks private/loopback/metadata endpoints). */
export function validateWebhookUrl(rawUrl: string): { readonly ok: boolean; readonly reason?: string } {
  const trimmed = rawUrl.trim();
  if (trimmed === "") return { ok: true };
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, reason: "Invalid webhook URL syntax." };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, reason: "Webhook URL must use https://." };
  }
  if (parsed.username !== "" || parsed.password !== "") {
    return { ok: false, reason: "Webhook URL must not embed credentials." };
  }
  if (isPrivateOrBlockedHost(parsed.hostname)) {
    return { ok: false, reason: `Webhook target "${parsed.hostname}" is blocked by SSRF policy.` };
  }
  return { ok: true };
}

export type WebhookDnsLookupFn = (
  hostname: string,
  options: { all: true },
) => Promise<ReadonlyArray<{ readonly address: string; readonly family: number }>>;

/** Performs synchronous URL/IP validation AND async DNS resolution validation to block DNS-rebinding SSRF. */
export async function assertWebhookUrlSafe(
  rawUrl: string,
  options?: { readonly lookupFn?: WebhookDnsLookupFn; readonly skipDnsCheck?: boolean },
): Promise<URL> {
  const check = validateWebhookUrl(rawUrl);
  if (!check.ok) {
    throw new Error(check.reason ?? "Blocked webhook URL.");
  }
  const parsed = new URL(rawUrl.trim());
  const bareHost = parsed.hostname.replace(/^\[|\]$/gu, "");
  if (options?.skipDnsCheck === true || isIP(bareHost) !== 0) {
    return parsed;
  }
  const resolver: WebhookDnsLookupFn = options?.lookupFn ?? ((host, opts) => dnsLookup(host, opts));
  const records = await resolver(bareHost, { all: true });
  if (records.length === 0) {
    throw new Error(`Webhook host "${bareHost}" resolved to no IP addresses.`);
  }
  for (const rec of records) {
    if (isPrivateOrBlockedHost(rec.address)) {
      throw new Error(`Webhook host "${bareHost}" resolved to blocked IP "${rec.address}".`);
    }
  }
  return parsed;
}
