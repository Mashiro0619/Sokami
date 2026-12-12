// Pure text utilities for SQLite FTS5 indexing: CJK bigram generation, Unicode tokenization,
// anti-injection query building, surrogate-safe tool-output capping, and Unicode-safe sentinel highlighting.

import { slicePrefixSafe, sliceSuffixSafe } from "@sokami/text-io";
import { SEARCH_HIGHLIGHT_CLOSE, SEARCH_HIGHLIGHT_OPEN } from "./protocol.ts";

export const MAX_TOOL_OUTPUT_INDEX_BYTES = 16 * 1024;
const CJK_RUN_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu;
const HAS_CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const NON_CJK_WORD_CHAR = "[\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{N}_]";
const STARTS_WITH_NON_CJK_WORD_RE = /^[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}_]/u;
const ENDS_WITH_NON_CJK_WORD_RE = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{N}_]$/u;
const WORD_TOKEN_RE = /[\p{L}\p{N}_.-]+/gu;
const FTS_RESERVED_WORDS = new Set(["AND", "OR", "NOT", "NEAR"]);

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
 * Separates CJK runs from adjacent non-CJK tokens (e.g. `在独立worktree里` -> `在独立 worktree 里`) before
 * inserting into SQLite FTS5 `unicode61` columns so Latin/digit tokens glued to CJK characters stay searchable.
 * Never mutates the raw stored content used for highlighted snippet display.
 */
export function prepareFtsText(text: string): string {
  return text.replace(CJK_RUN_RE, " $& ").replace(/\s+/g, " ").trim();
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
 * Parses a raw user/model search string into individual safe FTS5 MATCH clauses (up to 24).
 * - Multi-char CJK runs become exact contiguous bigram phrases (`{title_cjk cjk_bigrams} : "ab bc cd"`) so
 *   unordered bigrams never produce false positives and long CJK queries don't starve trailing English terms.
 * - Single-char CJK runs use prefix match (`{title_cjk cjk_bigrams} : "x"*`) for 100% single-char recall.
 * - Unicode non-CJK tokens (`[\p{L}\p{N}_.-]+`) preserve accented Latin, Cyrillic, Greek, etc.
 */
export function parseFtsClauses(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed === "") return [];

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
    // Quote every token so FTS5 reserved keywords (`OR`, `NEAR`, `NOT`, `AND`) are searched literally;
    // all non-reserved tokens (including 1-char digits/letters like `6` -> `6666`) use prefix matching for live search!
    const usePrefix = !FTS_RESERVED_WORDS.has(rawToken.toUpperCase());
    pushClause(usePrefix ? `"${rawToken}"*` : `"${rawToken}"`);
  }

  return clauses.slice(0, 24);
}

/**
 * Parses a raw user/model search string into a safe FTS5 MATCH query string (strict AND across all clauses).
 * Returns `null` when no searchable tokens exist.
 */
export function buildFtsQuery(raw: string): string | null {
  const clauses = parseFtsClauses(raw);
  if (clauses.length === 0) return null;
  return clauses.join(" ");
}

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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

function termToHighlightPattern(term: string): string {
  const escaped = escapeRegExp(term);
  if (HAS_CJK_RE.test(term)) return escaped;
  const prefix = STARTS_WITH_NON_CJK_WORD_RE.test(term) ? `(?<!${NON_CJK_WORD_CHAR})` : "";
  const exactToken = FTS_RESERVED_WORDS.has(term.toUpperCase());
  const suffix = exactToken && ENDS_WITH_NON_CJK_WORD_RE.test(term) ? `(?!${NON_CJK_WORD_CHAR})` : "";
  return `${prefix}${escaped}${suffix}`;
}

function buildTermsRegExp(terms: readonly string[]): RegExp | null {
  if (terms.length === 0) return null;
  return new RegExp(terms.map(termToHighlightPattern).join("|"), "giu");
}

function buildRawSubstringRegExp(terms: readonly string[]): RegExp | null {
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

function buildHighlightedWindow(normalized: string, rawQuery: string, maxChars: number): string {
  if (normalized === "") return "";

  const { primary, secondary } = extractHighlightGroups(rawQuery);
  const allTerms = [...new Set([...primary, ...secondary])].sort((a, b) => b.length - a.length);
  if (allTerms.length === 0) {
    return normalized.length <= maxChars ? normalized : `${slicePrefixSafe(normalized, maxChars)}…`;
  }

  // Prioritize full-phrase/token matches over component CJK 2-grams when choosing the snippet center!
  const primaryRe = buildTermsRegExp(primary);
  const secondaryRe = buildTermsRegExp(secondary);
  const fallbackSubRe = buildRawSubstringRegExp(primary);
  let firstIdx = -1;
  if (primaryRe !== null) {
    const m = primaryRe.exec(normalized);
    if (m !== null) firstIdx = m.index;
  }
  if (firstIdx === -1 && secondaryRe !== null) {
    const m = secondaryRe.exec(normalized);
    if (m !== null) firstIdx = m.index;
  }
  if (firstIdx === -1 && fallbackSubRe !== null) {
    const m = fallbackSubRe.exec(normalized);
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
  // Only fall back to raw substring highlight when word-boundary matching found nothing (e.g. mid-word title match `demo666`).
  if (ranges.length === 0 && fallbackSubRe !== null) {
    fallbackSubRe.lastIndex = 0;
    for (const m of windowText.matchAll(fallbackSubRe)) {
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

/**
 * Extracts a concise single-line window around the earliest primary query match in `content` and wraps matched spans
 * in `SEARCH_HIGHLIGHT_OPEN` / `SEARCH_HIGHLIGHT_CLOSE` sentinel characters (Unicode & surrogate safe).
 */
export function buildHighlightedSnippet(content: string, rawQuery: string, maxChars = 220): string {
  const normalized = content.replace(/\r\n?/g, "\n").replace(/\s+/g, " ").trim();
  return buildHighlightedWindow(normalized, rawQuery, maxChars);
}

/**
 * Extracts a longer newline-preserving context window around the earliest query match for side-pane preview,
 * keeping code blocks and list lines readable while collapsing excessive blank lines and balancing open fences.
 */
export function buildHighlightedPreview(content: string, rawQuery: string, maxChars = 800): string {
  const normalized = content
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  return balanceMarkdownFences(buildHighlightedWindow(normalized, rawQuery, maxChars));
}

/** Ensures a sliced Markdown preview never leaves an unclosed triple-backtick or tilde code fence. */
export function balanceMarkdownFences(text: string): string {
  let openFence: string | null = null;
  for (const line of text.split("\n")) {
    const trimmed = line.trimStart();
    if (openFence === null) {
      const m = /^(`{3,}|~{3,})/u.exec(trimmed);
      if (m?.[1] !== undefined) openFence = m[1][0]?.repeat(m[1].length) ?? null;
    } else {
      const ch = openFence[0] ?? "`";
      if (
        trimmed.startsWith(openFence) &&
        trimmed
          .trimEnd()
          .split("")
          .every((c) => c === ch)
      ) {
        openFence = null;
      }
    }
  }
  return openFence === null ? text : `${text}\n${openFence}`;
}

/** Strips sentinel markers from a snippet (or replaces them with Markdown bold for model tool consumption). */
export function formatSnippetForModel(snippet: string): string {
  return snippet.replaceAll(SEARCH_HIGHLIGHT_OPEN, "**").replaceAll(SEARCH_HIGHLIGHT_CLOSE, "**");
}

/** Early-cutoff Levenshtein edit distance returning `maxDist + 1` immediately when distance exceeds `maxDist`. */
export function levenshteinDistance(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  if (la === 0) return lb;
  if (lb === 0) return la;

  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;

  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = i;
    const ca = a.charCodeAt(i - 1);
    for (let j = 1; j <= lb; j += 1) {
      const cost = ca === b.charCodeAt(j - 1) ? 0 : 1;
      const val = Math.min((prev[j] as number) + 1, (curr[j - 1] as number) + 1, (prev[j - 1] as number) + cost);
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb] as number;
}

export interface DocumentChunk {
  readonly ord: number;
  readonly title: string;
  readonly body: string;
  readonly byteOffset: number;
}

/**
 * Splits Markdown / code / plain text into code-fence-safe, heading-aware chunks (`<= maxBytes`, default 4096 B).
 * Uses ATX heading hierarchy for chunk titles, avoids breaking inside code fences (re-wrapping oversized fences),
 * and cuts strictly on UTF-8/UTF-16 safe boundaries.
 */
export function chunkMarkdownDocument(
  rawText: string,
  options: { readonly maxBytes?: number; readonly fallbackTitle?: string } = {},
): DocumentChunk[] {
  const maxBytes = Math.max(256, Math.min(4096, Math.floor(options.maxBytes ?? 4096)));
  const cleaned = rawText.replace(/^\ufeff/u, "").replace(/\r\n?/gu, "\n");
  if (cleaned.trim() === "") return [];

  const lines = cleaned.split("\n");
  const headingStack: Array<{ level: number; text: string }> = [];
  const blocks: Array<{
    title: string;
    body: string;
    byteOffset: number;
    isFence: boolean;
    opener?: string;
    closer?: string;
  }> = [];

  let offset = 0;
  let i = 0;
  const currentTitle = (): string =>
    headingStack.length > 0 ? headingStack.map((h) => h.text).join(" > ") : (options.fallbackTitle ?? "");

  while (i < lines.length) {
    const line = lines[i] ?? "";
    const lineStart = offset;
    const lineBytes = Buffer.byteLength(line, "utf8") + 1;

    // ATX heading (`0..3` leading spaces + `1..6` `#` + space/EOL)
    const headingMatch = /^ {0,3}(#{1,6})(?:\s+(.*?))?\s*#*$/u.exec(line);
    if (headingMatch !== null) {
      const level = (headingMatch[1] ?? "#").length;
      const text = (headingMatch[2] ?? "").trim();
      while (headingStack.length > 0 && (headingStack[headingStack.length - 1]?.level ?? 0) >= level) {
        headingStack.pop();
      }
      if (text !== "") headingStack.push({ level, text });
      blocks.push({ title: currentTitle(), body: line, byteOffset: lineStart, isFence: false });
      offset += lineBytes;
      i += 1;
      continue;
    }

    // Fenced code block (` ``` ` or `~~~`)
    const fenceMatch = /^ {0,3}(`{3,}|~{3,})/u.exec(line);
    if (fenceMatch !== null) {
      const openerMark = fenceMatch[1] ?? "```";
      const fenceChar = openerMark[0] ?? "`";
      const fenceLines = [line];
      offset += lineBytes;
      i += 1;
      let closer = openerMark;
      while (i < lines.length) {
        const inner = lines[i] ?? "";
        fenceLines.push(inner);
        offset += Buffer.byteLength(inner, "utf8") + 1;
        i += 1;
        const t = inner.trim();
        if (t.length >= openerMark.length && [...t].every((c) => c === fenceChar)) {
          closer = t;
          break;
        }
      }
      blocks.push({
        title: currentTitle(),
        body: fenceLines.join("\n"),
        byteOffset: lineStart,
        isFence: true,
        opener: line,
        closer,
      });
      continue;
    }

    // Contiguous non-blank paragraph / table block
    if (line.trim() === "") {
      offset += lineBytes;
      i += 1;
      continue;
    }
    const paraLines = [line];
    offset += lineBytes;
    i += 1;
    while (i < lines.length) {
      const nextLine = lines[i] ?? "";
      if (nextLine.trim() === "" || /^ {0,3}#{1,6}(?:\s|$)/u.test(nextLine) || /^ {0,3}(`{3,}|~{3,})/u.test(nextLine)) {
        break;
      }
      paraLines.push(nextLine);
      offset += Buffer.byteLength(nextLine, "utf8") + 1;
      i += 1;
    }
    blocks.push({ title: currentTitle(), body: paraLines.join("\n"), byteOffset: lineStart, isFence: false });
  }

  const chunks: DocumentChunk[] = [];
  const pushPiece = (title: string, body: string, byteOffset: number): void => {
    const trimmed = body.trim();
    if (trimmed === "") return;
    if (Buffer.byteLength(trimmed, "utf8") <= maxBytes) {
      chunks.push({ ord: chunks.length, title, body: trimmed, byteOffset });
      return;
    }
    // Line-aligned split with surrogate-safe fallback for pathological single lines.
    const pieceLines = trimmed.split("\n");
    let cur = "";
    let curOff = byteOffset;
    for (const pl of pieceLines) {
      const candidate = cur === "" ? pl : `${cur}\n${pl}`;
      if (cur !== "" && Buffer.byteLength(candidate, "utf8") > maxBytes) {
        chunks.push({ ord: chunks.length, title, body: cur, byteOffset: curOff });
        curOff += Buffer.byteLength(cur, "utf8") + 1;
        cur = "";
      }
      if (Buffer.byteLength(pl, "utf8") > maxBytes) {
        let rest = pl;
        while (rest.length > 0) {
          const slice = slicePrefixBytesSafe(rest, maxBytes);
          const part = slice.length > 0 ? slice : slicePrefixSafe(rest, 1);
          chunks.push({ ord: chunks.length, title, body: part, byteOffset: curOff });
          curOff += Buffer.byteLength(part, "utf8");
          rest = rest.slice(part.length);
        }
      } else {
        cur = cur === "" ? pl : `${cur}\n${pl}`;
      }
    }
    if (cur !== "") chunks.push({ ord: chunks.length, title, body: cur, byteOffset: curOff });
  };

  let accTitle = "";
  let accBody = "";
  let accOffset = 0;
  const flushAcc = (): void => {
    if (accBody !== "") {
      pushPiece(accTitle, accBody, accOffset);
      accBody = "";
    }
  };

  for (const blk of blocks) {
    const blkBytes = Buffer.byteLength(blk.body, "utf8");
    // Oversized fenced block: re-wrap inner slices with opener/closer when room permits.
    if (blk.isFence && blkBytes > maxBytes && blk.opener !== undefined && blk.closer !== undefined) {
      flushAcc();
      const room = maxBytes - Buffer.byteLength(blk.opener, "utf8") - Buffer.byteLength(blk.closer, "utf8") - 2;
      const innerLines = blk.body.split("\n").slice(1, -1);
      if (room >= 64 && innerLines.length > 0) {
        let slice = "";
        let sliceOff = blk.byteOffset;
        for (const il of innerLines) {
          const next = slice === "" ? il : `${slice}\n${il}`;
          if (slice !== "" && Buffer.byteLength(next, "utf8") > room) {
            chunks.push({
              ord: chunks.length,
              title: blk.title,
              body: `${blk.opener}\n${slice}\n${blk.closer}`,
              byteOffset: sliceOff,
            });
            sliceOff += Buffer.byteLength(slice, "utf8") + 1;
            slice = il;
          } else {
            slice = next;
          }
        }
        if (slice !== "") {
          chunks.push({
            ord: chunks.length,
            title: blk.title,
            body: `${blk.opener}\n${slice}\n${blk.closer}`,
            byteOffset: sliceOff,
          });
        }
      } else {
        pushPiece(blk.title, blk.body, blk.byteOffset);
      }
      continue;
    }

    // Never merge across heading transitions.
    if (
      accBody !== "" &&
      (accTitle !== blk.title || Buffer.byteLength(`${accBody}\n\n${blk.body}`, "utf8") > maxBytes)
    ) {
      flushAcc();
    }
    if (accBody === "") {
      accTitle = blk.title;
      accOffset = blk.byteOffset;
      accBody = blk.body;
    } else {
      accBody = `${accBody}\n\n${blk.body}`;
    }
  }
  flushAcc();
  return chunks;
}

/**
 * Computes a compact statistical shape digest for structured large tool outputs:
 * - JSON array of >= 20 plain objects: surfaces skewed rare rows (<= 9) or numeric extremes.
 * - Repeating log lines (>= 20 lines): clusters normalized templates and surfaces rare/outlier lines (<= 9).
 * Returns `null` when the output is unstructured prose/code.
 */
export function buildStatisticalShapeDigest(rawText: string, budgetBytes = 512): string | null {
  const trimmed = rawText.trim();
  if (trimmed === "" || budgetBytes < 80) return null;

  // 1. JSON array of >= 20 objects.
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (
        Array.isArray(parsed) &&
        parsed.length >= 20 &&
        parsed.every((item) => typeof item === "object" && item !== null && !Array.isArray(item))
      ) {
        const rows = parsed as Array<Record<string, unknown>>;
        const keySet = new Set<string>();
        for (const r of rows.slice(0, 100)) {
          for (const k of Object.keys(r)) keySet.add(k);
        }
        const keys = [...keySet];
        const rareIndices = new Set<number>();
        const skewedKeys: string[] = [];

        for (const key of keys) {
          const counts = new Map<string, number>();
          const rowVals: string[] = [];
          for (const r of rows) {
            const v = Object.hasOwn(r, key) ? r[key] : "(absent)";
            const s =
              typeof v === "string" || typeof v === "number" || typeof v === "boolean" || v === null
                ? String(v)
                : "(nested)";
            rowVals.push(s);
            counts.set(s, (counts.get(s) ?? 0) + 1);
          }
          const distinct = counts.size;
          if (distinct < 2 || distinct > 8) continue;
          const entries = [...counts.entries()].sort((a, b) => b[1] - a[1]);
          const topCount = entries[0]?.[1] ?? 0;
          const commonCount = entries.filter(([, c]) => c > 2).length;
          const rareVals = new Set(entries.filter(([, c]) => c <= 2).map(([v]) => v));
          const isSkewed =
            (distinct <= 3 && topCount >= rows.length * 0.9 && rows.length - topCount <= 2) ||
            (distinct >= 4 && commonCount >= 2 && rareVals.size >= 1);
          if (isSkewed) {
            skewedKeys.push(key);
            rowVals.forEach((val, idx) => {
              if (rareVals.has(val)) rareIndices.add(idx);
            });
          }
        }

        if (rareIndices.size > 0 && rareIndices.size <= 9) {
          const header = `${rows.length} objects {${keys.slice(0, 8).join(",")}}, ${rareIndices.size} rare (${skewedKeys.slice(0, 3).join(",")}):`;
          const outLines = [header];
          let used = Buffer.byteLength(header, "utf8");
          for (const idx of [...rareIndices].sort((a, b) => a - b)) {
            const line = `[${idx}] ${JSON.stringify(rows[idx])}`;
            const lineBytes = Buffer.byteLength(line, "utf8") + 1;
            if (used + lineBytes > budgetBytes) break;
            outLines.push(line);
            used += lineBytes;
          }
          if (outLines.length > 1) return outLines.join("\n");
        }
      }
    } catch {
      // Not valid JSON; continue to log clustering.
    }
  }

  // 2. Repeating log template clustering (Drain-style token normalization).
  const lines = trimmed.split(/\r?\n/u).filter((l) => l.trim() !== "");
  if (lines.length < 20) return null;

  interface LogCluster {
    tokens: string[];
    indices: number[];
  }
  const clusters: LogCluster[] = [];
  for (let idx = 0; idx < lines.length; idx += 1) {
    const raw = lines[idx] ?? "";
    const toks = raw
      .trim()
      .split(/\s+/u)
      .slice(0, 32)
      .map((tok) => (/\d/u.test(tok) ? "<*>" : tok));
    if (toks.length === 0) continue;

    let matched: LogCluster | undefined;
    for (const c of clusters) {
      if (c.tokens.length !== toks.length || c.tokens[0] !== toks[0]) continue;
      let same = 0;
      for (let j = 0; j < toks.length; j += 1) {
        if (c.tokens[j] === "<*>" || toks[j] === "<*>" || c.tokens[j] === toks[j]) same += 1;
      }
      if (same / toks.length >= 0.5) {
        matched = c;
        for (let j = 0; j < toks.length; j += 1) {
          if (c.tokens[j] !== toks[j]) c.tokens[j] = "<*>";
        }
        c.indices.push(idx);
        break;
      }
    }
    if (matched === undefined) {
      if (clusters.length >= 64) return null;
      clusters.push({ tokens: toks, indices: [idx] });
    }
  }

  const common = clusters.filter((c) => c.indices.length > 2);
  if (common.length === 0 || common.length > 4) return null;
  if (common.some((c) => c.tokens.every((t) => t === "<*>"))) return null;

  const rareIndices = clusters
    .filter((c) => c.indices.length <= 2)
    .flatMap((c) => c.indices)
    .sort((a, b) => a - b);
  if (rareIndices.length === 0 || rareIndices.length > 9) return null;

  const header = `${lines.length} lines, ${rareIndices.length} rare:`;
  const outLines = [header];
  let used = Buffer.byteLength(header, "utf8");
  for (const idx of rareIndices) {
    const line = `${idx + 1}: ${(lines[idx] ?? "").slice(0, 180)}`;
    const cost = Buffer.byteLength(line, "utf8") + 1;
    if (used + cost > budgetBytes) break;
    outLines.push(line);
    used += cost;
  }
  return outLines.length > 1 ? outLines.join("\n") : null;
}

export interface IndentLineUnit {
  readonly ord: number;
  readonly body: string;
}

/**
 * Extracts indent-aware contextual line units using a monotonic indent stack.
 * Enforces per-unit `<= maxUnitBytes` (default 2048 B) and total copied ancestor bytes `<= ancestorFactor * textBytes`.
 */
export function extractIndentLineUnits(
  rawText: string,
  options: { readonly maxUnitBytes?: number; readonly ancestorFactor?: number } = {},
): IndentLineUnit[] {
  const maxUnitBytes = Math.max(128, options.maxUnitBytes ?? 2048);
  const ancestorFactor = Math.max(1, options.ancestorFactor ?? 8);
  const textBytes = Buffer.byteLength(rawText, "utf8");
  const maxAncestorBudget = textBytes * ancestorFactor;

  const lines = rawText.replace(/\r\n?/gu, "\n").split("\n");
  const stack: Array<{ indent: number; line: string; bytes: number }> = [];
  const units: IndentLineUnit[] = [];
  let copiedAncestors = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    if (line.trim() === "") continue;
    const indent = line.length - line.trimStart().length;
    while (stack.length > 0 && (stack[stack.length - 1]?.indent ?? 0) >= indent) {
      stack.pop();
    }

    const ownBytes = Buffer.byteLength(line, "utf8");
    const chosenAncestors: string[] = [];
    let totalBytes = ownBytes;

    // Keep nearest ancestors first within both per-unit cap and global ancestor budget.
    for (let k = stack.length - 1; k >= 0; k -= 1) {
      const anc = stack[k];
      if (anc === undefined) continue;
      if (totalBytes + anc.bytes + 1 > maxUnitBytes) break;
      if (copiedAncestors + anc.bytes + 1 > maxAncestorBudget) break;
      chosenAncestors.unshift(anc.line);
      totalBytes += anc.bytes + 1;
      copiedAncestors += anc.bytes + 1;
    }

    const body = chosenAncestors.length > 0 ? `${chosenAncestors.join("\n")}\n${line}` : line;
    units.push({
      ord: i,
      body: Buffer.byteLength(body, "utf8") <= maxUnitBytes ? body : slicePrefixBytesSafe(body, maxUnitBytes),
    });

    stack.push({ indent, line, bytes: ownBytes });
  }
  return units;
}

/** Maximal Marginal Relevance (`λ = 0.7`) selector maximizing relevance minus Jaccard redundancy within `budgetBytes`. */
export function selectMmrUnits<T extends { readonly id: string; readonly text: string; readonly score: number }>(
  candidates: readonly T[],
  options: { readonly budgetBytes?: number; readonly lambda?: number } = {},
): T[] {
  const budgetBytes = Math.max(128, options.budgetBytes ?? 2048);
  const lambda = options.lambda ?? 0.7;
  if (candidates.length === 0) return [];

  const tokenize = (text: string): Set<string> => {
    const out = new Set<string>();
    for (const m of text.toLowerCase().matchAll(/[\p{L}\p{N}_]+/gu)) {
      if (m[0].length >= 2) out.add(m[0]);
    }
    return out;
  };
  const jaccard = (a: ReadonlySet<string>, b: ReadonlySet<string>): number => {
    if (a.size === 0 || b.size === 0) return 0;
    let inter = 0;
    for (const tok of a) {
      if (b.has(tok)) inter += 1;
    }
    return inter / (a.size + b.size - inter);
  };

  const topScore = Math.max(1e-6, ...candidates.map((c) => Math.max(0, c.score)));
  const pool = candidates.map((item) => ({
    item,
    words: tokenize(item.text),
    bytes: Buffer.byteLength(item.text, "utf8") + 1,
    picked: false,
  }));

  const selected: typeof pool = [];
  let usedBytes = 0;

  while (true) {
    let bestIdx = -1;
    let bestVal = Number.NEGATIVE_INFINITY;
    for (let i = 0; i < pool.length; i += 1) {
      const cand = pool[i];
      if (cand === undefined || cand.picked) continue;
      if (usedBytes + cand.bytes > budgetBytes) continue;
      const rel = Math.max(0, cand.item.score) / topScore;
      let maxSim = 0;
      for (const taken of selected) {
        const sim = jaccard(cand.words, taken.words);
        if (sim > maxSim) maxSim = sim;
      }
      const mmr = lambda * rel - (1 - lambda) * maxSim;
      if (mmr > bestVal) {
        bestVal = mmr;
        bestIdx = i;
      }
    }
    if (bestIdx === -1) break;
    const chosen = pool[bestIdx];
    if (chosen === undefined) break;
    chosen.picked = true;
    selected.push(chosen);
    usedBytes += chosen.bytes;
  }

  return selected.map((s) => s.item);
}
