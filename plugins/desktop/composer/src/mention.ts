// Pure `@` mention detection & insertion helpers using DSH trigger regexes (handles spaces in paths & CJK IME).

/** Matches `@"quoted query` at cursor (allows whitespace, CJK/non-ASCII, or punctuation before `@`; avoids emails). */
export const MENTION_QUOTED_RE = /(?:^|(?<![a-zA-Z0-9._+-]))(@"([^"]*))$/u;
/** Matches unquoted `@query` at cursor (allows CJK text directly before `@`, e.g. `请看@src`, while skipping emails). */
export const MENTION_PLAIN_RE = /(?:^|(?<![a-zA-Z0-9._+-]))(@([^\s]*))$/u;
/** Matches a complete `@[title](sokami-session:<id>)` token (plus optional trailing space) immediately before cursor. */
const SESSION_MENTION_TAIL_RE = /@\[[^\]]*\]\(sokami-session:[^)\s]+\) ?$/u;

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

/** Formats an external resource mention token (e.g. `@mcp:server:uri`, auto-quoted when containing spaces). */
export function formatExternalMention(token: string): string {
  return /\s/.test(token) ? `@"${token}" ` : `@${token} `;
}

/** Formats a `@session` reference token (`@[Title](sokami-session:<id>) `). */
export function formatSessionMention(sessionId: string, title: string): string {
  const safeTitle = (title.trim() || sessionId).replace(/[[\]]/g, "");
  return `@[${safeTitle}](sokami-session:${sessionId}) `;
}

/** Returns the span of a complete `@session` token immediately before `cursor` for atomic Backspace removal. */
export function findSessionMentionBeforeCursor(text: string, cursor: number): { start: number; end: number } | null {
  if (cursor <= 0 || cursor > text.length) return null;
  const before = text.slice(0, cursor);
  const match = SESSION_MENTION_TAIL_RE.exec(before);
  if (match === null) return null;
  return { start: cursor - match[0].length, end: cursor };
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
