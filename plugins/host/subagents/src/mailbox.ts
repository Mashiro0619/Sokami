// Parent-session Mailbox: collects child terminal receipts, delivers post-step when parent is active,
// or coalesces a bounded-debounce wakeup turn when parent is idle (skipping receipts already consumed by `wait_agents`).

import type { SessionId, TurnId } from "@sokami/contracts";
import type { ExecutionTarget } from "@sokami/host-sessions";
import type { InterruptReason } from "@sokami/host-sessions/protocol";

export interface SubagentCompletionReceipt {
  readonly childSessionId: SessionId;
  readonly parentSessionId: SessionId;
  readonly turnId: TurnId;
  readonly role: string;
  readonly status: "completed" | "failed" | "interrupted";
  readonly interruptReason?: InterruptReason;
  readonly errorMessage?: string;
  readonly summaryText: string;
  readonly worktreeBranch?: string;
  readonly completedAt: number;
  readonly failure?: string;
}

export interface SubagentMailboxPersistence {
  savePending(receipt: SubagentCompletionReceipt): void;
  markState(
    childSessionId: SessionId,
    turnId: TurnId,
    state: "delivered" | "consumed",
    parentSessionId?: SessionId,
  ): void;
  hasState(childSessionId: SessionId, turnId: TurnId, state: "delivered" | "consumed"): boolean;
  setFailure(receipt: SubagentCompletionReceipt, failure: string | null): void;
  purgeParent(parentSessionId: SessionId): void;
  purgeSession?(sessionId: SessionId): void;
  loadPending(): readonly SubagentCompletionReceipt[];
}

export interface SubagentMailboxDeps {
  readonly coalesceMs?: number;
  readonly maxCoalesceMs?: number;
  readonly deferHydration?: boolean;
  readonly persistence?: SubagentMailboxPersistence;
  isParentRunning(parentSessionId: SessionId): boolean;
  isParentCompacting?(parentSessionId: SessionId): boolean;
  parentExists(parentSessionId: SessionId): boolean;
  deliverWhileRunning(
    parentSessionId: SessionId,
    contextText: string,
    delivery: { isPending(): boolean; onPersist(): void },
  ): boolean | "buffered";
  deliverIdleWakeup(parentSessionId: SessionId, contextText: string, onPersist: () => void): boolean;
  onFailure?(parentId: SessionId): void;
  lastFailure?(parentId: SessionId): string | undefined;
}

export function formatReceiptsForParent(receipts: readonly SubagentCompletionReceipt[]): string {
  const blocks = receipts.map((r) => {
    const lines = [
      `### Subagent Result — role="${r.role}" (${r.childSessionId})`,
      `- Status: ${r.status}`,
      `- Full reply: read_agent_result(agentSessionId=${r.childSessionId}, turnId=${r.turnId})`,
      ...(r.interruptReason !== undefined ? [`- Interrupt reason: ${r.interruptReason}`] : []),
      ...(r.errorMessage !== undefined ? [`- Error: ${r.errorMessage}`] : []),
      ...(r.worktreeBranch !== undefined ? [`- Worktree branch: ${r.worktreeBranch}`] : []),
      "",
      r.summaryText.trim() || "(no assistant output)",
    ];
    return lines.join("\n");
  });
  return ["Async subagent completion report(s):", "", ...blocks].join("\n\n");
}

const MAX_TRACKED_KEYS = 500;
const MAX_RETRY_ATTEMPTS = 12;
const MAX_COMPACTION_WAIT_MS = 120_000;

function rememberKey(set: Set<string>, key: string): void {
  set.add(key);
  if (set.size > MAX_TRACKED_KEYS) {
    const oldest = set.values().next().value;
    if (oldest !== undefined) set.delete(oldest);
  }
}

export class SubagentMailbox {
  private readonly deps: SubagentMailboxDeps;
  private readonly coalesceMs: number;
  private readonly maxCoalesceMs: number;
  private readonly pendingByParent = new Map<SessionId, SubagentCompletionReceipt[]>();
  private readonly firstQueuedAtByParent = new Map<SessionId, number>();
  private readonly retriesByParent = new Map<SessionId, number>();
  private readonly compactionSinceByParent = new Map<SessionId, number>();
  private readonly timersByParent = new Map<SessionId, ReturnType<typeof setTimeout>>();
  /** Receipts explicitly consumed by `wait_agents` so idle wakeup never duplicates them. */
  private readonly consumedKeys = new Set<string>();
  /** Receipts already delivered into parent context so a subsequent `wait_agents` avoids duplicate payloads. */
  private readonly deliveredKeys = new Set<string>();

  private readonly queued = new Map<SessionId, SubagentCompletionReceipt>();
  private readonly buffered = new Map<string, SubagentCompletionReceipt>();
  private readonly failed = new Map<string, SubagentCompletionReceipt>();
  private hydrated = false;

  constructor(deps: SubagentMailboxDeps) {
    this.deps = deps;
    this.coalesceMs = deps.coalesceMs ?? 500;
    this.maxCoalesceMs = deps.maxCoalesceMs ?? Math.max(this.coalesceMs * 5, 2500);
    if (deps.deferHydration !== true) {
      this.hydratePersistedPending();
    }
  }

  hydratePersistedPending(): void {
    if (this.hydrated) return;
    this.hydrated = true;
    const persisted = this.deps.persistence?.loadPending() ?? [];
    if (persisted.length === 0) return;
    const now = Date.now();
    const touchedParents = new Set<SessionId>();
    for (const receipt of persisted) {
      if (!this.deps.parentExists(receipt.parentSessionId)) {
        this.deps.persistence?.purgeParent(receipt.parentSessionId);
        continue;
      }
      if (receipt.failure) {
        this.failed.set(this.receiptKey(receipt.childSessionId, receipt.turnId), receipt);
        continue;
      }
      if (receipt.status === "interrupted") continue;
      let list = this.pendingByParent.get(receipt.parentSessionId);
      if (list === undefined) {
        list = [];
        this.pendingByParent.set(receipt.parentSessionId, list);
        this.firstQueuedAtByParent.set(receipt.parentSessionId, now);
        this.retriesByParent.set(receipt.parentSessionId, 0);
      }
      list.push(receipt);
      touchedParents.add(receipt.parentSessionId);
    }
    for (const parentId of touchedParents) {
      this.scheduleFlush(parentId);
    }
  }

  private receiptKey(childSessionId: SessionId, turnId: TurnId): string {
    return `${childSessionId}:${turnId}`;
  }

  /** A pending receipt can start a new parent turn even when neither session is currently running. */
  pendingExecutions(): ExecutionTarget[] {
    const targets: ExecutionTarget[] = [];
    const add = (receipt: SubagentCompletionReceipt) => {
      if (receipt.status === "interrupted" || !this.pending(receipt)) return;
      const { parentSessionId, childSessionId, turnId } = receipt;
      const key = this.receiptKey(childSessionId, turnId);
      targets.push({
        sessionId: parentSessionId,
        kind: "job",
        id: `subagent-wakeup/${key}`,
        stop: async () => {
          // A retry uses the same durable key but a fresh delivery object. Never cancel it on an old stop.
          const list = this.pendingByParent.get(parentSessionId);
          const index = list?.indexOf(receipt) ?? -1;
          if (index < 0 && this.buffered.get(key) !== receipt) return false;
          if (!this.pending(receipt)) return false;
          this.park(receipt, "parent_interrupted");
          if (this.buffered.get(key) === receipt) this.buffered.delete(key);
          if (this.queued.get(childSessionId) === receipt) this.queued.delete(childSessionId);
          if (list && index >= 0) {
            list.splice(index, 1);
            if (!list.length) this.clearParent(parentSessionId);
          }
          return true;
        },
      });
    };
    for (const list of this.pendingByParent.values()) for (const receipt of list) add(receipt);
    for (const receipt of this.buffered.values()) add(receipt);
    return targets;
  }

  /** True if this child turn's completion receipt was already delivered into parent context. */
  wasDelivered(childSessionId: SessionId, turnId: TurnId): boolean {
    return (
      this.deliveredKeys.has(this.receiptKey(childSessionId, turnId)) ||
      this.deps.persistence?.hasState(childSessionId, turnId, "delivered") === true
    );
  }

  /** Marks a child's completion as already consumed by an active `wait_agents` call. */
  markConsumed(childSessionId: SessionId, turnId: TurnId, parentSessionId?: SessionId): void {
    const key = this.receiptKey(childSessionId, turnId);
    if (this.deps.persistence) {
      this.deps.persistence.markState(childSessionId, turnId, "consumed", parentSessionId);
      return;
    }
    rememberKey(this.consumedKeys, key);
    for (const [parentId, list] of this.pendingByParent.entries()) {
      const filtered = list.filter((r) => !(r.childSessionId === childSessionId && r.turnId === turnId));
      if (filtered.length === 0) {
        this.clearParent(parentId);
      } else {
        this.pendingByParent.set(parentId, filtered);
      }
    }
  }

  private pending(receipt: SubagentCompletionReceipt) {
    const { childSessionId: child, turnId: turn } = receipt;
    return (
      !this.consumedKeys.has(this.receiptKey(child, turn)) &&
      !this.wasDelivered(child, turn) &&
      !this.deps.persistence?.hasState(child, turn, "consumed")
    );
  }

  private acknowledge(r: SubagentCompletionReceipt) {
    if (this.deps.persistence)
      this.deps.persistence.markState(r.childSessionId, r.turnId, "delivered", r.parentSessionId);
    else rememberKey(this.deliveredKeys, this.receiptKey(r.childSessionId, r.turnId));
  }

  private offer(r: SubagentCompletionReceipt) {
    const key = this.receiptKey(r.childSessionId, r.turnId);
    if (this.buffered.has(key)) return true;
    const accepted = this.deps.deliverWhileRunning(r.parentSessionId, formatReceiptsForParent([r]), {
      isPending: () => this.buffered.get(key) === r && this.pending(r),
      onPersist: () => this.acknowledge(r),
    });
    if (accepted === "buffered") this.buffered.set(key, r);
    else if (accepted) this.acknowledge(r);
    return !!accepted;
  }

  private park(r: SubagentCompletionReceipt, failure: string) {
    if (!this.pending(r)) return;
    this.deps.persistence?.setFailure(r, failure);
    this.failed.set(this.receiptKey(r.childSessionId, r.turnId), { ...r, failure });
    this.deps.onFailure?.(r.parentSessionId);
  }

  failureFor(child: SessionId) {
    for (const [key, r] of this.failed) {
      if (r.childSessionId !== child) continue;
      if (this.pending(r)) return r.failure;
      this.failed.delete(key);
    }
    return;
  }

  retry(child: SessionId) {
    let retried = 0;
    for (const [key, r] of this.failed) {
      if (r.childSessionId !== child || !this.pending(r)) continue;
      this.deps.persistence?.setFailure(r, null);
      this.failed.delete(key);
      const { failure: _, ...receipt } = r;
      this.enqueue(receipt);
      retried++;
    }
    return retried;
  }

  parentFinished(parent: SessionId, status: "completed" | "failed" | "interrupted") {
    const waiting = this.pendingByParent.get(parent) ?? [];
    this.clearParent(parent);
    for (const [key, r] of this.buffered) {
      if (r.parentSessionId !== parent) continue;
      this.buffered.delete(key);
      waiting.push(r);
    }
    for (const r of waiting) {
      if (this.queued.get(r.childSessionId) === r) this.queued.delete(r.childSessionId);
      if (!this.pending(r)) continue;
      if (status === "completed") this.enqueue(r);
      else this.park(r, status === "failed" ? "parent_failed" : "parent_interrupted");
    }
  }

  supersedeQueued(child: SessionId) {
    const previous = this.queued.get(child);
    if (!previous) return;
    this.queued.delete(child);
    if (this.pending(previous)) this.markConsumed(child, previous.turnId, previous.parentSessionId);
  }

  enqueue(receipt: SubagentCompletionReceipt, defer = false, waiting = false): void {
    const key = this.receiptKey(receipt.childSessionId, receipt.turnId);
    if (this.failed.has(key) || this.buffered.has(key)) return;
    if (!this.pending(receipt) || !this.deps.parentExists(receipt.parentSessionId)) return;
    const running = this.deps.isParentRunning(receipt.parentSessionId);
    if (!running && receipt.status === "interrupted") return;
    this.deps.persistence?.savePending(receipt);
    if (defer) this.queued.set(receipt.childSessionId, receipt);
    if (!defer && !waiting && running && this.offer(receipt)) return;
    if (receipt.status === "interrupted") return;
    let list = this.pendingByParent.get(receipt.parentSessionId);
    if (list === undefined) {
      list = [];
      this.pendingByParent.set(receipt.parentSessionId, list);
      this.firstQueuedAtByParent.set(receipt.parentSessionId, Date.now());
      this.retriesByParent.set(receipt.parentSessionId, 0);
    }
    if (!list.some((r) => r.turnId === receipt.turnId && r.childSessionId === receipt.childSessionId))
      list.push(receipt);
    this.scheduleFlush(receipt.parentSessionId);
  }

  private scheduleFlush(parentSessionId: SessionId, forceDelayMs?: number): void {
    const existing = this.timersByParent.get(parentSessionId);
    if (existing !== undefined) clearTimeout(existing);

    const firstQueuedAt = this.firstQueuedAtByParent.get(parentSessionId) ?? Date.now();
    const elapsed = Math.max(0, Date.now() - firstQueuedAt);
    const delay =
      forceDelayMs !== undefined ? forceDelayMs : Math.max(0, Math.min(this.coalesceMs, this.maxCoalesceMs - elapsed));

    const timer = setTimeout(() => {
      this.timersByParent.delete(parentSessionId);
      const batch = this.pendingByParent.get(parentSessionId);
      if (batch === undefined || batch.length === 0) {
        this.clearParent(parentSessionId);
        return;
      }
      if (!this.deps.parentExists(parentSessionId)) {
        this.clearParent(parentSessionId);
        return;
      }

      for (const r of batch) if (this.queued.get(r.childSessionId) === r) this.queued.delete(r.childSessionId);
      let activeBatch = batch.filter((r) => this.pending(r));
      if (activeBatch.length === 0) {
        this.clearParent(parentSessionId);
        return;
      }

      if (this.deps.isParentRunning(parentSessionId)) {
        activeBatch = activeBatch.filter((r) => !this.offer(r));
        if (!activeBatch.length) {
          this.clearParent(parentSessionId);
          return;
        }
      } else {
        const wakeupBatch = activeBatch.filter((r) => r.status !== "interrupted");
        if (wakeupBatch.length === 0) {
          this.clearParent(parentSessionId);
          return;
        }
        const text = formatReceiptsForParent(wakeupBatch);
        const acknowledge = () => {
          for (const r of wakeupBatch) this.acknowledge(r);
        };
        if (this.deps.deliverIdleWakeup(parentSessionId, text, acknowledge)) {
          for (const r of wakeupBatch) if (this.pending(r)) this.acknowledge(r);
          this.clearParent(parentSessionId);
          return;
        }
      }

      // Transient contention (e.g. parent is mid-compaction or mid-finishTurn): retry with bounded backoff.
      if (this.deps.isParentCompacting?.(parentSessionId) === true) {
        const nowTs = Date.now();
        const since = this.compactionSinceByParent.get(parentSessionId) ?? nowTs;
        this.compactionSinceByParent.set(parentSessionId, since);
        if (nowTs - since < MAX_COMPACTION_WAIT_MS) {
          this.pendingByParent.set(parentSessionId, activeBatch);
          this.scheduleFlush(parentSessionId, 1_500);
          return;
        }
      } else {
        this.compactionSinceByParent.delete(parentSessionId);
      }
      const retries = (this.retriesByParent.get(parentSessionId) ?? 0) + 1;
      if (retries >= MAX_RETRY_ATTEMPTS) {
        const reason = this.deps.lastFailure?.(parentSessionId) ?? "unavailable";
        for (const r of activeBatch) this.park(r, reason);
        this.clearParent(parentSessionId);
        return;
      }
      this.pendingByParent.set(parentSessionId, activeBatch);
      this.retriesByParent.set(parentSessionId, retries);
      this.scheduleFlush(parentSessionId, Math.min(this.coalesceMs * retries, 2000));
    }, delay);
    timer.unref?.();
    this.timersByParent.set(parentSessionId, timer);
  }

  clearParent(parentSessionId: SessionId): void {
    this.pendingByParent.delete(parentSessionId);
    this.firstQueuedAtByParent.delete(parentSessionId);
    this.retriesByParent.delete(parentSessionId);
    this.compactionSinceByParent.delete(parentSessionId);
    const timer = this.timersByParent.get(parentSessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timersByParent.delete(parentSessionId);
    }
  }

  purgeParent(parentSessionId: SessionId): void {
    for (const set of [this.failed, this.buffered]) {
      for (const [key, r] of set) {
        if (r.parentSessionId === parentSessionId) set.delete(key);
      }
    }
    for (const [key, r] of this.queued) {
      if (r.parentSessionId === parentSessionId) this.queued.delete(key);
    }
    this.clearParent(parentSessionId);
    this.deps.persistence?.purgeParent(parentSessionId);
  }

  purgeSession(sessionId: SessionId): void {
    for (const set of [this.failed, this.buffered])
      for (const [key, r] of set)
        if (r.parentSessionId === sessionId || r.childSessionId === sessionId) set.delete(key);
    for (const [key, r] of this.queued)
      if (r.childSessionId === sessionId || r.parentSessionId === sessionId) this.queued.delete(key);
    this.clearParent(sessionId);
    for (const [parentId, list] of this.pendingByParent.entries()) {
      const filtered = list.filter((r) => r.childSessionId !== sessionId);
      if (filtered.length === 0) {
        this.clearParent(parentId);
      } else if (filtered.length !== list.length) {
        this.pendingByParent.set(parentId, filtered);
      }
    }
    if (this.deps.persistence?.purgeSession !== undefined) {
      this.deps.persistence.purgeSession(sessionId);
    } else {
      this.deps.persistence?.purgeParent(sessionId);
    }
  }

  dispose(): void {
    for (const timer of this.timersByParent.values()) clearTimeout(timer);
    this.timersByParent.clear();
    this.pendingByParent.clear();
    this.failed.clear();
    this.buffered.clear();
    this.queued.clear();
    this.firstQueuedAtByParent.clear();
    this.retriesByParent.clear();
    this.compactionSinceByParent.clear();
  }
}
