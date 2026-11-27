// PR-style Unified & Side-by-Side Split DiffView with lazy Shiki highlighting, line selection, and inline annotations.

import { Button } from "@sokami/ui-desktop/components/button";
import { type DiffColorTheme, type HighlightedSpan, highlightDiffLines } from "@sokami/ui-desktop/lib/diff-highlighter";
import {
  buildSplitRows,
  buildUnifiedRows,
  type DiffRowKind,
  type DiffViewHunk,
  detectDiffLanguage,
  formatHunkHeader,
  type SplitDiffCell,
} from "@sokami/ui-desktop/lib/diff-rows";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Plus } from "lucide-react";
import { Fragment, type MouseEvent, type ReactNode, useEffect, useMemo, useState } from "react";

export type { DiffViewHunk };

export type DiffViewMode = "unified" | "split";
export type DiffSide = "old" | "new";

export interface DiffLineTarget {
  readonly side: DiffSide;
  readonly line: number;
  readonly content: string;
  readonly kind: DiffRowKind;
}

export interface DiffLineSelection {
  readonly side: DiffSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly lines: readonly string[];
}

export interface DiffViewProps {
  readonly hunks: readonly DiffViewHunk[];
  readonly viewMode: DiffViewMode;
  readonly wrap?: boolean;
  /** Used to infer syntax highlighting language when `language` is omitted. */
  readonly filePath?: string;
  readonly selectedRange?: DiffLineSelection | null;
  readonly onSelectRange?: (selection: DiffLineSelection | null) => void;
  readonly onAddComment?: (selection: DiffLineSelection) => void;
  /** Localized accessible label for the hover `+` inline comment trigger. */
  readonly addCommentLabel?: string;
  /** Optional inline content rendered right below a diff line (e.g. PR review comment composer / saved notes). */
  readonly renderAfterLine?: (target: DiffLineTarget) => ReactNode;
  /** Optional controls rendered on the right edge of each hunk header (e.g. Git stage/unstage hunk buttons). */
  readonly renderHunkHeaderActions?: (hunkIndex: number, hunk: DiffViewHunk) => ReactNode;
  readonly className?: string;
}

function readDomTheme(): DiffColorTheme {
  if (typeof document === "undefined") return "github-light";
  return document.documentElement.classList.contains("dark") ? "github-dark" : "github-light";
}

function useDiffTheme(): DiffColorTheme {
  const [theme, setTheme] = useState<DiffColorTheme>(readDomTheme);
  useEffect(() => {
    if (typeof document === "undefined") return;
    const sync = (): void => setTheme(readDomTheme());
    sync();
    const observer = new MutationObserver(sync);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
    return () => observer.disconnect();
  }, []);
  return theme;
}

function renderCodeLine(content: string, tokens: ReadonlyMap<string, readonly HighlightedSpan[]> | null): ReactNode {
  if (content === "") return "\u00a0";
  const spans = tokens?.get(content);
  if (spans === undefined || spans.length === 0) return content;
  return spans.map((span, idx) => (
    <span
      // biome-ignore lint/suspicious/noArrayIndexKey: token spans inside a static line are positional.
      key={idx}
      style={{
        ...(span.color !== undefined ? { color: span.color } : {}),
        ...(span.fontStyle !== undefined && (span.fontStyle & 1) !== 0 ? { fontStyle: "italic" } : {}),
        ...(span.fontStyle !== undefined && (span.fontStyle & 2) !== 0 ? { fontWeight: 600 } : {}),
        ...(span.fontStyle !== undefined && (span.fontStyle & 4) !== 0 ? { textDecoration: "underline" } : {}),
      }}
    >
      {span.content}
    </span>
  ));
}

function isLineSelected(selected: DiffLineSelection | null | undefined, side: DiffSide, line: number | null): boolean {
  if (selected === null || selected === undefined || line === null) return false;
  return selected.side === side && line >= selected.startLine && line <= selected.endLine;
}

function rowBgClass(kind: DiffRowKind, selected: boolean): string {
  if (selected) return "bg-diff-select";
  if (kind === "add") return "bg-diff-add";
  if (kind === "del") return "bg-diff-del";
  return "";
}

function gutterBgClass(kind: DiffRowKind, selected: boolean): string {
  if (selected) return "bg-diff-select text-foreground";
  if (kind === "add") return "bg-diff-add-gutter text-success";
  if (kind === "del") return "bg-diff-del-gutter text-destructive";
  return "text-muted-foreground/75";
}

/** Collects every line string inside `[startLine, endLine]` on one side across all hunks for quoting. */
function collectLinesInRange(
  sideMap: ReadonlyMap<string, string>,
  side: DiffSide,
  startLine: number,
  endLine: number,
): string[] {
  const out: string[] = [];
  for (let n = startLine; n <= endLine; n += 1) {
    const content = sideMap.get(`${side}:${n}`);
    if (content !== undefined) out.push(content);
  }
  return out;
}

export function DiffView({
  hunks,
  viewMode,
  wrap = false,
  filePath,
  selectedRange,
  onSelectRange,
  onAddComment,
  addCommentLabel,
  renderAfterLine,
  renderHunkHeaderActions,
  className,
}: DiffViewProps) {
  const theme = useDiffTheme();
  const lang = useMemo(() => detectDiffLanguage(filePath), [filePath]);

  const prepared = useMemo(
    () =>
      hunks.map((hunk) => ({
        hunk,
        header: formatHunkHeader(hunk),
        unified: buildUnifiedRows(hunk),
        split: buildSplitRows(hunk),
      })),
    [hunks],
  );

  // Lookup map `${side}:${line}` -> line content so Shift+Click range selections carry exact source snippets.
  const lineLookup = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of prepared) {
      for (const row of item.unified) {
        if (row.oldLine !== null) map.set(`old:${row.oldLine}`, row.content);
        if (row.newLine !== null) map.set(`new:${row.newLine}`, row.content);
      }
    }
    return map;
  }, [prepared]);

  const uniqueLines = useMemo(() => {
    const set = new Set<string>();
    for (const item of prepared) {
      for (const row of item.unified) {
        if (row.content !== "") set.add(row.content);
      }
    }
    return Array.from(set);
  }, [prepared]);

  const [tokens, setTokens] = useState<ReadonlyMap<string, readonly HighlightedSpan[]> | null>(null);

  useEffect(() => {
    if (lang === null || uniqueLines.length === 0) {
      setTokens(null);
      return;
    }
    let cancelled = false;
    void highlightDiffLines(uniqueLines, lang, theme).then((map) => {
      if (!cancelled) setTokens(map);
    });
    return () => {
      cancelled = true;
    };
  }, [lang, theme, uniqueLines]);

  const handleLineSelect = (target: DiffLineTarget, shiftKey: boolean): void => {
    if (onSelectRange === undefined) return;
    if (shiftKey && selectedRange !== null && selectedRange !== undefined && selectedRange.side === target.side) {
      const startLine = Math.min(selectedRange.startLine, target.line);
      const endLine = Math.max(selectedRange.endLine, target.line);
      onSelectRange({
        side: target.side,
        startLine,
        endLine,
        lines: collectLinesInRange(lineLookup, target.side, startLine, endLine),
      });
      return;
    }
    onSelectRange({
      side: target.side,
      startLine: target.line,
      endLine: target.line,
      lines: [target.content],
    });
  };

  const handleLineClick = (event: MouseEvent, target: DiffLineTarget): void => {
    handleLineSelect(target, event.shiftKey);
  };

  const triggerComment = (target: DiffLineTarget): void => {
    if (onAddComment === undefined) return;
    if (
      isLineSelected(selectedRange, target.side, target.line) &&
      selectedRange !== null &&
      selectedRange !== undefined
    ) {
      onAddComment(selectedRange);
      return;
    }
    const selection: DiffLineSelection = {
      side: target.side,
      startLine: target.line,
      endLine: target.line,
      lines: [target.content],
    };
    onSelectRange?.(selection);
    onAddComment(selection);
  };

  const codeCellClass = wrap ? "whitespace-pre-wrap break-all" : "whitespace-pre";

  return (
    <div
      data-slot="diff-view"
      data-view-mode={viewMode}
      dir="ltr"
      className={cn(
        "min-w-0 overflow-auto rounded-lg border border-border bg-background font-mono text-[12.5px] leading-[1.55]",
        className,
      )}
    >
      {viewMode === "unified" ? (
        <table className={cn("w-full border-collapse", wrap ? "table-fixed" : "min-w-max")}>
          <colgroup>
            <col className="w-11" />
            <col className="w-11" />
            <col className="w-7" />
            <col />
          </colgroup>
          <tbody>
            {prepared.map((group, hunkIndex) => (
              <Fragment
                key={`${group.hunk.oldStart}:${group.hunk.oldLines}:${group.hunk.newStart}:${group.hunk.newLines}`}
              >
                <tr className="border-y border-border/70 bg-diff-hunk first:border-t-0">
                  <td colSpan={4} className="px-3 py-1 text-[11.5px] text-muted-foreground select-none">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono">{group.header}</span>
                      {renderHunkHeaderActions !== undefined ? (
                        <div className="flex shrink-0 items-center gap-1">
                          {renderHunkHeaderActions(hunkIndex, group.hunk)}
                        </div>
                      ) : null}
                    </div>
                  </td>
                </tr>

                {group.unified.map((row) => {
                  const targetSide: DiffSide = row.kind === "del" ? "old" : "new";
                  const targetLine = targetSide === "old" ? row.oldLine : row.newLine;
                  const target: DiffLineTarget | null =
                    targetLine === null
                      ? null
                      : { side: targetSide, line: targetLine, content: row.content, kind: row.kind };
                  const selected = target !== null && isLineSelected(selectedRange, target.side, target.line);
                  const after = target !== null ? renderAfterLine?.(target) : null;
                  const sign = row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
                  const rowKey = `${row.kind}:${row.oldLine ?? "x"}:${row.newLine ?? "x"}`;

                  return (
                    <Fragment key={rowKey}>
                      <tr
                        data-diff-kind={row.kind}
                        data-selected={selected || undefined}
                        className={cn("group/diff-row", rowBgClass(row.kind, selected))}
                      >
                        <td
                          className={cn(
                            "p-0 text-right text-[11px] tabular-nums select-none align-top",
                            gutterBgClass(row.kind, selected),
                          )}
                        >
                          {onSelectRange !== undefined && target !== null ? (
                            <button
                              type="button"
                              className="block w-full cursor-pointer px-1.5 text-right outline-none focus-visible:underline"
                              onClick={(event) => handleLineClick(event, target)}
                            >
                              {row.oldLine ?? "\u00a0"}
                            </button>
                          ) : (
                            <span className="block px-1.5">{row.oldLine ?? ""}</span>
                          )}
                        </td>
                        <td
                          className={cn(
                            "border-r border-border/50 p-0 text-right text-[11px] tabular-nums select-none align-top",
                            gutterBgClass(row.kind, selected),
                          )}
                        >
                          {onSelectRange !== undefined && target !== null ? (
                            <button
                              type="button"
                              className="block w-full cursor-pointer px-1.5 text-right outline-none focus-visible:underline"
                              onClick={(event) => handleLineClick(event, target)}
                            >
                              {row.newLine ?? "\u00a0"}
                            </button>
                          ) : (
                            <span className="block px-1.5">{row.newLine ?? ""}</span>
                          )}
                        </td>
                        <td
                          className={cn(
                            "relative px-1 text-center select-none align-top",
                            row.kind === "add"
                              ? "text-success"
                              : row.kind === "del"
                                ? "text-destructive"
                                : "text-muted-foreground/50",
                          )}
                        >
                          {onAddComment !== undefined && target !== null ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="icon-xs"
                              aria-label={addCommentLabel ?? "+"}
                              title={addCommentLabel}
                              className="absolute top-0.5 left-1 size-4.5 rounded-sm p-0 opacity-0 shadow-xs transition-opacity group-hover/diff-row:opacity-100 focus-visible:opacity-100"
                              onClick={(event) => {
                                event.stopPropagation();
                                triggerComment(target);
                              }}
                            >
                              <Plus className="size-3" />
                            </Button>
                          ) : null}
                          <span>{sign}</span>
                        </td>
                        <td className={cn("pr-3 pl-1 align-top select-text", codeCellClass)}>
                          {renderCodeLine(row.content, tokens)}
                        </td>
                      </tr>
                      {after !== null && after !== undefined ? (
                        <tr className="border-y border-border/70 bg-muted/30">
                          <td colSpan={4} className="p-0">
                            <div className="sticky left-0 max-w-full">{after}</div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : (
        <table className={cn("w-full border-collapse table-fixed", !wrap && "min-w-[600px]")}>
          <colgroup>
            <col className="w-10" />
            <col className="w-5" />
            <col className="w-[calc(50%-60px)]" />
            <col className="w-10" />
            <col className="w-5" />
            <col className="w-[calc(50%-60px)]" />
          </colgroup>
          <tbody>
            {prepared.map((group, hunkIndex) => (
              <Fragment
                key={`${group.hunk.oldStart}:${group.hunk.oldLines}:${group.hunk.newStart}:${group.hunk.newLines}`}
              >
                <tr className="border-y border-border/70 bg-diff-hunk first:border-t-0">
                  <td colSpan={6} className="px-3 py-1 text-[11.5px] text-muted-foreground select-none">
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate font-mono">{group.header}</span>
                      {renderHunkHeaderActions !== undefined ? (
                        <div className="flex shrink-0 items-center gap-1">
                          {renderHunkHeaderActions(hunkIndex, group.hunk)}
                        </div>
                      ) : null}
                    </div>
                  </td>
                </tr>

                {group.split.map((row) => {
                  const leftCell: SplitDiffCell | null = row.left;
                  const rightCell: SplitDiffCell | null = row.right;
                  const leftTarget: DiffLineTarget | null =
                    leftCell === null
                      ? null
                      : { side: "old", line: leftCell.line, content: leftCell.content, kind: leftCell.kind };
                  const rightTarget: DiffLineTarget | null =
                    rightCell === null
                      ? null
                      : { side: "new", line: rightCell.line, content: rightCell.content, kind: rightCell.kind };

                  const leftSelected = leftTarget !== null && isLineSelected(selectedRange, "old", leftTarget.line);
                  const rightSelected = rightTarget !== null && isLineSelected(selectedRange, "new", rightTarget.line);

                  const afterLeft = leftTarget !== null ? renderAfterLine?.(leftTarget) : null;
                  const afterRight =
                    rightTarget !== null && (leftCell === null || rightCell?.kind !== "context" || afterLeft === null)
                      ? renderAfterLine?.(rightTarget)
                      : null;
                  const rowKey = `${leftCell?.line ?? "x"}:${leftCell?.kind ?? "n"}|${rightCell?.line ?? "x"}:${rightCell?.kind ?? "n"}`;

                  return (
                    <Fragment key={rowKey}>
                      <tr className="group/diff-row">
                        {/* Left (old) pane */}
                        <td
                          className={cn(
                            "p-0 text-right text-[11px] tabular-nums select-none align-top",
                            leftCell === null ? "bg-muted/35" : gutterBgClass(leftCell.kind, leftSelected),
                          )}
                        >
                          {onSelectRange !== undefined && leftTarget !== null ? (
                            <button
                              type="button"
                              className="block w-full cursor-pointer px-1.5 text-right outline-none focus-visible:underline"
                              onClick={(event) => handleLineClick(event, leftTarget)}
                            >
                              {leftCell?.line ?? "\u00a0"}
                            </button>
                          ) : (
                            <span className="block px-1.5">{leftCell?.line ?? ""}</span>
                          )}
                        </td>
                        <td
                          className={cn(
                            "relative px-0.5 text-center select-none align-top",
                            leftCell === null
                              ? "bg-muted/35"
                              : cn(
                                  rowBgClass(leftCell.kind, leftSelected),
                                  leftCell.kind === "del" ? "text-destructive" : "text-muted-foreground/50",
                                ),
                          )}
                        >
                          {onAddComment !== undefined && leftTarget !== null && leftCell?.kind === "del" ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="icon-xs"
                              aria-label={addCommentLabel ?? "+"}
                              title={addCommentLabel}
                              className="absolute top-0.5 left-0.5 size-4.5 rounded-sm p-0 opacity-0 shadow-xs transition-opacity group-hover/diff-row:opacity-100 focus-visible:opacity-100"
                              onClick={(event) => {
                                event.stopPropagation();
                                triggerComment(leftTarget);
                              }}
                            >
                              <Plus className="size-3" />
                            </Button>
                          ) : null}
                          <span>{leftCell?.kind === "del" ? "−" : " "}</span>
                        </td>
                        <td
                          className={cn(
                            "border-r border-border/70 pr-2.5 pl-1 align-top select-text",
                            wrap ? "whitespace-pre-wrap break-all" : "overflow-x-auto whitespace-pre",
                            leftCell === null ? "bg-muted/35" : rowBgClass(leftCell.kind, leftSelected),
                          )}
                        >
                          <div className={cn(!wrap && "overflow-x-auto [scrollbar-width:none]")}>
                            {leftCell === null ? "\u00a0" : renderCodeLine(leftCell.content, tokens)}
                          </div>
                        </td>

                        {/* Right (new) pane */}
                        <td
                          className={cn(
                            "p-0 text-right text-[11px] tabular-nums select-none align-top",
                            rightCell === null ? "bg-muted/35" : gutterBgClass(rightCell.kind, rightSelected),
                          )}
                        >
                          {onSelectRange !== undefined && rightTarget !== null ? (
                            <button
                              type="button"
                              className="block w-full cursor-pointer px-1.5 text-right outline-none focus-visible:underline"
                              onClick={(event) => handleLineClick(event, rightTarget)}
                            >
                              {rightCell?.line ?? "\u00a0"}
                            </button>
                          ) : (
                            <span className="block px-1.5">{rightCell?.line ?? ""}</span>
                          )}
                        </td>
                        <td
                          className={cn(
                            "relative px-0.5 text-center select-none align-top",
                            rightCell === null
                              ? "bg-muted/35"
                              : cn(
                                  rowBgClass(rightCell.kind, rightSelected),
                                  rightCell.kind === "add" ? "text-success" : "text-muted-foreground/50",
                                ),
                          )}
                        >
                          {onAddComment !== undefined && rightTarget !== null ? (
                            <Button
                              type="button"
                              variant="secondary"
                              size="icon-xs"
                              aria-label={addCommentLabel ?? "+"}
                              title={addCommentLabel}
                              className="absolute top-0.5 left-0.5 size-4.5 rounded-sm p-0 opacity-0 shadow-xs transition-opacity group-hover/diff-row:opacity-100 focus-visible:opacity-100"
                              onClick={(event) => {
                                event.stopPropagation();
                                triggerComment(rightTarget);
                              }}
                            >
                              <Plus className="size-3" />
                            </Button>
                          ) : null}
                          <span>{rightCell?.kind === "add" ? "+" : " "}</span>
                        </td>
                        <td
                          className={cn(
                            "pr-2.5 pl-1 align-top select-text",
                            wrap ? "whitespace-pre-wrap break-all" : "overflow-x-auto whitespace-pre",
                            rightCell === null ? "bg-muted/35" : rowBgClass(rightCell.kind, rightSelected),
                          )}
                        >
                          <div className={cn(!wrap && "overflow-x-auto [scrollbar-width:none]")}>
                            {rightCell === null ? "\u00a0" : renderCodeLine(rightCell.content, tokens)}
                          </div>
                        </td>
                      </tr>

                      {afterLeft !== null && afterLeft !== undefined ? (
                        <tr className="border-y border-border/70 bg-muted/30">
                          <td colSpan={6} className="p-0">
                            <div className="sticky left-0 max-w-full">{afterLeft}</div>
                          </td>
                        </tr>
                      ) : null}
                      {afterRight !== null && afterRight !== undefined ? (
                        <tr className="border-y border-border/70 bg-muted/30">
                          <td colSpan={6} className="p-0">
                            <div className="sticky left-0 max-w-full">{afterRight}</div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
