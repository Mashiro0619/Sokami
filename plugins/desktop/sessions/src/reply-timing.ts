import type { SessionId, TurnId } from "@sokami/contracts";
import type { Target } from "./types.ts";

export interface ReplyWait {
  confirm(sessionId: SessionId, turnId: TurnId): void;
  cancel(): void;
}

export interface ReplyObservation {
  signal: AbortSignal;
  visible(): void;
}

interface Pending {
  target: Target;
  startedAt: number;
  controller: AbortController;
  confirmed?: TurnId;
  early?: { turnId: TurnId; ms: number };
}

function key(target: Target) {
  return target.kind === "session" ? target.sessionId : `new:${target.projectId ?? ""}`;
}

/** One wait per visible place, local to this renderer. A streamed reply may beat the RPC result. */
export function createReplyTiming(
  visible: (target: Target) => boolean,
  publish: (sessionId: SessionId, turnId: TurnId, ms: number) => void,
  now = () => performance.now(),
) {
  const pending = new Map<string, Pending>();
  function discard(entry: Pending) {
    if (pending.get(key(entry.target)) !== entry) return;
    pending.delete(key(entry.target));
    entry.controller.abort();
  }
  function valid(entry: Pending) {
    return !entry.controller.signal.aborted && visible(entry.target);
  }
  function finish(entry: Pending, sessionId: SessionId, turnId: TurnId, ms: number) {
    discard(entry);
    publish(sessionId, turnId, ms);
  }
  return {
    begin(target: Target): ReplyWait | undefined {
      if (!visible(target)) return;
      const previous = pending.get(key(target));
      if (previous) discard(previous);
      const entry: Pending = { target, startedAt: now(), controller: new AbortController() };
      pending.set(key(target), entry);
      return {
        cancel: () => discard(entry),
        confirm(sessionId, turnId) {
          if (!valid(entry) || entry.confirmed) return;
          // A new session or edit fork is opened immediately after confirmation.
          if (key(entry.target) !== sessionId) {
            if (pending.has(sessionId)) return discard(entry);
            pending.delete(key(entry.target));
            entry.target = { kind: "session", sessionId };
            pending.set(sessionId, entry);
          } else if (entry.early?.turnId === turnId) {
            return finish(entry, sessionId, turnId, entry.early.ms);
          }
          entry.confirmed = turnId;
        },
      };
    },
    observe(sessionId: SessionId, turnId: TurnId): ReplyObservation | undefined {
      const entry = pending.get(sessionId);
      if (!entry || !valid(entry) || (entry.confirmed && entry.confirmed !== turnId)) return;
      return {
        signal: entry.controller.signal,
        visible() {
          if (!valid(entry) || key(entry.target) !== sessionId) return;
          const ms = Math.round(now() - entry.startedAt);
          if (entry.confirmed === turnId) finish(entry, sessionId, turnId, ms);
          else if (!entry.confirmed && entry.early?.turnId !== turnId) entry.early = { turnId, ms };
        },
      };
    },
    prune() {
      for (const entry of pending.values()) if (!visible(entry.target)) discard(entry);
    },
    clear() {
      for (const entry of pending.values()) discard(entry);
    },
  };
}
