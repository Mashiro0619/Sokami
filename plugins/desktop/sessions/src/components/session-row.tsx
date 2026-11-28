// One session row: the title (or the rename input), the status or the "more" button at its end, and the menu.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import { Button } from "@sokami/ui-desktop/components/button";
import { ContextMenu, ContextMenuContent, ContextMenuTrigger } from "@sokami/ui-desktop/components/context-menu";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@sokami/ui-desktop/components/dropdown-menu";
import { Input } from "@sokami/ui-desktop/components/input";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { CircleAlert, Columns2, Ellipsis, Pin, TriangleAlert } from "lucide-react";
import { type KeyboardEvent, useEffect, useLayoutEffect, useRef, useState } from "react";
import { TITLE_MAX_LENGTH } from "../entries.ts";
import type { Outcome, ShownError } from "../errors.ts";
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

interface RenameInputProps {
  sessionId: SessionId;
  title: string;
  t: Translate;
  onSubmit(title: string): Promise<Outcome>;
  onEnd(refocus: boolean): void;
}

/** The title as an input. Mounted for one rename: the request's state and its failure go away with it. */
function RenameInput({ sessionId, title, t, onSubmit, onEnd }: RenameInputProps) {
  // The text is the user's from here on: a title that arrives meanwhile does not replace it.
  const [value, setValue] = useState(title);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ShownError | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = `sokami-session-rename-error-${sessionId}`;
  // Focus and selection are the browser's: taken once, when the input appears.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const confirm = (refocus: boolean): void => {
    if (pending) return;
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === title) {
      onEnd(refocus);
      return;
    }
    setPending(true);
    onSubmit(trimmed).then((outcome) => {
      setPending(false);
      if (outcome === null) onEnd(refocus);
      // The connection ended: the input stays open with its text, unmarked.
      else if (outcome === "disconnected") setFailure(null);
      else setFailure(outcome);
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    // Keys typed here are text editing: neither the tree nor the row acts on them.
    event.stopPropagation();
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      confirm(true);
    } else if (event.key === "Escape") {
      // Only the rename is cancelled: nothing behind it reacts to this Esc.
      event.preventDefault();
      if (!pending) onEnd(true);
    }
  };
  return (
    <div className="min-w-0 flex-1">
      <Input
        ref={input}
        value={value}
        maxLength={TITLE_MAX_LENGTH}
        readOnly={pending}
        aria-label={t("sessions.rename.label")}
        aria-invalid={failure !== null}
        aria-describedby={failure === null ? undefined : errorId}
        className="h-6 px-1.5 text-sm"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKeyDown}
        onClick={(event) => event.stopPropagation()}
        onDoubleClick={(event) => event.stopPropagation()}
        // After a failure leaving the input no longer confirms: the text stays for another try, Esc gives up.
        onBlur={() => {
          if (failure === null) confirm(false);
        }}
      />
      {failure === null ? null : (
        <>
          <RowError id={errorId}>{t(failure.message)}</RowError>
          {failure.details === null ? null : <Details className="mt-1" text={failure.details} />}
        </>
      )}
    </div>
  );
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
            data-session-id={sessionId}
          />
        }
        className={cn(
          "group/row flex h-8 cursor-default items-center gap-1.5 rounded-lg px-2 text-[13px] outline-none",
          "hover:bg-sidebar-accent hover:text-sidebar-foreground focus-visible:ring-2 focus-visible:ring-ring",
          props.nested && "pl-7",
          current
            ? "bg-sidebar-accent text-sidebar-accent-foreground"
            : props.inSplit === true
              ? "bg-sidebar-accent/45 text-sidebar-foreground"
              : "text-sidebar-foreground/75",
          renaming && "h-auto min-h-8 items-start py-1",
        )}
        onClick={() => {
          if (!renaming) props.onOpen();
        }}
        onKeyDown={onKeyDown}
        onFocus={() => props.onFocusChange(true)}
        onBlur={(event) => {
          if (!event.currentTarget.contains(event.relatedTarget)) props.onFocusChange(false);
        }}
      >
        {renaming ? (
          <RenameInput
            sessionId={sessionId}
            title={props.title}
            t={t}
            onSubmit={props.onSubmitRename}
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
            <span className="flex h-5 min-w-5 shrink-0 items-center justify-end gap-1">
              {status === null ? (
                <span
                  aria-hidden="true"
                  className={cn(
                    "text-xs text-muted-foreground/60 tabular-nums group-focus-within/row:hidden group-hover/row:hidden [@media(hover:none)]:hidden",
                    showMore && "hidden",
                  )}
                >
                  {props.age}
                </span>
              ) : (
                <StatusIcon
                  status={status}
                  t={t}
                  className={cn(
                    "flex size-5 items-center justify-center group-focus-within/row:hidden group-hover/row:hidden [@media(hover:none)]:flex!",
                    showMore && "hidden",
                  )}
                />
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
                              "hidden size-6 hover:bg-foreground/10 group-focus-within/row:inline-flex group-hover/row:inline-flex [@media(hover:none)]:inline-flex",
                              showMore && "inline-flex",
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
                <DropdownMenuContent align="start" className="w-auto min-w-44" finalFocus={row}>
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
