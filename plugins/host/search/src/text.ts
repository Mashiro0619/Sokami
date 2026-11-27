// Pure text utilities for SQLite FTS5 indexing: CJK bigram generation, Unicode tokenization,
// anti-injection query building, surrogate-safe tool-output capping, and Unicode-safe sentinel highlighting.

import { SEARCH_HIGHLIGHT_CLOSE, SEARCH_HIGHLIGHT_OPEN } from "./protocol.ts";

export const MAX_TOOL_OUTPUT_INDEX_BYTES = 16 * 1024;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const WORD_TOKEN_RE = /[\p{L}\p{N}_.-]+/gu;
const FTS_RESERVED_WORDS = new Set(["AND", "OR", "NOT", "NEAR"]);

function slicePrefixSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let end = maxLen;
  const lastCode = text.charCodeAt(end - 1);
  if (lastCode >= 0xd800 && lastCode <= 0xdbff) {
    end -= 1;
  }
  return text.slice(0, end);
}

function sliceSuffixSafe(text: string, maxLen: number): string {
  if (maxLen <= 0) return "";
  if (text.length <= maxLen) return text;
  let start = text.length - maxLen;
  const firstCode = text.charCodeAt(start);
  if (firstCode >= 0xdc00 && firstCode <= 0xdfff) {
    start += 1;
  }
  return text.slice(start);
}

function slicePrefixBytesSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = slicePrefixSafe(text, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return slicePrefixSafe(text, lo);
}

function sliceSuffixBytesSafe(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  let lo = 0;
  let hi = Math.min(text.length, maxBytes);
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    const candidate = sliceSuffixSafe(text, mid);
    if (Buffer.byteLength(candidate, "utf8") <= maxBytes) {
      lo = mid;
    } else {
      hi = mid - 1;
    }
  }
  return sliceSuffixSafe(text, lo);
}

/** Caps large tool outputs to head (62%) + tail (38%) strictly within `maxBytes` UTF-8 bytes without splitting surrogates. */
export function capToolOutputForIndex(text: string, maxBytes = MAX_TOOL_OUTPUT_INDEX_BYTES): string {
  if (maxBytes <= 0) return "";
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const marker = "\n...[truncated]...\n";
  const markerBytes = Buffer.byteLength(marker, "utf8");
  if (maxBytes <= markerBytes + 4) {
    return slicePrefixBytesSafe(text, maxBytes);
  }
  const available = maxBytes - markerBytes;
  const headBudget = Math.floor(available * 0.62);
  const tailBudget = Math.max(0, available - headBudget);
  const head = slicePrefixBytesSafe(text, headBudget);
  const tail = sliceSuffixBytesSafe(text, tailBudget);
  return `${head}${marker}${tail}`;
}

/**
 * Generates overlapping CJK 2-grams PLUS the trailing character of each run so both multi-character exact
 * phrases AND single-character prefix queries (including final characters) recall cleanly under `unicode61`.
 */
export function buildCjkBigrams(text: string): string {
  const tokens: string[] = [];
  for (const match of text.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      const ch = chars[0];
      if (ch !== undefined) tokens.push(ch);
      continue;
    }
    for (let i = 0; i < chars.length - 1; i++) {
      tokens.push(`${chars[i]}${chars[i + 1]}`);
    }
    const last = chars[chars.length - 1];
    if (last !== undefined) tokens.push(last);
  }
  return tokens.join(" ");
}

/**
 * Parses a raw user/model search string into a safe FTS5 MATCH query string.
 * - Multi-char CJK runs become exact contiguous bigram phrases (`{title_cjk cjk_bigrams} : "ab bc cd"`) so
 *   unordered bigrams never produce false positives and long CJK queries don't starve trailing English terms.
 * - Single-char CJK runs use prefix match (`{title_cjk cjk_bigrams} : "x"*`) for 100% single-char recall.
 * - Unicode non-CJK tokens (`[\p{L}\p{N}_.-]+`) preserve accented Latin, Cyrillic, Greek, etc.
 * Returns `null` when no searchable tokens exist.
 */
export function buildFtsQuery(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed === "") return null;

  const clauses: string[] = [];
  const seen = new Set<string>();
  const pushClause = (clause: string): void => {
    if (seen.has(clause)) return;
    seen.add(clause);
    clauses.push(clause);
  };

  for (const match of trimmed.matchAll(CJK_RUN_RE)) {
    const chars = Array.from(match[0]);
    if (chars.length === 1) {
      const ch = chars[0]?.replaceAll('"', "").trim();
      if (ch !== undefined && ch !== "") {
        pushClause(`{title_cjk cjk_bigrams} : "${ch}"*`);
      }
    } else if (chars.length >= 2) {
      const bigrams: string[] = [];
      for (let i = 0; i < chars.length - 1; i++) {
        bigrams.push(`${chars[i]}${chars[i + 1]}`);
      }
      pushClause(`{title_cjk cjk_bigrams} : "${bigrams.join(" ")}"`);
    }
  }

  const withoutCjk = trimmed.replace(CJK_RUN_RE, " ");
  for (const match of withoutCjk.matchAll(WORD_TOKEN_RE)) {
    const rawToken = match[0].replace(/^[._-]+|[._-]+$/g, "").replaceAll('"', "");
    if (rawToken === "") continue;
    // Quote every token so FTS5 reserved keywords (`OR`, `NEAR`, `NOT`, `AND`) are searched literally!
    const usePrefix = Array.from(rawToken).length >= 2 && !FTS_RESERVED_WORDS.has(rawToken.toUpperCase());
    pushClause(usePrefix ? `"${rawToken}"*` : `"${rawToken}"`);
  }

  if (clauses.length === 0) return null;
  return clauses.slice(0, 24).join(" ");
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Extracts display highlight needles from a raw query (primary full phrases/tokens first, optional CJK 2-grams second). */
export function extractHighlightTerms(raw: string): string[] {
  const { primary, secondary } = extractHighlightGroups(raw);
  return [...new Set([...primary, ...secondary])].sort((a, b) => b.length - a.length);
}

function extractHighlightGroups(raw: string): { primary: string[]; secondary: string[] } {
  const primary: string[] = [];
  const secondary: string[] = [];
  for (const match of raw.matchAll(CJK_RUN_RE)) {
    if (match[0].length > 0) primary.push(match[0]);
    const chars = Array.from(match[0]);
    if (chars.length >= 3) {
      for (let i = 0; i < chars.length - 1; i++) {
        secondary.push(`${chars[i]}${chars[i + 1]}`);
      }
    }
  }
  const withoutCjk = raw.replace(CJK_RUN_RE, " ");
  for (const match of withoutCjk.matchAll(WORD_TOKEN_RE)) {
    const clean = match[0].replace(/^[._-]+|[._-]+$/g, "");
    if (clean.length > 0) primary.push(clean);
  }
  return {
    primary: [...new Set(primary)].sort((a, b) => b.length - a.length),
    secondary: [...new Set(secondary)].sort((a, b) => b.length - a.length),
  };
}

function buildTermsRegExp(terms: readonly string[]): RegExp | null {
  if (terms.length === 0) return null;
  return new RegExp(terms.map(escapeRegExp).join("|"), "giu");
}

function adjustWindowBoundsSafe(text: string, start: number, end: number): [number, number] {
  let s = Math.max(0, Math.min(text.length, start));
  let e = Math.max(s, Math.min(text.length, end));
  if (s > 0 && s < text.length) {
    const code = text.charCodeAt(s);
    if (code >= 0xdc00 && code <= 0xdfff) s += 1;
  }
  if (e > s && e < text.length) {
    const code = text.charCodeAt(e - 1);
    if (code >= 0xd800 && code <= 0xdbff) e -= 1;
  }
  return [s, e];
}

/**
 * Extracts a concise window around the earliest primary query match in `content` and wraps matched spans
 * in `SEARCH_HIGHLIGHT_OPEN` / `SEARCH_HIGHLIGHT_CLOSE` sentinel characters (Unicode & surrogate safe).
 */
export function buildHighlightedSnippet(content: string, rawQuery: string, maxChars = 220): string {
  const normalized = content.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
  if (normalized === "") return "";

  const { primary, secondary } = extractHighlightGroups(rawQuery);
  const allTerms = [...new Set([...primary, ...secondary])].sort((a, b) => b.length - a.length);
  if (allTerms.length === 0) {
    return normalized.length <= maxChars ? normalized : `${slicePrefixSafe(normalized, maxChars)}…`;
  }

  // Prioritize full-phrase/token matches over component CJK 2-grams when choosing the snippet center!
  const primaryRe = buildTermsRegExp(primary);
  const secondaryRe = buildTermsRegExp(secondary);
  let firstIdx = -1;
  if (primaryRe !== null) {
    const m = primaryRe.exec(normalized);
    if (m !== null) firstIdx = m.index;
  }
  if (firstIdx === -1 && secondaryRe !== null) {
    const m = secondaryRe.exec(normalized);
    if (m !== null) firstIdx = m.index;
  }

  let rawStart = 0;
  let rawEnd = Math.min(normalized.length, maxChars);
  if (firstIdx !== -1 && normalized.length > maxChars) {
    rawStart = Math.max(0, firstIdx - Math.floor(maxChars * 0.35));
    rawEnd = Math.min(normalized.length, rawStart + maxChars);
    if (rawEnd - rawStart < maxChars) {
      rawStart = Math.max(0, rawEnd - maxChars);
    }
  }

  const [start, end] = adjustWindowBoundsSafe(normalized, rawStart, rawEnd);
  const windowText = normalized.slice(start, end);

  // Match directly against `windowText` with `/giu` so Unicode case-folding length changes (e.g. `İ`) never shift indices!
  const highlightRe = buildTermsRegExp(primary) ?? buildTermsRegExp(allTerms);
  const ranges: Array<[number, number]> = [];
  if (highlightRe !== null) {
    highlightRe.lastIndex = 0;
    for (const m of windowText.matchAll(highlightRe)) {
      if (m.index !== undefined && m[0].length > 0) {
        ranges.push([m.index, m.index + m[0].length]);
      }
    }
  }
  if (ranges.length === 0 && secondaryRe !== null) {
    secondaryRe.lastIndex = 0;
    for (const m of windowText.matchAll(secondaryRe)) {
      if (m.index !== undefined && m[0].length > 0) {
        ranges.push([m.index, m.index + m[0].length]);
      }
    }
  }

  if (ranges.length === 0) {
    return `${start > 0 ? "…" : ""}${windowText}${end < normalized.length ? "…" : ""}`;
  }

  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: Array<[number, number]> = [];
  for (const [rStart, rEnd] of ranges) {
    const prev = merged[merged.length - 1];
    if (prev !== undefined && rStart <= prev[1]) {
      prev[1] = Math.max(prev[1], rEnd);
    } else {
      merged.push([rStart, rEnd]);
    }
  }

  let out = start > 0 ? "…" : "";
  let cursor = 0;
  for (const [rStart, rEnd] of merged) {
    out += windowText.slice(cursor, rStart);
    out += `${SEARCH_HIGHLIGHT_OPEN}${windowText.slice(rStart, rEnd)}${SEARCH_HIGHLIGHT_CLOSE}`;
    cursor = rEnd;
  }
  out += windowText.slice(cursor);
  if (end < normalized.length) out += "…";
  return out;
}

/** Strips sentinel markers from a snippet (or replaces them with Markdown bold for model tool consumption). */
export function formatSnippetForModel(snippet: string): string {
  return snippet.replaceAll(SEARCH_HIGHLIGHT_OPEN, "**").replaceAll(SEARCH_HIGHLIGHT_CLOSE, "**");
}
