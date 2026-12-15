// Where a fork cuts the event log of its source, and the draft (text + attachments) the cut leaves the new session with.

import type { ItemId, StepId, TurnId } from "@sokami/contracts";
import type { EventOf, SessionEvent } from "./events.ts";
import { collectSupersededTurns, projectActiveEvents } from "./fold-events.ts";
import type { ForkCut, UserAttachment } from "./protocol.ts";

/** What a fork takes from its source. */
export interface ForkPlan {
  /** The `seq` of the last event the new session inherits. Never less than 1: `session.created` always comes along. */
  throughSeq: number;
  /** With `before`: the text of the message the cut goes back to, for the new session's draft. */
  draft?: string;
  /** With `before`: any attachments carried by that user message, preserved in the new session's draft. */
  draftAttachments?: UserAttachment[];
  /** A steer edit keeps the balanced prefix of its original turn, ending it only in the child. */
  partialTurnId?: TurnId;
}

/** Why a session cannot be forked at a turn: missing, still running, or behind a compaction boundary. */
export type ForkRefusal = "not_found" | "not_ended" | "not_forkable";

/**
 * The cut of a fork of `events` at `turnId`.
 * Forking `before` a turn whose events have been compacted away is refused with `not_forkable`.
 */
export function planFork(
  events: readonly SessionEvent[],
  turnId: TurnId,
  cut: ForkCut,
  itemId?: ItemId,
): ForkPlan | ForkRefusal {
  const activeEvents = projectActiveEvents(events);
  const started = new Map<TurnId, EventOf<"turn.started">>();
  let completedSeq: number | undefined;
  let firstUserMsg: EventOf<"user.message"> | undefined;
  let maxCompactedFirstKeptSeq = 0;
  for (const event of activeEvents) {
    if (event.type === "turn.started") started.set(event.turnId, event);
    if (event.type === "compaction.completed" && event.body.status === "completed") {
      maxCompactedFirstKeptSeq = Math.max(maxCompactedFirstKeptSeq, event.body.firstKeptSeq);
    }
    if (event.turnId !== turnId) continue;
    if (event.type === "turn.completed") completedSeq = event.seq;
    if (
      event.type === "user.message" &&
      firstUserMsg === undefined &&
      (itemId === undefined || event.body.itemId === itemId)
    )
      firstUserMsg = event;
  }
  const own = started.get(turnId);
  if (own === undefined) return "not_found";
  if (cut === "after") return completedSeq === undefined ? "not_ended" : { throughSeq: completedSeq };
  if (itemId !== undefined && firstUserMsg === undefined) return "not_found";
  if (firstUserMsg?.body.delivery === "steer") {
    if (maxCompactedFirstKeptSeq > 0 && firstUserMsg.seq < maxCompactedFirstKeptSeq) {
      return "not_forkable";
    }
    // Session mentions and hook context directly preceding a steer belong to the replaced message.
    let end = activeEvents.indexOf(firstUserMsg);
    while (end > 0 && activeEvents[end - 1]?.type === "context.message" && activeEvents[end - 1]?.turnId === turnId)
      end--;
    const prefix = findLatestBalancedPrefixSeq(activeEvents.slice(0, end));
    if (prefix.openTurnId !== turnId) return "not_forkable";
    return {
      throughSeq: prefix.throughSeq,
      partialTurnId: turnId,
      draft: firstUserMsg.body.text,
      ...(firstUserMsg.body.attachments === undefined ? {} : { draftAttachments: firstUserMsg.body.attachments }),
    };
  }
  let first: EventOf<"turn.started"> = own;
  while (first.body.retryOf !== undefined) {
    const earlier = started.get(first.body.retryOf);
    if (earlier === undefined) throw new Error(`Turn ${first.turnId}: retries a turn that never started`);
    first = earlier;
  }
  if (maxCompactedFirstKeptSeq > 0 && first.seq < maxCompactedFirstKeptSeq) {
    return "not_forkable";
  }
  if (firstUserMsg === undefined) {
    return { throughSeq: first.seq - 1 };
  }
  const attachments = firstUserMsg.body.attachments;
  return {
    throughSeq: first.seq - 1,
    draft: firstUserMsg.body.text,
    ...(attachments !== undefined && attachments.length > 0 ? { draftAttachments: attachments } : {}),
  };
}

/**
 * Finds the latest balanced event `seq` strictly before `beforeStepId` (when given) where zero completed assistant
 * `toolCall` blocks remain awaiting a `tool.result`. Used by `spawn_agent({ inheritContext: "fork" })` so child
 * subagents inherit the parent's exact warm KV-cache prefix without copying open in-flight tool batches.
 */
export function findLatestBalancedPrefixSeq(
  events: readonly SessionEvent[],
  beforeStepId?: StepId,
): { throughSeq: number; openTurnId: TurnId | null } {
  const activeEvents = projectActiveEvents(events);
  const supersededTurns = collectSupersededTurns(activeEvents);
  let lastBalancedSeq = activeEvents[0]?.seq ?? 1;
  let lastBalancedOpenTurnId: TurnId | null = null;
  let currentOpenTurnId: TurnId | null = null;
  let pendingCallIds = new Set<string>();
  const activeCallIds = new Set<string>();
  const openExecutorMessages = new Set<string>();
  const openExecutorActivities = new Set<string>();
  const isBalanced = (): boolean =>
    pendingCallIds.size === 0 && openExecutorMessages.size === 0 && openExecutorActivities.size === 0;

  for (const event of activeEvents) {
    if (event.turnId !== null && supersededTurns.has(event.turnId)) {
      continue;
    }
    if (event.type === "step.started" && beforeStepId !== undefined && event.body.stepId === beforeStepId) {
      break;
    }
    if (event.type === "turn.started") {
      currentOpenTurnId = event.turnId;
      continue;
    }
    if (event.type === "turn.completed") {
      if (currentOpenTurnId === event.turnId) currentOpenTurnId = null;
      if (isBalanced()) {
        lastBalancedSeq = event.seq;
        lastBalancedOpenTurnId = currentOpenTurnId;
      }
      continue;
    }
    if (event.type === "executor.message_started") {
      openExecutorMessages.add(event.body.itemId);
      continue;
    }
    if (event.type === "executor.message") {
      openExecutorMessages.delete(event.body.itemId);
      if (isBalanced()) {
        lastBalancedSeq = event.seq;
        lastBalancedOpenTurnId = currentOpenTurnId;
      }
      continue;
    }
    if (event.type === "executor.activity_started") {
      openExecutorActivities.add(event.body.itemId);
      continue;
    }
    if (event.type === "executor.activity_ended") {
      openExecutorActivities.delete(event.body.itemId);
      if (isBalanced()) {
        lastBalancedSeq = event.seq;
        lastBalancedOpenTurnId = currentOpenTurnId;
      }
      continue;
    }
    if (event.type === "assistant.message") {
      pendingCallIds = new Set();
      if (event.body.output.outcome === "completed") {
        for (const block of event.body.output.blocks) {
          if (block.type === "toolCall" && block.id !== "") {
            pendingCallIds.add(block.id);
            activeCallIds.add(block.id);
          }
        }
      }
      if (isBalanced()) {
        lastBalancedSeq = event.seq;
        lastBalancedOpenTurnId = currentOpenTurnId;
      }
      continue;
    }
    if (event.type === "tool.result") {
      if (activeCallIds.has(event.body.callId)) {
        pendingCallIds.delete(event.body.callId);
      }
      if (isBalanced()) {
        lastBalancedSeq = event.seq;
        lastBalancedOpenTurnId = currentOpenTurnId;
      }
      continue;
    }
    if (event.type === "plan.adopted") {
      if (isBalanced()) {
        if (event.body.clearContext) activeCallIds.clear();
        lastBalancedSeq = event.seq;
        lastBalancedOpenTurnId = currentOpenTurnId;
      }
      continue;
    }
    if (event.type === "compaction.completed" && event.body.status === "completed") {
      pendingCallIds.clear();
      activeCallIds.clear();
      openExecutorMessages.clear();
      openExecutorActivities.clear();
      lastBalancedSeq = event.seq;
      lastBalancedOpenTurnId = currentOpenTurnId;
      continue;
    }
    if (
      isBalanced() &&
      (event.type === "session.created" ||
        event.type === "system.snapshot" ||
        event.type === "tools.declared" ||
        event.type === "context.message" ||
        event.type === "user.message")
    ) {
      lastBalancedSeq = event.seq;
      lastBalancedOpenTurnId = currentOpenTurnId;
    }
  }

  return { throughSeq: Math.max(1, lastBalancedSeq), openTurnId: lastBalancedOpenTurnId };
}
