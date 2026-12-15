// What a start makes up for: turns a Host that went away without cleaning up left as running.
// Recovers four interrupted states: open turn without step, open step without assistant message,
// tool calls that had started (`TOOL_OUTCOME_UNKNOWN`) and tool calls that never started (`TOOL_NOT_STARTED`).

import { type ItemId, newId, type StepId } from "@sokami/contracts";
import type { EventOf } from "./events.ts";
import type { SessionStore } from "./store.ts";

/**
 * Ends every turn the summaries still call running as interrupted by `host_restarted`, each in its own
 * transaction, repairing any dangling steps or pending tool calls so model replay remains valid.
 * Returns how many turns were ended.
 */
export function recoverTurns(store: SessionStore, now: () => number): number {
  let count = 0;
  for (const summary of store.recoveryCandidates()) {
    const turn = summary.lastTurn;
    const allEvents = store.recoveryEvents(summary.sessionId, turn?.status === "running" ? turn.id : null);
    const danglingCompactions = allEvents.filter(
      (event): event is EventOf<"compaction.requested"> => event.type === "compaction.requested",
    );
    if (danglingCompactions.length > 0) {
      const time = now();
      store.write(summary.sessionId, time, (append) => {
        for (const req of danglingCompactions) {
          append({
            type: "compaction.completed",
            turnId: null,
            body: {
              itemId: req.body.itemId,
              summary: "",
              firstKeptSeq: req.body.firstKeptSeq,
              readFiles: [],
              modifiedFiles: [],
              promptUsed: "",
              status: "interrupted",
              error: "Host restarted during compaction",
            },
          });
        }
      });
    }

    if (turn?.status !== "running") {
      // Any unpaused queued message left on disk across a Host restart (e.g. crash during pre-turn hook) must wait for explicit resume.
      store.pauseQueue(summary.sessionId);
      continue;
    }
    const events = allEvents.filter((event) => event.turnId === turn.id);

    const answeredSteps = new Set<StepId>();
    // Key by `${stepId}:${callId}` so identical callIds across multiple steps in one turn never collide!
    const startedCalls = new Map<string, EventOf<"tool.call">>();
    const resolvedCallKeys = new Set<string>();
    const proposedPlans = new Map<string, EventOf<"plan.proposed">>();
    const resolvedPlanIds = new Set<string>();
    const pendingApprovals = new Map<string, EventOf<"approval.requested">>();
    const resolvedApprovalIds = new Set<string>();
    const pendingClarifications = new Map<string, EventOf<"clarification.requested">>();
    const resolvedClarificationIds = new Set<string>();
    const startedExecutorMsgs = new Map<ItemId, EventOf<"executor.message_started">>();
    const completedExecutorMsgs = new Set<ItemId>();
    const startedExecutorActivities = new Map<ItemId, EventOf<"executor.activity_started">>();
    const endedExecutorActivities = new Set<ItemId>();
    const assistantSteps: EventOf<"assistant.message">[] = [];
    const stepCwds = new Map<StepId, string>();

    for (const event of events) {
      if (event.type === "step.started") {
        stepCwds.set(event.body.stepId, event.body.project?.path ?? "");
      } else if (event.type === "assistant.message") {
        answeredSteps.add(event.body.stepId);
        assistantSteps.push(event);
      } else if (event.type === "tool.call") {
        startedCalls.set(`${event.body.stepId}:${event.body.callId}`, event);
      } else if (event.type === "tool.result") {
        resolvedCallKeys.add(`${event.body.stepId}:${event.body.callId}`);
      } else if (event.type === "plan.proposed") {
        proposedPlans.set(event.body.planId, event);
      } else if (event.type === "plan.resolved") {
        resolvedPlanIds.add(event.body.planId);
      } else if (event.type === "approval.requested") {
        pendingApprovals.set(event.body.approvalId, event);
      } else if (event.type === "approval.resolved") {
        resolvedApprovalIds.add(event.body.approvalId);
      } else if (event.type === "clarification.requested") {
        pendingClarifications.set(event.body.clarificationId, event);
      } else if (event.type === "clarification.resolved") {
        resolvedClarificationIds.add(event.body.clarificationId);
      } else if (event.type === "executor.message_started") {
        startedExecutorMsgs.set(event.body.itemId, event);
      } else if (event.type === "executor.message") {
        completedExecutorMsgs.add(event.body.itemId);
      } else if (event.type === "executor.activity_started") {
        startedExecutorActivities.set(event.body.itemId, event);
      } else if (event.type === "executor.activity_ended") {
        endedExecutorActivities.add(event.body.itemId);
      }
    }

    const time = now();
    store.write(summary.sessionId, time, (append) => {
      // 1. Open step.started without assistant.message -> empty interrupted assistant message.
      for (const event of events) {
        if (event.type !== "step.started" || answeredSteps.has(event.body.stepId)) continue;
        append({
          type: "assistant.message",
          turnId: turn.id,
          body: {
            itemId: event.body.itemId,
            stepId: event.body.stepId,
            output: { blocks: [], outcome: "interrupted" },
          },
        });
      }

      // 2. Completed assistant.message with toolCalls missing tool.result -> repair with honest outcome.
      for (const assistant of assistantSteps) {
        if (assistant.body.output.outcome !== "completed") continue;
        for (const block of assistant.body.output.blocks) {
          if (block.type !== "toolCall") continue;
          const callKey = `${assistant.body.stepId}:${block.id}`;
          if (resolvedCallKeys.has(callKey)) continue;
          const startedCall = startedCalls.get(callKey);
          if (startedCall !== undefined) {
            append({
              type: "tool.result",
              turnId: turn.id,
              body: {
                itemId: startedCall.body.itemId,
                stepId: startedCall.body.stepId,
                callId: block.id,
                toolName: block.name,
                content: [
                  {
                    type: "text",
                    text: "[TOOL_OUTCOME_UNKNOWN] Host restarted while this tool was running; side effects may have occurred. Inspect workspace state before retrying.",
                  },
                ],
                isError: true,
                durationMs: 0,
                outcome: "interrupted",
              },
            });
          } else {
            const syntheticItemId: ItemId = newId("itm", time);
            append({
              type: "tool.call",
              turnId: turn.id,
              body: {
                itemId: syntheticItemId,
                stepId: assistant.body.stepId,
                callId: block.id,
                toolName: block.name,
                arguments: block.arguments,
                cwd: stepCwds.get(assistant.body.stepId) ?? "",
              },
            });
            append({
              type: "tool.result",
              turnId: turn.id,
              body: {
                itemId: syntheticItemId,
                stepId: assistant.body.stepId,
                callId: block.id,
                toolName: block.name,
                content: [
                  {
                    type: "text",
                    text: "[TOOL_NOT_STARTED] Host restarted before this tool began executing.",
                  },
                ],
                isError: true,
                durationMs: 0,
                outcome: "interrupted",
              },
            });
          }
          resolvedCallKeys.add(callKey);
        }
      }

      // 3. Close any dangling approvals, clarifications, and plan proposals.
      for (const [approvalId, req] of pendingApprovals) {
        if (resolvedApprovalIds.has(approvalId)) continue;
        append({
          type: "approval.resolved",
          turnId: turn.id,
          body: {
            approvalId: req.body.approvalId,
            decision: "cancelled",
            reason: "host_restarted",
          },
        });
      }
      for (const [clarificationId, req] of pendingClarifications) {
        if (resolvedClarificationIds.has(clarificationId)) continue;
        append({
          type: "clarification.resolved",
          turnId: turn.id,
          body: {
            clarificationId: req.body.clarificationId,
            cancelled: true,
            skippedAll: true,
            answerCount: 0,
          },
        });
      }
      for (const [planId, proposal] of proposedPlans) {
        if (resolvedPlanIds.has(planId)) continue;
        append({
          type: "plan.resolved",
          turnId: turn.id,
          body: {
            itemId: proposal.body.itemId,
            planId: proposal.body.planId,
            status: "cancelled",
          },
        });
      }

      // 3b. Close any dangling external executor messages and activities honestly (`unknown` outcome on crash).
      for (const [msgItemId, startedMsg] of startedExecutorMsgs) {
        if (completedExecutorMsgs.has(msgItemId)) continue;
        append({
          type: "executor.message",
          turnId: turn.id,
          body: {
            itemId: msgItemId,
            executor: startedMsg.body.executor,
            text: "",
            outcome: "interrupted",
          },
        });
      }
      for (const [actItemId, startedAct] of startedExecutorActivities) {
        if (endedExecutorActivities.has(actItemId)) continue;
        append({
          type: "executor.activity_ended",
          turnId: turn.id,
          body: {
            itemId: actItemId,
            activityId: startedAct.body.activityId,
            status: "unknown",
            durationMs: Math.max(0, time - startedAct.createdAt),
          },
        });
      }

      // 4. Close the open turn.
      append({
        type: "turn.completed",
        turnId: turn.id,
        body: { status: "interrupted", interruptReason: "host_restarted" },
      });
    });
    // Pause any leftover pending steer/queue items from the restarted turn so they never auto-fire out of order later.
    store.pauseQueue(summary.sessionId);
    count += 1;
  }
  return count;
}
