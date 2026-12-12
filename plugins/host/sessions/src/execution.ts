// Stop a fixed set of owned executions. Interactive terminals have independent owners.

import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { type SessionId, SokamiError } from "@sokami/contracts";
import type { ExecutionStopReceipt, ExecutionStopResult } from "./protocol.ts";

export interface ExecutionTarget {
  sessionId: SessionId;
  kind: ExecutionStopResult["kind"];
  id: string;
  /** false means the execution had already settled before the stop was delivered. */
  stop(): Promise<boolean>;
}

export function executionTree(
  root: SessionId,
  summaries: readonly { sessionId: SessionId; parentSessionId: SessionId | null }[],
) {
  const children = new Map<SessionId, SessionId[]>();
  for (const { sessionId, parentSessionId } of summaries) {
    if (!parentSessionId) continue;
    const ids = children.get(parentSessionId) ?? [];
    ids.push(sessionId);
    children.set(parentSessionId, ids);
  }
  const included = new Set([root]);
  for (const id of included) for (const child of children.get(id) ?? []) included.add(child);
  return included;
}

async function stopOne(target: ExecutionTarget, timeoutMs: number): Promise<ExecutionStopResult> {
  const { sessionId, id, kind } = target;
  const result = { sessionId, id, kind };
  let timer: NodeJS.Timeout | undefined;
  try {
    const stopped = await Promise.race([
      target.stop(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), timeoutMs);
      }),
    ]);
    if (stopped === undefined) return { ...result, state: "unconfirmed", reason: "timeout" };
    return { ...result, state: stopped ? "stopped" : "alreadyEnded" };
  } catch (error) {
    const reason =
      error instanceof SokamiError ? String(error.code) : error instanceof Error ? error.message : String(error);
    return { ...result, state: reason.endsWith("stop_unconfirmed") ? "unconfirmed" : "failed", reason };
  } finally {
    clearTimeout(timer);
  }
}

export class ExecutionCoordinator {
  private readonly locks = new Map<SessionId, number>();
  private readonly providers = new Set<() => readonly ExecutionTarget[]>();
  register(provider: () => readonly ExecutionTarget[]) {
    this.providers.add(provider);
    return () => {
      this.providers.delete(provider);
    };
  }
  stopping(id: SessionId) {
    return this.locks.has(id);
  }
  async stop(
    turns: ExecutionTarget[],
    scope?: ReadonlySet<SessionId>,
    timeoutMs = 5000,
  ): Promise<ExecutionStopReceipt> {
    const operationId = randomUUID();
    const targets = [...turns, ...[...this.providers].flatMap((p) => p())].filter(
      (t) => !scope || scope.has(t.sessionId),
    );
    const owners = new Set(scope ?? targets.map((t) => t.sessionId));
    for (const id of owners) this.locks.set(id, (this.locks.get(id) ?? 0) + 1);
    try {
      const results = await Promise.all(targets.map((t) => stopOne(t, timeoutMs)));
      return { operationId, results };
    } finally {
      for (const id of owners) {
        const count = (this.locks.get(id) ?? 1) - 1;
        if (count) this.locks.set(id, count);
        else this.locks.delete(id);
      }
    }
  }
}
