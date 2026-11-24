// How the models page writes numbers, names and addresses.

import type { SupportedReasoningLevel } from "@sokami/host-models/protocol";

/** The reasoning levels a model can support, lowest first. */
export const REASONING_LEVELS = [
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const satisfies readonly SupportedReasoningLevel[];

/** `levels` in the order of `REASONING_LEVELS`, each once. */
export function sortLevels(levels: readonly SupportedReasoningLevel[]): SupportedReasoningLevel[] {
  return REASONING_LEVELS.filter((level) => levels.includes(level));
}

function scaled(value: number): string {
  // At most one decimal; `toString` drops a trailing zero by itself.
  return (Math.round(value * 10) / 10).toString();
}

/** A token count: the number below 1000, then thousands with "K", then millions with "M". */
export function formatCapacity(tokens: number): string {
  if (tokens < 1000) return String(tokens);
  // 999 950 and above round to "1000 K": those are written in millions.
  if (tokens < 999_950) return `${scaled(tokens / 1000)} K`;
  return `${scaled(tokens / 1_000_000)} M`;
}

/** The first character of a name as the user sees it: a whole grapheme, never half of one. */
export function firstCharacter(name: string): string {
  const text = name.trim();
  for (const part of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text)) return part.segment;
  return "";
}

/** The host (with its port) of a base URL; the text itself while it does not parse. */
export function hostOf(baseUrl: string): string {
  const text = baseUrl.trim();
  return URL.canParse(text) ? new URL(text).host : text;
}
