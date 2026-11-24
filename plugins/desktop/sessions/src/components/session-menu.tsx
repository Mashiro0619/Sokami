// The session menu: one list of items, rendered both as the "more" dropdown and as the context menu.

import type { Translate } from "@sokami/desktop-i18n";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from "@sokami/ui-desktop/components/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Fragment } from "react";

/** One item of the session menu. */
export interface MenuEntry {
  readonly id: "rename" | "delete";
  readonly label: string;
  readonly shortcut: string;
  readonly disabled: boolean;
  /** The dangerous item: set apart by a separator. */
  readonly destructive: boolean;
  onSelect(): void;
}

export interface MenuEntriesInput {
  t: Translate;
  connected: boolean;
  onRename(): void;
  onDelete(): void;
}

/** The items of the session menu, the same for every way of opening it. */
export function menuEntries({ t, connected, onRename, onDelete }: MenuEntriesInput): readonly MenuEntry[] {
  return [
    {
      id: "rename",
      label: t("sessions.menu.rename"),
      shortcut: "F2",
      disabled: !connected,
      destructive: false,
      onSelect: onRename,
    },
    {
      id: "delete",
      label: t("sessions.menu.delete"),
      shortcut: "Delete",
      disabled: !connected,
      destructive: true,
      onSelect: onDelete,
    },
  ];
}

/** The items as the content of a DropdownMenu. */
export function DropdownEntries({ entries }: { entries: readonly MenuEntry[] }) {
  return entries.map((entry) => (
    <Fragment key={entry.id}>
      {entry.destructive ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem
        variant={entry.destructive ? "destructive" : "default"}
        disabled={entry.disabled}
        onClick={entry.onSelect}
      >
        {entry.label}
        <DropdownMenuShortcut>{entry.shortcut}</DropdownMenuShortcut>
      </DropdownMenuItem>
    </Fragment>
  ));
}

/** The items as the content of a ContextMenu. */
export function ContextEntries({ entries }: { entries: readonly MenuEntry[] }) {
  return entries.map((entry) => (
    <Fragment key={entry.id}>
      {entry.destructive ? <ContextMenuSeparator /> : null}
      <ContextMenuItem
        variant={entry.destructive ? "destructive" : "default"}
        disabled={entry.disabled}
        onClick={entry.onSelect}
      >
        {entry.label}
        <ContextMenuShortcut>{entry.shortcut}</ContextMenuShortcut>
      </ContextMenuItem>
    </Fragment>
  ));
}
