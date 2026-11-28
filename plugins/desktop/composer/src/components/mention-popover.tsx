// `@` fuzzy mention popover (`@file`, `@dir` with Tab drill-down, and `@session`) floating above the composer textarea.

import type { Translate } from "@sokami/desktop-i18n";
import type {
  ExternalReferenceEntry,
  FileReferenceEntry,
  SessionReferenceEntry,
} from "@sokami/host-references/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Kbd } from "@sokami/ui-desktop/components/kbd";
import { Separator } from "@sokami/ui-desktop/components/separator";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { FileCode, Folder, MessageSquare, Plug } from "lucide-react";
import { useEffect, useRef } from "react";

export type MentionCandidate =
  | { kind: "file"; entry: FileReferenceEntry }
  | { kind: "dir"; entry: FileReferenceEntry }
  | { kind: "session"; entry: SessionReferenceEntry }
  | { kind: "external"; entry: ExternalReferenceEntry };

export interface MentionPopoverProps {
  readonly candidates: readonly MentionCandidate[];
  readonly activeIndex: number;
  readonly dirPrefix: string | null;
  readonly loading: boolean;
  readonly t: Translate;
  onHover(index: number): void;
  onSelect(candidate: MentionCandidate): void;
  onDrillDir(dirPath: string): void;
}

export function MentionPopover({
  candidates,
  activeIndex,
  dirPrefix,
  loading,
  t,
  onHover,
  onSelect,
  onDrillDir,
}: MentionPopoverProps) {
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  return (
    <div
      role="listbox"
      aria-label={t("composer.mention.label")}
      className="max-h-64 overflow-y-auto rounded-lg bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10"
    >
      {dirPrefix !== null && (
        <>
          <div className="flex items-center gap-1.5 px-2 py-1 text-xs text-muted-foreground">
            <Folder className="size-3.5 shrink-0" />
            <span className="truncate font-mono">{dirPrefix}/</span>
            <span className="ml-auto text-xs">{t("composer.mention.tabDrillHint")}</span>
          </div>
          <Separator className="my-1" />
        </>
      )}
      {candidates.length === 0 ? (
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
                  "flex w-full items-center gap-1 rounded-md transition-colors",
                  active ? "bg-accent text-accent-foreground" : "hover:bg-muted",
                )}
              >
                <button
                  type="button"
                  role="option"
                  aria-selected={active}
                  onMouseEnter={() => onHover(idx)}
                  onMouseDown={(e) => {
                    // Keep textarea focus intact on click!
                    e.preventDefault();
                    onSelect(item);
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2 px-2 py-1.5 text-left"
                >
                  {item.kind === "dir" ? (
                    <Folder className="size-3.5 shrink-0 text-warning" />
                  ) : item.kind === "file" ? (
                    <FileCode className="size-3.5 shrink-0 text-muted-foreground" />
                  ) : item.kind === "external" ? (
                    <Plug className="size-3.5 shrink-0 text-primary" />
                  ) : (
                    <MessageSquare className="size-3.5 shrink-0 text-link" />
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
                      {item.entry.badge !== undefined && (
                        <Badge variant="secondary" className="shrink-0">
                          {item.entry.badge}
                        </Badge>
                      )}
                    </>
                  ) : (
                    <span className="min-w-0 flex-1 truncate font-mono text-xs">
                      {item.kind === "dir" ? `${item.entry.path}/` : item.entry.path}
                    </span>
                  )}
                </button>
                {item.kind === "dir" && (
                  <button
                    type="button"
                    onMouseDown={(e) => {
                      e.preventDefault();
                      e.stopPropagation();
                      onDrillDir(item.entry.path);
                    }}
                    className="mr-1.5 shrink-0 cursor-pointer"
                  >
                    <Kbd>Tab</Kbd>
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
