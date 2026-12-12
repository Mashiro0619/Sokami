// One session row: the title (or the rename input), the status or the "more" button at its end, and the menu.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@sokami/ui-desktop/components/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@sokami/ui-desktop/components/dropdown-menu";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { InlineRenameInput } from "@sokami/ui-desktop/composed/inline-rename-input";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Columns2, Ellipsis, Pin, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { TITLE_MAX_LENGTH } from "../entries.ts";
import type { Outcome } from "../errors.ts";
import type { RowStatus } from "../rows.ts";
import { ContextEntries, DropdownEntries, menuEntries } from "./session-menu.tsx";

export interface SessionRowProps {
  sessionId: SessionId;
  /** The session's title; empty while it has none. */
  title: string;
  /** Compact relative age shown at the right edge when idle. */
  age: string;
  /** Below a project: indented by one more level. */
  nested: boolean;
  /** The session is the current place. */
  current: boolean;
  /** The session is open in the inactive Split View pane. */
  inSplit?: boolean;
  pinned?: boolean;
  archived?: boolean;
  renameShortcut?: string;
  deleteShortcut?: string;
  status: RowStatus;
  renaming: boolean;
  connected: boolean;
  /** The keyboard focus is asked to come here. */
  focusRequested: boolean;
  t: Translate;
  onOpen(): void;
  onOpenInSplit(): void;
  onTogglePin(): void;
  onEditTags(): void;
  onExportMarkdown(): void;
  onToggleArchive(): void;
  onRename(): void;
  onDelete(): void;
  onSubmitRename(title: string): Promise<Outcome>;
  /** The rename is over; `refocus` when the keyboard ended it and the focus belongs on the row again. */
  onRenameEnd(refocus: boolean): void;
  onFocusChange(focused: boolean): void;
  /** The requested focus has been carried out. */
  onFocusHandled(): void;
}

const STATUS_LABEL = {
  running: "sessions.row.running",
  failed: "sessions.row.failed",
  interrupted: "sessions.row.interrupted",
  unread: "sessions.row.unread",
} as const;

/** The status at the end of a row, with its name for assistive technology and as a tooltip. */
function StatusIcon({ status, t, className }: { status: NonNullable<RowStatus>; t: Translate; className: string }) {
  const label = t(STATUS_LABEL[status]);
  return (
    <Tooltip>
      <TooltipTrigger render={<span role="img" aria-label={label} className={className} />}>
        {status === "running" ? (
          <Spinner className="size-3.5 text-muted-foreground" />
        ) : status === "failed" ? (
          <CircleAlert aria-hidden="true" className="size-4 text-destructive" />
        ) : status === "interrupted" ? (
          <TriangleAlert aria-hidden="true" className="size-4 text-warning" />
        ) : (
          <span className="size-1.5 rounded-full bg-primary" />
        )}
      </TooltipTrigger>
      <TooltipContent side="right">{label}</TooltipContent>
    </Tooltip>
  );
}

/** A tree item. The current session's row is the selected one: filled, and marked with `aria-current`. */
export function SessionRow(props: SessionRowProps) {
  const { sessionId, current, status, renaming, connected, focusRequested, t } = props;
  const [menuOpen, setMenuOpen] = useState(false);
  const [contextOpen, setContextOpen] = useState(false);
  // The tooltip of the title only opens while the title is cut off.
  const [titleTip, setTitleTip] = useState(false);
  const row = useRef<HTMLDivElement>(null);
  const titleElement = useRef<HTMLSpanElement>(null);
  const title = props.title === "" ? t("sessions.row.untitled") : props.title;
  // While a menu of the row is open the "more" button stays, whatever the pointer does.
  const showMore = menuOpen || contextOpen;
  const activePane = current || props.inSplit === true;

  // Focus is the browser's: taken when the list asks for it, once the row is in the document.
  const onFocusHandled = props.onFocusHandled;
  useLayoutEffect(() => {
    if (!focusRequested) return;
    row.current?.focus();
    onFocusHandled();
  }, [focusRequested, onFocusHandled]);

  // A chosen item acts once its menu has closed and given the focus back to the row: the rename input and
  // the delete dialog take the focus themselves, and a menu that is still closing would take it away again.
  const chosen = useRef<(() => void) | null>(null);
  const afterClose = (action: () => void): void => {
    chosen.current = action;
  };
  const onMenuClosed = (open: boolean): void => {
    if (open) return;
    // The focus belongs on the row again, whichever way the menu was opened and closed.
    row.current?.focus();
    const action = chosen.current;
    chosen.current = null;
    action?.();
  };
  const entries = menuEntries({
    t,
    connected,
    pinned: props.pinned === true,
    archived: props.archived === true,
    ...(props.renameShortcut !== undefined ? { renameShortcut: props.renameShortcut } : {}),
    ...(props.deleteShortcut !== undefined ? { deleteShortcut: props.deleteShortcut } : {}),
    onTogglePin: () => afterClose(props.onTogglePin),
    onEditTags: () => afterClose(props.onEditTags),
    onOpenInSplit: () => afterClose(props.onOpenInSplit),
    onExportMarkdown: () => afterClose(props.onExportMarkdown),
    onToggleArchive: () => afterClose(props.onToggleArchive),
    onRename: () => afterClose(props.onRename),
    onDelete: () => afterClose(props.onDelete),
  });

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    // Keys on the button inside the row are its own.
    if (event.target !== event.currentTarget) return;
    if (event.key === "Enter") {
      event.preventDefault();
      props.onOpen();
    } else if (event.key === "ContextMenu" || (event.key === "F10" && event.shiftKey)) {
      event.preventDefault();
      setMenuOpen(true);
    }
  };

  return (
    <ContextMenu onOpenChange={setContextOpen} onOpenChangeComplete={onMenuClosed}>
      <ContextMenuTrigger
        render={
          <div
            ref={row}
            role="treeitem"
            tabIndex={-1}
            aria-current={current ? "true" : undefined}
            aria-selected={current}
            aria-keyshortcuts="Shift+F10"
            data-session-id={sessionId}
          />
        }
        className={cn(
          "group/row flex h-8 cursor-default items-center gap-1.5 rounded-lg px-2 text-ui-sm transition-colors outline-none",
          "focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-sidebar-ring/35",
          props.nested && "pl-6",
          current ? "text-sidebar-accent-foreground" : "text-sidebar-foreground",
          renaming && "h-auto min-h-8 items-start py-1",
        )}
        onClick={(event) => {
          // Ignore React synthetic clicks bubbled from Portaled menus (DropdownMenu / ContextMenu).
          if (!(event.target instanceof Node) || !event.currentTarget.contains(event.target)) return;
          if (!renaming) props.onOpen();
        }}
        onKeyDown={onKeyDown}
        onFocus={() => props.onFocusChange(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) props.onFocusChange(false);
        }}
      >
        {renaming ? (
          <InlineRenameInput
            initialValue={props.title}
            maxLength={TITLE_MAX_LENGTH}
            ariaLabel={t("sessions.rename.label")}
            errorId={`sokami-session-rename-error-${sessionId}`}
            stopClickPropagation
            stopDoubleClickPropagation
            onSubmit={async (nextTitle) => {
              const outcome = await props.onSubmitRename(nextTitle);
              return outcome === null || outcome === "disconnected"
                ? outcome
                : { text: t(outcome.message), details: outcome.details };
            }}
            onEnd={props.onRenameEnd}
          />
        ) : (
          <>
            {props.pinned === true ? (
              <Pin className="size-3 shrink-0 text-warning" aria-label={t("sessions.row.pinned")} />
            ) : null}
            {props.inSplit === true && !current ? (
              <Columns2 className="size-3 shrink-0 text-muted-foreground" aria-label={t("sessions.row.inSplit")} />
            ) : null}
            <Tooltip
              open={titleTip}
              onOpenChange={(open) => {
                const element = titleElement.current;
                setTitleTip(open && element !== null && element.scrollWidth > element.clientWidth);
              }}
            >
              <TooltipTrigger
                render={<span ref={titleElement} className="min-w-0 flex-1 truncate" />}
                onDoubleClick={() => {
                  if (connected) props.onRename();
                }}
              >
                {title}
              </TooltipTrigger>
              <TooltipContent side="right">{title}</TooltipContent>
            </Tooltip>
            <span className="relative flex h-6 shrink-0 items-center justify-end gap-0.5">
              {status === null ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "min-w-6 text-right whitespace-nowrap text-xs text-muted-foreground tabular-nums",
                    !activePane &&
                      "transition-opacity duration-100 group-focus-within/row:opacity-0 group-hover/row:opacity-0 [@media(hover:none)]:hidden",
                    !activePane && showMore && "opacity-0",
                  )}
                >
                  {props.age}
                </span>
              ) : (
                <StatusIcon status={status} t={t} className="flex size-5 shrink-0 items-center justify-center" />
              )}
              <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen} onOpenChangeComplete={onMenuClosed}>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <DropdownMenuTrigger
                        render={
                          <Button
                            variant="ghost"
                            size="icon-xs"
                            aria-label={t("sessions.row.more")}
                            // The list is one Tab stop: from the keyboard the menu opens with Shift+F10.
                            tabIndex={-1}
                            className={cn(
                              "size-6 transition-opacity duration-100 hover:bg-foreground/10",
                              !activePane &&
                                status === null &&
                                "absolute top-1/2 right-0 -translate-y-1/2 [@media(hover:none)]:static [@media(hover:none)]:translate-y-0",
                              !activePane &&
                                !showMore &&
                                "pointer-events-none opacity-0 group-focus-within/row:pointer-events-auto group-focus-within/row:opacity-100 group-hover/row:pointer-events-auto group-hover/row:opacity-100 [@media(hover:none)]:pointer-events-auto [@media(hover:none)]:opacity-100",
                            )}
                            // The button's click is not the row's: it does not open the session.
                            onClick={(event) => event.stopPropagation()}
                            onDoubleClick={(event) => event.stopPropagation()}
                          />
                        }
                      />
                    }
                  >
                    <Ellipsis />
                  </TooltipTrigger>
                  <TooltipContent>{t("sessions.row.more")}</TooltipContent>
                </Tooltip>
                <DropdownMenuContent align="end" className="w-auto min-w-44" finalFocus={row}>
                  <DropdownEntries entries={entries} />
                </DropdownMenuContent>
              </DropdownMenu>
            </span>
          </>
        )}
      </ContextMenuTrigger>
      <ContextMenuContent className="w-auto min-w-44" finalFocus={row}>
        <ContextEntries entries={entries} />
      </ContextMenuContent>
    </ContextMenu>
  );
}
