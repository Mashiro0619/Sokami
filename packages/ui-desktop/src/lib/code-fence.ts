// Pure parsing helpers for fenced Markdown code blocks rendered via shadcn `CodeBlock`.

export interface CodeFenceMeta {
  /** Normalized language identifier from `language-*`, or `""` when omitted. */
  readonly language: string;
  /** Optional explicit title/filename parsed from fence metastring (`title="..."`, `filename="..."`, `file="..."`). */
  readonly title: string | null;
  /** Optional 1-based starting line number (`startLine=N`), undefined when omitted. */
  readonly startLine: number | undefined;
  /** Whether the fence explicitly disabled line numbers (`noLineNumbers`). */
  readonly noLineNumbers: boolean;
  /** 1-based line numbers highlighted via `{6-9}` or `{1,3-5}` fence meta syntax. */
  readonly highlightedLines: ReadonlySet<number>;
}

const LANGUAGE_PATTERN = /language-([^\s]+)/;
const START_LINE_PATTERN = /\bstartLine=(\d+)\b/;
const NO_LINE_NUMBERS_PATTERN = /\bnoLineNumbers\b/;
const TITLE_PATTERN = /\b(?:title|filename|file)=(?:"([^"]+)"|'([^']+)'|([^\s]+))/;
const HIGHLIGHT_RANGE_PATTERN = /\{([\d,\s-]+)\}/;

const SHELL_LANGUAGES = new Set([
  "sh",
  "bash",
  "zsh",
  "shell",
  "shellscript",
  "powershell",
  "ps1",
  "pwsh",
  "cmd",
  "bat",
  "dos",
  "console",
  "terminal",
]);

/** Parses line-highlight ranges such as `6-9` or `1, 3-5` into a set of 1-based line numbers. */
function parseHighlightedLines(spec: string): ReadonlySet<number> {
  const lines = new Set<number>();
  for (const part of spec.split(",")) {
    const trimmed = part.trim();
    if (trimmed === "") continue;
    const dash = trimmed.indexOf("-");
    if (dash === -1) {
      const n = Number.parseInt(trimmed, 10);
      if (Number.isFinite(n) && n >= 1) lines.add(n);
      continue;
    }
    const start = Number.parseInt(trimmed.slice(0, dash).trim(), 10);
    const end = Number.parseInt(trimmed.slice(dash + 1).trim(), 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || end < start) continue;
    // Cap huge ranges so pathological model output cannot allocate millions of entries.
    const clampedEnd = Math.min(end, start + 1000);
    for (let n = start; n <= clampedEnd; n += 1) lines.add(n);
  }
  return lines;
}

/** Extracts language, optional title, starting line, line-number toggle, and highlighted lines from a fenced block. */
export function parseCodeFenceMeta(className?: string, metastring?: string): CodeFenceMeta {
  const langMatch = className !== undefined ? LANGUAGE_PATTERN.exec(className) : null;
  const language = (langMatch?.[1] ?? "").trim();
  const meta = metastring ?? "";

  const titleMatch = TITLE_PATTERN.exec(meta);
  const rawTitle = titleMatch?.[1] ?? titleMatch?.[2] ?? titleMatch?.[3] ?? "";
  let title = rawTitle.trim() !== "" ? rawTitle.trim() : null;
  if (title === null && meta.trim() !== "") {
    // Also accept a bare path/filename token such as ```ts app/api/chat/route.ts {6-9}
    const stripped = meta
      .replace(HIGHLIGHT_RANGE_PATTERN, " ")
      .replace(START_LINE_PATTERN, " ")
      .replace(NO_LINE_NUMBERS_PATTERN, " ")
      .trim();
    if (stripped !== "" && !/\s/.test(stripped) && !stripped.includes("=") && /[/.]/.test(stripped)) {
      title = stripped;
    }
  }

  const startMatch = START_LINE_PATTERN.exec(meta);
  const parsedStart = startMatch?.[1] !== undefined ? Number.parseInt(startMatch[1], 10) : undefined;
  const startLine = parsedStart !== undefined && parsedStart >= 1 ? parsedStart : undefined;

  const noLineNumbers = NO_LINE_NUMBERS_PATTERN.test(meta);

  const highlightMatch = HIGHLIGHT_RANGE_PATTERN.exec(meta);
  const highlightedLines =
    highlightMatch?.[1] !== undefined ? parseHighlightedLines(highlightMatch[1]) : new Set<number>();

  return { language, title, startLine, noLineNumbers, highlightedLines };
}

/** Returns true for shell/terminal fence languages so the header shows a terminal icon instead of a file icon. */
export function isShellFenceLanguage(language: string): boolean {
  return SHELL_LANGUAGES.has(language.trim().toLowerCase());
}

/** Trims trailing newline characters emitted by remark/rehype for fenced code blocks. */
export function trimTrailingNewlines(code: string): string {
  let end = code.length;
  while (end > 0 && code[end - 1] === "\n") end -= 1;
  return code.slice(0, end);
}

/**
 * Decides whether a fenced block should display line numbers:
 * hidden when `noLineNumbers` is set or in quiet thinking blocks; shown when `startLine` is explicit
 * or the block spans multiple lines.
 */
export function shouldShowCodeLineNumbers(meta: CodeFenceMeta, lineCount: number, quiet: boolean): boolean {
  if (quiet || meta.noLineNumbers) return false;
  return meta.startLine !== undefined || lineCount > 1;
}

/** Use a marker longer than any matching run in quoted code, including mixed Markdown examples. */
export function quoteCodeFence(code: string): string {
  const marker = code.includes("```") ? "~" : "`";
  let width = marker === "~" ? 4 : 3;
  for (const match of code.matchAll(marker === "~" ? /~+/g : /`+/g)) width = Math.max(width, match[0].length + 1);
  return marker.repeat(width);
}
