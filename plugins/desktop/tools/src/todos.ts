// Pure helpers for summarizing and diffing `todo_write` checklist snapshots (zero React imports).

import type { SessionTodoItem, SessionTodoStatus, ToolCallItem } from "@sokami/host-sessions/protocol";

export interface TodoSnapshot {
  readonly todos: readonly SessionTodoItem[];
  readonly explanation?: string;
}

export interface TodoSummary {
  readonly total: number;
  readonly completed: number;
  readonly inProgress: number;
  readonly pending: number;
  /** Primary step headline (`in_progress` > `pending` > last `completed`). */
  readonly primaryText: string | null;
  /** Additional parallel `in_progress` count rendered as a non-truncatable `+{n}` suffix (DSH pattern). */
  readonly activeExtra: number;
  readonly allCompleted: boolean;
}

export type TodoDiffKind = "added" | "updated" | "removed" | "unchanged";

export interface TodoDiffEntry {
  readonly kind: TodoDiffKind;
  readonly content: string;
  readonly status: SessionTodoStatus;
  readonly previousStatus?: SessionTodoStatus;
}

function parseTodoList(raw: unknown): SessionTodoItem[] | null {
  if (!Array.isArray(raw)) return null;
  const out: SessionTodoItem[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) return null;
    const obj = item as Record<string, unknown>;
    if (typeof obj.content !== "string") return null;
    const content = obj.content.replace(/\s+/g, " ").trim();
    if (content === "") return null;
    const status = obj.status;
    if (status !== "pending" && status !== "in_progress" && status !== "completed") return null;
    out.push({ content, status });
  }
  return out;
}

/** Extracts a validated `todo_write` snapshot from `item.details` (or `item.arguments` while streaming). */
export function extractTodoSnapshot(item: ToolCallItem): TodoSnapshot | null {
  if (item.toolName !== "todo_write") return null;
  const source =
    item.details !== undefined && Array.isArray(item.details.todos)
      ? item.details
      : Array.isArray(item.arguments.todos)
        ? item.arguments
        : null;
  if (source === null) return null;
  const todos = parseTodoList(source.todos);
  if (todos === null) return null;
  const explanation =
    typeof source.explanation === "string" && source.explanation.trim() !== "" ? source.explanation.trim() : undefined;
  return { todos, ...(explanation === undefined ? {} : { explanation }) };
}

/** Computes counts and DSH-style truncatable headline + non-truncatable `+{activeExtra}` suffix. */
export function summarizeTodoSnapshot(todos: readonly SessionTodoItem[]): TodoSummary {
  let completed = 0;
  let inProgress = 0;
  let pending = 0;
  let firstActive: string | null = null;
  let firstPending: string | null = null;
  let lastCompleted: string | null = null;

  for (const item of todos) {
    if (item.status === "completed") {
      completed += 1;
      lastCompleted = item.content;
    } else if (item.status === "in_progress") {
      inProgress += 1;
      if (firstActive === null) firstActive = item.content;
    } else {
      pending += 1;
      if (firstPending === null) firstPending = item.content;
    }
  }

  const total = todos.length;
  return {
    total,
    completed,
    inProgress,
    pending,
    primaryText: firstActive ?? firstPending ?? lastCompleted,
    activeExtra: Math.max(0, inProgress - 1),
    allCompleted: total > 0 && completed === total,
  };
}

/** Computes a compact step-by-step diff against the previous `todo_write` snapshot in the same session. */
export function diffTodoLists(
  previous: readonly SessionTodoItem[] | null,
  next: readonly SessionTodoItem[],
): readonly TodoDiffEntry[] {
  if (previous === null) {
    return next.map((item) => ({ kind: "added", content: item.content, status: item.status }));
  }
  const prevMap = new Map<string, SessionTodoStatus>();
  for (const item of previous) {
    prevMap.set(item.content, item.status);
  }
  const nextSet = new Set<string>();
  const out: TodoDiffEntry[] = [];
  for (const item of next) {
    nextSet.add(item.content);
    const oldStatus = prevMap.get(item.content);
    if (oldStatus === undefined) {
      out.push({ kind: "added", content: item.content, status: item.status });
    } else if (oldStatus !== item.status) {
      out.push({ kind: "updated", content: item.content, status: item.status, previousStatus: oldStatus });
    } else {
      out.push({ kind: "unchanged", content: item.content, status: item.status });
    }
  }
  for (const item of previous) {
    if (!nextSet.has(item.content)) {
      out.push({ kind: "removed", content: item.content, status: item.status });
    }
  }
  return out;
}
