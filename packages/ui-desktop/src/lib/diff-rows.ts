// Pure diff hunk row builders (unified & split alignment) and file-extension language inference. No React or DOM.

export interface DiffViewHunk {
  readonly oldStart: number;
  readonly oldLines: number;
  readonly newStart: number;
  readonly newLines: number;
  /** Lines prefixed with `'+'`, `'-'`, or `' '` (or `'\\'` for no-newline marker). */
  readonly lines: readonly string[];
}

export type DiffRowKind = "context" | "add" | "del";

export interface UnifiedDiffRow {
  readonly kind: DiffRowKind;
  readonly oldLine: number | null;
  readonly newLine: number | null;
  readonly content: string;
}

export interface SplitDiffCell {
  readonly kind: DiffRowKind;
  readonly line: number;
  readonly content: string;
}

export interface SplitDiffRow {
  readonly left: SplitDiffCell | null;
  readonly right: SplitDiffCell | null;
}

export type SupportedDiffLang =
  | "typescript"
  | "tsx"
  | "javascript"
  | "jsx"
  | "json"
  | "css"
  | "html"
  | "markdown"
  | "python"
  | "rust"
  | "go"
  | "shellscript"
  | "powershell"
  | "yaml"
  | "toml"
  | "sql"
  | "java"
  | "kotlin"
  | "cpp"
  | "c"
  | "csharp"
  | "xml";

const EXT_TO_LANG: Readonly<Record<string, SupportedDiffLang>> = {
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  js: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsx: "jsx",
  json: "json",
  jsonc: "json",
  css: "css",
  scss: "css",
  html: "html",
  htm: "html",
  md: "markdown",
  mdx: "markdown",
  py: "python",
  rs: "rust",
  go: "go",
  sh: "shellscript",
  bash: "shellscript",
  zsh: "shellscript",
  ps1: "powershell",
  psm1: "powershell",
  yml: "yaml",
  yaml: "yaml",
  toml: "toml",
  sql: "sql",
  java: "java",
  kt: "kotlin",
  kts: "kotlin",
  cc: "cpp",
  cpp: "cpp",
  cxx: "cpp",
  hpp: "cpp",
  h: "c",
  c: "c",
  cs: "csharp",
  xml: "xml",
  svg: "xml",
};

/** Infers a supported Shiki grammar id from a file path or basename. */
export function detectDiffLanguage(filePath?: string): SupportedDiffLang | null {
  if (filePath === undefined || filePath === "") return null;
  const normalized = filePath.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) return null;
  const ext = base.slice(dot + 1);
  return EXT_TO_LANG[ext] ?? null;
}

/** Converts one structured hunk into numbered unified rows. */
export function buildUnifiedRows(hunk: DiffViewHunk): UnifiedDiffRow[] {
  const rows: UnifiedDiffRow[] = [];
  let oldLine = hunk.oldStart;
  let newLine = hunk.newStart;

  for (const raw of hunk.lines) {
    if (raw.startsWith("\\")) continue;
    const prefix = raw[0];
    const content = raw.length > 0 ? raw.slice(1) : "";
    if (prefix === "+") {
      rows.push({ kind: "add", oldLine: null, newLine, content });
      newLine += 1;
    } else if (prefix === "-") {
      rows.push({ kind: "del", oldLine, newLine: null, content });
      oldLine += 1;
    } else {
      rows.push({ kind: "context", oldLine, newLine, content });
      oldLine += 1;
      newLine += 1;
    }
  }
  return rows;
}

/** Pairs consecutive deletion and addition blocks side-by-side for split view while keeping context synced. */
export function buildSplitRows(hunk: DiffViewHunk): SplitDiffRow[] {
  const unified = buildUnifiedRows(hunk);
  const split: SplitDiffRow[] = [];
  let i = 0;

  while (i < unified.length) {
    const row = unified[i];
    if (row === undefined) break;
    if (row.kind === "context") {
      split.push({
        left: row.oldLine === null ? null : { kind: "context", line: row.oldLine, content: row.content },
        right: row.newLine === null ? null : { kind: "context", line: row.newLine, content: row.content },
      });
      i += 1;
      continue;
    }

    const dels: SplitDiffCell[] = [];
    const adds: SplitDiffCell[] = [];
    while (i < unified.length && unified[i]?.kind !== "context") {
      const item = unified[i];
      if (item === undefined) break;
      if (item.kind === "del" && item.oldLine !== null) {
        dels.push({ kind: "del", line: item.oldLine, content: item.content });
      } else if (item.kind === "add" && item.newLine !== null) {
        adds.push({ kind: "add", line: item.newLine, content: item.content });
      }
      i += 1;
    }

    const count = Math.max(dels.length, adds.length);
    for (let j = 0; j < count; j += 1) {
      split.push({
        left: dels[j] ?? null,
        right: adds[j] ?? null,
      });
    }
  }

  return split;
}

/** Formats the standard `@@ -a,b +c,d @@` header for a diff hunk. */
export function formatHunkHeader(hunk: DiffViewHunk): string {
  return `@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`;
}

export interface DiffGutterLayout {
  readonly showOldLine: boolean;
  readonly showNewLine: boolean;
  /** Compact pixel width for the old-line gutter column (sized to max line digits). */
  readonly oldColumnWidth: number;
  /** Compact pixel width for the new-line gutter column (sized to max line digits). */
  readonly newColumnWidth: number;
  /** Pixel width for the unified `+` / `−` sign + inline-comment trigger column. */
  readonly signColumnWidth: number;
  /** Pixel width for each split-pane sign column. */
  readonly splitSignColumnWidth: number;
}

function lineNumberColumnWidth(maxLine: number): number {
  const digits = Math.max(2, String(Math.max(1, maxLine)).length);
  return digits * 7 + 14;
}

/**
 * Computes compact, adaptive gutter column visibility and widths across all hunks of a file.
 * Purely added files hide the empty old-line column; purely deleted files hide the empty new-line column.
 */
export function computeDiffGutterLayout(hunks: readonly DiffViewHunk[]): DiffGutterLayout {
  let maxOldLine = 0;
  let maxNewLine = 0;

  for (const hunk of hunks) {
    for (const row of buildUnifiedRows(hunk)) {
      if (row.oldLine !== null && row.oldLine > maxOldLine) maxOldLine = row.oldLine;
      if (row.newLine !== null && row.newLine > maxNewLine) maxNewLine = row.newLine;
    }
  }

  const showOldLine = maxOldLine > 0;
  const showNewLine = maxNewLine > 0 || !showOldLine;

  return {
    showOldLine,
    showNewLine,
    oldColumnWidth: lineNumberColumnWidth(maxOldLine),
    newColumnWidth: lineNumberColumnWidth(maxNewLine),
    signColumnWidth: 24,
    splitSignColumnWidth: 22,
  };
}
