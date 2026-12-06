// The Host `tool-todo` plugin contract: in-session replace-all `todo_write` checklist schema and limits.

export const TODO_TOOL_NAME = "todo_write";

export const TODO_STATUSES = ["pending", "in_progress", "completed"] as const;

export type TodoStatus = (typeof TODO_STATUSES)[number];

export interface TodoItem {
  readonly content: string;
  readonly status: TodoStatus;
}

export interface TodoCounts {
  readonly pending: number;
  readonly inProgress: number;
  readonly completed: number;
}

export interface TodoWriteDetails {
  readonly todos: readonly TodoItem[];
  readonly counts: TodoCounts;
  readonly explanation?: string;
}

export const TodoLimits = {
  maxItems: 32,
  maxContentChars: 240,
  maxExplanationChars: 400,
} as const;
