// Worker entries must stay outside the renderer's eager shared-module registry.
import { type DiffColorTheme, type HighlightedSpan, highlightDiffLines } from "../lib/diff-highlighter.ts";
import type { SplitDiffRow, SupportedDiffLang, UnifiedDiffRow } from "../lib/diff-rows.ts";
import {
  buildSplitIntraLineMap,
  buildUnifiedIntraLineMap,
  type IntraLineDiffResult,
  type IntraLineRange,
} from "../lib/diff-word.ts";

export interface DecorationsInput {
  theme: DiffColorTheme;
  lang: SupportedDiffLang | null;
  lines: readonly string[];
  unified: readonly UnifiedDiffRow[];
  split: readonly SplitDiffRow[];
}
export interface Decorations {
  tokens: ReadonlyMap<string, readonly HighlightedSpan[]> | null;
  intraUnified: ReadonlyMap<string, readonly IntraLineRange[]>;
  intraSplit: ReadonlyMap<string, IntraLineDiffResult>;
}

self.onmessage = async (event: MessageEvent<DecorationsInput>) => {
  const { unified, split, lines, lang, theme } = event.data;
  const intraUnified = buildUnifiedIntraLineMap(unified);
  const intraSplit = buildSplitIntraLineMap(split);
  const tokens = lang && lines.length ? await highlightDiffLines(lines, lang, theme) : null;
  self.postMessage({ tokens, intraUnified, intraSplit } satisfies Decorations);
};
