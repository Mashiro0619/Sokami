// SettingGroup and SettingRow: the card of a group of settings and one row in it, built on official shadcn `Card` & `Item`.

import { Card } from "@sokami/ui-desktop/components/card";
import {
  Item,
  ItemActions,
  ItemContent,
  ItemDescription,
  ItemFooter,
  ItemTitle,
} from "@sokami/ui-desktop/components/item";
import { cn } from "@sokami/ui-desktop/lib/utils";
import type { ReactNode } from "react";

export interface SettingGroupProps {
  /** The group's title, above the card. */
  title?: string;
  /** `SettingRow`s, or a form laid out directly in the card. */
  children: ReactNode;
  className?: string;
}

/** One group is one card. Rows are separated by lines inset on both sides. */
export function SettingGroup({ title, children, className }: SettingGroupProps) {
  return (
    <section className={cn("flex flex-col gap-2", className)}>
      {title === undefined ? null : <h2 className="px-1 text-xs font-normal text-muted-foreground">{title}</h2>}
      <Card className="gap-0 rounded-2xl bg-secondary/35 py-0 shadow-none ring-1 ring-foreground/5 dark:bg-card/85 dark:ring-foreground/7 *:data-[slot=setting-row]:not-first:before:absolute *:data-[slot=setting-row]:not-first:before:inset-x-4 *:data-[slot=setting-row]:not-first:before:top-0 *:data-[slot=setting-row]:not-first:before:h-px *:data-[slot=setting-row]:not-first:before:bg-border/60">
        {children}
      </Card>
    </section>
  );
}

export interface SettingRowProps {
  /** The setting's name. */
  title: ReactNode;
  /** One sentence below the name. */
  description?: ReactNode;
  /** The control at the end of the row. */
  children?: ReactNode;
  /** What goes below the row: a `RowError`, with `Details` below it when there is raw text. */
  below?: ReactNode;
  className?: string;
}

/** Name and description on the left, the control on the right, vertically centred. */
export function SettingRow({ title, description, children, below, className }: SettingRowProps) {
  return (
    <Item
      data-slot="setting-row"
      className={cn("relative min-h-14 gap-x-4 gap-y-2 rounded-none border-0 px-4 py-3", className)}
    >
      <ItemContent className="min-w-44 gap-0.5">
        <ItemTitle className="line-clamp-none w-full font-normal">{title}</ItemTitle>
        {description === undefined ? null : typeof description === "string" ? (
          <ItemDescription className="line-clamp-none text-xs wrap-break-word">{description}</ItemDescription>
        ) : (
          <div
            data-slot="item-description"
            className="text-left text-xs leading-normal wrap-break-word text-muted-foreground"
          >
            {description}
          </div>
        )}
      </ItemContent>
      {children === undefined ? null : <ItemActions className="min-w-0 max-w-full shrink-0">{children}</ItemActions>}
      {below === undefined || below === null ? null : (
        <ItemFooter className="block [&>[role=alert]]:mt-0">{below}</ItemFooter>
      )}
    </Item>
  );
}
