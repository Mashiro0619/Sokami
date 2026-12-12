// Lazy, zero-WASM Shiki token highlighter for `DiffView` using the JavaScript regex engine (CSP-safe).

import { createHighlighterCore, type HighlighterCore, type LanguageRegistration, type ThemedToken } from "shiki/core";
import { createJavaScriptRegexEngine } from "shiki/engine/javascript";
import type { SupportedDiffLang } from "./diff-rows.ts";

export type DiffColorTheme = "github-light" | "github-dark";

export interface HighlightedSpan {
  readonly content: string;
  readonly color?: string;
  readonly fontStyle?: number;
}

type LangLoader = () => Promise<{ default: LanguageRegistration | LanguageRegistration[] }>;

const LANG_LOADERS: Readonly<Record<SupportedDiffLang, LangLoader>> = {
  typescript: () => import("shiki/langs/typescript.mjs"),
  tsx: () => import("shiki/langs/tsx.mjs"),
  javascript: () => import("shiki/langs/javascript.mjs"),
  jsx: () => import("shiki/langs/jsx.mjs"),
  json: () => import("shiki/langs/json.mjs"),
  css: () => import("shiki/langs/css.mjs"),
  html: () => import("shiki/langs/html.mjs"),
  markdown: () => import("shiki/langs/markdown.mjs"),
  python: () => import("shiki/langs/python.mjs"),
  rust: () => import("shiki/langs/rust.mjs"),
  go: () => import("shiki/langs/go.mjs"),
  shellscript: () => import("shiki/langs/shellscript.mjs"),
  powershell: () => import("shiki/langs/powershell.mjs"),
  yaml: () => import("shiki/langs/yaml.mjs"),
  toml: () => import("shiki/langs/toml.mjs"),
  sql: () => import("shiki/langs/sql.mjs"),
  java: () => import("shiki/langs/java.mjs"),
  kotlin: () => import("shiki/langs/kotlin.mjs"),
  cpp: () => import("shiki/langs/cpp.mjs"),
  c: () => import("shiki/langs/c.mjs"),
  csharp: () => import("shiki/langs/csharp.mjs"),
  xml: () => import("shiki/langs/xml.mjs"),
};

let highlighterPromise: Promise<HighlighterCore> | null = null;
const loadedLangs = new Set<SupportedDiffLang>();
const loadingLangs = new Map<SupportedDiffLang, Promise<void>>();

const MAX_CACHE_ENTRIES = 3000;
const MAX_CACHE_BYTES = 6 * 1024 * 1024;
let usedBytes = 0;
const tokenCache = new Map<string, readonly HighlightedSpan[]>();

function getHighlighter(): Promise<HighlighterCore> {
  if (highlighterPromise === null) {
    highlighterPromise = createHighlighterCore({
      themes: [import("shiki/themes/github-light.mjs"), import("shiki/themes/github-dark.mjs")],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    }).catch((error: unknown) => {
      highlighterPromise = null;
      throw error;
    });
  }
  return highlighterPromise;
}

async function ensureLanguage(highlighter: HighlighterCore, lang: SupportedDiffLang): Promise<boolean> {
  if (loadedLangs.has(lang)) return true;
  let pending = loadingLangs.get(lang);
  if (pending === undefined) {
    const loader = LANG_LOADERS[lang];
    pending = loader()
      .then(async (mod) => {
        await highlighter.loadLanguage(mod.default);
        loadedLangs.add(lang);
      })
      .finally(() => {
        loadingLangs.delete(lang);
      });
    loadingLangs.set(lang, pending);
  }
  try {
    await pending;
    return loadedLangs.has(lang);
  } catch {
    return false;
  }
}

function toSpans(tokens: readonly ThemedToken[]): readonly HighlightedSpan[] {
  return tokens.map((token) => ({
    content: token.content,
    ...(token.color !== undefined ? { color: token.color } : {}),
    ...(token.fontStyle !== undefined && token.fontStyle !== 0 ? { fontStyle: token.fontStyle } : {}),
  }));
}

function cacheKey(theme: DiffColorTheme, lang: SupportedDiffLang, line: string): string {
  return `${theme}\0${lang}\0${line}`;
}

// Account for the UTF-16 key, token content and per-token properties; grammar state dies with the idle Worker.
function weight(key: string, value: readonly HighlightedSpan[]) {
  return 96 + key.length * 4 + value.length * 96;
}

function setCached(key: string, value: readonly HighlightedSpan[]): void {
  const bytes = weight(key, value);
  if (bytes > MAX_CACHE_BYTES) return;
  while (tokenCache.size >= MAX_CACHE_ENTRIES || usedBytes + bytes > MAX_CACHE_BYTES) {
    const oldest = tokenCache.entries().next().value;
    if (!oldest) break;
    tokenCache.delete(oldest[0]);
    usedBytes -= weight(...oldest);
  }
  tokenCache.set(key, value);
  usedBytes += bytes;
}

/**
 * Tokenizes a list of source lines with Shiki using the JS regex engine.
 * Lines already cached are reused without re-tokenizing; unknown/failed languages degrade to `null`.
 */
export async function highlightDiffLines(
  lines: readonly string[],
  lang: SupportedDiffLang,
  theme: DiffColorTheme,
): Promise<ReadonlyMap<string, readonly HighlightedSpan[]> | null> {
  const uniqueMissing: string[] = [];
  const result = new Map<string, readonly HighlightedSpan[]>();

  for (const line of lines) {
    if (line === "") continue;
    const key = cacheKey(theme, lang, line);
    const hit = tokenCache.get(key);
    if (hit !== undefined) {
      tokenCache.delete(key);
      tokenCache.set(key, hit);
      result.set(line, hit);
    } else if (!result.has(line)) {
      result.set(line, []);
      uniqueMissing.push(line);
    }
  }

  if (uniqueMissing.length === 0) return result;

  try {
    const highlighter = await getHighlighter();
    const ok = await ensureLanguage(highlighter, lang);
    if (!ok) return null;

    // Tokenize each line independently so deleted/added lines from separate file versions
    // never bleed multiline string/comment state across unrelated diff lines.
    for (const line of uniqueMissing) {
      const tokenized = highlighter.codeToTokens(line, { lang, theme });
      const spans = toSpans(tokenized.tokens[0] ?? []);
      setCached(cacheKey(theme, lang, line), spans);
      result.set(line, spans);
    }
    return result;
  } catch {
    return null;
  }
}
