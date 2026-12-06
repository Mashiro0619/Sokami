import assert from "node:assert/strict";
import test from "node:test";
import type { ToolExecutionContext } from "@sokami/host-tools";
import { createTodoWriteTool, parseTodoWriteArgs, TodoLimits } from "./index.ts";

const stubExecCtx: ToolExecutionContext = {
  sessionId: "ses_test" as never,
  turnId: "trn_test" as never,
  stepId: "stp_test" as never,
  callId: "call_1",
  cwd: "D:\\Project\\Sokami",
  workspaceRoot: "D:\\Project\\Sokami",
  sokamiDataRoot: "F:\\work\\sokami\\tmp",
  modelSupportsImages: false,
  signal: new AbortController().signal,
  onDelta: () => {},
  onPhase: () => {},
};

test("todo_write validates, normalizes whitespace, allows parallel in_progress, and returns compact receipt", async () => {
  const tool = createTodoWriteTool();
  assert.equal(tool.name, "todo_write");
  assert.equal(tool.category, "meta");
  assert.equal(tool.concurrency, "exclusive");

  const res = await tool.execute(
    {
      todos: [
        { content: "  Read   config  ", status: "completed" },
        { content: "Edit parser", status: "in_progress" },
        { content: "Edit UI", status: "in_progress" },
        { content: "Run tests", status: "pending" },
      ],
      explanation: "  Split UI and parser work in parallel  ",
    },
    stubExecCtx,
  );
  assert.equal(res.isError, false);
  assert.equal(res.outcome, "completed");
  assert.equal(res.content[0]?.type, "text");
  assert.equal(
    res.content[0]?.type === "text" ? res.content[0].text : "",
    "Updated todo list: 1 pending, 2 in progress, 1 completed.",
  );
  assert.deepEqual(res.details, {
    todos: [
      { content: "Read config", status: "completed" },
      { content: "Edit parser", status: "in_progress" },
      { content: "Edit UI", status: "in_progress" },
      { content: "Run tests", status: "pending" },
    ],
    counts: { pending: 1, inProgress: 2, completed: 1 },
    explanation: "Split UI and parser work in parallel",
  });
});

test("todo_write supports clearing with an empty list", async () => {
  const tool = createTodoWriteTool();
  const res = await tool.execute({ todos: [] }, stubExecCtx);
  assert.equal(res.isError, false);
  assert.equal(res.content[0]?.type === "text" ? res.content[0].text : "", "Todo list cleared.");
  assert.deepEqual(res.details, {
    todos: [],
    counts: { pending: 0, inProgress: 0, completed: 0 },
  });
});

test("parseTodoWriteArgs rejects blank content, duplicates, extra keys, oversize strings, and >32 items", () => {
  assert.equal(parseTodoWriteArgs({ todos: [{ content: "   ", status: "pending" }] }).ok, false);
  const dup = parseTodoWriteArgs({
    todos: [
      { content: "Run tests", status: "pending" },
      { content: "  Run  tests ", status: "completed" },
    ],
  });
  assert.equal(dup.ok, false);
  assert.ok(!dup.ok && dup.error.includes("duplicate"));

  assert.equal(parseTodoWriteArgs({ todos: [], unknownKey: true }).ok, false);
  assert.equal(
    parseTodoWriteArgs({ todos: [{ content: "a".repeat(TodoLimits.maxContentChars + 1), status: "pending" }] }).ok,
    false,
  );
  assert.equal(
    parseTodoWriteArgs({
      todos: Array.from({ length: TodoLimits.maxItems + 1 }, (_, i) => ({
        content: `Step ${i + 1}`,
        status: "pending",
      })),
    }).ok,
    false,
  );
});
