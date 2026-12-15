// Stop a fixed set of owned executions. Interactive terminals have independent owners.

import { randomUUID } from "node:crypto";
import { clearTimeout, setTimeout } from "node:timers";
import { type SessionId, SokamiError } from "@sokami/contracts";
import type { ExecutionStopReceipt, ExecutionStopResult } from "./protocol.ts";
import type { StopJournal } from "./stop-journal.ts";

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

async function stopOne(target: ExecutionTarget): Promise<ExecutionStopResult> {
  const { sessionId, id, kind } = target;
  const result = { sessionId, id, kind };
  try {
    const stopped = await target.stop();
    return { ...result, state: stopped ? "stopped" : "alreadyEnded" };
  } catch (error) {
    const reason = error instanceof SokamiError ? String(error.code) : "execution.stop_failed";
    return { ...result, state: reason.endsWith("stop_unconfirmed") ? "unconfirmed" : "failed", reason };
  }
}

export class ExecutionCoordinator {
  private readonly journal: StopJournal | undefined;
  private readonly notRecorded = new Map<string, { scope: string; receipt: ExecutionStopReceipt }>();
  private readonly pending = new Map<string, { scope: string; receipt: ExecutionStopReceipt }>();
  constructor(journal?: StopJournal) {
    this.journal = journal;
  }
  receipt(id: string, scope?: string): ExecutionStopReceipt | null {
    const known = this.pending.get(id) ?? this.notRecorded.get(id);
    if (known && scope !== undefined && scope !== known.scope)
      throw new SokamiError("execution.operation_conflict", "Stop operation scope changed");
    return known?.receipt ?? this.journal?.read(id, scope) ?? null;
  }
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
  hasPending(scope: ReadonlySet<SessionId>): boolean {
    for (const provider of this.providers) {
      if (provider().some((target) => scope.has(target.sessionId))) return true;
    }
    return false;
  }
  async stop(
    turns: ExecutionTarget[],
    scope?: ReadonlySet<SessionId>,
    timeoutMs = 5000,
    command?: { id: string; scope: string },
  ): Promise<ExecutionStopReceipt> {
    const operationId = command?.id ?? randomUUID();
    const requestScope = command?.scope ?? "owned";
    const targets = [...turns, ...[...this.providers].flatMap((p) => p())].filter(
      (t) => !scope || scope.has(t.sessionId),
    );
    const owners = new Set(scope ?? targets.map((t) => t.sessionId));
    const pending: ExecutionStopReceipt = {
      operationId,
      status: "stopping",
      results: targets.map(({ id, kind, sessionId }) => ({
        id,
        kind,
        sessionId,
        state: "unconfirmed",
        reason: "pending",
      })),
    };
    const entry = { scope: requestScope, receipt: pending };
    this.pending.set(operationId, entry);
    // Storage failures must not prevent cancellation. A non-durable receipt never claims it is recoverable.
    try {
      this.journal?.begin(requestScope, pending);
    } catch {
      pending.durable = false;
    }
    const publish = (receipt: ExecutionStopReceipt) => {
      if (pending.durable === false) receipt.durable = false;
      else
        try {
          this.journal?.write(receipt);
        } catch {
          receipt.durable = false;
        }
      entry.receipt = receipt;
      return receipt;
    };
    for (const id of owners) this.locks.set(id, (this.locks.get(id) ?? 0) + 1);
    let timer: NodeJS.Timeout | undefined;
    const results = pending.results.slice();
    const settled = Promise.all(
      targets.map(async (t, index) => {
        results[index] = await stopOne(t);
      }),
    ).then(() => {
      clearTimeout(timer);
      const receipt = publish({ operationId, status: "settled", results });
      this.pending.delete(operationId);
      if (receipt.durable === false) {
        this.notRecorded.set(operationId, entry);
        const oldest = this.notRecorded.keys().next().value;
        if (this.notRecorded.size > 256 && oldest) this.notRecorded.delete(oldest);
      }
      for (const id of owners) {
        const count = (this.locks.get(id) ?? 1) - 1;
        if (count) this.locks.set(id, count);
        else this.locks.delete(id);
      }
      return receipt;
    });
    // Return a snapshot at the deadline, while keeping ownership and collecting real exits.
    const deadline = new Promise<ExecutionStopReceipt>((resolve) => {
      timer = setTimeout(
        () =>
          resolve(
            publish({
              operationId,
              status: "stopping",
              results: results.map((item) => (item.reason === "pending" ? { ...item, reason: "timeout" } : item)),
            }),
          ),
        timeoutMs,
      );
    });
    return Promise.race([settled, deadline]);
  }
}
