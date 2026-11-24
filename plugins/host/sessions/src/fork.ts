// Where a fork cuts the event log of its source, and the draft the cut leaves the new session with.

import type { TurnId } from "@sokami/contracts";
import type { EventOf, SessionEvent } from "./events.ts";
import type { ForkCut } from "./protocol.ts";

/** What a fork takes from its source. */
export interface ForkPlan {
  /** The `seq` of the last event the new session inherits. Never less than 1: `session.created` always comes along. */
  throughSeq: number;
  /** With `before`: the text of the message the cut goes back to, for the new session's draft. */
  draft?: string;
}

/** Why a session cannot be forked at a turn: it has no such turn, or the turn is still running. */
export type ForkRefusal = "not_found" | "not_ended";

/**
 * The cut of a fork of `events` at `turnId`.
 *
 * `after` inherits everything up to the turn's `turn.completed`, so the turn has to have ended; what the session
 * went on to do after it, later attempts of the same message included, stays behind. `before` inherits what came
 * before the message was first sent: a retried message has several turns in a row, and the cut goes before the
 * first of them, so that no earlier attempt is left standing in the new session.
 */
export function planFork(events: readonly SessionEvent[], turnId: TurnId, cut: ForkCut): ForkPlan | ForkRefusal {
  const started = new Map<TurnId, EventOf<"turn.started">>();
  let completedSeq: number | undefined;
  let text: string | undefined;
  for (const event of events) {
    if (event.type === "turn.started") started.set(event.turnId, event);
    if (event.turnId !== turnId) continue;
    if (event.type === "turn.completed") completedSeq = event.seq;
    if (event.type === "user.message") text = event.body.text;
  }
  const own = started.get(turnId);
  if (own === undefined) return "not_found";
  if (cut === "after") return completedSeq === undefined ? "not_ended" : { throughSeq: completedSeq };
  if (text === undefined) throw new Error(`Turn ${turnId}: no user message`);
  let first: EventOf<"turn.started"> = own;
  while (first.body.retryOf !== undefined) {
    const earlier = started.get(first.body.retryOf);
    if (earlier === undefined) throw new Error(`Turn ${first.turnId}: retries a turn that never started`);
    first = earlier;
  }
  return { throughSeq: first.seq - 1, draft: text };
}
