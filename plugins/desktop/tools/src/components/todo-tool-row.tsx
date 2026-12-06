// Compact inline `todo_write` timeline trace row with diff against the previous session snapshot.

import type { SessionId } from "@sokami/contracts";
import type { Translate } from "@sokami/desktop-i18n";
import type { SessionTodoItem, ToolCallItem } from "@sokami/host-sessions/protocol";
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
import { cn } from "@sokami/ui-desktop/lib/utils";
import { Check, CircleDashed, CircleDot, ListTodo, Minus, Plus } from "lucide-react";
import { useMemo, useState } from "react";
import { diffTodoLists, extractTodoSnapshot, summarizeTodoSnapshot } from "../todos.ts";

export interface TodoToolRowProps {
  readonly sessionId: SessionId;
  readonly item: ToolCallItem;
  readonly showTraceIcons?: boolean | undefined;
  readonly t: Translate;
  getPreviousTodos(sessionId: SessionId, itemId: ToolCallItem["id"]): readonly SessionTodoItem[] | null;
}

/** Renders a non-error `todo_write` call as a quiet single-line `Trace` step expanding to a diff view. */
export function TodoToolRow({ sessionId, item, showTraceIcons, t, getPreviousTodos }: TodoToolRowProps) {
  const [open, setOpen] = useState(false);
  const snapshot = useMemo(() => extractTodoSnapshot(item), [item]);
  const isRunning = item.status === "running";

  const diffEntries = useMemo(() => {
    if (!open || snapshot === null) return [];
    const prev = getPreviousTodos(sessionId, item.id);
    return diffTodoLists(prev, snapshot.todos);
  }, [open, snapshot, getPreviousTodos, sessionId, item.id]);

  if (isRunning) {
    return (
      <TraceLine status="running">
        <TraceIcon>
          <Spinner />
        </TraceIcon>
        <TraceTitle>{t("tools.todo.updating")}</TraceTitle>
      </TraceLine>
    );
  }

  if (snapshot === null) return null;

  if (snapshot.todos.length === 0) {
    return (
      <TraceLine>
        {showTraceIcons ? (
          <TraceIcon>
            <ListTodo />
          </TraceIcon>
        ) : null}
        <TraceTitle>{t("tools.todo.cleared")}</TraceTitle>
      </TraceLine>
    );
  }

  const summary = summarizeTodoSnapshot(snapshot.todos);
  const progress = t("tools.todo.progress", { done: summary.completed, total: summary.total });
  const titleText =
    summary.primaryText !== null
      ? t("tools.todo.updatedWithFocus", { progress, focus: summary.primaryText })
      : t("tools.todo.updated", { progress });

  return (
    <TraceCollapsible open={open} onOpenChange={setOpen}>
      <TraceCollapsibleTrigger>
        <TraceLine>
          {showTraceIcons ? (
            <TraceIcon>
              <ListTodo />
            </TraceIcon>
          ) : null}
          <TraceTitle>{titleText}</TraceTitle>
          {summary.activeExtra > 0 ? (
            <TraceDescription className="font-mono">+{summary.activeExtra}</TraceDescription>
          ) : null}
        </TraceLine>
      </TraceCollapsibleTrigger>
      <TraceCollapsibleContent keepMounted={snapshot.todos.length <= 24}>
        <div className="flex flex-col gap-1.5">
          {snapshot.explanation !== undefined ? (
            <p className="text-xs leading-relaxed text-muted-foreground">{snapshot.explanation}</p>
          ) : null}
          <Trace className="gap-1">
            {diffEntries.map((entry) => {
              const isRemoved = entry.kind === "removed";
              const isAdded = entry.kind === "added";
              const isUpdated = entry.kind === "updated";
              return (
                <TraceLine
                  key={`${entry.kind}:${entry.content}`}
                  status={!isRemoved && entry.status === "pending" ? "pending" : undefined}
                  className={cn("w-full text-xs", entry.kind === "unchanged" && "opacity-75")}
                >
                  <TraceIcon>
                    {isRemoved ? (
                      <Minus className="size-3.5 text-destructive" />
                    ) : entry.status === "completed" ? (
                      <Check className="size-3.5 text-success" />
                    ) : entry.status === "in_progress" ? (
                      <CircleDot className="size-3.5 text-link" />
                    ) : isAdded ? (
                      <Plus className="size-3.5 text-muted-foreground" />
                    ) : (
                      <CircleDashed className="size-3.5" />
                    )}
                  </TraceIcon>
                  <TraceTitle
                    className={cn(
                      "whitespace-normal break-words",
                      (isRemoved || entry.status === "completed") && "line-through",
                      isRemoved && "text-destructive/85",
                    )}
                  >
                    {entry.content}
                  </TraceTitle>
                  {isRemoved ? (
                    <TraceDescription className="ml-auto text-destructive/85">
                      {t("tools.todo.diffRemoved")}
                    </TraceDescription>
                  ) : isAdded ? (
                    <TraceDescription className="ml-auto">{t("tools.todo.diffAdded")}</TraceDescription>
                  ) : isUpdated ? (
                    <TraceDescription className="ml-auto">
                      {t(`tools.todo.status.${entry.status}` as const)}
                    </TraceDescription>
                  ) : null}
                </TraceLine>
              );
            })}
          </Trace>
        </div>
      </TraceCollapsibleContent>
    </TraceCollapsible>
  );
}
