// Pure output parsers for Tier 1 static analyzers (Biome rdjson/json, Oxlint, ESLint, Ruff, tsc, Cargo, Go, generic).

import { isAbsolute, relative, resolve } from "node:path";
import type { DiagnosticItem, DiagnosticSeverity } from "./protocol.ts";

export type RawDiagnostic = Omit<DiagnosticItem, "id" | "relPath">;

function normalizeSeverity(raw: string | number | undefined): DiagnosticSeverity {
  if (typeof raw === "number") {
    if (raw >= 2) return "error";
    if (raw === 1) return "warning";
    return "info";
  }
  const s = (raw ?? "").toLowerCase();
  if (s === "error" || s === "fatal" || s === "err") return "error";
  if (s === "warning" || s === "warn") return "warning";
  if (s === "hint" || s === "note") return "hint";
  return "info";
}

function toAbsAndRel(projectRoot: string, rawPath: string): { filePath: string; relPath: string } {
  const cleaned = rawPath.trim().replace(/^file:\/\//i, "");
  const abs = isAbsolute(cleaned) ? resolve(cleaned) : resolve(projectRoot, cleaned);
  const rel = relative(projectRoot, abs).replaceAll("\\", "/");
  return { filePath: abs, relPath: rel === "" ? cleaned.replaceAll("\\", "/") : rel };
}

/** Converts normalized raw items into deduplicated, sorted `DiagnosticItem[]`. */
export function finalizeDiagnostics(projectRoot: string, rawItems: readonly RawDiagnostic[]): DiagnosticItem[] {
  const seen = new Set<string>();
  const out: DiagnosticItem[] = [];

  for (const raw of rawItems) {
    const msg = raw.message.trim();
    if (msg === "") continue;
    const { filePath, relPath } = toAbsAndRel(projectRoot, raw.filePath);
    const line = Math.max(1, Math.trunc(raw.line));
    const col = raw.col !== undefined && Number.isFinite(raw.col) ? Math.max(1, Math.trunc(raw.col)) : undefined;
    const endLine =
      raw.endLine !== undefined && Number.isFinite(raw.endLine) ? Math.max(line, Math.trunc(raw.endLine)) : undefined;
    const endCol =
      raw.endCol !== undefined && Number.isFinite(raw.endCol) ? Math.max(1, Math.trunc(raw.endCol)) : undefined;
    const dedupKey = `${process.platform === "win32" ? relPath.toLowerCase() : relPath}|${line}|${col ?? 0}|${raw.severity}|${raw.code ?? ""}|${msg}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      id: `${raw.source}:${relPath}:${line}:${col ?? 1}:${out.length}`,
      filePath,
      relPath,
      ...(raw.stale ? { stale: true } : {}),
      line,
      ...(col !== undefined ? { col } : {}),
      ...(endLine !== undefined ? { endLine } : {}),
      ...(endCol !== undefined ? { endCol } : {}),
      severity: raw.severity,
      message: msg,
      source: raw.source,
      ...(raw.code !== undefined && raw.code !== "" ? { code: raw.code } : {}),
    });
  }

  const weight: Record<DiagnosticSeverity, number> = { error: 0, warning: 1, info: 2, hint: 3 };
  out.sort((a, b) => {
    const sw = weight[a.severity] - weight[b.severity];
    if (sw !== 0) return sw;
    const pc = a.relPath.localeCompare(b.relPath);
    if (pc !== 0) return pc;
    if (a.line !== b.line) return a.line - b.line;
    return (a.col ?? 0) - (b.col ?? 0);
  });
  return out;
}

/** Extracts the first JSON object or array from CLI stdout that may contain trailing/leading non-JSON lines. */
function extractJson<T>(text: string): T | null {
  const trimmed = text.trim();
  if (trimmed === "") return null;
  try {
    return JSON.parse(trimmed) as T;
  } catch {
    const startObj = trimmed.indexOf("{");
    const startArr = trimmed.indexOf("[");
    const start = startObj === -1 ? startArr : startArr === -1 ? startObj : Math.min(startObj, startArr);
    if (start === -1) return null;
    const endChar = trimmed[start] === "{" ? "}" : "]";
    const end = trimmed.lastIndexOf(endChar);
    if (end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1)) as T;
    } catch {
      return null;
    }
  }
}

/** A valid empty report is distinct from a missing or corrupt JSON payload. */
export function emptyReportIsValid(runner: string, output: string): boolean {
  if (runner === "biome" || runner === "oxlint") {
    const value = extractJson<{ diagnostics?: unknown }>(output);
    return Array.isArray(value?.diagnostics) && value.diagnostics.length === 0;
  }
  if (runner === "eslint" || runner === "ruff") {
    const value = extractJson<unknown[]>(output);
    return (
      Array.isArray(value) &&
      (runner === "ruff"
        ? value.length === 0
        : value.every(
            (item) =>
              Array.isArray((item as { messages?: unknown })?.messages) &&
              !(item as { messages: unknown[] }).messages.length,
          ))
    );
  }
  return true;
}

/** Parses `biome check --reporter=rdjson` output. */
export function parseBiomeRdjson(stdout: string, fileFallback?: string): RawDiagnostic[] {
  const parsed = extractJson<{
    diagnostics?: Array<{
      message?: string;
      severity?: string;
      code?: { value?: string };
      location?: {
        path?: string;
        range?: {
          start?: { line?: number; column?: number };
          end?: { line?: number; column?: number };
        };
      };
    }>;
  }>(stdout);
  if (parsed?.diagnostics === undefined) return [];

  const items: RawDiagnostic[] = [];
  for (const diag of parsed.diagnostics) {
    const filePath = diag.location?.path ?? fileFallback;
    if (typeof filePath !== "string" || filePath === "" || typeof diag.message !== "string") continue;
    const start = diag.location?.range?.start;
    const end = diag.location?.range?.end;
    items.push({
      filePath,
      line: start?.line ?? 1,
      ...(start?.column !== undefined ? { col: start.column } : {}),
      ...(end?.line !== undefined ? { endLine: end.line } : {}),
      ...(end?.column !== undefined ? { endCol: end.column } : {}),
      severity: normalizeSeverity(diag.severity),
      message: diag.message,
      source: "biome",
      ...(diag.code?.value !== undefined ? { code: diag.code.value } : {}),
    });
  }
  return items;
}

/** Parses `oxlint --format=json` output. */
export function parseOxlintJson(stdout: string): RawDiagnostic[] {
  const parsed = extractJson<{
    diagnostics?: Array<{
      message?: string;
      code?: string;
      severity?: string;
      filename?: string;
      labels?: Array<{ span?: { line?: number; column?: number } }>;
    }>;
  }>(stdout);
  if (parsed?.diagnostics === undefined) return [];

  const items: RawDiagnostic[] = [];
  for (const diag of parsed.diagnostics) {
    if (typeof diag.filename !== "string" || typeof diag.message !== "string") continue;
    const span = diag.labels?.[0]?.span;
    items.push({
      filePath: diag.filename,
      line: span?.line ?? 1,
      ...(span?.column !== undefined ? { col: span.column } : {}),
      severity: normalizeSeverity(diag.severity),
      message: diag.message,
      source: "oxlint",
      ...(diag.code !== undefined ? { code: diag.code } : {}),
    });
  }
  return items;
}

/** Parses `eslint --format=json` output. */
export function parseEslintJson(stdout: string): RawDiagnostic[] {
  const parsed =
    extractJson<
      Array<{
        filePath?: string;
        messages?: Array<{
          line?: number;
          column?: number;
          endLine?: number;
          endColumn?: number;
          severity?: number;
          message?: string;
          ruleId?: string | null;
        }>;
      }>
    >(stdout);
  if (!Array.isArray(parsed)) return [];

  const items: RawDiagnostic[] = [];
  for (const file of parsed) {
    if (typeof file.filePath !== "string" || !Array.isArray(file.messages)) continue;
    for (const msg of file.messages) {
      if (typeof msg.message !== "string") continue;
      items.push({
        filePath: file.filePath,
        line: msg.line ?? 1,
        ...(msg.column !== undefined ? { col: msg.column } : {}),
        ...(msg.endLine !== undefined ? { endLine: msg.endLine } : {}),
        ...(msg.endColumn !== undefined ? { endCol: msg.endColumn } : {}),
        severity: normalizeSeverity(msg.severity),
        message: msg.message,
        source: "eslint",
        ...(typeof msg.ruleId === "string" ? { code: msg.ruleId } : {}),
      });
    }
  }
  return items;
}

/** Parses `ruff check --output-format=json` output. */
export function parseRuffJson(stdout: string): RawDiagnostic[] {
  const parsed =
    extractJson<
      Array<{
        filename?: string;
        code?: string | null;
        message?: string;
        location?: { row?: number; column?: number };
        end_location?: { row?: number; column?: number };
      }>
    >(stdout);
  if (!Array.isArray(parsed)) return [];

  const items: RawDiagnostic[] = [];
  for (const diag of parsed) {
    if (typeof diag.filename !== "string" || typeof diag.message !== "string") continue;
    items.push({
      filePath: diag.filename,
      line: diag.location?.row ?? 1,
      ...(diag.location?.column !== undefined ? { col: diag.location.column } : {}),
      ...(diag.end_location?.row !== undefined ? { endLine: diag.end_location.row } : {}),
      ...(diag.end_location?.column !== undefined ? { endCol: diag.end_location.column } : {}),
      severity: "error",
      message: diag.message,
      source: "ruff",
      ...(typeof diag.code === "string" ? { code: diag.code } : {}),
    });
  }
  return items;
}

const TSC_LINE_RE = /^(.+?)\((\d+),(\d+)\):\s+(error|warning)\s+(TS\d+):\s+(.+)$/;

/** Parses `tsc --noEmit --pretty false` output. */
export function parseTscOutput(output: string): RawDiagnostic[] {
  const items: RawDiagnostic[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const match = TSC_LINE_RE.exec(rawLine.trim());
    if (match === null) continue;
    const [, filePath, lineStr, colStr, sev, code, message] = match;
    if (filePath === undefined || lineStr === undefined || colStr === undefined || message === undefined) continue;
    items.push({
      filePath,
      line: Number.parseInt(lineStr, 10),
      col: Number.parseInt(colStr, 10),
      severity: normalizeSeverity(sev),
      message,
      source: "tsc",
      ...(code !== undefined ? { code } : {}),
    });
  }
  return items;
}

/** Parses `cargo check --message-format=json` NDJSON output. */
export function parseCargoJson(stdout: string): RawDiagnostic[] {
  const items: RawDiagnostic[] = [];
  for (const line of stdout.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let parsed: {
      reason?: string;
      message?: {
        level?: string;
        message?: string;
        code?: { code?: string } | null;
        spans?: Array<{
          file_name?: string;
          line_start?: number;
          column_start?: number;
          line_end?: number;
          column_end?: number;
          is_primary?: boolean;
        }>;
      };
    };
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (parsed.reason !== "compiler-message" || parsed.message === undefined) continue;
    const primary = parsed.message.spans?.find((span) => span.is_primary) ?? parsed.message.spans?.[0];
    if (primary?.file_name === undefined || typeof parsed.message.message !== "string") continue;
    items.push({
      filePath: primary.file_name,
      line: primary.line_start ?? 1,
      ...(primary.column_start !== undefined ? { col: primary.column_start } : {}),
      ...(primary.line_end !== undefined ? { endLine: primary.line_end } : {}),
      ...(primary.column_end !== undefined ? { endCol: primary.column_end } : {}),
      severity: normalizeSeverity(parsed.message.level),
      message: parsed.message.message,
      source: "cargo",
      ...(typeof parsed.message.code?.code === "string" ? { code: parsed.message.code.code } : {}),
    });
  }
  return items;
}

const GO_LINE_RE = /^(.+?\.go):(\d+):(?:(\d+):)?\s+(.+)$/;

/** Parses `go vet ./...` text output. */
export function parseGoVetOutput(output: string): RawDiagnostic[] {
  const items: RawDiagnostic[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const match = GO_LINE_RE.exec(rawLine.trim());
    if (match === null) continue;
    const [, filePath, lineStr, colStr, message] = match;
    if (filePath === undefined || lineStr === undefined || message === undefined) continue;
    items.push({
      filePath,
      line: Number.parseInt(lineStr, 10),
      ...(colStr !== undefined ? { col: Number.parseInt(colStr, 10) } : {}),
      severity: "warning",
      message,
      source: "go",
    });
  }
  return items;
}

const GENERIC_COLON_RE =
  /^([A-Za-z]:[^:\n]+|[^:\n]+):(\d+)(?::(\d+))?:\s*(?:(error|warning|info|hint)\s*(?:\[([^\]]+)\])?:\s*)?(.+)$/i;

/** Parses generic `file(line,col): ...` or `file:line:col: ...` output from a user-defined custom diagnostic command. */
export function parseGenericOutput(output: string, source = "custom"): RawDiagnostic[] {
  const items: RawDiagnostic[] = [];
  for (const rawLine of output.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (trimmed === "") continue;
    const tscMatch = TSC_LINE_RE.exec(trimmed);
    if (tscMatch !== null) {
      const [, filePath, lineStr, colStr, sev, code, message] = tscMatch;
      if (filePath !== undefined && lineStr !== undefined && colStr !== undefined && message !== undefined) {
        items.push({
          filePath,
          line: Number.parseInt(lineStr, 10),
          col: Number.parseInt(colStr, 10),
          severity: normalizeSeverity(sev),
          message,
          source,
          ...(code !== undefined ? { code } : {}),
        });
        continue;
      }
    }
    const colonMatch = GENERIC_COLON_RE.exec(trimmed);
    if (colonMatch !== null) {
      const [, filePath, lineStr, colStr, sev, code, message] = colonMatch;
      if (filePath !== undefined && lineStr !== undefined && message !== undefined) {
        items.push({
          filePath,
          line: Number.parseInt(lineStr, 10),
          ...(colStr !== undefined ? { col: Number.parseInt(colStr, 10) } : {}),
          severity: sev !== undefined ? normalizeSeverity(sev) : "error",
          message,
          source,
          ...(code !== undefined ? { code } : {}),
        });
      }
    }
  }
  return items;
}
