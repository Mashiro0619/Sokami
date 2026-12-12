import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { ChevronRight, Folder } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { buildFileTree, type FileTreeNode } from "../file-tree.ts";
import { type ReviewFileEntry, splitFilePath } from "../review-helpers.ts";
import { FileStatusBadge } from "./review-file-card.tsx";

type Row = { key: string; ancestors: readonly string[] } & (
  | { kind: "turn"; index: number }
  | { kind: "folder"; name: string }
  | { kind: "file"; entry: ReviewFileEntry }
);

function outline(entries: readonly ReviewFileEntry[], tree: boolean, all: boolean) {
  const rows: Row[] = [];
  const parents = new Map<string, readonly string[]>();
  const groups = new Map<number, ReviewFileEntry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.turnIndex) ?? [];
    group.push(entry);
    groups.set(entry.turnIndex, group);
  }
  for (const [index, group] of groups) {
    if (all) rows.push({ kind: "turn", key: `turn-${index}`, index, ancestors: [] });
    function addFile(entry: ReviewFileEntry, ancestors: readonly string[]) {
      rows.push({ kind: "file", key: entry.key, entry, ancestors });
      parents.set(entry.key, ancestors);
    }
    function visit(nodes: readonly FileTreeNode<ReviewFileEntry>[], ancestors: readonly string[]) {
      for (const node of nodes) {
        if (node.kind === "file") {
          addFile(node.data, ancestors);
          continue;
        }
        const key = `folder:${group[0]?.turn.turnId}:${node.path}`;
        rows.push({ kind: "folder", name: node.name, key, ancestors });
        visit(node.children, [...ancestors, key]);
      }
    }
    if (tree)
      visit(
        buildFileTree(group, (item) => item.file.display),
        [],
      );
    else for (const item of group) addFile(item, []);
  }
  return { rows, parents };
}

/** A single viewport covers all turns and folders. Scrolling only visits mounted rows. */
export function ReviewOutline({
  id,
  entries,
  tree,
  all,
  activeKey,
  comments,
  t,
  onSelect,
}: {
  id: string;
  entries: readonly ReviewFileEntry[];
  tree: boolean;
  all: boolean;
  activeKey: string | null;
  comments: ReadonlyMap<string, readonly unknown[]>;
  t: Translate;
  onSelect: (key: string) => void;
}) {
  const [closed, setClosed] = useState<ReadonlySet<string>>(() => new Set());
  const [viewport, setViewport] = useState<HTMLElement | null>(null);
  const attach = useCallback(
    (node: HTMLElement | null) =>
      setViewport(node?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null),
    [],
  );
  const { rows, parents } = useMemo(() => outline(entries, tree, all), [entries, tree, all]);
  const visible = useMemo(() => rows.filter((row) => !row.ancestors.some((key) => closed.has(key))), [rows, closed]);
  const positions = useMemo(() => new Map(visible.map((row, index) => [row.key, index])), [visible]);
  const getKey = useCallback((index: number) => visible[index]?.key ?? String(index), [visible]);
  const virtual = useVirtualRows({ count: visible.length, rowHeight: 30, getKey, getScrollElement: () => viewport });
  const activeIndex = activeKey ? positions.get(activeKey) : undefined;
  useEffect(() => {
    if (!activeKey) return;
    const keys = parents.get(activeKey) ?? [];
    setClosed((previous) => {
      if (!keys.some((key) => previous.has(key))) return previous;
      const next = new Set(previous);
      for (const key of keys) next.delete(key);
      return next;
    });
  }, [parents, activeKey]);
  useEffect(() => {
    if (!viewport || activeIndex === undefined) return;
    const top = activeIndex * 30 + 6;
    if (top < viewport.scrollTop || top + 28 > viewport.scrollTop + viewport.clientHeight) {
      virtual.scrollToIndex(activeIndex, { align: "auto" });
    }
  }, [viewport, activeIndex, virtual]);
  const toggle = (key: string) =>
    setClosed((prev) => {
      const next = new Set(prev);
      if (!next.delete(key)) next.add(key);
      return next;
    });

  return (
    <ScrollArea ref={attach} className="size-full bg-muted/20">
      <nav
        id={id}
        aria-label={t("changes.review.fileListLabel")}
        className="relative min-w-0"
        style={{ height: virtual.getTotalSize() + 12 }}
      >
        {virtual.getVirtualItems().map((item) => {
          const row = visible[item.index];
          if (!row) return null;
          const active = row.key === activeKey;
          const file = row.kind === "file" ? row.entry.file : null;
          const count = comments.get(row.key)?.length ?? 0;
          const { base, dir } = splitFilePath(file?.display ?? "");
          return (
            <div
              key={row.key}
              className="absolute inset-x-1.5 h-7 min-w-0"
              style={{ top: item.start + 6, paddingInlineStart: Math.min(56, row.ancestors.length * 13) }}
            >
              {row.kind === "turn" ? (
                <div className="px-2 pt-2 text-xs font-medium text-muted-foreground">
                  {t("changes.review.turnLabel", { index: row.index })}
                </div>
              ) : (
                <Button
                  type="button"
                  variant="ghost"
                  size="xs"
                  aria-current={active ? "true" : undefined}
                  aria-expanded={row.kind === "folder" ? !closed.has(row.key) : undefined}
                  aria-label={file?.display}
                  data-row-index={item.index}
                  onKeyDown={(event) => {
                    if (
                      event.key !== "ArrowDown" &&
                      event.key !== "ArrowUp" &&
                      event.key !== "Home" &&
                      event.key !== "End"
                    )
                      return;
                    const step = event.key === "ArrowUp" || event.key === "End" ? -1 : 1;
                    let next = event.key === "Home" ? 0 : event.key === "End" ? visible.length - 1 : item.index + step;
                    while (visible[next]?.kind === "turn") next += step;
                    if (!visible[next]) return;
                    event.preventDefault();
                    virtual.scrollToIndex(next, { align: "auto" });
                    requestAnimationFrame(() =>
                      viewport
                        ?.querySelector<HTMLButtonElement>(`[data-row-index="${next}"]`)
                        ?.focus({ preventScroll: true }),
                    );
                  }}
                  className={cn(
                    "h-7 w-full justify-start gap-1.5 rounded-xl px-2 text-left text-xs font-normal",
                    active
                      ? "bg-accent font-medium text-accent-foreground hover:bg-accent"
                      : "text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                  onClick={() => (row.kind === "folder" ? toggle(row.key) : onSelect(row.key))}
                >
                  {row.kind === "folder" ? (
                    <>
                      <ChevronRight
                        className={cn(
                          "size-3.5 shrink-0 transition-transform motion-reduce:transition-none",
                          !closed.has(row.key) && "rotate-90",
                        )}
                      />
                      <Folder className="size-3.5 shrink-0" />
                      <span className="min-w-0 truncate font-mono">{row.name}</span>
                    </>
                  ) : file ? (
                    <>
                      <FileStatusBadge status={file.status} />
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <span
                              className={cn(
                                "flex min-w-0 flex-1 items-baseline overflow-hidden font-mono text-xs",
                                file.state === "reverted" && "line-through opacity-70",
                              )}
                            />
                          }
                        >
                          {!tree && dir ? <span className="min-w-0 truncate opacity-75">{dir}</span> : null}
                          <span className="max-w-full shrink-0 truncate font-medium">{base}</span>
                        </TooltipTrigger>
                        <TooltipContent className="font-mono">{file.display}</TooltipContent>
                      </Tooltip>
                      {count > 0 ? (
                        <Badge variant="secondary" className="min-w-5 px-1.5 tabular-nums">
                          {count}
                        </Badge>
                      ) : null}
                      {file.stored && !file.binary ? (
                        <span className="shrink-0 font-mono text-xs tabular-nums">
                          {file.additions ? <span className="text-success">+{file.additions}</span> : null}
                          {file.deletions ? <span className="ms-1 text-destructive">−{file.deletions}</span> : null}
                        </span>
                      ) : null}
                    </>
                  ) : null}
                </Button>
              )}
            </div>
          );
        })}
      </nav>
    </ScrollArea>
  );
}
