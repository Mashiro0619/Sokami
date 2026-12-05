// The session menu: one list of items, rendered both as the "more" dropdown and as the context menu.

import type { Translate } from "@sokami/desktop-i18n";
import { ContextMenuEntries, DropdownMenuEntries } from "@sokami/ui-desktop/composed/menu-entries";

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

export { ContextMenuEntries as ContextEntries, DropdownMenuEntries as DropdownEntries };
