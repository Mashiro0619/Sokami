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
    <section
      data-slot="setting-group"
      tabIndex={-1}
      aria-label={title}
      className={cn(
        "flex flex-col gap-2 rounded-xl scroll-mt-4 outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 focus-visible:ring-offset-background",
        className,
      )}
    >
      {title === undefined ? null : <h2 className="px-0.5 text-sm font-medium text-foreground">{title}</h2>}
      <Card className="gap-0 rounded-xl bg-secondary/25 py-0 shadow-none ring-1 ring-border/80 dark:bg-card/55 dark:ring-border/90 *:data-[slot=setting-row]:not-first:before:absolute *:data-[slot=setting-row]:not-first:before:inset-x-4 *:data-[slot=setting-row]:not-first:before:top-0 *:data-[slot=setting-row]:not-first:before:h-px *:data-[slot=setting-row]:not-first:before:bg-border/60">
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
      tabIndex={-1}
      className={cn(
        "relative min-h-14 scroll-mt-4 first:scroll-mt-10 gap-x-4 gap-y-2 rounded-none border-0 px-4 py-3 outline-none focus-visible:bg-accent focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        className,
      )}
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
      {children === undefined ? null : (
        <ItemActions className="min-w-0 max-w-full shrink-0 flex-wrap">{children}</ItemActions>
      )}
      {below === undefined || below === null ? null : (
        <ItemFooter className="block [&>[role=alert]]:mt-0">{below}</ItemFooter>
      )}
    </Item>
  );
}
