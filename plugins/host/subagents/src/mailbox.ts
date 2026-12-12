// Parent-session Mailbox: collects child terminal receipts, delivers post-step when parent is active,
// or coalesces a bounded-debounce wakeup turn when parent is idle (skipping receipts already consumed by `wait_agents`).

import type { SessionId, TurnId } from "@sokami/contracts";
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
  clearPendingForParent(parentSessionId: SessionId): void;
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
  /** Returns `true` if safely buffered into the running turn's post-step queue; `false` if parent cannot accept it. */
  deliverWhileRunning(parentSessionId: SessionId, contextText: string): boolean;
  /** Returns `true` if a wakeup turn started cleanly; `false` if parent is transiently busy/compacting and should retry. */
  deliverIdleWakeup(parentSessionId: SessionId, contextText: string): boolean;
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
    rememberKey(this.consumedKeys, key);
    this.deps.persistence?.markState(childSessionId, turnId, "consumed", parentSessionId);
    for (const [parentId, list] of this.pendingByParent.entries()) {
      const filtered = list.filter((r) => !(r.childSessionId === childSessionId && r.turnId === turnId));
      if (filtered.length === 0) {
        this.clearParent(parentId);
      } else {
        this.pendingByParent.set(parentId, filtered);
      }
    }
  }

  enqueue(receipt: SubagentCompletionReceipt): void {
    const key = this.receiptKey(receipt.childSessionId, receipt.turnId);
    if (
      this.consumedKeys.has(key) ||
      this.deliveredKeys.has(key) ||
      this.deps.persistence?.hasState(receipt.childSessionId, receipt.turnId, "consumed") === true ||
      this.deps.persistence?.hasState(receipt.childSessionId, receipt.turnId, "delivered") === true
    ) {
      return;
    }
    if (!this.deps.parentExists(receipt.parentSessionId)) return;

    if (this.deps.isParentRunning(receipt.parentSessionId)) {
      if (this.deps.deliverWhileRunning(receipt.parentSessionId, formatReceiptsForParent([receipt]))) {
        rememberKey(this.deliveredKeys, key);
        this.deps.persistence?.savePending(receipt);
        this.deps.persistence?.markState(receipt.childSessionId, receipt.turnId, "delivered");
        return;
      }
    }

    // Never auto-wake an idle parent just because a user/parent interrupted a subagent.
    if (receipt.status === "interrupted") {
      return;
    }

    this.deps.persistence?.savePending(receipt);
    let list = this.pendingByParent.get(receipt.parentSessionId);
    if (list === undefined) {
      list = [];
      this.pendingByParent.set(receipt.parentSessionId, list);
      this.firstQueuedAtByParent.set(receipt.parentSessionId, Date.now());
      this.retriesByParent.set(receipt.parentSessionId, 0);
    }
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

      const activeBatch = batch.filter((r) => {
        const key = this.receiptKey(r.childSessionId, r.turnId);
        return !this.consumedKeys.has(key) && !this.deliveredKeys.has(key);
      });
      if (activeBatch.length === 0) {
        this.clearParent(parentSessionId);
        return;
      }

      if (this.deps.isParentRunning(parentSessionId)) {
        const text = formatReceiptsForParent(activeBatch);
        if (this.deps.deliverWhileRunning(parentSessionId, text)) {
          for (const r of activeBatch) {
            rememberKey(this.deliveredKeys, this.receiptKey(r.childSessionId, r.turnId));
            this.deps.persistence?.markState(r.childSessionId, r.turnId, "delivered");
          }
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
        if (this.deps.deliverIdleWakeup(parentSessionId, text)) {
          for (const r of wakeupBatch) {
            rememberKey(this.deliveredKeys, this.receiptKey(r.childSessionId, r.turnId));
            this.deps.persistence?.markState(r.childSessionId, r.turnId, "delivered");
          }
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
        this.clearParent(parentSessionId, true);
        return;
      }
      this.pendingByParent.set(parentSessionId, activeBatch);
      this.retriesByParent.set(parentSessionId, retries);
      this.scheduleFlush(parentSessionId, Math.min(this.coalesceMs * retries, 2000));
    }, delay);
    timer.unref?.();
    this.timersByParent.set(parentSessionId, timer);
  }

  clearParent(parentSessionId: SessionId, clearPendingStore = false): void {
    this.pendingByParent.delete(parentSessionId);
    this.firstQueuedAtByParent.delete(parentSessionId);
    this.retriesByParent.delete(parentSessionId);
    this.compactionSinceByParent.delete(parentSessionId);
    const timer = this.timersByParent.get(parentSessionId);
    if (timer !== undefined) {
      clearTimeout(timer);
      this.timersByParent.delete(parentSessionId);
    }
    if (clearPendingStore) {
      this.deps.persistence?.clearPendingForParent(parentSessionId);
    }
  }

  purgeParent(parentSessionId: SessionId): void {
    this.clearParent(parentSessionId, false);
    this.deps.persistence?.purgeParent(parentSessionId);
  }

  purgeSession(sessionId: SessionId): void {
    this.clearParent(sessionId, false);
    for (const [parentId, list] of this.pendingByParent.entries()) {
      const filtered = list.filter((r) => r.childSessionId !== sessionId);
      if (filtered.length === 0) {
        this.clearParent(parentId, false);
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
    this.firstQueuedAtByParent.clear();
    this.retriesByParent.clear();
    this.compactionSinceByParent.clear();
  }
}
