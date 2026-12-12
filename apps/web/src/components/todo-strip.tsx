import type { SessionTodoState } from "@sokami/host-sessions/protocol";
import { Check, CheckCircle2, ChevronRight, CircleDashed, CircleDot, ListTodo, Loader2 } from "lucide-react";
import { useState } from "react";
import type { WebMessageKey } from "../i18n.ts";

interface TodoStripProps {
  readonly todos: SessionTodoState | undefined;
  readonly running: boolean;
  readonly t: (key: WebMessageKey, params?: Record<string, string | number>) => string;
}

export function TodoStrip({ todos, running, t }: TodoStripProps) {
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  if (todos === undefined || todos.todos.length === 0) return null;

  let done = 0;
  let active = 0;
  let focus: string | null = null;
  for (const item of todos.todos) {
    if (item.status === "completed") done += 1;
    else if (item.status === "in_progress") {
      active += 1;
      if (focus === null) focus = item.content;
    } else if (focus === null) {
      focus = item.content;
    }
  }
  const total = todos.todos.length;
  const allDone = done === total;
  const open = manualOpen ?? (running && !allDone);
  const extra = Math.max(0, active - 1);

  const percent = Math.round((done / Math.max(1, total)) * 100);

  return (
    <div className="mx-auto w-full max-w-3xl px-3 pb-2 sm:px-4">
      <div className="overflow-hidden rounded-2xl bg-surface text-xs ring-1 ring-border">
        <button
          type="button"
          aria-expanded={open}
          onClick={() => setManualOpen(!open)}
          className="flex w-full items-center gap-2 px-3 py-2 text-left text-muted transition hover:bg-surface-2/60 hover:text-fg"
        >
          <ChevronRight
            className={`size-3.5 shrink-0 transition-transform duration-150 ${open ? "rotate-90" : ""}`}
            aria-hidden="true"
          />
          {running && active > 0 ? (
            <Loader2 className="size-3.5 shrink-0 animate-spin text-muted" aria-hidden="true" />
          ) : allDone ? (
            <CheckCircle2 className="size-3.5 shrink-0 text-ok" aria-hidden="true" />
          ) : (
            <ListTodo className="size-3.5 shrink-0 text-muted" aria-hidden="true" />
          )}
          <span className="shrink-0 text-fg">{t("chat.todoTitle")}</span>
          <span className="shrink-0 font-mono tabular-nums text-muted">
            {done}/{total}
          </span>
          {!open && focus !== null ? (
            <span className="min-w-0 flex-1 truncate text-muted">· {focus}</span>
          ) : (
            <span className="flex-1" />
          )}
          {!open && extra > 0 ? (
            <span className="shrink-0 rounded-full bg-surface-2 px-1.5 py-0.5 font-mono text-[11px] tabular-nums text-fg">
              +{extra}
            </span>
          ) : null}
          {!open ? (
            <span
              className="ml-1 hidden h-1 w-12 shrink-0 overflow-hidden rounded-full bg-surface-2 sm:block"
              aria-hidden="true"
            >
              <span
                className={`block h-full rounded-full transition-[width,background-color] duration-300 ${allDone ? "bg-ok" : "bg-muted/65"}`}
                style={{ width: `${percent}%` }}
              />
            </span>
          ) : null}
        </button>
        {open ? (
          <div className="h-0.5 w-full bg-surface-2" aria-hidden="true">
            <div
              className={`h-full transition-[width,background-color] duration-300 ${allDone ? "bg-ok" : "bg-muted/60"}`}
              style={{ width: `${percent}%` }}
            />
          </div>
        ) : null}
        {open ? (
          <div className="max-h-40 overflow-auto bg-bg/50 px-3 py-2">
            {todos.explanation ? <p className="mb-1.5 text-muted">{todos.explanation}</p> : null}
            <ul className="flex flex-col gap-1">
              {todos.todos.map((item, idx) => {
                const activeRunning = item.status === "in_progress" && running;
                const activePaused = item.status === "in_progress" && !running;
                return (
                  // biome-ignore lint/suspicious/noArrayIndexKey: todo items can share identical text across steps.
                  <li key={`${idx}:${item.content}`} className="flex items-start gap-2 leading-snug">
                    {item.status === "completed" ? (
                      <Check className="mt-0.5 size-3.5 shrink-0 text-ok" aria-hidden="true" />
                    ) : activeRunning ? (
                      <Loader2 className="mt-0.5 size-3.5 shrink-0 animate-spin text-fg" aria-hidden="true" />
                    ) : activePaused ? (
                      <CircleDot className="mt-0.5 size-3.5 shrink-0 text-warn" aria-hidden="true" />
                    ) : (
                      <CircleDashed className="mt-0.5 size-3.5 shrink-0 text-muted" aria-hidden="true" />
                    )}
                    <span className={item.status === "completed" ? "text-muted line-through" : "text-fg"}>
                      {item.content}
                    </span>
                    {activePaused ? (
                      <span className="ml-auto shrink-0 text-[11px] text-warn">{t("chat.todoPaused")}</span>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>
    </div>
  );
}
