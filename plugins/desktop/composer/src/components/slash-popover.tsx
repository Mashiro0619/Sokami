// Unified `/` slash command popover (built-in commands, Skills, and MCP Prompts) rendered inside an official shadcn Portal `Popover`.

import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Plug, Sparkles, Terminal } from "lucide-react";
import { useEffect, useRef } from "react";
import type { SlashCommandGroup, SlashCommandItem } from "../types.ts";

export interface SlashPopoverProps {
  readonly listboxId: string;
  readonly items: readonly SlashCommandItem[];
  readonly activeIndex: number;
  readonly loading: boolean;
  readonly error: string | null;
  readonly t: Translate;
  onHover(index: number): void;
  onSelect(item: SlashCommandItem): void;
}

const GROUP_ORDER: readonly SlashCommandGroup[] = ["builtin", "skill", "mcp"];

function groupLabelKey(group: SlashCommandGroup) {
  switch (group) {
    case "builtin":
      return "composer.slash.groupBuiltin" as const;
    case "skill":
      return "composer.slash.groupSkill" as const;
    case "mcp":
      return "composer.slash.groupMcp" as const;
  }
}

function GroupIcon({ group }: { group: SlashCommandGroup }) {
  if (group === "skill") return <Sparkles className="size-3.5 shrink-0 text-primary" aria-hidden="true" />;
  if (group === "mcp") return <Plug className="size-3.5 shrink-0 text-link" aria-hidden="true" />;
  return <Terminal className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />;
}

export function SlashPopover({
  listboxId,
  items,
  activeIndex,
  loading,
  error,
  t,
  onHover,
  onSelect,
}: SlashPopoverProps) {
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);
  const pointerMovedRef = useRef(false);

  // Suppress spurious mouseenter events caused by keyboard `scrollIntoView`.
  useEffect(() => {
    pointerMovedRef.current = false;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  const sections: Array<{ group: SlashCommandGroup; entries: Array<{ item: SlashCommandItem; flatIndex: number }> }> =
    [];
  for (const group of GROUP_ORDER) {
    const entries: Array<{ item: SlashCommandItem; flatIndex: number }> = [];
    items.forEach((item, flatIndex) => {
      if (item.group === group) entries.push({ item, flatIndex });
    });
    if (entries.length > 0) sections.push({ group, entries });
  }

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
      <ScrollArea className="max-h-[min(18rem,var(--available-height,18rem))]">
        <div id={listboxId} role="listbox" aria-label={t("composer.slash.label")} className="p-1">
          {error !== null ? (
            <div className="px-2 py-1.5">
              <RowError className="mt-0">{t("composer.slash.failed")}</RowError>
            </div>
          ) : items.length === 0 ? (
            <div className="px-2.5 py-2 text-xs text-muted-foreground">
              {loading ? t("composer.slash.loading") : t("composer.slash.empty")}
            </div>
          ) : (
            <div className="flex flex-col gap-1">
              {sections.map((section) => (
                <div key={section.group} className="flex flex-col gap-0.5">
                  <div className="px-2 pt-1 pb-0.5 text-[11px] font-normal text-muted-foreground">
                    {t(groupLabelKey(section.group))}
                  </div>
                  {section.entries.map(({ item, flatIndex }) => {
                    const active = flatIndex === activeIndex;
                    return (
                      <Button
                        key={item.id}
                        id={`${listboxId}-opt-${flatIndex}`}
                        ref={(el) => {
                          itemRefs.current[flatIndex] = el;
                        }}
                        type="button"
                        variant="ghost"
                        size="sm"
                        role="option"
                        aria-selected={active}
                        tabIndex={-1}
                        onMouseEnter={() => {
                          if (pointerMovedRef.current) onHover(flatIndex);
                        }}
                        onClick={() => onSelect(item)}
                        className={cn(
                          "h-auto min-h-7 w-full justify-start gap-2 rounded-lg px-2 py-1.5 text-left font-normal",
                          active
                            ? "bg-accent text-accent-foreground hover:bg-accent dark:hover:bg-accent"
                            : "hover:bg-accent/55 dark:hover:bg-accent/55",
                        )}
                      >
                        <GroupIcon group={item.group} />
                        <span className="shrink-0 font-mono text-xs font-medium">/{item.name}</span>
                        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
                          {item.description}
                        </span>
                        {item.badge !== undefined ? (
                          <Badge variant="secondary" className="shrink-0">
                            {item.badge}
                          </Badge>
                        ) : null}
                      </Button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </div>
      </ScrollArea>
    </div>
  );
}
