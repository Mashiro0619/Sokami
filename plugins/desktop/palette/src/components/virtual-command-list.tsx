import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import {
  Command,
  CommandEmpty,
  CommandInput,
  CommandItem,
  CommandList,
  CommandShortcut,
} from "@sokami/ui-desktop/components/command";
import { InputGroupButton } from "@sokami/ui-desktop/components/input-group";
import { Kbd, KbdGroup } from "@sokami/ui-desktop/components/kbd";
import { useVirtualRows } from "@sokami/ui-desktop/hooks/use-virtual-rows";
import { X } from "lucide-react";
import { type ReactNode, useCallback, useMemo, useRef, useState } from "react";
import { type ResultGroup, rankPalette } from "../filter.ts";

export interface PaletteChoice {
  id: string;
  label: string;
  search: string;
  icon: ReactNode;
  hint?: string;
  shortcut?: string;
  badge?: string;
  run(): void;
}

const ROW_HEIGHT = 36;
interface Props {
  groups: ResultGroup<PaletteChoice>[];
  query: string;
  onQuery(value: string): void;
  onChoose(run: () => void): void;
  t: Translate;
  children: ReactNode;
}

// cmdk's built-in navigation can only see mounted DOM items. The full ranked list owns navigation.
export function VirtualCommandList({ groups, query, onQuery, onChoose, t, children }: Props) {
  const list = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const composing = useRef(false);
  const { rows, positions, positionByKey } = useMemo(() => rankPalette(groups, query.trim()), [groups, query]);
  const [cursor, setCursor] = useState("");
  const active = positionByKey.get(cursor) ?? 0;
  // cmdk assigns an item ID on mount but does not expose it on a controlled CommandInput.
  const markActive = useCallback((item: HTMLDivElement | null) => {
    const field = input.current;
    if (!field || !item) return;
    field.setAttribute("aria-activedescendant", item.id);
    return () => {
      if (field.getAttribute("aria-activedescendant") === item.id) field.removeAttribute("aria-activedescendant");
    };
  }, []);
  const selectedIndex = positions[active] ?? -1;
  const selected = rows[selectedIndex];
  const getKey = useCallback((idx: number) => rows[idx]?.key ?? String(idx), [rows]);
  const getScrollElement = useCallback(() => list.current, []);
  const virtual = useVirtualRows({
    count: rows.length,
    getKey,
    getScrollElement,
    rowHeight: ROW_HEIGHT,
    pinnedIndex: selectedIndex,
    overscan: 5,
  });
  const change = (value: string) => {
    onQuery(value);
    setCursor("");
    if (list.current) list.current.scrollTop = 0;
  };
  const choose = (item: PaletteChoice) => {
    if (!composing.current) onChoose(item.run);
  };
  const move = (position: number) => {
    const next = Math.max(0, Math.min(positions.length - 1, position));
    const index = positions[next];
    if (index === undefined) return;
    setCursor(rows[index]?.key ?? "");
    virtual.scrollToIndex(next === 0 ? 0 : index, { align: "auto" });
  };
  return (
    <Command
      label={t("palette.dialog.title")}
      shouldFilter={false}
      disablePointerSelection
      vimBindings={false}
      value={selected?.key ?? ""}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
    >
      <CommandInput
        ref={input}
        autoFocus
        value={query}
        onValueChange={change}
        endAddon={
          query !== "" ? (
            <InputGroupButton
              type="button"
              size="icon-xs"
              variant="ghost"
              aria-label={t("palette.dialog.clearQuery")}
              onClick={() => {
                change("");
                input.current?.focus();
              }}
            >
              <X className="size-3.5" aria-hidden="true" />
            </InputGroupButton>
          ) : undefined
        }
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing || event.keyCode === 229 || composing.current) {
            event.stopPropagation();
            return;
          }
          const page = Math.max(1, Math.floor((list.current?.clientHeight ?? ROW_HEIGHT) / ROW_HEIGHT) - 1);
          switch (event.key) {
            case "Escape":
              if (query === "") return;
              change("");
              break;
            case "Enter":
              if (selected?.kind === "choice" && !event.repeat) choose(selected.item);
              break;
            case "ArrowDown":
              move(active + 1);
              break;
            case "ArrowUp":
              move(active - 1);
              break;
            case "Home":
              move(0);
              break;
            case "End":
              move(positions.length - 1);
              break;
            case "PageUp":
              move(active - page);
              break;
            case "PageDown":
              move(active + page);
              break;
            default:
              return;
          }
          event.preventDefault();
          event.stopPropagation();
        }}
        placeholder={t("palette.dialog.placeholder")}
      />
      <CommandList ref={list} className="max-h-[min(28rem,calc(100dvh-11rem))]" label={t("palette.dialog.title")}>
        {rows.length === 0 ? (
          <CommandEmpty>{t("palette.dialog.empty")}</CommandEmpty>
        ) : (
          <div className="relative" style={{ height: virtual.getTotalSize() }}>
            {virtual.getVirtualItems().map((slot) => {
              const row = rows[slot.index];
              if (!row) return null;
              const style = { height: slot.size, transform: `translateY(${slot.start}px)` };
              if (row.kind === "heading")
                return (
                  <div
                    key={row.key}
                    role="presentation"
                    className="absolute inset-x-0 top-0 flex items-center px-3 text-xs font-medium text-muted-foreground"
                    style={style}
                  >
                    {row.label}
                  </div>
                );
              const { item, position } = row;
              return (
                <CommandItem
                  key={row.key}
                  ref={position === active ? markActive : null}
                  value={item.id}
                  style={style}
                  className="absolute inset-x-0 top-0 mx-1"
                  aria-setsize={positions.length}
                  aria-posinset={position + 1}
                  onMouseMove={() => {
                    if (position !== active) setCursor(row.key);
                  }}
                  onSelect={() => choose(item)}
                >
                  {item.icon}
                  <span className="min-w-0 flex-1 truncate" title={item.label}>
                    {item.label}
                  </span>
                  {item.hint && (
                    <CommandShortcut className="max-w-[44%] truncate tracking-normal" title={item.hint}>
                      {item.hint}
                    </CommandShortcut>
                  )}
                  {item.shortcut && (
                    <CommandShortcut>
                      <KbdGroup>
                        {item.shortcut.split("+").map((part) => (
                          <Kbd key={part}>{part}</Kbd>
                        ))}
                      </KbdGroup>
                    </CommandShortcut>
                  )}
                  {item.badge && (
                    <Badge data-slot="command-shortcut" variant="secondary" className="shrink-0 font-normal">
                      {item.badge}
                    </Badge>
                  )}
                </CommandItem>
              );
            })}
          </div>
        )}
      </CommandList>
      {children}
    </Command>
  );
}
