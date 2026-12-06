// Pure multi-runtime stack trace parser and workspace-scoped path resolver (zero React / Node imports).

export type StackRuntime = "js" | "python" | "go" | "rust" | "jvm" | "powershell" | "dotnet";

export interface StackFrame {
  readonly raw: string;
  readonly fn: string | null;
  readonly filePath: string | null;
  /** Verified workspace-relative POSIX path for safe jump-to-file, or `null` when outside / unresolvable. */
  readonly relPath: string | null;
  readonly line: number | null;
  readonly col: number | null;
  readonly internal: boolean;
  readonly codePreview?: string;
}

export interface ParsedStackTrace {
  readonly runtime: StackRuntime;
  readonly errorType: string | null;
  readonly errorMessage: string;
  readonly headerLine: string;
  readonly frames: readonly StackFrame[];
  readonly appFrameCount: number;
  readonly internalFrameCount: number;
  readonly preamble: string | null;
  readonly trailer: string | null;
  readonly truncated: boolean;
}

export interface ParseStackTraceOptions {
  /** Active workspace root (worktree path when present, otherwise project root path). */
  readonly workspaceRoot?: string | null;
  /** Relative or absolute working directory from the tool call (`item.arguments.cwd`). */
  readonly toolCwd?: string | null;
}

const MAX_SCAN_LINES = 2000;
const MAX_FRAMES = 120;

// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI terminal escape stripping.
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional ANSI OSC escape stripping.
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
// biome-ignore lint/suspicious/noControlCharactersInRegex: intentional single-character ESC stripping.
const ANSI_SINGLE_RE = /\x1b[@-Z\\-_]/g;

/** Removes ANSI escape codes and normalizes line endings to LF. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_OSC_RE, "").replace(ANSI_CSI_RE, "").replace(ANSI_SINGLE_RE, "").replace(/\r\n?/g, "\n");
}

function stripExtendedPrefix(raw: string): string {
  if (/^[\\/]{2}\?[\\/]unc[\\/]/i.test(raw)) return `//${raw.slice(8)}`;
  if (/^[\\/]{2}\?[\\/][a-z]:(?:[\\/]|$)/i.test(raw)) return raw.slice(4);
  return raw;
}

function decodeFileUrl(raw: string): string | null {
  if (!raw.toLowerCase().startsWith("file://")) return raw;
  let rest = raw.slice(7);
  if (rest.toLowerCase().startsWith("localhost/")) {
    rest = rest.slice(9);
  } else if (!rest.startsWith("/")) {
    // Reject remote UNC file://host/share URLs unless explicitly matched later.
    return null;
  }
  const qIdx = rest.search(/[?#]/);
  if (qIdx !== -1) rest = rest.slice(0, qIdx);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    // Keep undecoded characters if percent-encoding is malformed.
  }
  // Convert `/D:/path` to `D:/path`.
  if (/^\/[A-Za-z]:(?:\/|$)/.test(rest)) {
    return rest.slice(1);
  }
  return rest;
}

function isPseudoLocation(raw: string): boolean {
  const lower = raw.trim().toLowerCase();
  return (
    lower === "" ||
    lower.startsWith("<") ||
    lower === "native" ||
    lower === "eval" ||
    lower.startsWith("node:") ||
    lower.startsWith("bun:") ||
    lower.startsWith("deno:") ||
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("webpack-internal:") ||
    lower.startsWith("data:") ||
    lower.startsWith("wasm:") ||
    lower.startsWith("unknown")
  );
}

function stripQueryAndHash(raw: string): string {
  const idx = raw.search(/[?#]/);
  return idx === -1 ? raw : raw.slice(0, idx);
}

function normalizeAbsolute(
  raw: string,
): { readonly keyPrefix: string; readonly segments: string[]; readonly caseInsensitive: boolean } | null {
  const cleaned = stripExtendedPrefix(raw).replaceAll("\\", "/");
  const driveMatch = /^([A-Za-z]):\/(.*)$/.exec(cleaned);
  if (driveMatch !== null) {
    const drive = driveMatch[1]?.toLowerCase() ?? "";
    const body = driveMatch[2] ?? "";
    const parts = body.split("/");
    const stack: string[] = [];
    for (const seg of parts) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(seg);
    }
    return { keyPrefix: `${drive}:`, segments: stack, caseInsensitive: true };
  }
  if (cleaned.startsWith("//")) {
    return null;
  }
  if (cleaned.startsWith("/")) {
    const parts = cleaned.slice(1).split("/");
    const stack: string[] = [];
    for (const seg of parts) {
      if (seg === "" || seg === ".") continue;
      if (seg === "..") {
        if (stack.length > 0) stack.pop();
        continue;
      }
      stack.push(seg);
    }
    return { keyPrefix: "", segments: stack, caseInsensitive: false };
  }
  return null;
}

function relativeWithinAbsolute(rootRaw: string, targetRaw: string): string | null {
  const root = normalizeAbsolute(rootRaw);
  const target = normalizeAbsolute(targetRaw);
  if (root === null || target === null) return null;
  if (root.keyPrefix !== target.keyPrefix || root.caseInsensitive !== target.caseInsensitive) return null;
  if (target.segments.length <= root.segments.length) return null;
  for (let i = 0; i < root.segments.length; i += 1) {
    const a = root.segments[i] ?? "";
    const b = target.segments[i] ?? "";
    if (root.caseInsensitive ? a.toLowerCase() !== b.toLowerCase() : a !== b) return null;
  }
  const rel = target.segments.slice(root.segments.length).join("/");
  return rel === "" ? null : rel;
}

function collapseRelativeSegments(baseSegments: readonly string[], rawRel: string): string | null {
  if (rawRel.includes("\0") || rawRel.includes(":")) return null;
  const stack = [...baseSegments];
  for (const seg of rawRel.replaceAll("\\", "/").split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (stack.length === 0) return null;
      stack.pop();
      continue;
    }
    stack.push(seg);
  }
  return stack.length === 0 ? null : stack.join("/");
}

/**
 * Resolves a stack frame's raw file path to a safe workspace-relative POSIX path, or `null` if outside
 * the workspace boundary, pseudo-location, or ambiguous.
 */
export function resolveWorkspaceRelPath(
  rawPath: string,
  options?: ParseStackTraceOptions & { readonly allowBareFilename?: boolean },
): string | null {
  const trimmed = rawPath.trim().replace(/^["']|["']$/g, "");
  if (isPseudoLocation(trimmed)) return null;

  const decoded = decodeFileUrl(trimmed);
  if (decoded === null) return null;
  const clean = stripQueryAndHash(stripExtendedPrefix(decoded)).replaceAll("\\", "/").trim();
  if (clean === "" || isPseudoLocation(clean)) return null;

  // biome-ignore lint/suspicious/noControlCharactersInRegex: reject control characters in candidate paths.
  if (/[\x00-\x1f]/.test(clean)) return null;

  const root = options?.workspaceRoot?.trim() || null;
  const toolCwd = options?.toolCwd?.trim() || null;

  // Resolve absolute frame paths strictly inside workspaceRoot.
  if (/^[A-Za-z]:\//.test(clean) || clean.startsWith("/")) {
    if (root === null) return null;
    return relativeWithinAbsolute(root, clean);
  }

  // Reject bare filenames like `Bar.kt` in JVM stack traces where directory is omitted.
  if (options?.allowBareFilename === false && !clean.includes("/")) {
    return null;
  }

  // Determine optional base segments from `toolCwd`.
  let baseSegments: string[] = [];
  if (toolCwd !== null && toolCwd !== "" && toolCwd !== ".") {
    const cwdClean = stripExtendedPrefix(toolCwd).replaceAll("\\", "/");
    if (/^[A-Za-z]:\//.test(cwdClean) || cwdClean.startsWith("/")) {
      if (root === null) return null;
      const cwdRel = relativeWithinAbsolute(root, cwdClean);
      if (cwdRel !== null) {
        baseSegments = cwdRel.split("/");
      } else {
        const nr = normalizeAbsolute(root);
        const nc = normalizeAbsolute(cwdClean);
        const sameRoot =
          nr !== null &&
          nc !== null &&
          nr.keyPrefix === nc.keyPrefix &&
          nr.segments.length === nc.segments.length &&
          nr.segments.every((s, idx) =>
            nr.caseInsensitive ? s.toLowerCase() === (nc.segments[idx] ?? "").toLowerCase() : s === nc.segments[idx],
          );
        if (!sameRoot) return null;
      }
    } else {
      const collapsedCwd = collapseRelativeSegments([], cwdClean);
      if (collapsedCwd === null) return null;
      baseSegments = collapsedCwd.split("/");
    }
  }

  return collapseRelativeSegments(baseSegments, clean);
}

const INTERNAL_PATH_FRAGMENTS = [
  "/node_modules/",
  "/.pnpm/",
  "/site-packages/",
  "/dist-packages/",
  "/.venv/",
  "/venv/",
  "/.cargo/registry/",
  "/.cargo/git/",
  "/.rustup/",
  "/.gradle/caches/",
  "/go/pkg/mod/",
  "/usr/lib/",
  "/usr/local/lib/",
  "/lib/python",
  "/library/frameworks/python",
  "/program files/",
  "/windows/system32/",
  "/rustc/",
];

const INTERNAL_JVM_PREFIXES = [
  "java.",
  "javax.",
  "jdk.",
  "sun.",
  "kotlin.",
  "kotlinx.",
  "android.",
  "androidx.",
  "org.junit.",
  "org.gradle.",
  "worker.org.gradle.",
  "com.sun.",
];

const INTERNAL_DOTNET_PREFIXES = ["System.", "Microsoft.", "Xunit.", "NUnit."];

function isInternalFrame(runtime: StackRuntime, filePath: string | null, fn: string | null): boolean {
  const pathRaw = (filePath ?? "").replaceAll("\\", "/").toLowerCase();
  if (pathRaw === "" || isPseudoLocation(pathRaw)) return true;
  if (pathRaw.startsWith("node_modules/") || pathRaw.startsWith(".venv/") || pathRaw.startsWith("venv/")) {
    return true;
  }
  for (const frag of INTERNAL_PATH_FRAGMENTS) {
    if (pathRaw.includes(frag)) return true;
  }
  if (runtime === "js") {
    if (pathRaw.startsWith("internal/") || pathRaw.startsWith("node:")) return true;
  } else if (runtime === "python") {
    if (pathRaw.startsWith("<frozen ") || pathRaw.includes("/importlib/")) return true;
  } else if (runtime === "go") {
    if (pathRaw.includes("/src/runtime/") || pathRaw.includes("/src/testing/") || pathRaw.includes("/src/net/http/")) {
      return true;
    }
  } else if (runtime === "rust") {
    const f = (fn ?? "").trim();
    if (
      f.startsWith("std::") ||
      f.startsWith("core::") ||
      f.startsWith("alloc::") ||
      f.startsWith("rust_begin_unwind") ||
      f.startsWith("__rust_") ||
      f.startsWith("tokio::")
    ) {
      return true;
    }
  } else if (runtime === "jvm") {
    const f = (fn ?? "").trim();
    if (INTERNAL_JVM_PREFIXES.some((prefix) => f.startsWith(prefix))) return true;
  } else if (runtime === "dotnet") {
    const f = (fn ?? "").trim();
    if (INTERNAL_DOTNET_PREFIXES.some((prefix) => f.startsWith(prefix))) return true;
  }
  return false;
}

function parsePositiveInt(raw: string | undefined): number | null {
  if (raw === undefined || raw === "") return null;
  const n = Number.parseInt(raw, 10);
  return Number.isSafeInteger(n) && n > 0 ? n : null;
}

function splitErrorHeader(line: string): { readonly errorType: string | null; readonly errorMessage: string } {
  const trimmed = line.trim();
  const match =
    /^(?:Uncaught\s+)?([A-Za-z_$][A-Za-z0-9_$.]*(?:Error|Exception|Warning|Interrupt|Failure|Rejection|Fault|Panic)(?:\s*\[[A-Z0-9_]+\])?):\s*(.*)$/.exec(
      trimmed,
    );
  if (match !== null) {
    return {
      errorType: match[1]?.trim() ?? null,
      errorMessage: match[2]?.trim() ?? "",
    };
  }
  const panicMatch = /^(panic|fatal error):\s*(.*)$/i.exec(trimmed);
  if (panicMatch !== null) {
    return {
      errorType: panicMatch[1] ?? "panic",
      errorMessage: panicMatch[2]?.trim() ?? "",
    };
  }
  const simpleErrorOnly = /^(?:Uncaught\s+)?([A-Za-z_$][A-Za-z0-9_$.]*(?:Error|Exception|Failure|Rejection))$/.exec(
    trimmed,
  );
  if (simpleErrorOnly !== null) {
    return { errorType: simpleErrorOnly[1] ?? null, errorMessage: "" };
  }
  return { errorType: null, errorMessage: trimmed };
}

function isShellExitLine(line: string): boolean {
  return /^(?:Exit code -?\d+|Process terminated abnormally)\s*$/.test(line.trim());
}

function finalizeResult(
  runtime: StackRuntime,
  headerLine: string,
  errorType: string | null,
  errorMessage: string,
  frames: readonly StackFrame[],
  lines: readonly string[],
  blockStart: number,
  blockEndExclusive: number,
  truncated: boolean,
): ParsedStackTrace {
  let appFrameCount = 0;
  let internalFrameCount = 0;
  for (const frame of frames) {
    if (frame.internal) internalFrameCount += 1;
    else appFrameCount += 1;
  }
  const preambleRaw = lines.slice(0, blockStart).join("\n").trim();
  const trailerRaw = lines.slice(blockEndExclusive).join("\n").trim();
  return {
    runtime,
    errorType,
    errorMessage,
    headerLine: headerLine.trim(),
    frames,
    appFrameCount,
    internalFrameCount,
    preamble: preambleRaw === "" ? null : preambleRaw,
    trailer: trailerRaw === "" ? null : trailerRaw,
    truncated,
  };
}

function findPrecedingHeader(
  lines: readonly string[],
  firstFrameIdx: number,
): { readonly idx: number; readonly text: string } {
  for (let i = firstFrameIdx - 1; i >= Math.max(0, firstFrameIdx - 8); i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (line === "" || isShellExitLine(line)) continue;
    // Skip Node source-snippet / caret indicator lines such as `  throw new Error()` or `        ^`.
    if (/^[~^|]+$/.test(line)) continue;
    const split = splitErrorHeader(line);
    if (split.errorType !== null) return { idx: i, text: line };
  }
  for (let i = firstFrameIdx - 1; i >= Math.max(0, firstFrameIdx - 3); i -= 1) {
    const line = (lines[i] ?? "").trim();
    if (line !== "" && !isShellExitLine(line) && !/^[~^|]+$/.test(line)) {
      return { idx: i, text: line };
    }
  }
  return { idx: firstFrameIdx, text: lines[firstFrameIdx]?.trim() ?? "" };
}

// --- Python ---
const PY_FRAME_RE = /^\s*File "([^"]+)", line (\d+)(?:, in (.+))?\s*$/;

function tryParsePython(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  const startIdx = lines.findIndex((line) => line.trim() === "Traceback (most recent call last):");
  if (startIdx === -1) return null;
  const frames: StackFrame[] = [];
  let truncated = false;
  let cursor = startIdx + 1;
  while (cursor < lines.length) {
    const line = lines[cursor] ?? "";
    const match = PY_FRAME_RE.exec(line);
    if (match === null) {
      if (line.trim() === "" || /^\s*\[Previous line repeated/.test(line)) {
        cursor += 1;
        continue;
      }
      break;
    }
    const filePath = match[1] ?? "";
    const lineNum = parsePositiveInt(match[2]);
    const fn = match[3]?.trim() || null;
    let codePreview: string | undefined;
    const nextLine = lines[cursor + 1];
    if (nextLine !== undefined && /^\s{4,}\S/.test(nextLine) && !PY_FRAME_RE.test(nextLine)) {
      codePreview = nextLine.trim();
      cursor += 2;
      // Skip Python 3.11+ caret annotation line (`    ~~~^^^`).
      const caretLine = lines[cursor];
      if (caretLine !== undefined && /^\s*[~^]+(?:\s*[~^]+)*\s*$/.test(caretLine)) {
        cursor += 1;
      }
    } else {
      cursor += 1;
    }
    if (frames.length < MAX_FRAMES) {
      frames.push({
        raw: line,
        fn,
        filePath,
        relPath: resolveWorkspaceRelPath(filePath, opts),
        line: lineNum,
        col: null,
        internal: isInternalFrame("python", filePath, fn),
        ...(codePreview === undefined ? {} : { codePreview }),
      });
    } else {
      truncated = true;
    }
  }
  if (frames.length === 0) return null;
  const headerRaw = (lines[cursor] ?? "Traceback").trim();
  const headerEnd = cursor < lines.length && lines[cursor]?.trim() !== "" ? cursor + 1 : cursor;
  const { errorType, errorMessage } = splitErrorHeader(headerRaw);
  return finalizeResult(
    "python",
    headerRaw,
    errorType ?? (headerRaw.includes(":") ? headerRaw.slice(0, headerRaw.indexOf(":")).trim() : null),
    errorType !== null
      ? errorMessage
      : headerRaw.includes(":")
        ? headerRaw.slice(headerRaw.indexOf(":") + 1).trim()
        : headerRaw,
    frames,
    lines,
    startIdx,
    headerEnd,
    truncated,
  );
}

// --- Go ---
const GO_LOC_RE = /^\t([^\s:]+?\.go):(\d+)(?:\s+\+0x[0-9a-f]+)?\s*$/;

function tryParseGo(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  let startIdx = -1;
  let headerLine = "";
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    if (/^(?:panic|fatal error):/.test(trimmed) || /^goroutine \d+ \[.*\]:$/.test(trimmed)) {
      startIdx = i;
      headerLine = trimmed;
      break;
    }
  }
  if (startIdx === -1) return null;

  const frames: StackFrame[] = [];
  let truncated = false;
  let lastFrameEnd = startIdx + 1;
  for (let i = startIdx + 1; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const loc = GO_LOC_RE.exec(line);
    if (loc !== null) {
      const prev = (lines[i - 1] ?? "").trim();
      const fn = prev !== "" && !prev.startsWith("goroutine ") ? prev.replace(/\(.*\)$/, "") : null;
      const filePath = loc[1] ?? "";
      const lineNum = parsePositiveInt(loc[2]);
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: prev !== "" ? `${prev}\n${line}` : line,
          fn,
          filePath,
          relPath: resolveWorkspaceRelPath(filePath, opts),
          line: lineNum,
          col: null,
          internal: isInternalFrame("go", filePath, fn),
        });
      } else {
        truncated = true;
      }
      lastFrameEnd = i + 1;
    } else if (frames.length > 0 && line.trim() === "") {
      break;
    }
  }
  if (frames.length === 0) return null;
  const { errorType, errorMessage } = splitErrorHeader(headerLine);
  return finalizeResult("go", headerLine, errorType, errorMessage, frames, lines, startIdx, lastFrameEnd, truncated);
}

// --- Rust ---
const RUST_PANIC_NEW_RE = /^thread '([^']+)' panicked at (.+?):(\d+):(\d+):\s*$/;
const RUST_PANIC_OLD_RE = /^thread '([^']+)' panicked at '(.+)', (.+?):(\d+):(\d+)\s*$/;
const RUST_BT_FN_RE = /^\s*\d+:\s+(?:0x[0-9a-f]+\s+-\s+)?(.+?)\s*$/;
const RUST_BT_AT_RE = /^\s*at\s+(.+?):(\d+)(?::(\d+))?\s*$/;

function tryParseRust(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  let startIdx = -1;
  let panicMessage = "";
  let panicFile: string | null = null;
  let panicLine: number | null = null;
  let panicCol: number | null = null;
  let headerLine = "";
  let afterHeader = 0;

  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = (lines[i] ?? "").trim();
    const newMatch = RUST_PANIC_NEW_RE.exec(trimmed);
    if (newMatch !== null) {
      startIdx = i;
      panicFile = newMatch[2] ?? null;
      panicLine = parsePositiveInt(newMatch[3]);
      panicCol = parsePositiveInt(newMatch[4]);
      const msgLine = (lines[i + 1] ?? "").trim();
      panicMessage =
        msgLine !== "" && !msgLine.startsWith("note:") && !msgLine.startsWith("stack backtrace:") ? msgLine : trimmed;
      headerLine = panicMessage === trimmed ? trimmed : `${trimmed} ${panicMessage}`;
      afterHeader = panicMessage === trimmed ? i + 1 : i + 2;
      break;
    }
    const oldMatch = RUST_PANIC_OLD_RE.exec(trimmed);
    if (oldMatch !== null) {
      startIdx = i;
      panicMessage = oldMatch[2] ?? trimmed;
      panicFile = oldMatch[3] ?? null;
      panicLine = parsePositiveInt(oldMatch[4]);
      panicCol = parsePositiveInt(oldMatch[5]);
      headerLine = trimmed;
      afterHeader = i + 1;
      break;
    }
  }
  if (startIdx === -1) return null;

  const frames: StackFrame[] = [];
  let truncated = false;
  if (panicFile !== null) {
    frames.push({
      raw: lines[startIdx] ?? headerLine,
      fn: "panic",
      filePath: panicFile,
      relPath: resolveWorkspaceRelPath(panicFile, opts),
      line: panicLine,
      col: panicCol,
      internal: isInternalFrame("rust", panicFile, null),
    });
  }

  let endIdx = afterHeader;
  let inBacktrace = false;
  let pendingFn: string | null = null;
  for (let i = afterHeader; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const trimmed = line.trim();
    if (trimmed === "stack backtrace:") {
      inBacktrace = true;
      endIdx = i + 1;
      continue;
    }
    if (!inBacktrace) {
      if (trimmed.startsWith("note:")) {
        endIdx = i + 1;
        continue;
      }
      if (trimmed !== "") break;
      continue;
    }
    const atMatch = RUST_BT_AT_RE.exec(line);
    if (atMatch !== null) {
      const filePath = atMatch[1] ?? "";
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn: pendingFn,
          filePath,
          relPath: resolveWorkspaceRelPath(filePath, opts),
          line: parsePositiveInt(atMatch[2]),
          col: parsePositiveInt(atMatch[3]),
          internal: isInternalFrame("rust", filePath, pendingFn),
        });
      } else {
        truncated = true;
      }
      pendingFn = null;
      endIdx = i + 1;
      continue;
    }
    const fnMatch = RUST_BT_FN_RE.exec(line);
    if (fnMatch !== null) {
      pendingFn = fnMatch[1]?.trim() ?? null;
      endIdx = i + 1;
      continue;
    }
    if (trimmed.startsWith("note:")) {
      endIdx = i + 1;
      break;
    }
    if (trimmed === "") break;
  }

  if (frames.length === 0) return null;
  return finalizeResult("rust", headerLine, "panic", panicMessage, frames, lines, startIdx, endIdx, truncated);
}

// --- PowerShell ---
const PS_STACK_RE = /^\s*at\s+([^,]+),\s+(.+?):\s*line\s+(\d+)\s*$/i;
const PS_AT_RE = /^(?:At|所在位置)\s+(.+?):(\d+)\s+(?:char|字符):(\d+)\s*$/;

function tryParsePowerShell(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  const frames: StackFrame[] = [];
  let firstIdx = -1;
  let lastIdx = -1;
  let truncated = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const m1 = PS_STACK_RE.exec(line);
    if (m1 !== null) {
      if (firstIdx === -1) firstIdx = i;
      lastIdx = i + 1;
      const fn = m1[1]?.trim() || null;
      const rawFile = m1[2]?.trim() ?? "";
      const filePath = rawFile === "<No file>" ? null : rawFile;
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn,
          filePath,
          relPath: filePath === null ? null : resolveWorkspaceRelPath(filePath, opts),
          line: parsePositiveInt(m1[3]),
          col: null,
          internal: filePath === null || isInternalFrame("powershell", filePath, fn),
        });
      } else {
        truncated = true;
      }
      continue;
    }
    const m2 = PS_AT_RE.exec(line.trim());
    if (m2 !== null) {
      const rawFile = m2[1]?.trim() ?? "";
      if (rawFile === "line" || rawFile === "行") continue;
      if (firstIdx === -1) firstIdx = i;
      lastIdx = i + 1;
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn: null,
          filePath: rawFile,
          relPath: resolveWorkspaceRelPath(rawFile, opts),
          line: parsePositiveInt(m2[2]),
          col: parsePositiveInt(m2[3]),
          internal: isInternalFrame("powershell", rawFile, null),
        });
      } else {
        truncated = true;
      }
    }
  }
  if (frames.length === 0 || firstIdx === -1) return null;
  const header = findPrecedingHeader(lines, firstIdx);
  const { errorType, errorMessage } = splitErrorHeader(header.text);
  return finalizeResult(
    "powershell",
    header.text,
    errorType,
    errorMessage,
    frames,
    lines,
    Math.min(header.idx, firstIdx),
    lastIdx,
    truncated,
  );
}

// --- .NET / C# ---
const DOTNET_FRAME_RE = /^\s*at\s+([A-Za-z_][A-Za-z0-9_.+<>`[\], ]*\([^)]*\))\s+in\s+(.+?):line\s+(\d+)\s*$/;
const DOTNET_NOLOC_RE = /^\s*at\s+([A-Za-z_][A-Za-z0-9_.+<>`[\], ]*\.[A-Za-z0-9_<>`]+\([^)]*\))\s*$/;

function tryParseDotNet(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  const firstLocIdx = lines.findIndex((line) => DOTNET_FRAME_RE.test(line));
  if (firstLocIdx === -1) return null;
  let startIdx = firstLocIdx;
  while (startIdx > 0 && DOTNET_NOLOC_RE.test(lines[startIdx - 1] ?? "")) {
    startIdx -= 1;
  }
  const frames: StackFrame[] = [];
  let truncated = false;
  let endIdx = startIdx;
  for (let i = startIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const withLoc = DOTNET_FRAME_RE.exec(line);
    if (withLoc !== null) {
      const fn = withLoc[1]?.trim() || null;
      const filePath = withLoc[2]?.trim() ?? "";
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn,
          filePath,
          relPath: resolveWorkspaceRelPath(filePath, opts),
          line: parsePositiveInt(withLoc[3]),
          col: null,
          internal: isInternalFrame("dotnet", filePath, fn),
        });
      } else {
        truncated = true;
      }
      endIdx = i + 1;
      continue;
    }
    const noLoc = DOTNET_NOLOC_RE.exec(line);
    if (noLoc !== null) {
      const fn = noLoc[1]?.trim() || null;
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn,
          filePath: null,
          relPath: null,
          line: null,
          col: null,
          internal: true,
        });
      } else {
        truncated = true;
      }
      endIdx = i + 1;
      continue;
    }
    if (frames.length > 0) break;
  }
  if (frames.length === 0) return null;
  const header = findPrecedingHeader(lines, startIdx);
  const { errorType, errorMessage } = splitErrorHeader(header.text);
  return finalizeResult(
    "dotnet",
    header.text,
    errorType,
    errorMessage,
    frames,
    lines,
    Math.min(header.idx, startIdx),
    endIdx,
    truncated,
  );
}

// --- JVM (Java / Kotlin / Android) ---
const JVM_FRAME_RE =
  /^\s*at\s+(?:[A-Za-z0-9_.]+\/)?([A-Za-z0-9_$.]+\.[A-Za-z0-9_$<>]+)\(([^():/\\]+\.(?:java|kt|kts|scala|groovy))(?::(\d+))?\)\s*$/;
const JVM_NATIVE_RE =
  /^\s*at\s+(?:[A-Za-z0-9_.]+\/)?([A-Za-z0-9_$.]+\.[A-Za-z0-9_$<>]+)\((Native Method|Unknown Source)\)\s*$/;

function tryParseJvm(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  const firstIdx = lines.findIndex((line) => JVM_FRAME_RE.test(line));
  if (firstIdx === -1) return null;
  const frames: StackFrame[] = [];
  let truncated = false;
  let endIdx = firstIdx;
  for (let i = firstIdx; i < lines.length; i += 1) {
    const line = lines[i] ?? "";
    const m = JVM_FRAME_RE.exec(line);
    if (m !== null) {
      const fn = m[1]?.trim() || null;
      const filePath = m[2]?.trim() ?? "";
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn,
          filePath,
          relPath: resolveWorkspaceRelPath(filePath, { ...opts, allowBareFilename: false }),
          line: parsePositiveInt(m[3]),
          col: null,
          internal: isInternalFrame("jvm", filePath, fn),
        });
      } else {
        truncated = true;
      }
      endIdx = i + 1;
      continue;
    }
    const nat = JVM_NATIVE_RE.exec(line);
    if (nat !== null) {
      if (frames.length < MAX_FRAMES) {
        frames.push({
          raw: line,
          fn: nat[1]?.trim() || null,
          filePath: nat[2] ?? null,
          relPath: null,
          line: null,
          col: null,
          internal: true,
        });
      } else {
        truncated = true;
      }
      endIdx = i + 1;
      continue;
    }
    if (/^\s*\.\.\.\s+\d+\s+more\s*$/.test(line)) {
      endIdx = i + 1;
      continue;
    }
    if (frames.length > 0) break;
  }
  if (frames.length < 2) {
    const h = findPrecedingHeader(lines, firstIdx);
    if (splitErrorHeader(h.text).errorType === null) return null;
  }
  const header = findPrecedingHeader(lines, firstIdx);
  const { errorType, errorMessage } = splitErrorHeader(header.text);
  return finalizeResult(
    "jvm",
    header.text,
    errorType,
    errorMessage,
    frames,
    lines,
    Math.min(header.idx, firstIdx),
    endIdx,
    truncated,
  );
}

// --- JS / V8 / TypeScript / ESM ---
const JS_PAREN_FRAME_RE = /^\s*at\s+(?:async\s+)?([^\r\n()]+?)\s+\(([^\r\n()]+?):(\d+)(?::(\d+))?\)\s*$/;
const JS_PAREN_NOLOC_RE = /^\s*at\s+(?:async\s+)?([^\r\n()]+?)\s+\((<anonymous>|native|node:[^\r\n():]+)\)\s*$/;
const JS_BARE_FRAME_RE =
  /^\s*at\s+(?:async\s+)?((?:file:\/\/\/?|[A-Za-z]:[\\/]|\/|\.{1,2}[\\/]|node:|bun:|deno:|[^\s()]+[\\/])[^\r\n()]+?):(\d+)(?::(\d+))?\s*$/;

function matchJsFrame(line: string, opts?: ParseStackTraceOptions): StackFrame | null {
  const m1 = JS_PAREN_FRAME_RE.exec(line);
  if (m1 !== null) {
    const fn = m1[1]?.trim() || null;
    const rawFile = m1[2]?.trim() ?? "";
    return {
      raw: line,
      fn,
      filePath: rawFile,
      relPath: resolveWorkspaceRelPath(rawFile, opts),
      line: parsePositiveInt(m1[3]),
      col: parsePositiveInt(m1[4]),
      internal: isInternalFrame("js", rawFile, fn),
    };
  }
  const m2 = JS_PAREN_NOLOC_RE.exec(line);
  if (m2 !== null) {
    const fn = m2[1]?.trim() || null;
    const rawFile = m2[2]?.trim() ?? "";
    return {
      raw: line,
      fn,
      filePath: rawFile,
      relPath: null,
      line: null,
      col: null,
      internal: true,
    };
  }
  const m3 = JS_BARE_FRAME_RE.exec(line);
  if (m3 !== null) {
    const rawFile = m3[1]?.trim() ?? "";
    return {
      raw: line,
      fn: null,
      filePath: rawFile,
      relPath: resolveWorkspaceRelPath(rawFile, opts),
      line: parsePositiveInt(m3[2]),
      col: parsePositiveInt(m3[3]),
      internal: isInternalFrame("js", rawFile, null),
    };
  }
  return null;
}

function tryParseJs(lines: readonly string[], opts?: ParseStackTraceOptions): ParsedStackTrace | null {
  let firstIdx = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (matchJsFrame(lines[i] ?? "", opts) !== null) {
      firstIdx = i;
      break;
    }
  }
  if (firstIdx === -1) return null;

  const frames: StackFrame[] = [];
  let truncated = false;
  let endIdx = firstIdx;
  for (let i = firstIdx; i < lines.length; i += 1) {
    const frame = matchJsFrame(lines[i] ?? "", opts);
    if (frame !== null) {
      if (frames.length < MAX_FRAMES) frames.push(frame);
      else truncated = true;
      endIdx = i + 1;
      continue;
    }
    if (frames.length > 0) break;
  }

  const header = findPrecedingHeader(lines, firstIdx);
  const { errorType, errorMessage } = splitErrorHeader(header.text);
  // Anti-false-positive gate: a lone `at ...` frame requires a recognizable error header.
  if (frames.length < 2 && errorType === null) return null;
  return finalizeResult(
    "js",
    header.text,
    errorType,
    errorMessage,
    frames,
    lines,
    Math.min(header.idx, firstIdx),
    endIdx,
    truncated,
  );
}

/**
 * Parses a multi-runtime stack trace from tool output text, returning `null` for ordinary non-stack output.
 */
export function parseStackTrace(rawText: string, options?: ParseStackTraceOptions): ParsedStackTrace | null {
  if (rawText.trim() === "") return null;
  const normalized = stripAnsi(rawText);
  const allLines = normalized.split("\n");
  const linesTruncated = allLines.length > MAX_SCAN_LINES;
  const lines = linesTruncated ? allLines.slice(0, MAX_SCAN_LINES) : allLines;

  // Order matters: match specialized `at ...` syntaxes before generic V8/JS.
  const parsed =
    tryParsePython(lines, options) ??
    tryParseRust(lines, options) ??
    tryParseGo(lines, options) ??
    tryParsePowerShell(lines, options) ??
    tryParseDotNet(lines, options) ??
    tryParseJvm(lines, options) ??
    tryParseJs(lines, options);

  if (parsed === null) return null;
  return linesTruncated && !parsed.truncated ? { ...parsed, truncated: true } : parsed;
}
