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

/** Compact coordinates into the original hunk. No additional strings or row objects for offscreen lines. */
export function indexHunkRows(hunk: DiffViewHunk, split: boolean) {
  const { lines } = hunk;
  // Relative line numbers are one based. Zero represents an empty gutter.
  const left = new Uint32Array(lines.length);
  const right = new Uint32Array(lines.length);
  const oldSource = new Uint32Array(lines.length + 1);
  const newSource = new Uint32Array(lines.length + 1);
  const mates = split ? null : new Uint32Array(lines.length);
  let old = 0,
    next = 0,
    count = 0,
    start = 0,
    deletes = 0,
    adds = 0;
  for (let i = 0; i < lines.length; i++) {
    const prefix = lines[i]?.[0];
    if (prefix === "\\") continue;
    if (prefix === "-") {
      if (!split && adds > 0) {
        start = count;
        deletes = adds = 0;
      }
      const at = split ? start + deletes : count++;
      deletes++;
      oldSource[++old] = i;
      left[at] = old;
    } else if (prefix === "+") {
      const at = split ? start + adds : count++;
      if (mates && adds < deletes) {
        mates[at] = start + adds + 1;
        mates[start + adds] = at + 1;
      }
      adds++;
      newSource[++next] = i;
      right[at] = next;
    } else {
      if (split) count = start + Math.max(deletes, adds);
      oldSource[++old] = newSource[++next] = i;
      left[count] = old;
      right[count] = next;
      start = ++count;
      deletes = adds = 0;
    }
  }
  if (split) count = start + Math.max(deletes, adds);
  return { hunk, count, left, right, oldSource, newSource, mates };
}
export type HunkRowIndex = ReturnType<typeof indexHunkRows>;

export function indexedLine(index: HunkRowIndex, side: "old" | "new", relative: number) {
  const position = (side === "old" ? index.oldSource : index.newSource)[relative];
  return position === undefined ? "" : (index.hunk.lines[position] ?? "").slice(1);
}

export function unifiedRowAt(index: HunkRowIndex, at: number): UnifiedDiffRow {
  const old = index.left[at] ?? 0,
    next = index.right[at] ?? 0;
  return {
    kind: !old ? "add" : !next ? "del" : "context",
    oldLine: old ? index.hunk.oldStart + old - 1 : null,
    newLine: next ? index.hunk.newStart + next - 1 : null,
    content: old ? indexedLine(index, "old", old) : indexedLine(index, "new", next),
  };
}

export function splitRowAt(index: HunkRowIndex, at: number): SplitDiffRow {
  const old = index.left[at] ?? 0,
    next = index.right[at] ?? 0;
  const context = old && next && index.oldSource[old] === index.newSource[next];
  return {
    left: old
      ? {
          kind: context ? "context" : "del",
          line: index.hunk.oldStart + old - 1,
          content: indexedLine(index, "old", old),
        }
      : null,
    right: next
      ? {
          kind: context ? "context" : "add",
          line: index.hunk.newStart + next - 1,
          content: indexedLine(index, "new", next),
        }
      : null,
  };
}

/** Converts one structured hunk into numbered unified rows. */
export function buildUnifiedRows(hunk: DiffViewHunk): UnifiedDiffRow[] {
  const index = indexHunkRows(hunk, false);
  return Array.from({ length: index.count }, (_, i) => unifiedRowAt(index, i));
}

/** Pairs consecutive deletion and addition blocks side-by-side for split view while keeping context synced. */
export function buildSplitRows(hunk: DiffViewHunk): SplitDiffRow[] {
  const index = indexHunkRows(hunk, true);
  return Array.from({ length: index.count }, (_, i) => splitRowAt(index, i));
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
    if (hunk.oldLines > 0) maxOldLine = Math.max(maxOldLine, hunk.oldStart + hunk.oldLines - 1);
    if (hunk.newLines > 0) maxNewLine = Math.max(maxNewLine, hunk.newStart + hunk.newLines - 1);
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
