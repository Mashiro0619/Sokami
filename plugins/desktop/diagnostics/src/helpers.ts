// Pure helpers for `@sokami/desktop-diagnostics`: mapping to editor markers, filtering, and composer quotes.

import type { ComposerQuote } from "@sokami/desktop-composer";
import type { FileDiagnosticItem } from "@sokami/desktop-files";
import type { DiagnosticItem, DiagnosticSeverity } from "@sokami/host-diagnostics/protocol";

export type DiagnosticFilterMode = "all" | "error" | "warning";

/** Converts Host `DiagnosticItem[]` into `FileDiagnosticItem[]` consumed by `ctx.files` (tree badges + CM6 lint). */
export function toFileDiagnostics(items: readonly DiagnosticItem[]): FileDiagnosticItem[] {
  return items.map((item) => ({
    filePath: item.filePath,
    relPath: item.relPath,
    line: item.line,
    ...(item.col !== undefined ? { col: item.col } : {}),
    ...(item.endLine !== undefined ? { endLine: item.endLine } : {}),
    ...(item.endCol !== undefined ? { endCol: item.endCol } : {}),
    severity: item.severity,
    message: item.message,
    source: item.source,
    ...(item.code !== undefined ? { code: item.code } : {}),
  }));
}

/** Filters diagnostics by severity tab and case-insensitive search query. */
export function filterDiagnostics(
  items: readonly DiagnosticItem[],
  mode: DiagnosticFilterMode,
  query: string,
): DiagnosticItem[] {
  const needle = query.trim().toLowerCase();
  return items.filter((item) => {
    if (mode === "error" && item.severity !== "error") return false;
    if (mode === "warning" && item.severity !== "warning") return false;
    if (needle === "") return true;
    return (
      item.relPath.toLowerCase().includes(needle) ||
      item.message.toLowerCase().includes(needle) ||
      item.source.toLowerCase().includes(needle) ||
      (item.code?.toLowerCase().includes(needle) ?? false)
    );
  });
}

function severityTag(severity: DiagnosticSeverity): string {
  return severity.toUpperCase();
}

/** Builds a self-contained `ComposerQuote` chip for sending one diagnostic to the AI for fixing. */
export function buildDiagnosticQuote(item: DiagnosticItem): ComposerQuote {
  const loc = item.col !== undefined ? `${item.relPath}:${item.line}:${item.col}` : `${item.relPath}:${item.line}`;
  const tag = item.code !== undefined ? `[${item.source}/${item.code}]` : `[${item.source}]`;
  const markdown = [
    `> 诊断问题 \`${loc}\` (${severityTag(item.severity)} ${tag})`,
    `> ${item.message}`,
    "",
    "请帮我定位并修复该诊断问题。",
  ].join("\n");

  return {
    id: `diag:${item.relPath}:${item.line}:${item.col ?? 0}:${item.code ?? item.source}`,
    kind: "diagnostic",
    label: loc,
    detail: item.message.slice(0, 64),
    markdown,
    filePath: item.filePath,
    startLine: item.line,
    endLine: item.endLine ?? item.line,
  };
}

/** Builds a batch `ComposerQuote` chip containing up to 20 error diagnostics from the project. */
export function buildBatchDiagnosticsQuote(items: readonly DiagnosticItem[], label?: string): ComposerQuote {
  const errors = items.filter((item) => item.severity === "error");
  const list = (errors.length > 0 ? errors : items).slice(0, 20);
  const lines = list.map((item) => {
    const loc = item.col !== undefined ? `${item.relPath}:${item.line}:${item.col}` : `${item.relPath}:${item.line}`;
    const tag = item.code !== undefined ? `[${item.source}/${item.code}]` : `[${item.source}]`;
    return `- \`${loc}\` ${tag}: ${item.message}`;
  });
  const extra = errors.length > list.length ? `\n（其余 ${errors.length - list.length} 条错误已省略）` : "";
  const markdown = `> 项目诊断错误（共 ${list.length} 项）\n${lines.join("\n")}${extra}\n\n请帮我逐一修复以上代码错误。`;

  return {
    id: "diag:batch-errors",
    kind: "diagnostic",
    label: label ?? `${list.length} diagnostics`,
    detail: list[0]?.relPath ?? "",
    markdown,
  };
}
