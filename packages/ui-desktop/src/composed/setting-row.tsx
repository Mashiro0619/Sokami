// SettingGroup and SettingRow: the card of a group of settings and one row in it, shared by every settings page.

import { Card } from "@sokami/ui-desktop/components/card";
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
      {title === undefined ? null : <h2 className="px-1 text-xs font-medium text-muted-foreground">{title}</h2>}
      <Card className="gap-0 border-border/80 bg-card/80 py-0 *:data-[slot=setting-row]:not-first:before:absolute *:data-[slot=setting-row]:not-first:before:inset-x-4 *:data-[slot=setting-row]:not-first:before:top-0 *:data-[slot=setting-row]:not-first:before:h-px *:data-[slot=setting-row]:not-first:before:bg-border/70">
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
    <div data-slot="setting-row" className={cn("relative px-4 py-3", className)}>
      <div className="flex min-h-8 items-center gap-4">
        <div className="min-w-0 flex-1">
          <div className="text-sm">{title}</div>
          {description === undefined ? null : (
            <div className="text-xs break-words text-muted-foreground">{description}</div>
          )}
        </div>
        {children === undefined ? null : <div className="flex shrink-0 items-center gap-2">{children}</div>}
      </div>
      {below}
    </div>
  );
}
