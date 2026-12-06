// Pure extractor turning a turn's web/browser tool calls into deduplicated Sources & Inline Citations.

import type { Item, ToolCallItem } from "@sokami/host-sessions/protocol";
import type { MarkdownCitation } from "@sokami/ui-desktop/composed/markdown";
import { formatSafeDisplayUrl, normalizeCitationUrl } from "@sokami/ui-desktop/lib/plain-links";

export interface TurnSource extends MarkdownCitation {
  readonly displayUrl: string;
  readonly toolName: string;
  /** Additional raw or normalized URLs (e.g. pre-redirect `arguments.url`) mapped to this source. */
  readonly aliases?: readonly string[];
}

const URL_ARG_KEYS = ["url", "uri", "href", "link"] as const;
const MAX_SNIPPET_CHARS = 180;
const MAX_TITLE_CHARS = 120;
const HEADER_LINE_RE = /^(?:title|url|final[- ]?url|status|content[- ]?type|note)\s*:/i;
const MUTATING_TOOL_RE =
  /(?:^|[_-])(?:post|put|patch|delete|remove|webhook|send|upload|notify|dispatch|publish)(?:$|[_-])/i;
const WEB_READ_TOOL_RE = /(?:web|fetch|browser|search|crawl|scrape|read[_-]?url|open[_-]?url|http[_-]?get)/i;

/** Normalizes an http(s) URL for deduplication and inline citation matching (rejects credentials, strips hash & `www.`, trims trailing slash on pathname only). */
export function normalizeSourceUrl(raw: string): string | null {
  return normalizeCitationUrl(raw);
}

function readToolArgsUrl(item: ToolCallItem): string | null {
  const args = item.arguments;
  if (typeof args !== "object" || args === null) return null;
  const record = args as Record<string, unknown>;
  for (const key of URL_ARG_KEYS) {
    const val = record[key];
    if (typeof val === "string" && /^https?:\/\//i.test(val.trim())) {
      return val.trim();
    }
  }
  return null;
}

function readToolOutputText(item: ToolCallItem): string {
  if (item.content === undefined) return item.outputPreview ?? "";
  return item.content
    .filter((part): part is Extract<typeof part, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

function stripInlineMarkdown(line: string): string {
  return line
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/`([^`]+)`/g, "$1")
    .replace(/(\*\*|__)(.*?)\1/g, "$2")
    .replace(/(^|\s)[*_]([^*_]+)[*_](?=\s|$|[.,;:!?])/g, "$1$2");
}

function extractTitle(item: ToolCallItem, text: string): string | undefined {
  const details = item.details as Record<string, unknown> | undefined;
  const detailTitle = details?.title;
  if (typeof detailTitle === "string" && detailTitle.trim() !== "") {
    return detailTitle.trim().slice(0, MAX_TITLE_CHARS);
  }
  const heading = text.match(/^#{1,3}\s+(.+)$/m)?.[1]?.trim();
  if (heading !== undefined && heading.length >= 2) {
    return stripInlineMarkdown(heading).slice(0, MAX_TITLE_CHARS);
  }
  const titleLine = text.match(/^title\s*:\s*(.+)$/im)?.[1]?.trim();
  if (titleLine !== undefined && titleLine.length >= 2) {
    return titleLine.slice(0, MAX_TITLE_CHARS);
  }
  return undefined;
}

function extractSnippet(text: string, title: string | undefined): string | undefined {
  if (text.trim() === "") return undefined;
  const lines = text
    .replace(/\r\n?/g, "\n")
    .split("\n")
    .map((line) => line.replace(/^#{1,6}\s+/, "").trim())
    .filter((line) => line.length > 0 && !HEADER_LINE_RE.test(line))
    .map((line) => stripInlineMarkdown(line).trim())
    .filter((line) => line.length > 0 && line !== title);
  const joined = lines.join(" ").replace(/\s+/g, " ").trim();
  if (joined === "") return undefined;
  if (joined.length <= MAX_SNIPPET_CHARS) return joined;
  return `${joined.slice(0, MAX_SNIPPET_CHARS - 1).trimEnd()}…`;
}

function isUrlBearingTool(item: ToolCallItem): boolean {
  const name = item.toolName.toLowerCase();
  if (MUTATING_TOOL_RE.test(name)) return false;
  return WEB_READ_TOOL_RE.test(name);
}

function mergeAliases(
  existing: readonly string[] | undefined,
  additions: readonly string[],
): readonly string[] | undefined {
  const set = new Set<string>(existing ?? []);
  for (const item of additions) set.add(item);
  return set.size === 0 ? undefined : [...set];
}

/** Extracts deduplicated http(s) sources from a turn's non-error, completed read/web/browser tool calls. */
export function extractTurnSources(items: readonly (Item | undefined)[]): readonly TurnSource[] {
  const byKey = new Map<string, TurnSource>();

  for (const item of items) {
    if (item === undefined || item.type !== "toolCall") continue;
    if (item.status !== "completed" || item.isError === true) continue;
    if (!isUrlBearingTool(item)) continue;

    const details = item.details as Record<string, unknown> | undefined;
    const finalUrl = typeof details?.finalUrl === "string" ? details.finalUrl.trim() : "";
    const detailUrl = typeof details?.url === "string" ? details.url.trim() : "";
    const argUrl = readToolArgsUrl(item) ?? "";
    const candidate = finalUrl || detailUrl || argUrl;
    if (candidate === "") continue;

    const normalized = normalizeSourceUrl(candidate);
    if (normalized === null) continue;

    let host: string;
    try {
      host = new URL(normalized).hostname.replace(/^www\./i, "");
    } catch {
      continue;
    }

    const aliasCandidates: string[] = [];
    for (const rawAlias of [finalUrl, detailUrl, argUrl]) {
      if (rawAlias === "" || rawAlias === candidate) continue;
      const normAlias = normalizeSourceUrl(rawAlias);
      if (normAlias !== null) {
        aliasCandidates.push(rawAlias, normAlias);
      }
    }

    const text = readToolOutputText(item);
    const title = extractTitle(item, text);
    const snippet = extractSnippet(text, title);
    const displayUrl = formatSafeDisplayUrl(candidate);

    const existing = byKey.get(normalized);
    if (existing === undefined) {
      const aliases = mergeAliases(undefined, aliasCandidates);
      byKey.set(normalized, {
        url: candidate,
        displayUrl,
        host,
        toolName: item.toolName,
        ...(title === undefined ? {} : { title }),
        ...(snippet === undefined ? {} : { snippet }),
        ...(aliases === undefined ? {} : { aliases }),
      });
    } else {
      const nextTitle = existing.title ?? title;
      const nextSnippet = existing.snippet ?? snippet;
      const nextAliases = mergeAliases(existing.aliases, aliasCandidates);
      if (
        nextTitle !== existing.title ||
        nextSnippet !== existing.snippet ||
        nextAliases?.length !== existing.aliases?.length
      ) {
        byKey.set(normalized, {
          ...existing,
          ...(nextTitle === undefined ? {} : { title: nextTitle }),
          ...(nextSnippet === undefined ? {} : { snippet: nextSnippet }),
          ...(nextAliases === undefined ? {} : { aliases: nextAliases }),
        });
      }
    }
  }

  return [...byKey.values()];
}

/** Builds a lookup map keyed by raw, normalized, and pre-redirect alias URLs for O(1) inline citation matching. */
export function buildCitationMap(sources: readonly TurnSource[]): ReadonlyMap<string, MarkdownCitation> {
  const map = new Map<string, MarkdownCitation>();
  for (const source of sources) {
    map.set(source.url, source);
    const norm = normalizeSourceUrl(source.url);
    if (norm !== null) map.set(norm, source);
    if (source.aliases !== undefined) {
      for (const alias of source.aliases) {
        if (!map.has(alias)) map.set(alias, source);
      }
    }
  }
  return map;
}
