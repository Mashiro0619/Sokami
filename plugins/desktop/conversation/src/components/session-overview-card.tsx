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
import { Input } from "@sokami/ui-desktop/components/input";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import { Tooltip, TooltipContent, TooltipTrigger } from "@sokami/ui-desktop/components/tooltip";
import { Details } from "@sokami/ui-desktop/composed/details";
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
import { type KeyboardEvent, type MouseEvent, useEffect, useRef, useState } from "react";
import { TITLE_MAX_LENGTH } from "../entries.ts";
import type { Outcome, ShownError } from "../errors.ts";
import type { OverviewCardStatus, PanePlacement, SubagentStats } from "../overview-helpers.ts";
import type { ProjectLocation } from "../project-location.ts";

const EXACT_TIME_FORMAT = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

export interface SessionOverviewCardProps {
  session: SessionSummary;
  status: OverviewCardStatus;
  location: ProjectLocation;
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

interface CardRenameInputProps {
  sessionId: SessionId;
  title: string;
  connected: boolean;
  t: Translate;
  onSubmit(title: string): Promise<Outcome>;
  onEnd(): void;
}

function CardRenameInput({ sessionId, title, connected, t, onSubmit, onEnd }: CardRenameInputProps) {
  const [value, setValue] = useState(title);
  const [pending, setPending] = useState(false);
  const [failure, setFailure] = useState<ShownError | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const errorId = `sokami-overview-rename-error-${sessionId}`;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
  }, []);

  const confirm = (): void => {
    if (pending) return;
    const trimmed = value.trim();
    if (trimmed === "" || trimmed === title) {
      onEnd();
      return;
    }
    if (!connected) return;
    setPending(true);
    void onSubmit(trimmed).then((outcome) => {
      setPending(false);
      if (outcome === null) onEnd();
      else if (outcome === "disconnected") setFailure(null);
      else setFailure(outcome);
    });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>): void => {
    event.stopPropagation();
    if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      confirm();
    } else if (event.key === "Escape") {
      event.preventDefault();
      if (!pending) onEnd();
    }
  };

  return (
    <div data-overview-interactive="true" className="min-w-0 flex-1">
      <Input
        ref={inputRef}
        value={value}
        maxLength={TITLE_MAX_LENGTH}
        readOnly={pending}
        aria-label={t("conversation.header.titleLabel")}
        aria-invalid={failure !== null}
        aria-describedby={failure === null ? undefined : errorId}
        className="h-7 px-1.5 text-sm"
        onChange={(event) => setValue(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={() => {
          if (failure === null) confirm();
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

/** Interactive session card inside the Multi-Session Overview grid. */
export function SessionOverviewCard({
  session,
  status,
  location,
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
          <Badge variant="default" className="gap-1">
            <Spinner className="size-2.5" />
            {status.runningViaSubagent
              ? t("conversation.overview.runningSubagent")
              : t("conversation.overview.running")}
          </Badge>
        );
      case "failed":
        return (
          <Badge variant="destructive" className="gap-1">
            <CircleAlert className="size-3" aria-hidden="true" />
            {t("conversation.overview.failed")}
          </Badge>
        );
      case "interrupted":
        return (
          <Badge variant="warning" className="gap-1">
            <TriangleAlert className="size-3" aria-hidden="true" />
            {t("conversation.overview.interrupted")}
          </Badge>
        );
      case "stopped":
        return (
          <Badge variant="outline" className="text-muted-foreground">
            {t("conversation.overview.stopped")}
          </Badge>
        );
      case "idle":
        return (
          <Badge variant="outline" className="text-muted-foreground">
            {t("conversation.overview.idle")}
          </Badge>
        );
    }
  };

  const reasoningLabel = session.reasoning !== "off" ? t(`conversation.reasoning.${session.reasoning}`) : "";
  const modelText = modelName !== "" && reasoningLabel !== "" ? `${modelName} · ${reasoningLabel}` : modelName;

  const exactTime = EXACT_TIME_FORMAT.format(new Date(session.lastActivityAt));

  return (
    <Card
      size="sm"
      onClick={handleCardClick}
      className={cn(
        "justify-between transition-colors",
        !editing && "cursor-pointer hover:ring-foreground/25",
        placement !== null && "ring-foreground/20",
      )}
    >
      <CardHeader className="gap-2 pb-0">
        <div className="flex min-w-0 items-start justify-between gap-2">
          <div className="flex min-w-0 flex-1 items-center gap-1.5">
            {editing ? (
              <CardRenameInput
                sessionId={session.id}
                title={session.title}
                connected={connected}
                t={t}
                onSubmit={(nextTitle) => onSubmitRename(session.id, nextTitle)}
                onEnd={endRename}
              />
            ) : (
              <>
                {pinned ? (
                  <Pin className="size-3.5 shrink-0 text-warning" aria-label={t("conversation.overview.pinnedLabel")} />
                ) : null}
                <Tooltip>
                  <TooltipTrigger
                    render={
                      <button
                        ref={titleButtonRef}
                        type="button"
                        className="min-w-0 truncate rounded-sm text-left text-sm font-medium text-foreground outline-none hover:underline focus-visible:ring-2 focus-visible:ring-ring"
                        onClick={(event) => {
                          event.stopPropagation();
                          onOpen(session.id);
                        }}
                        onDoubleClick={(event) => {
                          event.stopPropagation();
                          if (connected) setEditing(true);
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
                      : "text-muted-foreground opacity-0 hover:text-foreground group-hover/card:opacity-100 group-focus-within/card:opacity-100",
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
              <Badge variant="secondary" className="gap-1.5 bg-primary/10 text-foreground">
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
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {location.kind === "project" ? (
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
                    <Badge variant="outline" className="h-4 px-1 text-[11px] font-normal">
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
                <button
                  key={tag}
                  type="button"
                  aria-pressed={selected}
                  className={cn(
                    "inline-flex h-5 items-center rounded-full border px-2 text-xs transition-colors outline-none focus-visible:ring-2 focus-visible:ring-ring",
                    selected
                      ? "border-foreground/25 bg-accent text-accent-foreground"
                      : "border-border text-muted-foreground hover:bg-muted hover:text-foreground",
                  )}
                  onClick={(event) => {
                    event.stopPropagation();
                    onSelectTag(tag);
                  }}
                >
                  #{tag}
                </button>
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

      <CardFooter data-overview-interactive="true" className="justify-between gap-2 border-t py-2">
        <div className="flex items-center gap-1.5">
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
                <Button type="button" size="sm" variant="outline" disabled focusableWhenDisabled>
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
              variant="outline"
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
