// `@` fuzzy mention popover (`@file`, `@dir` with Tab drill-down, and `@session`) rendered inside an official shadcn Portal `Popover`.

import type { Translate } from "@sokami/desktop-i18n";
import type {
  ExternalReferenceEntry,
  FileReferenceEntry,
  SessionReferenceEntry,
} from "@sokami/host-references/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { FileCode, Folder, MessageSquare, Plug } from "lucide-react";
import { useEffect, useRef } from "react";

export type MentionCandidate =
  | { kind: "file"; entry: FileReferenceEntry }
  | { kind: "dir"; entry: FileReferenceEntry }
  | { kind: "session"; entry: SessionReferenceEntry }
  | { kind: "external"; entry: ExternalReferenceEntry };

export interface MentionResults {
  candidates: readonly MentionCandidate[];
  truncated: boolean;
  partial: "indexing" | "timeout" | "budget" | undefined;
  failed: boolean;
}

export interface MentionPopoverProps {
  readonly listboxId: string;
  readonly candidates: readonly MentionCandidate[];
  readonly activeIndex: number;
  readonly dirPrefix: string | null;
  readonly loading: boolean;
  readonly failed: boolean;
  readonly partial: MentionResults["partial"];
  readonly truncated: boolean;
  onRetry(): void;
  readonly t: Translate;
  onHover(index: number): void;
  onSelect(candidate: MentionCandidate): void;
  onDrillDir(dirPath: string): void;
}

export function MentionPopover({
  listboxId,
  candidates,
  activeIndex,
  dirPrefix,
  loading,
  failed,
  partial,
  truncated,
  onRetry,
  t,
  onHover,
  onSelect,
  onDrillDir,
}: MentionPopoverProps) {
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
  const pointerMovedRef = useRef(false);

  // Suppress spurious mouseenter events caused by `scrollIntoView` shifting items under a stationary pointer.
  useEffect(() => {
    pointerMovedRef.current = false;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    // biome-ignore lint/a11y/noStaticElementInteractions: preserves combobox textarea focus when clicking items or dragging the scrollbar.
    <div
      onMouseDown={(event) => {
        // Keep textarea focus intact while interacting with items or the scrollbar.
        event.preventDefault();
      }}
      onPointerMove={() => {
        pointerMovedRef.current = true;
      }}
    >
      {dirPrefix !== null ? (
        <>
          <div className="flex items-center gap-1.5 px-3 pt-2 pb-1 text-xs text-muted-foreground">
            <Folder className="size-3.5 shrink-0" aria-hidden="true" />
            <span className="truncate font-mono">{dirPrefix}/</span>
            <span className="ml-auto shrink-0 text-xs">{t("composer.mention.tabDrillHint")}</span>
          </div>
          <Separator />
        </>
      ) : null}
      <ScrollArea className="max-h-[min(16rem,calc(var(--available-height,16rem)-2.5rem))]">
        <div id={listboxId} role="listbox" aria-label={t("composer.mention.label")} className="p-1">
          {candidates.length === 0 &&
          (failed || partial === "budget" || partial === "timeout") ? null : candidates.length === 0 ? (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">
              {loading ? t("composer.mention.loading") : t("composer.mention.empty")}
            </div>
          ) : (
            <div className="flex flex-col gap-0.5">
              {candidates.map((item, idx) => {
                const active = idx === activeIndex;
                const key =
                  item.kind === "session"
                    ? `ses:${item.entry.id}`
                    : item.kind === "external"
                      ? `ext:${item.entry.token}`
                      : `${item.kind}:${item.entry.path}`;
                return (
                  <div
                    key={key}
                    ref={(el) => {
                      itemRefs.current[idx] = el;
                    }}
                    className={cn(
                      "flex w-full items-center gap-1 rounded-lg transition-colors duration-100",
                      active ? "bg-accent text-accent-foreground" : "hover:bg-accent/55",
                    )}
                  >
                    <Button
                      id={`${listboxId}-opt-${idx}`}
                      type="button"
                      variant="ghost"
                      size="sm"
                      role="option"
                      aria-selected={active}
                      tabIndex={-1}
                      onMouseEnter={() => {
                        if (pointerMovedRef.current) onHover(idx);
                      }}
                      onClick={() => onSelect(item)}
                      className="h-auto min-h-7 min-w-0 flex-1 justify-start gap-2 rounded-lg px-2 py-1 text-left font-normal hover:bg-transparent dark:hover:bg-transparent"
                    >
                      {item.kind === "dir" ? (
                        <Folder className="size-3.5 shrink-0 text-warning" aria-hidden="true" />
                      ) : item.kind === "file" ? (
                        <FileCode className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
                      ) : item.kind === "external" ? (
                        <Plug className="size-3.5 shrink-0 text-primary" aria-hidden="true" />
                      ) : (
                        <MessageSquare className="size-3.5 shrink-0 text-link" aria-hidden="true" />
                      )}
                      {item.kind === "session" ? (
                        <>
                          <span className="min-w-0 flex-1 truncate text-xs">
                            {item.entry.title || t("composer.mention.untitledSession")}
                          </span>
                          <Badge variant="secondary" className="shrink-0">
                            {t("composer.mention.sessionTag")}
                          </Badge>
                        </>
                      ) : item.kind === "external" ? (
                        <>
                          <span className="min-w-0 flex-1 truncate font-mono text-xs">{item.entry.label}</span>
                          {item.entry.badge !== undefined ? (
                            <Badge variant="secondary" className="shrink-0">
                              {item.entry.badge}
                            </Badge>
                          ) : null}
                        </>
                      ) : (
                        <span className="min-w-0 flex-1 truncate font-mono text-xs">
                          {item.kind === "dir" ? `${item.entry.path}/` : item.entry.path}
                        </span>
                      )}
                    </Button>
                    {item.kind === "dir" ? (
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        tabIndex={-1}
                        aria-label={t("composer.mention.tabDrillHint")}
                        onClick={(event) => {
                          event.stopPropagation();
                          onDrillDir(item.entry.path);
                        }}
                        className="mr-1 shrink-0 px-1"
                      >
                        <Kbd>Tab</Kbd>
                      </Button>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </ScrollArea>
      {failed || partial || truncated ? (
        <div role="status" className="flex items-center gap-2 border-t px-3 py-1.5 text-xs text-muted-foreground">
          <div className="min-w-0 flex-1">
            {failed && <RowError className="mt-0">{t("composer.mention.failed")}</RowError>}
            {partial ? t(`composer.mention.${partial}`) : truncated ? t("composer.mention.truncated") : null}
          </div>
          {(failed || partial === "budget" || partial === "timeout") && (
            <Button type="button" size="xs" variant="outline" onClick={onRetry}>
              {t("composer.mention.retry")}
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}
