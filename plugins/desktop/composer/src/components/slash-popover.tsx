// Unified `/` slash command popover (built-in commands, Skills, and MCP Prompts) anchored above the Composer.

import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Plug, Sparkles, Terminal } from "lucide-react";
import { useEffect, useRef } from "react";
import type { SlashCommandGroup, SlashCommandItem } from "../types.ts";

export interface SlashPopoverProps {
  readonly items: readonly SlashCommandItem[];
  readonly activeIndex: number;
  readonly loading: boolean;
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
  if (group === "skill") return <Sparkles className="size-3.5 shrink-0 text-primary" />;
  if (group === "mcp") return <Plug className="size-3.5 shrink-0 text-link" />;
  return <Terminal className="size-3.5 shrink-0 text-muted-foreground" />;
}

export function SlashPopover({ items, activeIndex, loading, t, onHover, onSelect }: SlashPopoverProps) {
  const itemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  useEffect(() => {
    itemRefs.current[activeIndex]?.scrollIntoView({ block: "nearest" });
  }, [activeIndex]);

  // Build grouped index slices preserving flat `items` order (which caller sorts by group order).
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
    <div
      role="listbox"
      aria-label={t("composer.slash.label")}
      className="max-h-72 overflow-y-auto rounded-lg bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10"
    >
      {items.length === 0 ? (
        <div className="px-2.5 py-2 text-xs text-muted-foreground">
          {loading ? t("composer.slash.loading") : t("composer.slash.empty")}
        </div>
      ) : (
        <div className="flex flex-col gap-1">
          {sections.map((section) => (
            <div key={section.group} className="flex flex-col gap-0.5">
              <div className="px-2 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                {t(groupLabelKey(section.group))}
              </div>
              {section.entries.map(({ item, flatIndex }) => {
                const active = flatIndex === activeIndex;
                return (
                  <button
                    key={item.id}
                    ref={(el) => {
                      itemRefs.current[flatIndex] = el;
                    }}
                    type="button"
                    role="option"
                    aria-selected={active}
                    onMouseEnter={() => onHover(flatIndex)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      onSelect(item);
                    }}
                    className={cn(
                      "flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left transition-colors",
                      active ? "bg-accent text-accent-foreground" : "hover:bg-muted",
                    )}
                  >
                    <GroupIcon group={item.group} />
                    <span className="shrink-0 font-mono text-xs font-medium">/{item.name}</span>
                    <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">{item.description}</span>
                    {item.badge !== undefined ? (
                      <Badge variant="secondary" className="shrink-0">
                        {item.badge}
                      </Badge>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}
