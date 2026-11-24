// The project menu: one list of items, rendered both as the "more" dropdown and as the context menu.

import type { Translate } from "@sokami/desktop-i18n";
import { ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from "@sokami/ui-desktop/components/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Fragment } from "react";

/** One item of the project menu. */
export interface MenuEntry {
  readonly id: "newSession" | "rename" | "reveal" | "relocate" | "remove";
  readonly label: string;
  readonly shortcut?: string;
  readonly disabled: boolean;
  /** The dangerous item: set apart by a separator. */
  readonly destructive: boolean;
  onSelect(): void;
}

export interface MenuEntriesInput {
  t: Translate;
  connected: boolean;
  folderMissing: boolean;
  /** `null` when the command that starts a session is not registered: the item is left out. */
  onNewSession: (() => void) | null;
  onRename(): void;
  onReveal(): void;
  onRelocate(): void;
  onRemove(): void;
}

/** The items of the project menu, the same for every way of opening it. */
export function menuEntries(input: MenuEntriesInput): readonly MenuEntry[] {
  const { t, connected, onNewSession } = input;
  const newSession: readonly MenuEntry[] =
    onNewSession === null
      ? []
      : [
          {
            id: "newSession",
            label: t("projects.row.newSession"),
            disabled: false,
            destructive: false,
            onSelect: onNewSession,
          },
        ];
  return [
    ...newSession,
    {
      id: "rename",
      label: t("projects.menu.rename"),
      shortcut: "F2",
      disabled: !connected,
      destructive: false,
      onSelect: input.onRename,
    },
    {
      id: "reveal",
      label: t("projects.menu.reveal"),
      disabled: input.folderMissing,
      destructive: false,
      onSelect: input.onReveal,
    },
    {
      id: "relocate",
      label: t("projects.menu.relocate"),
      disabled: !connected,
      destructive: false,
      onSelect: input.onRelocate,
    },
    {
      id: "remove",
      label: t("projects.menu.remove"),
      disabled: !connected,
      destructive: true,
      onSelect: input.onRemove,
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
        {entry.shortcut === undefined ? null : <DropdownMenuShortcut>{entry.shortcut}</DropdownMenuShortcut>}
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
        {entry.shortcut === undefined ? null : <ContextMenuShortcut>{entry.shortcut}</ContextMenuShortcut>}
      </ContextMenuItem>
    </Fragment>
  ));
}
