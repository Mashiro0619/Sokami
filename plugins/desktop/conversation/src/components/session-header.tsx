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
import { useMessageScrollerScrollable } from "@sokami/ui-desktop/components/message-scroller";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { InlineRenameInput } from "@sokami/ui-desktop/composed/inline-rename-input";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Ellipsis, X } from "lucide-react";
import { type ReactNode, useRef, useState } from "react";
import { TITLE_MAX_LENGTH } from "../entries.ts";
import type { Outcome } from "../errors.ts";
import type { ProjectLocation } from "../project-location.ts";

/** Where the session's project is: its name, or the path it had when it was removed. */
function Location({ location, t }: { location: ProjectLocation; t: Translate }) {
  if (location.kind === "none") return null;
  if (location.kind === "project") {
    return (
      <>
        <BreadcrumbItem className="min-w-0 shrink-[4]">
          <Tooltip>
            <TooltipTrigger
              render={
                <span
                  // biome-ignore lint/a11y/noNoninteractiveTabindex: keyboard users can focus the project name to inspect its full path tooltip.
                  tabIndex={0}
                  className="max-w-[200px] min-w-0 truncate rounded-sm text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
                />
              }
            >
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
  /** Whether the session is pinned in the sidebar. */
  pinned?: boolean;
  /** Whether the session is a subagent session (not pinnable in the top-level list). */
  subagent?: boolean;
  /** True when rendered inside a dual-pane split view. */
  splitMode?: boolean;
  /** True when dual-pane split view is stacked vertically (full width keeps project breadcrumb visible). */
  verticalSplit?: boolean;
  /** Whether this pane is the focused pane in Split View (dims inactive pane title subtly). */
  dimmed?: boolean;
  /** True when this header provides the view's single top-level `<h1>` heading. */
  isPrimaryHeading?: boolean;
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
  onTogglePin?(pinned: boolean): void;
  onEditTags?(): void;
  onExportMarkdown?(): void;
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
  const hideLocation = props.splitMode === true && props.verticalSplit !== true;
  const showPin = props.onTogglePin !== undefined && props.archived !== true && props.subagent !== true;
  const hasSessionMetaActions = showPin || props.onEditTags !== undefined || props.onExportMarkdown !== undefined;
  const sessionActionDisabled = !connected || props.title === null;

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
        "flex h-11 shrink-0 items-center gap-1.5 border-b px-4 text-muted-foreground transition-colors",
        props.splitMode === true && "px-3",
        props.splitMode === true &&
          (props.dimmed
            ? "bg-sidebar/85 dark:bg-muted/25"
            : "shadow-[inset_0_2px_0_0_color-mix(in_oklab,var(--foreground)_38%,transparent)]"),
        scrolled ? "border-border/80" : "border-transparent",
      )}
    >
      <Breadcrumb aria-label={t("conversation.header.titleLabel")} className="min-w-0 flex-1 overflow-hidden">
        <BreadcrumbList className="min-w-0 flex-nowrap gap-1.5 overflow-hidden sm:gap-1.5">
          {hideLocation ? null : <Location location={location} t={t} />}
          <BreadcrumbItem className="min-w-0 flex-1 overflow-hidden">
            {editing && props.title !== null ? (
              <InlineRenameInput
                initialValue={props.title}
                maxLength={TITLE_MAX_LENGTH}
                ariaLabel={t("conversation.header.titleLabel")}
                errorId={`sokami-conversation-rename-error-${sessionId}`}
                connected={connected}
                inputClassName="h-7 px-1.5 text-sm"
                floatingError
                stopKeyPropagation={false}
                onSubmit={async (nextTitle) => {
                  const outcome = await props.onSubmitRename(nextTitle);
                  return outcome === null || outcome === "disconnected"
                    ? outcome
                    : { text: t(outcome.message), details: outcome.details };
                }}
                onEnd={endRename}
              />
            ) : (
              <Tooltip
                open={titleTip}
                onOpenChange={(open) => {
                  const element = titleButton.current;
                  const truncated = element !== null && element.scrollWidth > element.clientWidth;
                  const hasHiddenLocation = hideLocation && location.kind !== "none";
                  setTitleTip(open && (!connected || truncated || hasHiddenLocation));
                }}
              >
                {props.isPrimaryHeading ? (
                  <h1 className="flex min-w-0 max-w-full items-center text-sm font-normal">
                    <TooltipTrigger
                      render={
                        <button
                          ref={titleButton}
                          type="button"
                          // Stays focusable without a connection, so that the reason can be read.
                          aria-disabled={!connected || props.title === null}
                          className={cn(
                            "min-w-0 max-w-full truncate rounded-md px-1.5 py-0.5 text-left text-sm font-normal outline-none transition-colors",
                            props.dimmed ? "text-muted-foreground" : "text-foreground",
                            "focus-visible:ring-2 focus-visible:ring-ring/25",
                            connected ? "hover:bg-secondary/80" : "cursor-default",
                          )}
                          onClick={() => {
                            if (connected && props.title !== null) setEditing(true);
                          }}
                        />
                      }
                    >
                      {title}
                    </TooltipTrigger>
                  </h1>
                ) : (
                  <TooltipTrigger
                    render={
                      <button
                        ref={titleButton}
                        type="button"
                        // Stays focusable without a connection, so that the reason can be read.
                        aria-disabled={!connected || props.title === null}
                        className={cn(
                          "min-w-0 max-w-full truncate rounded-md px-1.5 py-0.5 text-left text-sm font-normal outline-none transition-colors",
                          props.dimmed ? "text-muted-foreground" : "text-foreground",
                          "focus-visible:ring-2 focus-visible:ring-ring/25",
                          connected ? "hover:bg-secondary/80" : "cursor-default",
                        )}
                        onClick={() => {
                          if (connected && props.title !== null) setEditing(true);
                        }}
                      />
                    }
                  >
                    {title}
                  </TooltipTrigger>
                )}
                <TooltipContent className="flex-col items-start gap-0.5">
                  <span>{connected ? title : t("conversation.header.disconnected")}</span>
                  {hideLocation && location.kind === "project" ? (
                    <span className="break-all opacity-80">
                      {location.name} · {location.path}
                    </span>
                  ) : null}
                  {hideLocation && location.kind === "removed" ? (
                    <span className="break-all opacity-80">
                      {t("conversation.header.removed")} · {location.path}
                    </span>
                  ) : null}
                </TooltipContent>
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
            {showPin ? (
              <DropdownMenuItem
                disabled={sessionActionDisabled}
                onClick={() => {
                  const nextPinned = props.pinned !== true;
                  chosen.current = () => props.onTogglePin?.(nextPinned);
                }}
              >
                {props.pinned === true ? t("conversation.header.unpin") : t("conversation.header.pin")}
              </DropdownMenuItem>
            ) : null}
            {props.onEditTags !== undefined ? (
              <DropdownMenuItem
                disabled={sessionActionDisabled}
                onClick={() => {
                  chosen.current = () => props.onEditTags?.();
                }}
              >
                {t("conversation.header.editTags")}
              </DropdownMenuItem>
            ) : null}
            {props.onExportMarkdown !== undefined ? (
              <DropdownMenuItem
                disabled={sessionActionDisabled}
                onClick={() => {
                  chosen.current = () => props.onExportMarkdown?.();
                }}
              >
                {t("conversation.header.exportMarkdown")}
              </DropdownMenuItem>
            ) : null}
            {hasSessionMetaActions ? <DropdownMenuSeparator /> : null}
            <DropdownMenuItem
              disabled={sessionActionDisabled}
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
          <IconActionButton
            tooltip={t("conversation.split.close")}
            side="bottom"
            sideOffset={6}
            className="shrink-0 text-muted-foreground hover:text-foreground"
            onClick={(e) => {
              e.stopPropagation();
              props.onCloseSplit?.();
            }}
          >
            <X className="size-4" />
          </IconActionButton>
        ) : null}
        {props.actions}
      </div>
    </header>
  );
}
