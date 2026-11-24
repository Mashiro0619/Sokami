// What a start makes up for: turns a Host that went away without cleaning up left as running.

import type { StepId } from "@sokami/contracts";
import type { SessionStore } from "./store.ts";

/**
 * Ends every turn the summaries still call running as interrupted by `host_restarted`, each in its own
 * transaction: an empty interrupted assistant message for a step that has none, then `turn.completed`.
 * The activity time stays. Returns how many turns were ended.
 */
export function recoverTurns(store: SessionStore, now: () => number): number {
  let count = 0;
  for (const summary of store.summaries()) {
    const turn = summary.lastTurn;
    if (turn?.status !== "running") continue;
    const events = store.events(summary.sessionId).filter((event) => event.turnId === turn.id);
    const answered = new Set<StepId>();
    for (const event of events) {
      if (event.type === "assistant.message") answered.add(event.body.stepId);
    }
    store.write(summary.sessionId, now(), (append) => {
      for (const event of events) {
        if (event.type !== "step.started" || answered.has(event.body.stepId)) continue;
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
      append({
        type: "turn.completed",
        turnId: turn.id,
        body: { status: "interrupted", interruptReason: "host_restarted" },
      });
    });
    count += 1;
  }
  return count;
}
