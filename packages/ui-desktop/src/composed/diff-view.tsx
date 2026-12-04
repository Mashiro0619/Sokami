// PR-style Unified & Side-by-Side Split DiffView with lazy Shiki highlighting, line selection, and inline annotations.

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
} from "@sokami/ui-desktop/lib/diff-rows";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Plus } from "lucide-react";
import { Fragment, type MouseEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";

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

  const rootRef = useRef<HTMLDivElement>(null);
  const syncingScrollRef = useRef<{ old: boolean; new: boolean }>({ old: false, new: false });
  const syncSplitColumnScroll = useCallback((side: DiffSide, source: HTMLDivElement): void => {
    if (syncingScrollRef.current[side]) return;
    const root = rootRef.current;
    if (root === null) return;
    syncingScrollRef.current[side] = true;
    const left = source.scrollLeft;
    const nodes = root.querySelectorAll<HTMLDivElement>(`[data-split-scroll="${side}"]`);
    for (const node of nodes) {
      if (node !== source && node.scrollLeft !== left) {
        node.scrollLeft = left;
      }
    }
    syncingScrollRef.current[side] = false;
  }, []);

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
      const anchorHunk = lineHunkIndex.get(`${selectedRange.side}:${selectedRange.startLine}`);
      const targetHunk = lineHunkIndex.get(`${target.side}:${target.line}`);
      // Keep range selections inside a single hunk so hidden gap lines between hunks are never silently omitted.
      if (anchorHunk !== undefined && anchorHunk === targetHunk) {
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
      ref={rootRef}
      data-slot="diff-view"
      data-view-mode={viewMode}
      dir="ltr"
      className={cn(
        "@container min-w-0 overflow-auto rounded-lg border border-border bg-background font-mono text-code leading-[1.55]",
        className,
      )}
    >
      {viewMode === "unified" ? (
        <table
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
                <tr className="border-y border-border/70 bg-diff-hunk first:border-t-0">
                  <td colSpan={unifiedColCount} className="p-0 text-xs text-muted-foreground select-none">
                    <div className="sticky left-0 flex w-[100cqi] max-w-full items-center justify-between gap-2 px-3 py-1">
                      <span className="min-w-0 truncate font-mono">{group.header}</span>
                      {renderHunkHeaderActions !== undefined ? (
                        <div className="flex shrink-0 items-center gap-1">
                          {renderHunkHeaderActions(hunkIndex, group.hunk)}
                        </div>
                      ) : null}
                    </div>
                  </td>
                </tr>

                {group.unified.map((row) => {
                  const oldTarget: DiffLineTarget | null =
                    row.oldLine === null
                      ? null
                      : { side: "old", line: row.oldLine, content: row.content, kind: row.kind };
                  const newTarget: DiffLineTarget | null =
                    row.newLine === null
                      ? null
                      : { side: "new", line: row.newLine, content: row.content, kind: row.kind };
                  const target: DiffLineTarget | null = row.kind === "del" ? oldTarget : (newTarget ?? oldTarget);
                  const selected =
                    (oldTarget !== null && isLineSelected(selectedRange, "old", oldTarget.line)) ||
                    (newTarget !== null && isLineSelected(selectedRange, "new", newTarget.line));
                  const afterPrimary = target !== null ? renderAfterLine?.(target) : null;
                  const afterOld =
                    oldTarget !== null && oldTarget !== target && afterPrimary == null
                      ? renderAfterLine?.(oldTarget)
                      : null;
                  const after = afterPrimary ?? afterOld;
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
                              "whitespace-nowrap p-0 text-right text-xs tabular-nums select-none align-top",
                              !gutter.showNewLine && "border-r border-border/50",
                              gutterBgClass(row.kind, selected),
                            )}
                          >
                            {oldIsInteractiveButton && oldTarget !== null ? (
                              <button
                                type="button"
                                className="block w-full cursor-pointer px-1.5 text-right outline-none focus-visible:underline"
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
                              "whitespace-nowrap border-r border-border/50 p-0 text-right text-xs tabular-nums select-none align-top",
                              gutterBgClass(row.kind, selected),
                            )}
                          >
                            {newIsInteractiveButton && newTarget !== null ? (
                              <button
                                type="button"
                                className="block w-full cursor-pointer px-1.5 text-right outline-none focus-visible:underline"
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
                            "relative whitespace-nowrap px-0.5 text-center select-none align-top",
                            row.kind === "add"
                              ? "text-success"
                              : row.kind === "del"
                                ? "text-destructive"
                                : "text-muted-foreground/50",
                          )}
                        >
                          {onAddComment !== undefined && target !== null ? (
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="icon-xs"
                                    aria-label={addCommentLabel ?? "+"}
                                    className="absolute top-px left-1/2 size-4 -translate-x-1/2 rounded-sm p-0 opacity-0 shadow-xs transition-opacity group-hover/diff-row:opacity-100 focus-visible:opacity-100"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      triggerComment(target);
                                    }}
                                  />
                                }
                              >
                                <Plus className="size-3" />
                              </TooltipTrigger>
                              {addCommentLabel ? <TooltipContent>{addCommentLabel}</TooltipContent> : null}
                            </Tooltip>
                          ) : null}
                          <span>{sign}</span>
                        </td>
                        <td className={cn(!wrap && "w-full", "pr-3 pl-1 align-top select-text", codeCellClass)}>
                          {renderCodeLine(row.content, tokens)}
                        </td>
                      </tr>
                      {after !== null && after !== undefined ? (
                        <tr className="border-y border-border/70 bg-muted/30">
                          <td colSpan={unifiedColCount} className="p-0">
                            <div className="sticky left-0 w-[100cqi] max-w-full">{after}</div>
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
                <tr className="border-y border-border/70 bg-diff-hunk first:border-t-0">
                  <td colSpan={6} className="p-0 text-xs text-muted-foreground select-none">
                    <div className="sticky left-0 flex w-[100cqi] max-w-full items-center justify-between gap-2 px-3 py-1">
                      <span className="min-w-0 truncate font-mono">{group.header}</span>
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
                    rightTarget !== null && (leftCell === null || rightCell?.kind !== "context" || afterLeft == null)
                      ? renderAfterLine?.(rightTarget)
                      : null;
                  const rowKey = `${leftCell?.line ?? "x"}:${leftCell?.kind ?? "n"}|${rightCell?.line ?? "x"}:${rightCell?.kind ?? "n"}`;

                  return (
                    <Fragment key={rowKey}>
                      <tr className="group/diff-row">
                        {/* Left (old) pane */}
                        <td
                          className={cn(
                            "border-r border-border/50 p-0 text-right text-xs tabular-nums select-none align-top",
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
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="icon-xs"
                                    aria-label={addCommentLabel ?? "+"}
                                    className="absolute top-px left-1/2 size-4 -translate-x-1/2 rounded-sm p-0 opacity-0 shadow-xs transition-opacity group-hover/diff-row:opacity-100 focus-visible:opacity-100"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      triggerComment(leftTarget);
                                    }}
                                  />
                                }
                              >
                                <Plus className="size-3" />
                              </TooltipTrigger>
                              {addCommentLabel ? <TooltipContent>{addCommentLabel}</TooltipContent> : null}
                            </Tooltip>
                          ) : null}
                          <span>{leftCell?.kind === "del" ? "−" : " "}</span>
                        </td>
                        <td
                          className={cn(
                            "border-r border-border/70 pr-2.5 pl-1 align-top select-text",
                            wrap ? "whitespace-pre-wrap break-all" : "overflow-hidden whitespace-pre",
                            leftCell === null ? "bg-muted/35" : rowBgClass(leftCell.kind, leftSelected),
                          )}
                        >
                          <div
                            data-split-scroll={!wrap ? "old" : undefined}
                            onScroll={!wrap ? (event) => syncSplitColumnScroll("old", event.currentTarget) : undefined}
                            className={cn(!wrap && "overflow-x-auto [scrollbar-width:thin]")}
                          >
                            {leftCell === null ? "\u00a0" : renderCodeLine(leftCell.content, tokens)}
                          </div>
                        </td>

                        {/* Right (new) pane */}
                        <td
                          className={cn(
                            "border-r border-border/50 p-0 text-right text-xs tabular-nums select-none align-top",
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
                            <Tooltip>
                              <TooltipTrigger
                                render={
                                  <Button
                                    type="button"
                                    variant="secondary"
                                    size="icon-xs"
                                    aria-label={addCommentLabel ?? "+"}
                                    className="absolute top-px left-1/2 size-4 -translate-x-1/2 rounded-sm p-0 opacity-0 shadow-xs transition-opacity group-hover/diff-row:opacity-100 focus-visible:opacity-100"
                                    onClick={(event) => {
                                      event.stopPropagation();
                                      triggerComment(rightTarget);
                                    }}
                                  />
                                }
                              >
                                <Plus className="size-3" />
                              </TooltipTrigger>
                              {addCommentLabel ? <TooltipContent>{addCommentLabel}</TooltipContent> : null}
                            </Tooltip>
                          ) : null}
                          <span>{rightCell?.kind === "add" ? "+" : " "}</span>
                        </td>
                        <td
                          className={cn(
                            "pr-2.5 pl-1 align-top select-text",
                            wrap ? "whitespace-pre-wrap break-all" : "overflow-hidden whitespace-pre",
                            rightCell === null ? "bg-muted/35" : rowBgClass(rightCell.kind, rightSelected),
                          )}
                        >
                          <div
                            data-split-scroll={!wrap ? "new" : undefined}
                            onScroll={!wrap ? (event) => syncSplitColumnScroll("new", event.currentTarget) : undefined}
                            className={cn(!wrap && "overflow-x-auto [scrollbar-width:thin]")}
                          >
                            {rightCell === null ? "\u00a0" : renderCodeLine(rightCell.content, tokens)}
                          </div>
                        </td>
                      </tr>

                      {afterLeft !== null && afterLeft !== undefined ? (
                        <tr className="border-y border-border/70 bg-muted/30">
                          <td colSpan={6} className="p-0">
                            <div className="sticky left-0 w-[100cqi] max-w-full">{afterLeft}</div>
                          </td>
                        </tr>
                      ) : null}
                      {afterRight !== null && afterRight !== undefined ? (
                        <tr className="border-y border-border/70 bg-muted/30">
                          <td colSpan={6} className="p-0">
                            <div className="sticky left-0 w-[100cqi] max-w-full">{afterRight}</div>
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
