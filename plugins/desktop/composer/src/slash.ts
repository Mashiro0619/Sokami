// Pure `/` slash command detection & replacement helpers for the unified Composer slash menu.

/** Matches `/query` ONLY at the very start of the input (leading whitespace allowed; supports Unicode/CJK queries, excludes spaces & nested `/` paths). */
export const SLASH_TRIGGER_RE = /^(\s*)(\/([^\s/]*))$/u;

export interface ActiveSlash {
  /** Start index of the `/` token in the full text. */
  start: number;
  /** End index (cursor position). */
  end: number;
  /** Query string after `/` (may be empty right after typing `/`). */
  query: string;
}

/** Detects an active `/` slash trigger immediately before `cursor` (returns `null` mid-sentence or inside paths). */
export function detectSlashAtCursor(text: string, cursor: number): ActiveSlash | null {
  const safeCursor = Math.max(0, Math.min(cursor, text.length));
  const before = text.slice(0, safeCursor);
  const match = SLASH_TRIGGER_RE.exec(before);
  if (match === null || match[2] === undefined || match[3] === undefined) return null;
  // Do not open slash popover when editing middle of an already-long multi-word prompt unless cursor is at the token end.
  const charAfter = text[safeCursor];
  if (charAfter !== undefined && !/\s/.test(charAfter)) return null;
  const leading = match[1] ?? "";
  return {
    start: leading.length,
    end: safeCursor,
    query: match[3],
  };
}

/** Replaces the active `/` token span with `replacement` and returns `{ text, cursor }`. */
export function applySlashReplacement(
  text: string,
  slash: ActiveSlash,
  replacement: string,
): { text: string; cursor: number } {
  const nextText = text.slice(0, slash.start) + replacement + text.slice(slash.end);
  return { text: nextText, cursor: slash.start + replacement.length };
}

/** Simple case-insensitive substring/prefix matcher for filtering slash items. */
export function scoreSlashMatch(name: string, description: string, query: string): number {
  const q = query.trim().toLowerCase();
  if (q === "") return 100;
  const lowerName = name.toLowerCase();
  if (lowerName === q) return 300;
  if (lowerName.startsWith(q)) return 200 - (lowerName.length - q.length);
  if (lowerName.includes(q)) return 120;
  if (description.toLowerCase().includes(q)) return 60;
  return -1;
}
