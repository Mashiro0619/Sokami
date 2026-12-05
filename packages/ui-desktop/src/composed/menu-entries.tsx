// Shared menu-item list renderers for DropdownMenu and ContextMenu surfaces.

import { ContextMenuItem, ContextMenuSeparator, ContextMenuShortcut } from "@sokami/ui-desktop/components/context-menu";
import {
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Fragment } from "react";

export interface ActionMenuEntry {
  readonly id: string;
  readonly label: string;
  readonly shortcut?: string | undefined;
  readonly disabled: boolean;
  readonly destructive?: boolean | undefined;
  readonly separatorBefore?: boolean | undefined;
  readonly onSelect: () => void;
}

/** Renders `entries` inside a `DropdownMenuContent`. */
export function DropdownMenuEntries({ entries }: { entries: readonly ActionMenuEntry[] }) {
  return entries.map((entry) => (
    <Fragment key={entry.id}>
      {entry.separatorBefore === true ? <DropdownMenuSeparator /> : null}
      <DropdownMenuItem
        variant={entry.destructive === true ? "destructive" : "default"}
        disabled={entry.disabled}
        onClick={entry.onSelect}
      >
        {entry.label}
        {entry.shortcut !== undefined && entry.shortcut !== "" ? (
          <DropdownMenuShortcut>{entry.shortcut}</DropdownMenuShortcut>
        ) : null}
      </DropdownMenuItem>
    </Fragment>
  ));
}

/** Renders `entries` inside a `ContextMenuContent`. */
export function ContextMenuEntries({ entries }: { entries: readonly ActionMenuEntry[] }) {
  return entries.map((entry) => (
    <Fragment key={entry.id}>
      {entry.separatorBefore === true ? <ContextMenuSeparator /> : null}
      <ContextMenuItem
        variant={entry.destructive === true ? "destructive" : "default"}
        disabled={entry.disabled}
        onClick={entry.onSelect}
      >
        {entry.label}
        {entry.shortcut !== undefined && entry.shortcut !== "" ? (
          <ContextMenuShortcut>{entry.shortcut}</ContextMenuShortcut>
        ) : null}
      </ContextMenuItem>
    </Fragment>
  ));
}
