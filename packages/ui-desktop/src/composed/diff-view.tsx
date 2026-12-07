// PR-style Unified & Side-by-Side Split DiffView with lazy Shiki highlighting, unified split horizontal scrollbars,
// anchor-aware Shift+Click range selection, WCAG AA contrast, and inline annotations.

import { Button } from "@sokami/ui-desktop/components/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useRootDark } from "@sokami/ui-desktop/hooks/use-root-dark";
import { type DiffColorTheme, type HighlightedSpan, highlightDiffLines } from "@sokami/ui-desktop/lib/diff-highlighter";
import {
  buildSplitRows,
  buildUnifiedRows,
  computeDiffGutterLayout,
  type DiffRowKind,
  type DiffViewHunk,
  detectDiffLanguage,
  formatHunkHeader,
  type SplitDiffCell,
  type SplitDiffRow,
} from "@sokami/ui-desktop/lib/diff-rows";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Plus } from "lucide-react";
import { Fragment, type MouseEvent, type ReactNode, useEffect, useMemo, useRef, useState } from "react";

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

function useDiffTheme(): DiffColorTheme {
  return useRootDark() ? "github-dark" : "github-light";
}

function renderCodeLine(
  content: string,
  tokens: ReadonlyMap<string, readonly HighlightedSpan[]> | null,
  theme: DiffColorTheme,
): ReactNode {
  if (content === "") return "\u00a0";
  const spans = tokens?.get(content);
  if (spans === undefined || spans.length === 0) return content;
  return spans.map((span, idx) => {
    const color = theme === "github-light" && span.color?.toLowerCase() === "#6e7781" ? "#57606a" : span.color;
    return (
      <span
        // biome-ignore lint/suspicious/noArrayIndexKey: token spans inside a static line are positional.
        key={idx}
        style={{
          ...(color !== undefined ? { color } : {}),
          ...(span.fontStyle !== undefined && (span.fontStyle & 1) !== 0 ? { fontStyle: "italic" } : {}),
          ...(span.fontStyle !== undefined && (span.fontStyle & 2) !== 0 ? { fontWeight: 600 } : {}),
          ...(span.fontStyle !== undefined && (span.fontStyle & 4) !== 0 ? { textDecoration: "underline" } : {}),
        }}
      >
        {span.content}
      </span>
    );
  });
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
  return "text-muted-foreground";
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

interface PreparedSplitRow {
  readonly rowKey: string;
  readonly leftCell: SplitDiffCell | null;
  readonly rightCell: SplitDiffCell | null;
  readonly leftTarget: DiffLineTarget | null;
  readonly rightTarget: DiffLineTarget | null;
  readonly afterLeft: ReactNode;
  readonly afterRight: ReactNode;
}

type SplitSegment =
  | { readonly kind: "rows"; readonly key: string; readonly rows: readonly PreparedSplitRow[] }
  | { readonly kind: "after"; readonly key: string; readonly content: ReactNode };

function segmentSplitRows(
  rows: readonly SplitDiffRow[],
  renderAfterLine: ((target: DiffLineTarget) => ReactNode) | undefined,
): readonly SplitSegment[] {
  const segments: SplitSegment[] = [];
  let bucket: PreparedSplitRow[] = [];
  const flush = (): void => {
    if (bucket.length === 0) return;
    segments.push({ kind: "rows", key: `rows:${bucket[0]?.rowKey ?? segments.length}`, rows: bucket });
    bucket = [];
  };
  for (const row of rows) {
    const leftCell = row.left;
    const rightCell = row.right;
    const leftTarget: DiffLineTarget | null =
      leftCell === null ? null : { side: "old", line: leftCell.line, content: leftCell.content, kind: leftCell.kind };
    const rightTarget: DiffLineTarget | null =
      rightCell === null
        ? null
        : { side: "new", line: rightCell.line, content: rightCell.content, kind: rightCell.kind };
    const afterLeft = leftTarget !== null ? renderAfterLine?.(leftTarget) : null;
    const afterRight = rightTarget !== null ? renderAfterLine?.(rightTarget) : null;
    const rowKey = `${leftCell?.line ?? "x"}:${leftCell?.kind ?? "n"}|${rightCell?.line ?? "x"}:${rightCell?.kind ?? "n"}`;
    bucket.push({ rowKey, leftCell, rightCell, leftTarget, rightTarget, afterLeft, afterRight });
    if (afterLeft !== null && afterLeft !== undefined) {
      flush();
      segments.push({ kind: "after", key: `after-l:${rowKey}`, content: afterLeft });
    }
    if (afterRight !== null && afterRight !== undefined) {
      flush();
      segments.push({ kind: "after", key: `after-r:${rowKey}`, content: afterRight });
    }
  }
  flush();
  return segments;
}

const LINE_BTN_CLASS =
  "block h-full w-full cursor-pointer px-1.5 text-right outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset";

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

  const gutter = useMemo(() => computeDiffGutterLayout(hunks), [hunks]);
  const unifiedColCount = (gutter.showOldLine ? 1 : 0) + (gutter.showNewLine ? 1 : 0) + 2;
  const oldColStyle = useMemo(
    () => ({
      width: `${gutter.oldColumnWidth}px`,
      minWidth: `${gutter.oldColumnWidth}px`,
      maxWidth: `${gutter.oldColumnWidth}px`,
    }),
    [gutter.oldColumnWidth],
  );
  const newColStyle = useMemo(
    () => ({
      width: `${gutter.newColumnWidth}px`,
      minWidth: `${gutter.newColumnWidth}px`,
      maxWidth: `${gutter.newColumnWidth}px`,
    }),
    [gutter.newColumnWidth],
  );
  const signColStyle = useMemo(
    () => ({
      width: `${gutter.signColumnWidth}px`,
      minWidth: `${gutter.signColumnWidth}px`,
      maxWidth: `${gutter.signColumnWidth}px`,
    }),
    [gutter.signColumnWidth],
  );
  const splitSignColStyle = useMemo(
    () => ({
      width: `${gutter.splitSignColumnWidth}px`,
      minWidth: `${gutter.splitSignColumnWidth}px`,
      maxWidth: `${gutter.splitSignColumnWidth}px`,
    }),
    [gutter.splitSignColumnWidth],
  );

  // Lookup maps `${side}:${line}` -> content and hunk index so Shift+Click stays safely within one hunk.
  const { lineLookup, lineHunkIndex } = useMemo(() => {
    const lookup = new Map<string, string>();
    const hunkMap = new Map<string, number>();
    for (let idx = 0; idx < prepared.length; idx += 1) {
      const item = prepared[idx];
      if (item === undefined) continue;
      for (const row of item.unified) {
        if (row.oldLine !== null) {
          lookup.set(`old:${row.oldLine}`, row.content);
          hunkMap.set(`old:${row.oldLine}`, idx);
        }
        if (row.newLine !== null) {
          lookup.set(`new:${row.newLine}`, row.content);
          hunkMap.set(`new:${row.newLine}`, idx);
        }
      }
    }
    return { lineLookup: lookup, lineHunkIndex: hunkMap };
  }, [prepared]);

  // Track independent anchor line so Shift+Click range selection can shrink as well as expand.
  const anchorRef = useRef<{ readonly side: DiffSide; readonly line: number } | null>(null);
  const splitSectionRef = useRef<HTMLElement | null>(null);
  const splitSyncingRef = useRef<DiffSide | null>(null);

  const handleSplitPaneScroll = (side: DiffSide, source: HTMLDivElement): void => {
    if (splitSyncingRef.current === side) return;
    const container = splitSectionRef.current;
    if (container === null) return;
    const targetLeft = source.scrollLeft;
    splitSyncingRef.current = side;
    const panes = container.querySelectorAll<HTMLDivElement>(`[data-split-pane="${side}"]`);
    for (const pane of panes) {
      if (pane !== source && pane.scrollLeft !== targetLeft) {
        pane.scrollLeft = targetLeft;
      }
    }
    requestAnimationFrame(() => {
      if (splitSyncingRef.current === side) splitSyncingRef.current = null;
    });
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: reset selection anchor when diff target or hunks change.
  useEffect(() => {
    anchorRef.current = null;
  }, [filePath, hunks]);

  useEffect(() => {
    if (selectedRange === null || selectedRange === undefined) {
      anchorRef.current = null;
      return;
    }
    const anchor = anchorRef.current;
    if (
      anchor !== null &&
      (anchor.side !== selectedRange.side ||
        anchor.line < selectedRange.startLine ||
        anchor.line > selectedRange.endLine)
    ) {
      anchorRef.current = null;
    }
  }, [selectedRange]);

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
    const anchor =
      selectedRange === null || selectedRange === undefined
        ? null
        : (anchorRef.current ?? { side: selectedRange.side, line: selectedRange.startLine });
    if (shiftKey && anchor !== null && anchor.side === target.side) {
      const anchorHunk = lineHunkIndex.get(`${anchor.side}:${anchor.line}`);
      const targetHunk = lineHunkIndex.get(`${target.side}:${target.line}`);
      // Keep range selections inside a single hunk so hidden gap lines between hunks are never silently omitted.
      if (anchorHunk !== undefined && anchorHunk === targetHunk) {
        const startLine = Math.min(anchor.line, target.line);
        const endLine = Math.max(anchor.line, target.line);
        onSelectRange({
          side: target.side,
          startLine,
          endLine,
          lines: collectLinesInRange(lineLookup, target.side, startLine, endLine),
        });
        return;
      }
    }
    anchorRef.current = { side: target.side, line: target.line };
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
    anchorRef.current = { side: target.side, line: target.line };
    onSelectRange?.(selection);
    onAddComment(selection);
  };

  const codeCellClass = wrap ? "whitespace-pre-wrap wrap-break-word" : "whitespace-pre";
  const tableAriaLabel = filePath !== undefined && filePath !== "" ? filePath : undefined;

  const renderHunkHeaderBar = (hunkIndex: number, group: (typeof prepared)[number]) => (
    <div className="sticky left-0 flex w-[100cqi] max-w-full items-center justify-between gap-2 px-3 py-1">
      <span className="min-w-0 truncate font-mono">{group.header}</span>
      {renderHunkHeaderActions !== undefined ? (
        <div className="flex shrink-0 items-center gap-1">{renderHunkHeaderActions(hunkIndex, group.hunk)}</div>
      ) : null}
    </div>
  );

  const renderHunkHeaderRow = (hunkIndex: number, group: (typeof prepared)[number], colSpan: number) => (
    <tr className="border-y border-border/70 bg-diff-hunk first:border-t-0">
      <td colSpan={colSpan} className="p-0 text-xs text-muted-foreground select-none">
        {renderHunkHeaderBar(hunkIndex, group)}
      </td>
    </tr>
  );

  const renderAfterLineRow = (content: ReactNode, colSpan: number) =>
    content !== null && content !== undefined ? (
      <tr className="border-y border-border/70 bg-muted/30">
        <td colSpan={colSpan} className="p-0">
          <div className="sticky left-0 w-[100cqi] max-w-full">{content}</div>
        </td>
      </tr>
    ) : null;

  const renderAddCommentButton = (target: DiffLineTarget) => {
    const btn = (
      <Button
        type="button"
        variant="secondary"
        size="icon-xs"
        aria-label={addCommentLabel ?? `${target.side === "old" ? "-" : "+"}${target.line}`}
        className="pointer-events-none absolute top-0.5 left-1/2 z-[5] size-4 -translate-x-1/2 rounded-sm p-0 opacity-0 shadow-xs transition-opacity after:absolute after:-inset-1 after:content-[''] group-hover/diff-row:pointer-events-auto group-hover/diff-row:opacity-100 focus-visible:pointer-events-auto focus-visible:opacity-100"
        onClick={(event) => {
          event.stopPropagation();
          triggerComment(target);
        }}
      >
        <Plus className="size-3" />
      </Button>
    );
    if (addCommentLabel === undefined || addCommentLabel === "") return btn;
    return (
      <Tooltip>
        <TooltipTrigger render={btn} />
        <TooltipContent>{addCommentLabel}</TooltipContent>
      </Tooltip>
    );
  };

  const renderWrappedSplitCells = (
    side: DiffSide,
    cell: SplitDiffCell | null,
    target: DiffLineTarget | null,
    selected: boolean,
  ) => {
    const isOld = side === "old";
    const showComment = onAddComment !== undefined && target !== null && (!isOld || cell?.kind === "del");
    const signChar = isOld ? (cell?.kind === "del" ? "−" : " ") : cell?.kind === "add" ? "+" : " ";
    const signColor = isOld
      ? cell?.kind === "del"
        ? "text-destructive"
        : "text-muted-foreground"
      : cell?.kind === "add"
        ? "text-success"
        : "text-muted-foreground";
    return (
      <>
        <td
          className={cn(
            "border-r border-border/50 p-0 align-top text-right text-xs tabular-nums select-none",
            cell === null ? "bg-muted/35" : gutterBgClass(cell.kind, selected),
          )}
        >
          {onSelectRange !== undefined && target !== null ? (
            <button
              type="button"
              aria-label={`${isOld ? "−" : "+"}${target.line}`}
              aria-pressed={selected}
              className={LINE_BTN_CLASS}
              onClick={(event) => handleLineClick(event, target)}
            >
              {cell?.line ?? "\u00a0"}
            </button>
          ) : (
            <span className="block px-1.5">{cell?.line ?? ""}</span>
          )}
        </td>
        <td
          className={cn(
            "relative px-0.5 align-top text-center select-none",
            cell === null ? "bg-muted/35" : cn(rowBgClass(cell.kind, selected), signColor),
          )}
        >
          {showComment ? renderAddCommentButton(target) : null}
          <span aria-hidden="true">{signChar}</span>
        </td>
        <td
          className={cn(
            isOld && "border-r border-border/70",
            "pr-2.5 pl-1 align-top whitespace-pre-wrap wrap-break-word select-text",
            cell === null ? "bg-muted/35" : rowBgClass(cell.kind, selected),
          )}
        >
          {cell === null ? "\u00a0" : renderCodeLine(cell.content, tokens, theme)}
        </td>
      </>
    );
  };

  /** Renders one side of a non-wrapped split hunk run with ONE unified horizontal scrollbar and pinned line gutters. */
  const renderUnifiedScrollSplitSide = (side: DiffSide, rows: readonly PreparedSplitRow[]) => {
    const isOld = side === "old";
    const lineColStyle = isOld ? oldColStyle : newColStyle;
    const signOffset = `${isOld ? gutter.oldColumnWidth : gutter.newColumnWidth}px`;
    return (
      <div
        data-split-pane={side}
        onScroll={(event) => handleSplitPaneScroll(side, event.currentTarget)}
        className={cn("@container min-w-0 overflow-x-auto overflow-y-hidden", isOld && "border-r border-border/70")}
      >
        <div className="w-max min-w-full">
          {rows.map((row) => {
            const cell = isOld ? row.leftCell : row.rightCell;
            const target = isOld ? row.leftTarget : row.rightTarget;
            const selected = target !== null && isLineSelected(selectedRange, side, target.line);
            const showComment = onAddComment !== undefined && target !== null && (!isOld || cell?.kind === "del");
            const signChar = isOld ? (cell?.kind === "del" ? "−" : " ") : cell?.kind === "add" ? "+" : " ";
            const signColor = isOld
              ? cell?.kind === "del"
                ? "text-destructive"
                : "text-muted-foreground"
              : cell?.kind === "add"
                ? "text-success"
                : "text-muted-foreground";
            const bg = cell === null ? "bg-muted/35" : rowBgClass(cell.kind, selected);
            const gutterBg = cell === null ? "bg-muted/35" : gutterBgClass(cell.kind, selected);
            return (
              <div
                key={`${side}:${row.rowKey}`}
                data-diff-kind={cell?.kind ?? "empty"}
                data-selected={selected || undefined}
                className={cn("group/diff-row flex h-5 min-w-full items-stretch leading-5", bg)}
              >
                <div
                  style={lineColStyle}
                  className={cn(
                    "shrink-0 border-r border-border/50 bg-background text-right text-xs leading-5 tabular-nums select-none @[220px]:sticky @[220px]:left-0 @[220px]:z-[5]",
                  )}
                >
                  <div className={cn("size-full", gutterBg)}>
                    {onSelectRange !== undefined && target !== null ? (
                      <button
                        type="button"
                        aria-label={`${isOld ? "−" : "+"}${target.line}`}
                        aria-pressed={selected}
                        className={LINE_BTN_CLASS}
                        onClick={(event) => handleLineClick(event, target)}
                      >
                        {cell?.line ?? "\u00a0"}
                      </button>
                    ) : (
                      <span className="block px-1.5">{cell?.line ?? ""}</span>
                    )}
                  </div>
                </div>
                <div
                  style={{ ...splitSignColStyle, left: signOffset }}
                  className="shrink-0 bg-background text-center leading-5 select-none @[220px]:sticky @[220px]:z-[5]"
                >
                  <div className={cn("relative size-full px-0.5", bg, signColor)}>
                    {showComment ? renderAddCommentButton(target) : null}
                    <span aria-hidden="true">{signChar}</span>
                  </div>
                </div>
                <div className="min-w-0 flex-1 pr-3 pl-1 leading-5 whitespace-pre select-text">
                  {cell === null ? "\u00a0" : renderCodeLine(cell.content, tokens, theme)}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  return (
    <div
      data-slot="diff-view"
      data-view-mode={viewMode}
      dir="ltr"
      className={cn(
        "@container min-w-0 overflow-auto rounded-lg border border-border bg-background font-mono text-code leading-5",
        className,
      )}
    >
      {viewMode === "unified" ? (
        <table
          aria-label={tableAriaLabel}
          data-gutter-cols={gutter.showOldLine && gutter.showNewLine ? "dual" : "single"}
          className={cn("w-full border-collapse", wrap && "table-fixed")}
        >
          <colgroup>
            {gutter.showOldLine ? <col style={{ width: `${gutter.oldColumnWidth}px` }} /> : null}
            {gutter.showNewLine ? <col style={{ width: `${gutter.newColumnWidth}px` }} /> : null}
            <col style={{ width: `${gutter.signColumnWidth}px` }} />
            <col />
          </colgroup>
          <tbody>
            {prepared.map((group, hunkIndex) => (
              <Fragment
                key={`${group.hunk.oldStart}:${group.hunk.oldLines}:${group.hunk.newStart}:${group.hunk.newLines}`}
              >
                {renderHunkHeaderRow(hunkIndex, group, unifiedColCount)}

                {group.unified.map((row) => {
                  const oldTarget: DiffLineTarget | null =
                    row.oldLine === null
                      ? null
                      : { side: "old", line: row.oldLine, content: row.content, kind: row.kind };
                  const newTarget: DiffLineTarget | null =
                    row.newLine === null
                      ? null
                      : { side: "new", line: row.newLine, content: row.content, kind: row.kind };
                  const oldSelected = oldTarget !== null && isLineSelected(selectedRange, "old", oldTarget.line);
                  const newSelected = newTarget !== null && isLineSelected(selectedRange, "new", newTarget.line);
                  const target: DiffLineTarget | null =
                    row.kind === "del" ? oldTarget : oldSelected && !newSelected ? oldTarget : (newTarget ?? oldTarget);
                  const selected = oldSelected || newSelected;
                  const afterOld = oldTarget !== null ? renderAfterLine?.(oldTarget) : null;
                  const afterNew = newTarget !== null ? renderAfterLine?.(newTarget) : null;
                  const sign = row.kind === "add" ? "+" : row.kind === "del" ? "−" : " ";
                  const rowKey = `${row.kind}:${row.oldLine ?? "x"}:${row.newLine ?? "x"}`;
                  const oldIsInteractiveButton =
                    onSelectRange !== undefined && oldTarget !== null && (row.kind === "del" || !gutter.showNewLine);
                  const newIsInteractiveButton = onSelectRange !== undefined && newTarget !== null;

                  return (
                    <Fragment key={rowKey}>
                      <tr
                        data-diff-kind={row.kind}
                        data-selected={selected || undefined}
                        className={cn("group/diff-row", rowBgClass(row.kind, selected))}
                      >
                        {gutter.showOldLine ? (
                          <td
                            style={oldColStyle}
                            className={cn(
                              "p-0 align-top text-right text-xs whitespace-nowrap tabular-nums select-none",
                              !gutter.showNewLine && "border-r border-border/50",
                              gutterBgClass(row.kind, selected),
                            )}
                          >
                            {oldIsInteractiveButton && oldTarget !== null ? (
                              <button
                                type="button"
                                aria-label={`−${oldTarget.line}`}
                                aria-pressed={oldSelected}
                                className={LINE_BTN_CLASS}
                                onClick={(event) => handleLineClick(event, oldTarget)}
                              >
                                {row.oldLine}
                              </button>
                            ) : onSelectRange !== undefined && oldTarget !== null ? (
                              // biome-ignore lint/a11y/useKeyWithClickEvents: paired new-line cell provides the single keyboard focus stop per context row.
                              // biome-ignore lint/a11y/noStaticElementInteractions: pointer convenience mirrored by the focusable new-line button.
                              <span
                                className="block cursor-pointer px-1.5"
                                onClick={(event) => handleLineClick(event, oldTarget)}
                              >
                                {row.oldLine}
                              </span>
                            ) : (
                              <span className="block px-1.5">{row.oldLine ?? ""}</span>
                            )}
                          </td>
                        ) : null}
                        {gutter.showNewLine ? (
                          <td
                            style={newColStyle}
                            className={cn(
                              "border-r border-border/50 p-0 align-top text-right text-xs whitespace-nowrap tabular-nums select-none",
                              gutterBgClass(row.kind, selected),
                            )}
                          >
                            {newIsInteractiveButton && newTarget !== null ? (
                              <button
                                type="button"
                                aria-label={`+${newTarget.line}`}
                                aria-pressed={newSelected}
                                className={LINE_BTN_CLASS}
                                onClick={(event) => handleLineClick(event, newTarget)}
                              >
                                {row.newLine}
                              </button>
                            ) : (
                              <span className="block px-1.5">{row.newLine ?? ""}</span>
                            )}
                          </td>
                        ) : null}
                        <td
                          style={signColStyle}
                          className={cn(
                            "relative px-0.5 align-top text-center whitespace-nowrap select-none",
                            row.kind === "add"
                              ? "text-success"
                              : row.kind === "del"
                                ? "text-destructive"
                                : "text-muted-foreground",
                          )}
                        >
                          {onAddComment !== undefined && target !== null ? renderAddCommentButton(target) : null}
                          <span aria-hidden="true">{sign}</span>
                        </td>
                        <td className={cn(!wrap && "w-full", "pr-3 pl-1 align-top select-text", codeCellClass)}>
                          {renderCodeLine(row.content, tokens, theme)}
                        </td>
                      </tr>
                      {renderAfterLineRow(afterOld, unifiedColCount)}
                      {renderAfterLineRow(afterNew, unifiedColCount)}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : wrap ? (
        <table aria-label={tableAriaLabel} className="w-full table-fixed border-collapse">
          <colgroup>
            <col style={{ width: `${gutter.oldColumnWidth}px` }} />
            <col style={{ width: `${gutter.splitSignColumnWidth}px` }} />
            <col style={{ width: `calc(50% - ${gutter.oldColumnWidth + gutter.splitSignColumnWidth}px)` }} />
            <col style={{ width: `${gutter.newColumnWidth}px` }} />
            <col style={{ width: `${gutter.splitSignColumnWidth}px` }} />
            <col style={{ width: `calc(50% - ${gutter.newColumnWidth + gutter.splitSignColumnWidth}px)` }} />
          </colgroup>
          <tbody>
            {prepared.map((group, hunkIndex) => (
              <Fragment
                key={`${group.hunk.oldStart}:${group.hunk.oldLines}:${group.hunk.newStart}:${group.hunk.newLines}`}
              >
                {renderHunkHeaderRow(hunkIndex, group, 6)}

                {group.split.map((row) => {
                  const leftCell = row.left;
                  const rightCell = row.right;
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
                  const rowKey = `${leftCell?.line ?? "x"}:${leftCell?.kind ?? "n"}|${rightCell?.line ?? "x"}:${rightCell?.kind ?? "n"}`;

                  return (
                    <Fragment key={rowKey}>
                      <tr className="group/diff-row">
                        {renderWrappedSplitCells("old", leftCell, leftTarget, leftSelected)}
                        {renderWrappedSplitCells("new", rightCell, rightTarget, rightSelected)}
                      </tr>
                      {renderAfterLineRow(leftTarget !== null ? renderAfterLine?.(leftTarget) : null, 6)}
                      {renderAfterLineRow(rightTarget !== null ? renderAfterLine?.(rightTarget) : null, 6)}
                    </Fragment>
                  );
                })}
              </Fragment>
            ))}
          </tbody>
        </table>
      ) : (
        <section ref={splitSectionRef} aria-label={tableAriaLabel} className="min-w-0">
          {prepared.map((group, hunkIndex) => {
            const segments = segmentSplitRows(group.split, renderAfterLine);
            return (
              <div key={`${group.hunk.oldStart}:${group.hunk.oldLines}:${group.hunk.newStart}:${group.hunk.newLines}`}>
                <div
                  className={cn(
                    "border-y border-border/70 bg-diff-hunk text-xs text-muted-foreground select-none",
                    hunkIndex === 0 && "border-t-0",
                  )}
                >
                  {renderHunkHeaderBar(hunkIndex, group)}
                </div>
                {segments.map((segment) =>
                  segment.kind === "after" ? (
                    <div key={segment.key} className="border-y border-border/70 bg-muted/30">
                      <div className="sticky left-0 w-[100cqi] max-w-full">{segment.content}</div>
                    </div>
                  ) : (
                    <div key={segment.key} className="grid grid-cols-2">
                      {renderUnifiedScrollSplitSide("old", segment.rows)}
                      {renderUnifiedScrollSplitSide("new", segment.rows)}
                    </div>
                  ),
                )}
              </div>
            );
          })}
        </section>
      )}
    </div>
  );
}
