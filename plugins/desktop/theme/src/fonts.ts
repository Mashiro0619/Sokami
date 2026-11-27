// Custom font resolution and live application for Chinese, other languages, and monospace code. No React, no DOM.

import type { SystemFont } from "@sokami/desktop-native";
import type { Source } from "@sokami/store";

/** Built-in Latin/UI font stack matching `@sokami/ui-desktop/theme.css`. */
export const DEFAULT_LATIN_STACK = '"Geist Variable", "Segoe UI"';
/** Built-in Windows CJK fallback stack matching `@sokami/ui-desktop/theme.css`. */
export const DEFAULT_CJK_STACK = '"Microsoft YaHei UI", "Microsoft YaHei"';
/** Built-in monospace fallback stack matching `@sokami/ui-desktop/theme.css`. */
export const DEFAULT_MONO_STACK = '"Geist Mono Variable", "Cascadia Mono", "Cascadia Code", Consolas';

/** CSS custom properties consumed by `@sokami/ui-desktop/theme.css`. */
export const FONT_CSS_VARS = {
  sans: "--sokami-font-sans",
  mono: "--sokami-font-mono",
} as const;

/** Unicode range covering CJK Unified Ideographs, radicals, extensions, and CJK punctuation/fullwidth forms. */
export const CJK_UNICODE_RANGE =
  "U+2E80-2EFF, U+3000-303F, U+31C0-31EF, U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+FE30-FE4F, U+FF00-FFEF, U+20000-2A6DF, U+2A700-2EBEF, U+30000-323AF";

/** Internal synthetic family name used only when a CJK-capable Latin font must yield CJK glyphs to a separate CJK font. */
export const CJK_OVERRIDE_FAMILY = "__sokami_cjk__";

/** Maximum accepted length for a font family name. */
const MAX_FONT_NAME_LENGTH = 128;

/**
 * Validates and normalizes a stored or user-provided font family name.
 * Rejects control characters and CSS-breaking syntax (`"`, `'`, `\`, `;`, `{`, `}`, `(`, `)`) by returning `""`.
 */
export function sanitizeFontName(raw: string | undefined): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  if (trimmed === "" || trimmed.length > MAX_FONT_NAME_LENGTH) return "";
  for (let i = 0; i < trimmed.length; i += 1) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return "";
    const ch = trimmed[i];
    if (ch === '"' || ch === "'" || ch === "\\" || ch === ";" || ch === "{" || ch === "}" || ch === "(" || ch === ")") {
      return "";
    }
  }
  return trimmed;
}

function quote(family: string): string {
  return `"${family}"`;
}

export interface FontConfigInput {
  readonly cjk?: string | undefined;
  readonly latin?: string | undefined;
  readonly mono?: string | undefined;
  /** Whether the chosen `latin` font family itself contains CJK glyphs (known from OS font metadata). */
  readonly latinHasCjk?: boolean | undefined;
}

export interface ResolvedFontConfig {
  /** Value for `--sokami-font-sans`, or `null` to clear the override and use theme.css default. */
  readonly sansStack: string | null;
  /** Value for `--sokami-font-mono`, or `null` to clear the override and use theme.css default. */
  readonly monoStack: string | null;
  /** Optional `@font-face` rules for `<style id="sokami-custom-fonts">`. Empty string when not needed. */
  readonly fontFaceCss: string;
}

function buildCjkOverrideCss(cjkFamily: string): string {
  const quoted = quote(cjkFamily);
  const quotedBold = quote(`${cjkFamily} Bold`);
  return [
    "@font-face {",
    `  font-family: ${quote(CJK_OVERRIDE_FAMILY)};`,
    `  src: local(${quoted});`,
    "  font-weight: 100 599;",
    `  unicode-range: ${CJK_UNICODE_RANGE};`,
    "}",
    "@font-face {",
    `  font-family: ${quote(CJK_OVERRIDE_FAMILY)};`,
    `  src: local(${quotedBold}), local(${quoted});`,
    "  font-weight: 600 900;",
    `  unicode-range: ${CJK_UNICODE_RANGE};`,
    "}",
  ].join("\n");
}

/** Computes the exact CSS variable values and optional `@font-face` isolation CSS for the three font slots. */
export function buildFontConfig(input: FontConfigInput): ResolvedFontConfig {
  const cjk = sanitizeFontName(input.cjk);
  const latin = sanitizeFontName(input.latin);
  const mono = sanitizeFontName(input.mono);

  let sansStack: string | null = null;
  let fontFaceCss = "";

  if (cjk !== "" || latin !== "") {
    if (latin === "") {
      // Geist Variable only declares Latin/Cyrillic/Vietnamese unicode-range, so CJK falls straight into `cjk`.
      sansStack = `"Geist Variable", ${quote(cjk)}, "Segoe UI", ${DEFAULT_CJK_STACK}, system-ui, sans-serif`;
    } else if (cjk === "") {
      if (input.latinHasCjk === true) {
        // User selected a CJK-capable font for "other languages" while keeping default Chinese: keep Chinese default.
        fontFaceCss = buildCjkOverrideCss("Microsoft YaHei UI");
        sansStack = `${quote(CJK_OVERRIDE_FAMILY)}, ${quote(latin)}, ${DEFAULT_CJK_STACK}, system-ui, sans-serif`;
      } else {
        sansStack = `${quote(latin)}, ${DEFAULT_CJK_STACK}, system-ui, sans-serif`;
      }
    } else if (latin === cjk) {
      sansStack = `${quote(latin)}, ${DEFAULT_CJK_STACK}, system-ui, sans-serif`;
    } else if (input.latinHasCjk === true) {
      // Both are set and distinct, and `latin` contains CJK glyphs: isolate CJK range to `cjk` ahead of `latin`.
      fontFaceCss = buildCjkOverrideCss(cjk);
      sansStack = `${quote(CJK_OVERRIDE_FAMILY)}, ${quote(latin)}, ${quote(cjk)}, ${DEFAULT_CJK_STACK}, system-ui, sans-serif`;
    } else {
      // Optimal native DirectWrite path: `latin` handles non-CJK with full variable/weight support, `cjk` handles CJK.
      sansStack = `${quote(latin)}, ${quote(cjk)}, ${DEFAULT_CJK_STACK}, system-ui, sans-serif`;
    }
  }

  let monoStack: string | null = null;
  if (mono !== "" || cjk !== "") {
    if (mono === "") {
      monoStack = `"Geist Mono Variable", ${quote(cjk)}, "Cascadia Mono", "Cascadia Code", Consolas, ${DEFAULT_CJK_STACK}, monospace`;
    } else if (cjk === "" || mono === cjk) {
      monoStack = `${quote(mono)}, ${DEFAULT_MONO_STACK}, ${DEFAULT_CJK_STACK}, monospace`;
    } else {
      monoStack = `${quote(mono)}, ${quote(cjk)}, ${DEFAULT_MONO_STACK}, ${DEFAULT_CJK_STACK}, monospace`;
    }
  }

  return { sansStack, monoStack, fontFaceCss };
}

export type FontSlotKind = "cjk" | "latin" | "mono";

export interface FontPickerGroups {
  readonly recommended: readonly SystemFont[];
  readonly others: readonly SystemFont[];
}

/** Partitions and filters installed fonts for one slot: best-matching category first, all others second. */
export function groupFontsForSlot(fonts: readonly SystemFont[], kind: FontSlotKind, query: string): FontPickerGroups {
  const needle = query.trim().toLowerCase();
  const recommended: SystemFont[] = [];
  const others: SystemFont[] = [];

  for (const font of fonts) {
    if (needle !== "" && !font.name.toLowerCase().includes(needle)) continue;
    const isRecommended = kind === "cjk" ? font.cjk : kind === "mono" ? font.monospace : !font.cjk && !font.monospace;
    if (isRecommended) recommended.push(font);
    else others.push(font);
  }

  return { recommended, others };
}

export interface FontModelOptions {
  readonly cjk: Source<string | undefined>;
  readonly latin: Source<string | undefined>;
  readonly mono: Source<string | undefined>;
  /** Lazily queries installed system fonts only when needed to check whether `latin` carries CJK glyphs. */
  listFonts(): Promise<readonly SystemFont[]>;
  setVar(name: `--${string}`, value: string | null): void;
  setFontFaceCss(css: string): void;
  logError(message: string, fields: Record<string, unknown>): void;
}

/** Subscribes to the three font settings and keeps document CSS variables & `@font-face` rules synchronized. */
export function createFontModel(options: FontModelOptions): () => void {
  let disposed = false;
  let lastSans: string | null | undefined;
  let lastMono: string | null | undefined;
  let lastCss: string | undefined;
  let fontIndex: Map<string, SystemFont> | undefined;
  let loadingFonts: Promise<void> | undefined;

  const applyConfig = (): void => {
    if (disposed) return;
    const rawCjk = options.cjk.getSnapshot();
    const rawLatin = options.latin.getSnapshot();
    const rawMono = options.mono.getSnapshot();
    // Wait until settings have been fetched before mutating the document.
    if (rawCjk === undefined && rawLatin === undefined && rawMono === undefined) return;

    const latin = sanitizeFontName(rawLatin);
    const cjk = sanitizeFontName(rawCjk);
    // Only need OS font metadata when a custom Latin font is active and differs from CJK.
    if (latin !== "" && latin !== cjk && fontIndex === undefined && loadingFonts === undefined) {
      loadingFonts = options
        .listFonts()
        .then((fonts) => {
          fontIndex = new Map(fonts.map((font) => [font.name, font]));
          applyConfig();
        })
        .catch((error: unknown) => {
          fontIndex = new Map();
          options.logError("system font metadata lookup failed", { error });
        })
        .finally(() => {
          loadingFonts = undefined;
        });
    }

    const latinHasCjk = latin !== "" ? fontIndex?.get(latin)?.cjk : undefined;
    const config = buildFontConfig({ cjk, latin, mono: rawMono, latinHasCjk });

    if (config.fontFaceCss !== lastCss) {
      options.setFontFaceCss(config.fontFaceCss);
      lastCss = config.fontFaceCss;
    }
    if (config.sansStack !== lastSans) {
      options.setVar(FONT_CSS_VARS.sans, config.sansStack);
      lastSans = config.sansStack;
    }
    if (config.monoStack !== lastMono) {
      options.setVar(FONT_CSS_VARS.mono, config.monoStack);
      lastMono = config.monoStack;
    }
  };

  const offCjk = options.cjk.subscribe(applyConfig);
  const offLatin = options.latin.subscribe(applyConfig);
  const offMono = options.mono.subscribe(applyConfig);
  applyConfig();

  return () => {
    disposed = true;
    offCjk();
    offLatin();
    offMono();
    options.setFontFaceCss("");
    options.setVar(FONT_CSS_VARS.sans, null);
    options.setVar(FONT_CSS_VARS.mono, null);
  };
}
