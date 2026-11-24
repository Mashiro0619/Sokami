// Titles: cutting by graphemes, the default title from the first message, and tidying a generated title.

import type { AssistantBlock } from "@sokami/host-models/protocol";

/** How many graphemes of the first user message make the default title. */
export const DEFAULT_TITLE_LENGTH = 30;

const segmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// A title wrapped in one of these pairs loses the pair.
const QUOTES: readonly (readonly [string, string])[] = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
  ["“", "”"],
  ["‘", "’"],
  ["「", "」"],
  ["『", "』"],
];

/** The first `count` graphemes of `text`; all of it when it has no more. */
export function firstGraphemes(text: string, count: number): string {
  let seen = 0;
  for (const { index } of segmenter.segment(text)) {
    if (seen === count) return text.slice(0, index);
    seen += 1;
  }
  return text;
}

/** The title a session has from its first user message until it is renamed. */
export function defaultTitle(text: string): string {
  return firstGraphemes(text.replace(/\s+/g, " ").trim(), DEFAULT_TITLE_LENGTH).trimEnd();
}

/**
 * The title in the output of a title request: the first non-blank line of the text blocks, without a pair of
 * quotes around it, cut to `maxLength` graphemes. Empty when there is nothing to use.
 */
export function normalizeTitle(blocks: readonly AssistantBlock[], maxLength: number): string {
  const text = blocks.map((block) => (block.type === "text" ? block.text : "")).join("");
  let line =
    text
      .split("\n")
      .map((part) => part.trim())
      .find((part) => part !== "") ?? "";
  for (const [open, close] of QUOTES) {
    if (line.length >= open.length + close.length && line.startsWith(open) && line.endsWith(close)) {
      line = line.slice(open.length, line.length - close.length).trim();
      break;
    }
  }
  return firstGraphemes(line, maxLength).trimEnd();
}
