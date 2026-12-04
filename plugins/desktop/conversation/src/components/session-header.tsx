// The title bar of a session: where its project is, its title (renamed in place) and the "more" menu.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import { Badge } from "@sokami/ui-desktop/components/badge";
import {
  Breadcrumb,
  BreadcrumbItem,
  BreadcrumbList,
  BreadcrumbSeparator,
} from "@sokami/ui-desktop/components/breadcrumb";
import { Button } from "@sokami/ui-desktop/components/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Input } from "@sokami/ui-desktop/components/input";
import { useMessageScrollerScrollable } from "@sokami/ui-desktop/components/message-scroller";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Ellipsis, X } from "lucide-react";
import { type KeyboardEvent, type ReactNode, useEffect, useRef, useState } from "react";
import { TITLE_MAX_LENGTH } from "../entries.ts";
import type { Outcome, ShownError } from "../errors.ts";
import type { ProjectLocation } from "../project-location.ts";

interface TitleInputProps {
  sessionId: SessionId;
  title: string;
  connected: boolean;
  t: Translate;
  onSubmit(title: string): Promise<Outcome>;
  onEnd(): void;
}

/** The title as an input. Mounted for one rename: the request's state and its failure go away with it. */
function TitleInput({ sessionId, title, connected, t, onSubmit, onEnd }: TitleInputProps) {
  // The text is the user's from here on: a title that arrives meanwhile does not replace it.
  const [value, setValue] = useState(title);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ShownError | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const errorId = `sokami-conversation-rename-error-${sessionId}`;
  // Focus and selection are the browser's: taken once, when the input appears.
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);

  const confirm = (): void => {
    if (pending) return;
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === title) {
      onEnd();
      return;
    }
    // Without a connection nothing is sent: the text stays for when it is back.
    if (!connected) return;
    setPending(true);
    void onSubmit(trimmed).then((outcome) => {
      setPending(false);
      if (outcome === null) onEnd();
      // The connection ended: the input stays open with its text, unmarked.
      else if (outcome === "disconnected") setFailure(null);
      else setFailure(outcome);
    });
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      confirm();
    } else if (event.key === "Escape") {
      // Only the rename is cancelled: nothing behind it reacts to this Esc.
      event.preventDefault();
      event.stopPropagation();
      if (!pending) onEnd();
    }
  };
  return (
    <div className="relative min-w-0 flex-1">
      <Input
        ref={input}
        value={value}
        maxLength={TITLE_MAX_LENGTH}
        readOnly={pending}
        aria-label={t("conversation.header.titleLabel")}
        aria-invalid={failure !== null}
        aria-describedby={failure === null ? undefined : errorId}
        className="h-7 px-1.5 text-sm"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKeyDown}
        // After a failure leaving the input no longer confirms: the text stays for another try, Esc gives up.
        onBlur={() => {
          if (failure === null) confirm();
        }}
      />
      {failure === null ? null : (
        // Below the bar, over the conversation: the bar keeps its height.
        <div className="absolute top-full left-0 z-10 mt-1 w-full rounded-lg bg-popover p-2 text-popover-foreground shadow-md ring-1 ring-foreground/10">
          <RowError id={errorId} className="mt-0">
            {t(failure.message)}
          </RowError>
          {failure.details === null ? null : <Details className="mt-1" text={failure.details} />}
        </div>
      )}
    </div>
  );
}

/** Where the session's project is: its name, or the path it had when it was removed. */
function Location({ location, t }: { location: ProjectLocation; t: Translate }) {
  if (location.kind === "none") return null;
  if (location.kind === "project") {
    return (
      <>
        <BreadcrumbItem className="min-w-0 shrink-[4]">
          <Tooltip>
            <TooltipTrigger render={<span className="max-w-[200px] min-w-0 truncate text-xs" />}>
              {location.name}
            </TooltipTrigger>
            <TooltipContent className="break-all">{location.path}</TooltipContent>
          </Tooltip>
        </BreadcrumbItem>
        <BreadcrumbSeparator>/</BreadcrumbSeparator>
      </>
    );
  }
  return (
    <>
      <BreadcrumbItem className="min-w-0 shrink-[4]">
        <Tooltip>
          <TooltipTrigger
            render={
              <span
                // biome-ignore lint/a11y/noNoninteractiveTabindex: the path takes the focus so that the keyboard reaches its explanation.
                tabIndex={0}
                role="note"
                aria-label={t("conversation.header.removedLabel", { path: location.path })}
                className="flex min-w-0 items-center gap-1.5 rounded-sm text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
              />
            }
          >
            {/* The last folder stays whole; what is before it is what gets cut. */}
            <span className="flex max-w-[240px] min-w-0">
              <span className="min-w-0 truncate">{location.head}</span>
              <span className="max-w-[140px] shrink-0 truncate">{location.tail}</span>
            </span>
            <Badge variant="outline">{t("conversation.header.removed")}</Badge>
          </TooltipTrigger>
          <TooltipContent className="flex-col items-start gap-0.5">
            <span className="break-all">{location.path}</span>
            <span>{t("conversation.header.removedHint")}</span>
          </TooltipContent>
        </Tooltip>
      </BreadcrumbItem>
      <BreadcrumbSeparator>/</BreadcrumbSeparator>
    </>
  );
}

export interface SessionHeaderProps {
  sessionId: SessionId;
  /** The session's title; empty while it has none, `null` while its summary is not there. */
  title: string | null;
  /** Whether the session is currently archived (opened from Settings). */
  archived?: boolean;
  /** Whether this pane is the focused pane in Split View (dims inactive pane title subtly). */
  dimmed?: boolean;
  location: ProjectLocation;
  connected: boolean;
  /** `sessions.delete` is registered. */
  canDelete: boolean;
  /** Optional split-pane close action rendered inline in the single top bar. */
  onCloseSplit?: () => void;
  /** Optional workbench-level trailing action controls (`workbench.main.actions`). */
  actions?: ReactNode;
  t: Translate;
  onSubmitRename(title: string): Promise<Outcome>;
  onToggleArchive?(archived: boolean): void;
  onDelete(): void;
}

/** Does not scroll with the conversation; a line below it appears once the conversation has scrolled. */
export function SessionHeader(props: SessionHeaderProps) {
  const { sessionId, location, connected, t } = props;
  const [editing, setEditing] = useState(false);
  // The tooltip of the title only opens while the title is cut off, or to say why it cannot be renamed.
  const [titleTip, setTitleTip] = useState(false);
  const titleButton = useRef<HTMLButtonElement>(null);
  const moreButton = useRef<HTMLButtonElement>(null);
  const scrolled = useMessageScrollerScrollable().start;
  const title = props.title === null || props.title === "" ? t("conversation.header.untitled") : props.title;

  // A chosen item acts once the menu has closed: the input takes the focus itself, and a menu that is still
  // closing would take it away again.
  const chosen = useRef<(() => void) | null>(null);
  const onMenuClosed = (open: boolean): void => {
    if (open) return;
    const action = chosen.current;
    chosen.current = null;
    action?.();
  };
  const endRename = (): void => {
    setEditing(false);
    // The focus goes back to where the title is, once it is a button again.
    requestAnimationFrame(() => titleButton.current?.focus());
  };

  return (
    <header
      className={cn(
        "flex h-11 shrink-0 items-center gap-2 border-b px-4 text-muted-foreground",
        scrolled ? "border-border" : "border-transparent",
      )}
    >
      <Breadcrumb aria-label={t("conversation.header.titleLabel")} className="min-w-0 flex-1">
        <BreadcrumbList className="flex-nowrap gap-1.5">
          <Location location={location} t={t} />
          <BreadcrumbItem className="min-w-0 flex-1">
            {editing && props.title !== null ? (
              <TitleInput
                sessionId={sessionId}
                title={props.title}
                connected={connected}
                t={t}
                onSubmit={props.onSubmitRename}
                onEnd={endRename}
              />
            ) : (
              <Tooltip
                open={titleTip}
                onOpenChange={(open) => {
                  const element = titleButton.current;
                  setTitleTip(open && (!connected || (element !== null && element.scrollWidth > element.clientWidth)));
                }}
              >
                <TooltipTrigger
                  render={
                    <button
                      ref={titleButton}
                      type="button"
                      // Stays focusable without a connection, so that the reason can be read.
                      aria-disabled={!connected || props.title === null}
                      className={cn(
                        "min-w-0 truncate rounded-sm px-1 text-left text-sm outline-none transition-colors",
                        props.dimmed ? "text-muted-foreground" : "text-foreground",
                        "focus-visible:ring-2 focus-visible:ring-ring",
                        connected ? "hover:bg-muted" : "cursor-default",
                      )}
                      onClick={() => {
                        if (connected && props.title !== null) setEditing(true);
                      }}
                    />
                  }
                >
                  {title}
                </TooltipTrigger>
                <TooltipContent>{connected ? title : t("conversation.header.disconnected")}</TooltipContent>
              </Tooltip>
            )}
            {props.archived === true ? (
              <div className="ml-1.5 flex shrink-0 items-center gap-1">
                <Badge variant="secondary">{t("conversation.header.archived")}</Badge>
                {props.onToggleArchive !== undefined ? (
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    disabled={!connected}
                    onClick={() => props.onToggleArchive?.(false)}
                  >
                    {t("conversation.header.unarchive")}
                  </Button>
                ) : null}
              </div>
            ) : null}
          </BreadcrumbItem>
        </BreadcrumbList>
      </Breadcrumb>
      <div data-slot="main-actions" className="flex h-full shrink-0 items-center gap-1">
        <DropdownMenu onOpenChangeComplete={onMenuClosed}>
          <Tooltip>
            <TooltipTrigger
              render={
                <DropdownMenuTrigger
                  render={
                    <Button
                      ref={moreButton}
                      variant="ghost"
                      size="icon-sm"
                      className="shrink-0 text-muted-foreground hover:text-foreground"
                      aria-label={t("conversation.header.more")}
                    />
                  }
                />
              }
            >
              <Ellipsis />
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {t("conversation.header.more")}
            </TooltipContent>
          </Tooltip>
          <DropdownMenuContent align="end" className="w-auto min-w-44" finalFocus={moreButton}>
            <DropdownMenuItem
              disabled={!connected || props.title === null}
              onClick={() => {
                chosen.current = () => setEditing(true);
              }}
            >
              {t("conversation.header.rename")}
            </DropdownMenuItem>
            {props.onToggleArchive !== undefined ? (
              <DropdownMenuItem
                disabled={!connected}
                onClick={() => {
                  const nextArchived = props.archived !== true;
                  chosen.current = () => props.onToggleArchive?.(nextArchived);
                }}
              >
                {props.archived === true ? t("conversation.header.unarchive") : t("conversation.header.archive")}
              </DropdownMenuItem>
            ) : null}
            {props.canDelete ? (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  variant="destructive"
                  disabled={!connected}
                  onClick={() => {
                    chosen.current = props.onDelete;
                  }}
                >
                  {t("conversation.header.delete")}
                </DropdownMenuItem>
              </>
            ) : null}
          </DropdownMenuContent>
        </DropdownMenu>
        {props.onCloseSplit !== undefined ? (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-sm"
                  aria-label={t("conversation.split.close")}
                  className="shrink-0 text-muted-foreground hover:text-foreground"
                  onClick={(e) => {
                    e.stopPropagation();
                    props.onCloseSplit?.();
                  }}
                />
              }
            >
              <X className="size-4" />
            </TooltipTrigger>
            <TooltipContent side="bottom" sideOffset={6}>
              {t("conversation.split.close")}
            </TooltipContent>
          </Tooltip>
        ) : null}
        {props.actions}
      </div>
    </header>
  );
}
