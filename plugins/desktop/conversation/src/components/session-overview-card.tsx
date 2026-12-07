// Single card in the Multi-Session Overview grid: clickable card body, inline rename, full metadata, and actions.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionSummary } from "@sokami/host-sessions/protocol";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Button } from "@sokami/ui-desktop/components/button";
import { Card, CardContent, CardFooter, CardHeader } from "@sokami/ui-desktop/components/card";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@sokami/ui-desktop/components/dropdown-menu";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
import { InlineRenameInput } from "@sokami/ui-desktop/composed/inline-rename-input";
import { RowError } from "@sokami/ui-desktop/composed/row-error";
import { useLasting } from "@sokami/ui-desktop/hooks/use-lasting";
import { cn } from "@sokami/ui-desktop/lib/utils";
import {
  Bot,
  CheckCheck,
  CircleAlert,
  Columns2,
  Ellipsis,
  Folder,
  GitBranch,
  Pin,
  Sparkles,
  Square,
  TriangleAlert,
} from "lucide-react";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { TITLE_MAX_LENGTH } from "../entries.ts";
import type { Outcome, ShownError } from "../errors.ts";
import type { OverviewCardStatus, PanePlacement, SubagentStats } from "../overview-helpers.ts";
import type { ProjectLocation } from "../project-location.ts";

function formatExactTime(timestamp: number): string {
  const locale =
    typeof document !== "undefined" && document.documentElement.lang !== "" ? document.documentElement.lang : undefined;
  return new Intl.DateTimeFormat(locale, {
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  }).format(new Date(timestamp));
}

export interface SessionOverviewCardProps {
  session: SessionSummary;
  status: OverviewCardStatus;
  location: ProjectLocation;
  /** Hides the redundant project row when cards are already rendered under a project group heading. */
  hideProject?: boolean;
  placement: PanePlacement;
  subagents: SubagentStats | undefined;
  modelName: string;
  ageLabel: string;
  activeTag: string | null;
  connected: boolean;
  canDelete: boolean;
  t: Translate;
  onOpen(sessionId: SessionId): void;
  onOpenInSplit(sessionId: SessionId): void;
  onMarkRead(sessionId: SessionId): void;
  onTogglePin(sessionId: SessionId, pinned: boolean): Promise<void>;
  onSubmitRename(sessionId: SessionId, title: string): Promise<Outcome>;
  onEditTags(sessionId: SessionId): void;
  onExportMarkdown(sessionId: SessionId): void;
  onToggleArchive(sessionId: SessionId, archived: boolean): void;
  onDelete(sessionId: SessionId): void;
  onStopTurn(sessionId: SessionId, runningViaSubagent: boolean): Promise<Outcome>;
  onSelectTag(tag: string): void;
}

/** Interactive session card inside the Multi-Session Overview grid. */
export function SessionOverviewCard({
  session,
  status,
  location,
  hideProject = false,
  placement,
  subagents,
  modelName,
  ageLabel,
  activeTag,
  connected,
  canDelete,
  t,
  onOpen,
  onOpenInSplit,
  onMarkRead,
  onTogglePin,
  onSubmitRename,
  onEditTags,
  onExportMarkdown,
  onToggleArchive,
  onDelete,
  onStopTurn,
  onSelectTag,
}: SessionOverviewCardProps) {
  const [editing, setEditing] = useState(false);
  const [pinning, setPinning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [stopFailure, setStopFailure] = useState<ShownError | null>(null);
  const stoppingSlow = useLasting(stopping);
  const titleButtonRef = useRef<HTMLButtonElement>(null);
  const moreButtonRef = useRef<HTMLButtonElement>(null);
  const pendingMenuAction = useRef<(() => void) | null>(null);

  const displayTitle = session.title === "" ? t("conversation.header.untitled") : session.title;
  const pinned = session.pinned === true;
  const tags = session.tags ?? [];
  const disconnectedHint = t("conversation.header.disconnected");

  // Clear stale stop error once the session stops running or recovers.
  useEffect(() => {
    if (status.kind !== "running" && stopFailure !== null) {
      setStopFailure(null);
    }
  }, [status.kind, stopFailure]);

  const handleCardClick = (event: MouseEvent<HTMLDivElement>): void => {
    if (editing) return;
    if (
      event.target instanceof Element &&
      event.target.closest('button, a, input, [data-overview-interactive="true"]')
    ) {
      return;
    }
    if (typeof window !== "undefined" && (window.getSelection()?.toString() ?? "") !== "") return;
    onOpen(session.id);
  };

  const handleTogglePin = async (): Promise<void> => {
    if (!connected || pinning) return;
    setPinning(true);
    try {
      await onTogglePin(session.id, !pinned);
    } finally {
      setPinning(false);
    }
  };

  const handleStop = async (): Promise<void> => {
    if (!connected || stopping) return;
    setStopping(true);
    setStopFailure(null);
    try {
      const outcome = await onStopTurn(session.id, status.runningViaSubagent);
      if (outcome !== null && outcome !== "disconnected") {
        setStopFailure(outcome);
      }
    } finally {
      setStopping(false);
    }
  };

  const endRename = (): void => {
    setEditing(false);
    requestAnimationFrame(() => titleButtonRef.current?.focus());
  };

  const renderPrimaryStatus = () => {
    switch (status.kind) {
      case "running":
        return (
          <Badge variant="secondary" className="gap-1.5 font-normal text-foreground">
            <Spinner className="size-2.5" />
            {status.runningViaSubagent
              ? t("conversation.overview.runningSubagent")
              : t("conversation.overview.running")}
          </Badge>
        );
      case "failed":
        return (
          <Badge variant="destructive" className="gap-1 font-normal">
            <CircleAlert className="size-3" aria-hidden="true" />
            {t("conversation.overview.failed")}
          </Badge>
        );
      case "interrupted":
        return (
          <Badge variant="warning" className="gap-1 font-normal">
            <TriangleAlert className="size-3" aria-hidden="true" />
            {t("conversation.overview.interrupted")}
          </Badge>
        );
      case "stopped":
        return (
          <span className="inline-flex h-5 items-center gap-1.5 text-xs text-muted-foreground">
            <span className="size-1.5 rounded-full bg-muted-foreground/50" aria-hidden="true" />
            <span>{t("conversation.overview.stopped")}</span>
          </span>
        );
      case "idle":
        return (
          <span className="inline-flex h-5 items-center gap-1.5 text-xs text-muted-foreground">
            <span
              className={cn(
                "size-1.5 rounded-full",
                session.lastTurn?.status === "completed" ? "bg-success/75" : "bg-muted-foreground/40",
              )}
              aria-hidden="true"
            />
            <span>
              {session.lastTurn?.status === "completed"
                ? t("conversation.overview.completed")
                : t("conversation.overview.idle")}
            </span>
          </span>
        );
    }
  };

  const reasoningLabel = session.reasoning !== "off" ? t(`conversation.reasoning.${session.reasoning}`) : "";
  const modelText = modelName !== "" && reasoningLabel !== "" ? `${modelName} · ${reasoningLabel}` : modelName;

  const exactTime = formatExactTime(session.lastActivityAt);

  return (
    <Card
      size="sm"
      onClick={handleCardClick}
      className={cn(
        "justify-between overflow-hidden rounded-2xl border-0 bg-secondary/30 pb-0 shadow-none ring-1 ring-foreground/7 transition-[box-shadow,background-color] dark:bg-card/85 dark:ring-foreground/8",
        !editing && "cursor-pointer hover:bg-secondary/45 hover:ring-foreground/15 dark:hover:ring-foreground/18",
        placement !== null && "ring-foreground/22 dark:ring-foreground/24",
      )}
    >
      <CardHeader className="gap-2 pb-0">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {editing ? (
              <InlineRenameInput
                initialValue={session.title}
                maxLength={TITLE_MAX_LENGTH}
                ariaLabel={t("conversation.header.titleLabel")}
                errorId={`sokami-overview-rename-error-${session.id}`}
                connected={connected}
                inputClassName="h-7 px-1.5 text-sm"
                dataOverviewInteractive
                onSubmit={async (nextTitle) => {
                  const outcome = await onSubmitRename(session.id, nextTitle);
                  return outcome === null || outcome === "disconnected"
                    ? outcome
                    : { text: t(outcome.message), details: outcome.details };
                }}
                onEnd={endRename}
              />
            ) : (
              <>
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        ref={titleButtonRef}
                        type="button"
                        className="min-w-0 truncate rounded-sm text-left text-sm font-normal text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring/25"
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(session.id);
                        }}
                      />
                    }
                  >
                    {displayTitle}
                  </TooltipTrigger>
                  <TooltipContent>{displayTitle}</TooltipContent>
                </Tooltip>
                {placement !== null ? (
                  <Badge variant="secondary" className="shrink-0 font-normal">
                    {placement === "primary"
                      ? t("conversation.overview.inPrimary")
                      : t("conversation.overview.inSecondary")}
                  </Badge>
                ) : null}
              </>
            )}
          </div>

          <div data-overview-interactive="true" className="flex shrink-0 items-center gap-0.5">
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <Button
                  type="button"
                  variant="ghost"
                  size="icon-xs"
                  disabled={!connected || pinning}
                  focusableWhenDisabled={!connected}
                  aria-label={pinned ? t("conversation.overview.unpin") : t("conversation.overview.pin")}
                  aria-pressed={pinned}
                  className={cn(
                    "transition-opacity",
                    pinned
                      ? "text-warning hover:text-warning"
                      : "text-muted-foreground opacity-0 hover:text-foreground group-hover/card:opacity-100 group-focus-within/card:opacity-100 pointer-coarse:opacity-100",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    void handleTogglePin();
                  }}
                >
                  <Pin className="size-3.5" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {!connected
                  ? disconnectedHint
                  : pinned
                    ? t("conversation.overview.unpin")
                    : t("conversation.overview.pin")}
              </TooltipContent>
            </Tooltip>

            <DropdownMenu
              onOpenChangeComplete={(open) => {
                if (open) return;
                const action = pendingMenuAction.current;
                pendingMenuAction.current = null;
                action?.();
              }}
            >
              <Tooltip>
                <TooltipTrigger
                  render={
                    <DropdownMenuTrigger
                      render={
                        <Button
                          ref={moreButtonRef}
                          type="button"
                          variant="ghost"
                          size="icon-xs"
                          aria-label={t("conversation.header.more")}
                          className="text-muted-foreground hover:text-foreground"
                          onClick={(event) => event.stopPropagation()}
                        />
                      }
                    />
                  }
                >
                  <Ellipsis className="size-3.5" />
                </TooltipTrigger>
                <TooltipContent>{t("conversation.header.more")}</TooltipContent>
              </Tooltip>

              <DropdownMenuContent align="end" className="w-auto min-w-44" finalFocus={moreButtonRef}>
                <DropdownMenuItem
                  onClick={() => {
                    pendingMenuAction.current = () => onOpen(session.id);
                  }}
                >
                  {placement !== null ? t("conversation.overview.returnToSession") : t("conversation.overview.open")}
                </DropdownMenuItem>
                {placement !== "primary" ? (
                  <DropdownMenuItem
                    onClick={() => {
                      pendingMenuAction.current = () =>
                        placement === "secondary" ? onOpen(session.id) : onOpenInSplit(session.id);
                    }}
                  >
                    {placement === "secondary"
                      ? t("conversation.overview.focusSplit")
                      : t("conversation.overview.openSplit")}
                  </DropdownMenuItem>
                ) : null}
                {status.unread ? (
                  <DropdownMenuItem
                    onClick={() => {
                      pendingMenuAction.current = () => onMarkRead(session.id);
                    }}
                  >
                    {t("conversation.overview.markRead")}
                  </DropdownMenuItem>
                ) : null}
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!connected || pinning}
                  onClick={() => {
                    pendingMenuAction.current = () => void handleTogglePin();
                  }}
                >
                  {pinned ? t("conversation.overview.unpin") : t("conversation.overview.pin")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!connected}
                  onClick={() => {
                    pendingMenuAction.current = () => setEditing(true);
                  }}
                >
                  {t("conversation.header.rename")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!connected}
                  onClick={() => {
                    pendingMenuAction.current = () => onEditTags(session.id);
                  }}
                >
                  {t("conversation.overview.editTags")}
                </DropdownMenuItem>
                <DropdownMenuItem
                  disabled={!connected}
                  onClick={() => {
                    pendingMenuAction.current = () => onExportMarkdown(session.id);
                  }}
                >
                  {t("conversation.overview.exportMarkdown")}
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  disabled={!connected}
                  onClick={() => {
                    pendingMenuAction.current = () => onToggleArchive(session.id, true);
                  }}
                >
                  {t("conversation.overview.archive")}
                </DropdownMenuItem>
                {canDelete ? (
                  <>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem
                      variant="destructive"
                      disabled={!connected}
                      onClick={() => {
                        pendingMenuAction.current = () => onDelete(session.id);
                      }}
                    >
                      {t("conversation.header.delete")}
                    </DropdownMenuItem>
                  </>
                ) : null}
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            {renderPrimaryStatus()}
            {status.unread ? (
              <Badge variant="secondary" className="gap-1.5 bg-primary/10 font-normal text-foreground">
                <span className="size-1.5 rounded-full bg-primary" aria-hidden="true" />
                {t("conversation.overview.unread")}
              </Badge>
            ) : null}
          </div>
          <Tooltip>
            <TooltipTrigger
              render={<span className="shrink-0 text-xs text-muted-foreground tabular-nums">{ageLabel}</span>}
            />
            <TooltipContent>{t("conversation.overview.lastActivity", { time: exactTime })}</TooltipContent>
          </Tooltip>
        </div>
      </CardHeader>

      <CardContent className="flex flex-col gap-2">
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground empty:hidden">
          {hideProject ? null : location.kind === "project" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex max-w-full items-center gap-1 truncate">
                    <Folder className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{location.name}</span>
                  </span>
                }
              />
              <TooltipContent className="break-all">{location.path}</TooltipContent>
            </Tooltip>
          ) : location.kind === "removed" ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex max-w-full items-center gap-1 truncate">
                    <Folder className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{session.removedProject?.name || location.tail}</span>
                    <Badge variant="outline" className="px-1.5 text-xs font-normal">
                      {t("conversation.header.removed")}
                    </Badge>
                  </span>
                }
              />
              <TooltipContent className="flex-col items-start gap-0.5">
                <span className="break-all">{location.path}</span>
                <span>{t("conversation.header.removedHint")}</span>
              </TooltipContent>
            </Tooltip>
          ) : (
            <span className="inline-flex items-center gap-1">
              <Folder className="size-3 shrink-0 opacity-60" aria-hidden="true" />
              <span>{t("conversation.overview.noProject")}</span>
            </span>
          )}

          {session.worktree !== undefined ? (
            <Tooltip>
              <TooltipTrigger
                render={
                  <span className="inline-flex max-w-[180px] items-center gap-1 truncate font-mono">
                    <GitBranch className="size-3 shrink-0" aria-hidden="true" />
                    <span className="truncate">{session.worktree.branch}</span>
                  </span>
                }
              />
              <TooltipContent className="flex-col items-start gap-0.5">
                <span className="font-mono">
                  {t("conversation.overview.worktreeTip", {
                    branch: session.worktree.branch,
                    base: session.worktree.baseBranch,
                  })}
                </span>
                <span className="break-all text-muted-foreground">{session.worktree.path}</span>
              </TooltipContent>
            </Tooltip>
          ) : null}

          {modelText !== "" ? (
            <span className="inline-flex max-w-[180px] items-center gap-1 truncate">
              <Sparkles className="size-3 shrink-0" aria-hidden="true" />
              <span className="truncate">{modelText}</span>
            </span>
          ) : null}

          {subagents !== undefined && subagents.total > 0 ? (
            <span className="inline-flex items-center gap-1 tabular-nums">
              <Bot className="size-3 shrink-0" aria-hidden="true" />
              <span>
                {subagents.running > 0
                  ? t("conversation.overview.subagentsRunning", {
                      total: subagents.total,
                      running: subagents.running,
                    })
                  : t("conversation.overview.subagentsTotal", { total: subagents.total })}
              </span>
            </span>
          ) : null}
        </div>

        {tags.length > 0 ? (
          <div data-overview-interactive="true" className="flex flex-wrap gap-1">
            {tags.map((tag) => {
              const selected = activeTag === tag;
              return (
                <Button
                  key={tag}
                  type="button"
                  variant={selected ? "secondary" : "outline"}
                  size="xs"
                  aria-pressed={selected}
                  className={cn(
                    "h-5 px-2 text-xs font-normal",
                    selected ? "border-foreground/25 bg-accent text-accent-foreground" : "text-muted-foreground",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectTag(tag);
                  }}
                >
                  #{tag}
                </Button>
              );
            })}
          </div>
        ) : null}

        {stopFailure === null ? null : (
          <div data-overview-interactive="true">
            <RowError className="mt-0">{t(stopFailure.message)}</RowError>
            {stopFailure.details === null ? null : <Details className="mt-1" text={stopFailure.details} />}
          </div>
        )}
      </CardContent>

      <CardFooter
        data-overview-interactive="true"
        className="flex-wrap justify-between gap-2 border-t border-border/60 py-2"
      >
        <div className="flex flex-wrap items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            variant="secondary"
            onClick={(event) => {
              event.stopPropagation();
              onOpen(session.id);
            }}
          >
            {placement !== null ? t("conversation.overview.returnToSession") : t("conversation.overview.open")}
          </Button>
          {placement === "primary" ? (
            <Tooltip>
              <TooltipTrigger render={<span className="inline-flex" />}>
                <Button type="button" size="sm" variant="ghost" disabled focusableWhenDisabled>
                  <Columns2 className="size-3.5" />
                  {t("conversation.overview.openSplit")}
                </Button>
              </TooltipTrigger>
              <TooltipContent>{t("conversation.overview.alreadyInPrimaryHint")}</TooltipContent>
            </Tooltip>
          ) : (
            <Button
              type="button"
              size="sm"
              variant="ghost"
              className="text-muted-foreground hover:bg-secondary/80 hover:text-foreground"
              onClick={(event) => {
                event.stopPropagation();
                if (placement === "secondary") onOpen(session.id);
                else onOpenInSplit(session.id);
              }}
            >
              <Columns2 className="size-3.5" />
              {placement === "secondary" ? t("conversation.overview.focusSplit") : t("conversation.overview.openSplit")}
            </Button>
          )}
        </div>

        {status.kind === "running" ? (
          <Tooltip disabled={connected}>
            <TooltipTrigger render={<span className="inline-flex" />}>
              <Button
                type="button"
                size="sm"
                variant="destructive"
                disabled={!connected || stopping}
                focusableWhenDisabled={!connected}
                onClick={(event) => {
                  event.stopPropagation();
                  void handleStop();
                }}
              >
                {stoppingSlow ? <Spinner className="size-3" /> : <Square className="size-3" />}
                {stopping ? t("conversation.overview.stopping") : t("conversation.overview.stop")}
              </Button>
            </TooltipTrigger>
            <TooltipContent>{disconnectedHint}</TooltipContent>
          </Tooltip>
        ) : status.unread ? (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="text-muted-foreground hover:text-foreground"
            onClick={(event) => {
              event.stopPropagation();
              onMarkRead(session.id);
            }}
          >
            <CheckCheck className="size-3.5" />
            {t("conversation.overview.markRead")}
          </Button>
        ) : null}
      </CardFooter>
    </Card>
  );
}
