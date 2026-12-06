import assert from "node:assert/strict";
import test from "node:test";
import type { ApprovalId, ItemId, ModelId, SessionId, StepId, TurnId } from "@sokami/contracts";
import { formatActiveTodosFooter } from "./compaction.ts";
import type { SessionEvent } from "./events.ts";
import { foldContent, foldSessionTodos } from "./fold-events.ts";

const SES = "ses_1" as SessionId;
const MDL = "mdl_1" as ModelId;
const T1 = "trn_1" as TurnId;
const T2 = "trn_2" as TurnId;
const T3 = "trn_3" as TurnId;
const STP = "stp_1" as StepId;
const PLN = "apr_1" as ApprovalId;

function baseCreated(seq: number): SessionEvent {
  return {
    type: "session.created",
    seq,
    createdAt: 1000 + seq,
    turnId: null,
    body: { projectId: null, modelId: MDL, reasoning: "off" },
  };
}

function todoResult(
  seq: number,
  turnId: TurnId,
  callId: string,
  todos: Array<{ content: string; status: "pending" | "in_progress" | "completed" }>,
  options?: { explanation?: string; isError?: boolean; outcome?: "completed" | "error" | "denied" | "interrupted" },
): SessionEvent {
  return {
    type: "tool.result",
    seq,
    createdAt: 1000 + seq,
    turnId,
    body: {
      itemId: `itm_${seq}` as ItemId,
      stepId: STP,
      callId,
      toolName: "todo_write",
      content: [{ type: "text", text: "ok" }],
      isError: options?.isError ?? false,
      outcome: options?.outcome ?? "completed",
      durationMs: 2,
      details: {
        todos,
        ...(options?.explanation === undefined ? {} : { explanation: options.explanation }),
      },
    },
  };
}

test("foldSessionTodos projects latest snapshot, keeps unfinished across turns, clears finished on next turn", () => {
  const events: SessionEvent[] = [
    baseCreated(1),
    { type: "turn.started", seq: 2, createdAt: 1002, turnId: T1, body: {} },
    todoResult(
      3,
      T1,
      "c1",
      [
        { content: "Inspect code", status: "completed" },
        { content: "Patch bug", status: "in_progress" },
      ],
      { explanation: "Initial steps" },
    ),
    // Failed calls must not overwrite valid checklist.
    todoResult(4, T1, "c2", [{ content: "Broken", status: "pending" }], { isError: true, outcome: "error" }),
    { type: "turn.completed", seq: 5, createdAt: 1005, turnId: T1, body: { status: "completed" } },
    // Starting Turn 2 while Turn 1 still has an unfinished step keeps the checklist alive.
    { type: "turn.started", seq: 6, createdAt: 1006, turnId: T2, body: {} },
  ];

  const mid = foldSessionTodos(events);
  assert.ok(mid !== undefined);
  assert.equal(mid.callId, "c1");
  assert.equal(mid.explanation, "Initial steps");
  assert.equal(mid.todos.length, 2);
  assert.ok(formatActiveTodosFooter(mid).includes("- [~] Patch bug (in progress)"));

  // Completing every item keeps it visible at turn end, then next turn clears it.
  events.push(
    todoResult(7, T2, "c3", [
      { content: "Inspect code", status: "completed" },
      { content: "Patch bug", status: "completed" },
    ]),
    { type: "turn.completed", seq: 8, createdAt: 1008, turnId: T2, body: { status: "completed" } },
  );
  const done = foldSessionTodos(events);
  assert.ok(done !== undefined);
  assert.equal(done.callId, "c3");
  assert.equal(formatActiveTodosFooter(done), "");

  events.push({ type: "turn.started", seq: 9, createdAt: 1009, turnId: T3, body: {} });
  assert.equal(foldSessionTodos(events), undefined);
});

function todoCall(seq: number, itemId: ItemId, turnId: TurnId, callId: string): SessionEvent {
  return {
    type: "tool.call",
    seq,
    createdAt: 1000 + seq,
    turnId,
    body: { itemId, stepId: STP, callId, toolName: "todo_write", arguments: { todos: [] }, cwd: "D:\\Project\\Sokami" },
  };
}

test("foldSessionTodos handles rewind, empty clear, superseded retries, and clearContext plan adoption", () => {
  const itm1 = "itm_3" as ItemId;
  const itm2 = "itm_7" as ItemId;
  const events: SessionEvent[] = [
    baseCreated(1),
    { type: "turn.started", seq: 2, createdAt: 1002, turnId: T1, body: {} },
    todoCall(3, itm1, T1, "c1"),
    {
      ...todoResult(4, T1, "c1", [{ content: "Step A", status: "in_progress" }]),
      body: { ...todoResult(4, T1, "c1", [{ content: "Step A", status: "in_progress" }]).body, itemId: itm1 },
    } as SessionEvent,
    { type: "turn.completed", seq: 5, createdAt: 1005, turnId: T1, body: { status: "completed" } },
    { type: "turn.started", seq: 6, createdAt: 1006, turnId: T2, body: {} },
    todoCall(7, itm2, T2, "c2"),
    {
      ...todoResult(8, T2, "c2", [{ content: "Step B", status: "pending" }]),
      body: { ...todoResult(8, T2, "c2", [{ content: "Step B", status: "pending" }]).body, itemId: itm2 },
    } as SessionEvent,
    { type: "turn.completed", seq: 9, createdAt: 1009, turnId: T2, body: { status: "completed" } },
    // Rewind Turn 2 -> restores Turn 1 snapshot cleanly!
    { type: "session.rewound", seq: 10, createdAt: 1010, turnId: null, body: { fromTurnId: T2, keepThroughSeq: 5 } },
  ];
  const folded = foldContent(SES, events);
  assert.equal(folded.todos?.callId, "c1");
  assert.equal(folded.todos?.todos[0]?.content, "Step A");

  // Plan adoption with clearContext resets checklist.
  const afterPlan: SessionEvent[] = [
    ...events,
    {
      type: "plan.adopted",
      seq: 11,
      createdAt: 1011,
      turnId: null,
      body: { planId: PLN, title: "Plan", markdown: "1. Do X", clearContext: true },
    },
  ];
  assert.equal(foldSessionTodos(afterPlan), undefined);

  // Explicit empty array clears checklist.
  const cleared: SessionEvent[] = [...events, todoResult(11, T1, "c3", [])];
  assert.equal(foldSessionTodos(cleared), undefined);

  // Superseded retry turn does not leak its checklist.
  const retried: SessionEvent[] = [
    baseCreated(1),
    { type: "turn.started", seq: 2, createdAt: 1002, turnId: T1, body: {} },
    todoResult(3, T1, "c1", [{ content: "Stale retry step", status: "pending" }]),
    { type: "turn.completed", seq: 4, createdAt: 1004, turnId: T1, body: { status: "failed" } },
    { type: "turn.started", seq: 5, createdAt: 1005, turnId: T2, body: { retryOf: T1 } },
  ];
  assert.equal(foldSessionTodos(retried), undefined);
});
