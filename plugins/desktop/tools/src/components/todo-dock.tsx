// Sticky collapsible live task checklist tray registered into `composer.notice` (below approval/clarification cards).
// Built on official shadcn `Card`, `Collapsible`, `ScrollArea`, `Spinner`, and `Trace`.

import type { SessionId } from "@sokami/contracts";
import type { PanesState } from "@sokami/desktop-sessions";
import type { SlotComponentProps } from "@sokami/desktop-slots";
import type { SessionTodoItem } from "@sokami/host-sessions/protocol";
import type { Source } from "@sokami/store";
import { Badge } from "@sokami/ui-desktop/components/badge";
import { Card } from "@sokami/ui-desktop/components/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@sokami/ui-desktop/components/collapsible";
import { ScrollArea } from "@sokami/ui-desktop/components/scroll-area";
import { Spinner } from "@sokami/ui-desktop/components/spinner";
import {
  Trace,
  TraceCollapsible,
  TraceCollapsibleContent,
  TraceCollapsibleTrigger,
  TraceDescription,
  TraceIcon,
  TraceLine,
  TraceTitle,
} from "@sokami/ui-desktop/components/trace";
import { IconActionButton } from "@sokami/ui-desktop/composed/icon-action-button";
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Check, CheckCircle2, ChevronRight, CircleDashed, CircleDot, ListChecks, ListTodo, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { summarizeTodoSnapshot } from "../todos.ts";

export interface TodoDockInjected {
  sources: {
    panes: Source<PanesState>;
  };
}

export type TodoDockProps = SlotComponentProps<
  "composer.notice",
  // biome-ignore lint/complexity/noBannedTypes: declares no child slots.
  {},
  undefined,
  TodoDockInjected
>;

function findPaneView(panes: PanesState, sessionId: SessionId) {
  if (panes.primary.view?.sessionId === sessionId) return panes.primary.view;
  if (panes.secondary?.view?.sessionId === sessionId) return panes.secondary.view;
  if (panes.aside?.view?.sessionId === sessionId) return panes.aside.view;
  return null;
}

/** Compact live checklist sitting flush above the composer. Never shows spinning animations when the session is idle. */
export function TodoDock({ target, t, usePanes }: TodoDockProps) {
  const sessionId = target.kind === "session" ? target.sessionId : null;
  const todoState = usePanes((panes) => (sessionId === null ? undefined : findPaneView(panes, sessionId)?.todos));
  const sessionRunning = usePanes((panes) =>
    sessionId === null ? false : findPaneView(panes, sessionId)?.turns.at(-1)?.status === "running",
  );

  const [manualOpenBySession, setManualOpenBySession] = useState<Readonly<Record<string, boolean>>>({});
  const [groupOpenBySession, setGroupOpenBySession] = useState<
    Readonly<Record<string, { pending?: boolean; completed?: boolean }>>
  >({});
  const [dismissedCallBySession, setDismissedCallBySession] = useState<Readonly<Record<string, string>>>({});
  const prevAllCompletedRef = useRef<Record<string, boolean>>({});
  const summary =
    sessionId !== null && todoState !== undefined && todoState.todos.length > 0
      ? summarizeTodoSnapshot(todoState.todos)
      : null;

  // Auto-collapse once all tasks transition from incomplete to completed.
  useEffect(() => {
    if (sessionId === null || summary === null) return;
    const prev = prevAllCompletedRef.current[sessionId] ?? false;
    prevAllCompletedRef.current[sessionId] = summary.allCompleted;
    if (!prev && summary.allCompleted) {
      setManualOpenBySession((map) => {
        if (map[sessionId] === undefined) return map;
        const next = { ...map };
        delete next[sessionId];
        return next;
      });
    }
  }, [sessionId, summary]);

  if (sessionId === null || todoState === undefined || summary === null) return null;

  if (summary.allCompleted && dismissedCallBySession[sessionId] === todoState.callId) {
    return null;
  }

  const manualPref = manualOpenBySession[sessionId];
  const defaultOpen = !summary.allCompleted && sessionRunning;
  const open = manualPref !== undefined ? manualPref : defaultOpen;
  const isActivelySpinning = sessionRunning && summary.inProgress > 0;
  const countLabel = t("tools.todo.progress", { done: summary.completed, total: summary.total });
  const progressPercent = Math.round((summary.completed / Math.max(1, summary.total)) * 100);

  return (
    <Card
      size="sm"
      role="region"
      aria-label={t("tools.todo.title")}
      data-slot="todo-dock"
      className="gap-0 overflow-hidden rounded-2xl border-0 bg-secondary/45 py-0 shadow-none ring-1 ring-foreground/6 dark:bg-card/85 dark:ring-foreground/8"
    >
      <Collapsible
        open={open}
        onOpenChange={(next) => setManualOpenBySession((prev) => ({ ...prev, [sessionId]: next }))}
      >
        <div className="flex min-w-0 items-center gap-1 px-2.5 py-1.5">
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="group/todo-dock flex min-w-0 flex-1 cursor-pointer items-center gap-2 rounded-md text-left text-xs text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/25"
              />
            }
          >
            <ChevronRight
              aria-hidden="true"
              className={cn("size-3.5 shrink-0 transition-transform duration-150 ease-out", open && "rotate-90")}
            />
            {isActivelySpinning ? (
              <Spinner className="size-3.5 shrink-0" />
            ) : summary.allCompleted ? (
              <CheckCircle2 className="size-3.5 shrink-0 text-success" aria-hidden="true" />
            ) : (
              <ListTodo className="size-3.5 shrink-0 text-muted-foreground" aria-hidden="true" />
            )}
            <span className="shrink-0 font-normal text-foreground">{t("tools.todo.title")}</span>
            <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">{countLabel}</span>
            {!open && summary.primaryText !== null ? (
              <span className="min-w-0 flex-1 truncate text-muted-foreground">
                {"· "}
                {summary.primaryText}
              </span>
            ) : (
              <span className="min-w-0 flex-1" />
            )}
            {/* Non-truncatable parallel active suffix (DSH pattern). */}
            {!open && summary.activeExtra > 0 ? (
              <Badge variant="secondary" className="shrink-0 px-1.5 font-mono text-[11px] font-normal tabular-nums">
                +{summary.activeExtra}
              </Badge>
            ) : null}
            {/* Inline micro progress bar when collapsed so rounded-2xl pill corners stay free of a bottom chord bar. */}
            {!open ? (
              <span
                className="ml-1 hidden h-1 w-12 shrink-0 overflow-hidden rounded-full bg-foreground/8 sm:block"
                aria-hidden="true"
              >
                <span
                  className={cn(
                    "block h-full rounded-full transition-[width,background-color] duration-300 ease-out",
                    summary.allCompleted ? "bg-success/80" : "bg-foreground/35",
                  )}
                  style={{ width: `${progressPercent}%` }}
                />
              </span>
            ) : null}
          </CollapsibleTrigger>
          {summary.allCompleted ? (
            <IconActionButton
              tooltip={t("tools.todo.dismiss")}
              size="icon-xs"
              className="shrink-0 text-muted-foreground hover:text-foreground"
              onClick={() =>
                setDismissedCallBySession((prev) => ({
                  ...prev,
                  [sessionId]: todoState.callId,
                }))
              }
            >
              <X className="size-3.5" />
            </IconActionButton>
          ) : null}
        </div>

        {open ? (
          <div className="h-0.5 w-full bg-foreground/5" aria-hidden="true">
            <div
              className={cn(
                "h-full transition-[width,background-color] duration-300 ease-out",
                summary.allCompleted ? "bg-success/80" : "bg-foreground/30",
              )}
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        ) : null}

        <CollapsibleContent className="bg-background/40 dark:bg-background/20">
          <ScrollArea className="max-h-44">
            <div className="flex flex-col gap-1.5 py-2 pr-3.5 pl-3">
              {todoState.explanation !== undefined ? (
                <p className="text-xs leading-relaxed text-muted-foreground">{todoState.explanation}</p>
              ) : null}
              {(() => {
                const renderItem = (item: SessionTodoItem, idx: number) => {
                  const activeRunning = item.status === "in_progress" && sessionRunning;
                  const activePaused = item.status === "in_progress" && !sessionRunning;
                  return (
                    <TraceLine
                      key={`${idx}:${item.content}`}
                      status={activeRunning ? "running" : item.status === "pending" ? "pending" : undefined}
                      className="w-full text-xs"
                    >
                      <TraceIcon>
                        {item.status === "completed" ? (
                          <Check className="size-3.5 text-success" />
                        ) : activeRunning ? (
                          <Spinner className="size-3.5" />
                        ) : activePaused ? (
                          <CircleDot className="size-3.5 text-warning" />
                        ) : (
                          <CircleDashed className="size-3.5" />
                        )}
                      </TraceIcon>
                      <TraceTitle
                        className={cn(
                          "break-words whitespace-normal",
                          item.status === "completed" && "text-muted-foreground line-through",
                          (activeRunning || activePaused) && "text-foreground",
                        )}
                      >
                        {item.content}
                      </TraceTitle>
                      {activePaused ? (
                        <TraceDescription className="ml-auto text-warning">{t("tools.todo.paused")}</TraceDescription>
                      ) : null}
                    </TraceLine>
                  );
                };

                const pendingItems = todoState.todos.filter((item) => item.status !== "completed");
                const completedItems = todoState.todos.filter((item) => item.status === "completed");
                const splitQueue = pendingItems.length > 0 && completedItems.length > 0;

                if (!splitQueue) {
                  return <Trace className="gap-1.5">{todoState.todos.map(renderItem)}</Trace>;
                }

                const sessionGroupPrefs = groupOpenBySession[sessionId];
                const pendingOpen = sessionGroupPrefs?.pending ?? true;
                const completedOpen = sessionGroupPrefs?.completed ?? todoState.todos.length <= 4;

                // Follow shadcn AI Elements `Queue` pattern: separate remaining vs completed items cleanly.
                return (
                  <Trace className="gap-1.5">
                    <TraceCollapsible
                      key={`${sessionId}:pending`}
                      open={pendingOpen}
                      onOpenChange={(next) =>
                        setGroupOpenBySession((prev) => ({
                          ...prev,
                          [sessionId]: { ...prev[sessionId], pending: next },
                        }))
                      }
                    >
                      <TraceCollapsibleTrigger>
                        <TraceLine className="text-xs">
                          <TraceIcon>
                            <ListTodo className="size-3.5" />
                          </TraceIcon>
                          <TraceTitle>{t("tools.todo.groupPending", { count: pendingItems.length })}</TraceTitle>
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <Trace className="gap-1">{pendingItems.map(renderItem)}</Trace>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                    <TraceCollapsible
                      key={`${sessionId}:completed`}
                      open={completedOpen}
                      onOpenChange={(next) =>
                        setGroupOpenBySession((prev) => ({
                          ...prev,
                          [sessionId]: { ...prev[sessionId], completed: next },
                        }))
                      }
                    >
                      <TraceCollapsibleTrigger>
                        <TraceLine className="text-xs">
                          <TraceIcon>
                            <ListChecks className="size-3.5 text-success" />
                          </TraceIcon>
                          <TraceTitle>{t("tools.todo.groupCompleted", { count: completedItems.length })}</TraceTitle>
                        </TraceLine>
                      </TraceCollapsibleTrigger>
                      <TraceCollapsibleContent>
                        <Trace className="gap-1">{completedItems.map(renderItem)}</Trace>
                      </TraceCollapsibleContent>
                    </TraceCollapsible>
                  </Trace>
                );
              })()}
            </div>
          </ScrollArea>
        </CollapsibleContent>
      </Collapsible>
    </Card>
  );
}
