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
  readonly id: "pin" | "tags" | "split" | "export" | "archive" | "rename" | "delete";
  readonly label: string;
  readonly shortcut: string;
  readonly disabled: boolean;
  readonly separatorBefore?: boolean;
  /** The dangerous item: set apart by a separator. */
  readonly destructive: boolean;
  onSelect(): void;
}

export interface MenuEntriesInput {
  t: Translate;
  connected: boolean;
  pinned: boolean;
  archived: boolean;
  renameShortcut?: string;
  deleteShortcut?: string;
  onTogglePin(): void;
  onEditTags(): void;
  onOpenInSplit(): void;
  onExportMarkdown(): void;
  onToggleArchive(): void;
  onRename(): void;
  onDelete(): void;
}

/** The items of the session menu, the same for every way of opening it. */
export function menuEntries({
  t,
  connected,
  pinned,
  archived,
  renameShortcut = "",
  deleteShortcut = "",
  onTogglePin,
  onEditTags,
  onOpenInSplit,
  onExportMarkdown,
  onToggleArchive,
  onRename,
  onDelete,
}: MenuEntriesInput): readonly MenuEntry[] {
  return [
    {
      id: "split",
      label: t("sessions.menu.openInSplit"),
      shortcut: "",
      disabled: false,
      destructive: false,
      onSelect: onOpenInSplit,
    },
    {
      id: "pin",
      label: pinned ? t("sessions.menu.unpin") : t("sessions.menu.pin"),
      shortcut: "",
      disabled: !connected,
      destructive: false,
      onSelect: onTogglePin,
    },
    {
      id: "tags",
      label: t("sessions.menu.editTags"),
      shortcut: "",
      disabled: !connected,
      destructive: false,
      onSelect: onEditTags,
    },
    {
      id: "export",
      label: t("sessions.menu.exportMarkdown"),
      shortcut: "",
      disabled: !connected,
      destructive: false,
      onSelect: onExportMarkdown,
    },
    {
      id: "archive",
      label: archived ? t("sessions.menu.unarchive") : t("sessions.menu.archive"),
      shortcut: "",
      disabled: !connected,
      separatorBefore: true,
      destructive: false,
      onSelect: onToggleArchive,
    },
    {
      id: "rename",
      label: t("sessions.menu.rename"),
      shortcut: renameShortcut,
      disabled: !connected,
      destructive: false,
      onSelect: onRename,
    },
    {
      id: "delete",
      label: t("sessions.menu.delete"),
      shortcut: deleteShortcut,
      disabled: !connected,
      separatorBefore: true,
      destructive: true,
      onSelect: onDelete,
    },
  ];
}

/** The items as the content of a DropdownMenu. */
export function DropdownEntries({ entries }: { entries: readonly MenuEntry[] }) {
  return entries.map((entry) => (
    <Fragment key={entry.id}>
      {entry.separatorBefore === true ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem
        variant={entry.destructive ? "destructive" : "default"}
        disabled={entry.disabled}
        onClick={entry.onSelect}
      >
        {entry.label}
        {entry.shortcut !== "" ? <DropdownMenuShortcut>{entry.shortcut}</DropdownMenuShortcut> : null}
      </DropdownMenuItem>
    </Fragment>
  ));
}

/** The items as the content of a ContextMenu. */
export function ContextEntries({ entries }: { entries: readonly MenuEntry[] }) {
  return entries.map((entry) => (
    <Fragment key={entry.id}>
      {entry.separatorBefore === true ? <ContextMenuSeparator /> : null}
      <ContextMenuItem
        variant={entry.destructive ? "destructive" : "default"}
        disabled={entry.disabled}
        onClick={entry.onSelect}
      >
        {entry.label}
        {entry.shortcut !== "" ? <ContextMenuShortcut>{entry.shortcut}</ContextMenuShortcut> : null}
      </ContextMenuItem>
    </Fragment>
  ));
}
