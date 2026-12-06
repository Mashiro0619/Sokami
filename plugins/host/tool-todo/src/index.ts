// Host plugin `tool-todo`: registers the stateless, event-sourced `todo_write` meta-tool on `ctx.tools`.
// Full replace-all snapshot semantics (zero extra DB table; `host-sessions` folds active `tool.result.details`).

import type { Context } from "@deepseek-ai/cordis";
import type { JsonObject } from "@sokami/contracts";
import type { ToolDefinition, ToolResult } from "@sokami/host-tools";
import { z } from "zod";
import { TODO_STATUSES, TODO_TOOL_NAME, type TodoCounts, type TodoItem, TodoLimits } from "./protocol.ts";

export type { TodoCounts, TodoItem, TodoStatus, TodoWriteDetails } from "./protocol.ts";
export { TODO_STATUSES, TODO_TOOL_NAME, TodoLimits } from "./protocol.ts";

export const name = "tool-todo";
export const inject = ["tools"];

export const Config = z.strictObject({});

const todoItemSchema = z.strictObject({
  content: z.string(),
  status: z.enum(TODO_STATUSES),
});

const todoWriteArgsSchema = z.strictObject({
  todos: z.array(todoItemSchema).max(TodoLimits.maxItems, `at most ${TodoLimits.maxItems} todo items are allowed`),
  explanation: z.string().max(TodoLimits.maxExplanationChars).exactOptional(),
});

function countTodos(items: readonly TodoItem[]): TodoCounts {
  let pending = 0;
  let inProgress = 0;
  let completed = 0;
  for (const item of items) {
    if (item.status === "pending") pending += 1;
    else if (item.status === "in_progress") inProgress += 1;
    else completed += 1;
  }
  return { pending, inProgress, completed };
}

/** Validates, trims, and checks duplicate `content` on raw `todo_write` arguments. */
export function parseTodoWriteArgs(
  raw: unknown,
):
  | { readonly ok: true; readonly todos: TodoItem[]; readonly counts: TodoCounts; readonly explanation?: string }
  | { readonly ok: false; readonly error: string } {
  const parsed = todoWriteArgsSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue !== undefined && issue.path.length > 0 ? `${issue.path.join(".")}: ` : "";
    return { ok: false, error: `Invalid todo_write arguments: ${path}${issue?.message ?? "invalid"}` };
  }

  const seen = new Set<string>();
  const todos: TodoItem[] = [];
  for (let i = 0; i < parsed.data.todos.length; i += 1) {
    const entry = parsed.data.todos[i];
    if (entry === undefined) continue;
    const content = entry.content.replace(/\s+/g, " ").trim();
    if (content === "") {
      return { ok: false, error: `Invalid todo_write arguments: todos[${i}].content must not be blank` };
    }
    if (content.length > TodoLimits.maxContentChars) {
      return {
        ok: false,
        error: `Invalid todo_write arguments: todos[${i}].content exceeds ${TodoLimits.maxContentChars} characters`,
      };
    }
    if (seen.has(content)) {
      return { ok: false, error: `Invalid todo_write arguments: duplicate todo content "${content}"` };
    }
    seen.add(content);
    todos.push({ content, status: entry.status });
  }

  const rawExplanation = parsed.data.explanation;
  const explanation = rawExplanation === undefined ? undefined : rawExplanation.trim();
  const counts = countTodos(todos);
  return {
    ok: true,
    todos,
    counts,
    ...(explanation !== undefined && explanation !== "" ? { explanation } : {}),
  };
}

/** Creates the built-in `todo_write` meta-tool definition. */
export function createTodoWriteTool(): ToolDefinition {
  return {
    name: TODO_TOOL_NAME,
    description: [
      "Replace the live in-session task checklist shown to the user.",
      "Use this for non-trivial multi-step tasks (3+ steps) or when the user explicitly asks to track progress; skip it for simple single-step answers or casual chat.",
      "Always send the complete ordered list (at most 32 unique non-empty items). Multiple items may be `in_progress` when working in parallel. Pass an empty array `[]` to clear the checklist.",
      "Optionally provide `explanation` when revising the plan mid-task. Mark all items `completed` when done.",
      "In Plan mode, submit the final reviewable plan with `propose_plan` instead of using `todo_write` as a substitute.",
    ].join(" "),
    category: "meta",
    concurrency: "exclusive",
    parameters: {
      type: "object",
      properties: {
        todos: {
          type: "array",
          description: `Complete ordered task checklist (0–${TodoLimits.maxItems} unique items). Pass [] to clear.`,
          items: {
            type: "object",
            properties: {
              content: {
                type: "string",
                description: `Concise, unique task step description (1–${TodoLimits.maxContentChars} chars).`,
              },
              status: {
                type: "string",
                enum: [...TODO_STATUSES],
                description: "Current step state: pending, in_progress, or completed.",
              },
            },
            required: ["content", "status"],
            additionalProperties: false,
          },
        },
        explanation: {
          type: "string",
          description: "Optional brief note explaining why the checklist changed mid-task.",
        },
      },
      required: ["todos"],
      additionalProperties: false,
    },
    describeTarget(args) {
      const len = Array.isArray(args.todos) ? args.todos.length : 0;
      return { kind: "meta", summary: len === 0 ? "todo_write (clear)" : `todo_write (${len} items)` };
    },
    async execute(args): Promise<ToolResult> {
      const checked = parseTodoWriteArgs(args);
      if (!checked.ok) {
        return {
          content: [{ type: "text", text: checked.error }],
          isError: true,
          outcome: "error",
        };
      }
      const { todos, counts, explanation } = checked;
      const summaryText =
        todos.length === 0
          ? "Todo list cleared."
          : `Updated todo list: ${counts.pending} pending, ${counts.inProgress} in progress, ${counts.completed} completed.`;
      const details: JsonObject = {
        todos: todos.map((item) => ({ content: item.content, status: item.status })),
        counts: {
          pending: counts.pending,
          inProgress: counts.inProgress,
          completed: counts.completed,
        },
        ...(explanation === undefined ? {} : { explanation }),
      };
      return {
        content: [{ type: "text", text: summaryText }],
        isError: false,
        outcome: "completed",
        details,
      };
    },
  };
}

/** Registers `todo_write` on `ctx.tools` with automatic cleanup on plugin unload. */
export function apply(ctx: Context, _config: z.output<typeof Config>): void {
  const dispose = ctx.tools.register(createTodoWriteTool());
  ctx.effect(() => dispose);
}
