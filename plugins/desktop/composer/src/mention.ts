// Pure `@` mention detection & insertion helpers using DSH trigger regexes (handles spaces in paths & CJK IME).

/** Matches `@"quoted query` at cursor (allows spaces inside quotes). */
export const MENTION_QUOTED_RE = /(?:^|\s)(@"([^"]*))$/u;
/** Matches unquoted `@query` at cursor. */
export const MENTION_PLAIN_RE = /(?:^|\s)(@([^\s]*))$/u;

export interface ActiveMention {
  /** Start index of the `@` token in the full text. */
  start: number;
  /** End index (the cursor position). */
  end: number;
  /** Raw query text after `@` (or `@"`). */
  query: string;
  /** Whether the user opened a quoted mention (`@"`). */
  quoted: boolean;
}

/** Detects an active `@` mention right before `cursor` (returns `null` when none is active). */
export function detectMentionAtCursor(text: string, cursor: number): ActiveMention | null {
  const before = text.slice(0, Math.max(0, Math.min(cursor, text.length)));
  const quoted = MENTION_QUOTED_RE.exec(before);
  if (quoted !== null && quoted[1] !== undefined && quoted[2] !== undefined) {
    const token = quoted[1];
    const start = before.length - token.length;
    return { start, end: before.length, query: quoted[2], quoted: true };
  }
  const plain = MENTION_PLAIN_RE.exec(before);
  if (plain !== null && plain[1] !== undefined && plain[2] !== undefined) {
    const token = plain[1];
    const start = before.length - token.length;
    return { start, end: before.length, query: plain[2], quoted: false };
  }
  return null;
}

/** Formats a file/dir reference token (auto-quotes paths containing spaces). */
export function formatPathMention(path: string, isDir: boolean): string {
  const suffix = isDir && !path.endsWith("/") ? `${path}/` : path;
  return /\s/.test(suffix) ? `@"${suffix}" ` : `@${suffix} `;
}

/** Formats a `@session` reference token (`@[Title](sokami-session:<id>) `). */
export function formatSessionMention(sessionId: string, title: string): string {
  const safeTitle = (title.trim() || sessionId).replace(/[[\]]/g, "");
  return `@[${safeTitle}](sokami-session:${sessionId}) `;
}

/** Replaces the active mention span in `text` with `replacement` and returns `{ text, cursor }`. */
export function applyMentionReplacement(
  text: string,
  mention: ActiveMention,
  replacement: string,
): { text: string; cursor: number } {
  const nextText = text.slice(0, mention.start) + replacement + text.slice(mention.end);
  return { text: nextText, cursor: mention.start + replacement.length };
}
