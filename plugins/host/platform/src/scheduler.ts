// Cooperative cross-service foreground-priority scheduler for Host background workloads (#284).
// Protects interactive foreground RPC bursts from background SQLite/disk contention while enforcing
// bounded cross-service concurrency and fairness caps so background jobs never starve indefinitely.

import { setImmediate as yieldToHost } from "node:timers/promises";

export interface HostSchedulerOptions {
  /** Max concurrent background tasks across all Host services (default: 2). */
  readonly maxConcurrentBackground?: number;
  /** Max concurrent background tasks in the same lane (default: 1). */
  readonly maxPerLane?: number;
  /** Quiet window after the last foreground RPC before background resumes immediately (default: 25 ms). */
  readonly foregroundGraceMs?: number;
  /** Upper bound a single background yield waits under sustained foreground load so work never starves (default: 250 ms). */
  readonly maxYieldMs?: number;
  /** Monotonic clock for deterministic testing (default: performance.now). */
  readonly now?: () => number;
}

export interface HostSchedulerStats {
  readonly activeForeground: number;
  readonly activeBackground: number;
  readonly queuedBackground: number;
  readonly activeByLane: Readonly<Record<string, number>>;
  readonly yieldCount: number;
  readonly totalYieldMs: number;
}

export interface HostScheduler {
  /** Marks an interactive foreground operation as active; returns an idempotent release callback. */
  beginForeground(label?: string): () => void;
  /** Cooperatively yields to active foreground operations (or a single event-loop tick when idle). */
  yieldForForeground(signal?: AbortSignal): Promise<void>;
  /** Runs a background task under bounded cross-service and per-lane concurrency with foreground priority. */
  runBackground<T>(
    lane: string,
    task: (signal: AbortSignal) => Promise<T>,
    options?: { readonly signal?: AbortSignal },
  ): Promise<T>;
  /** Live scheduler counters for diagnostics and verification. */
  stats(): HostSchedulerStats;
  /** Cancels timers and aborts pending background work during Host shutdown. */
  dispose(): void;
}

interface YieldWaiter {
  resolve(): void;
  reject(reason: unknown): void;
  cleanup(): void;
}

interface QueueWaiter {
  readonly lane: string;
  readonly signal: AbortSignal | undefined;
  readonly acquire: () => void;
  readonly reject: (reason: unknown) => void;
  readonly onAbort?: () => void;
}

function toAbortError(reason?: unknown): Error {
  if (reason instanceof Error) return reason;
  const err = new Error(typeof reason === "string" && reason !== "" ? reason : "Aborted");
  err.name = "AbortError";
  return err;
}

export function createHostScheduler(options: HostSchedulerOptions = {}): HostScheduler {
  const maxConcurrent = Math.max(1, options.maxConcurrentBackground ?? 2);
  const maxPerLane = Math.max(1, options.maxPerLane ?? 1);
  const foregroundGraceMs = Math.max(0, options.foregroundGraceMs ?? 25);
  const maxYieldMs = Math.max(1, options.maxYieldMs ?? 250);
  const now = options.now ?? (() => performance.now());

  const lifecycle = new AbortController();
  let disposed = false;
  let activeForeground = 0;
  let lastForegroundAt = Number.NEGATIVE_INFINITY;
  let activeBackground = 0;
  const activeByLane = new Map<string, number>();
  const yieldWaiters = new Set<YieldWaiter>();
  const queue: QueueWaiter[] = [];
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  let yieldCount = 0;
  let totalYieldMs = 0;

  const clearGraceTimer = (): void => {
    if (graceTimer !== null) {
      clearTimeout(graceTimer);
      graceTimer = null;
    }
  };

  const remainingGraceMs = (): number => {
    if (activeForeground > 0) return foregroundGraceMs;
    if (foregroundGraceMs <= 0 || !Number.isFinite(lastForegroundAt)) return 0;
    return Math.max(0, foregroundGraceMs - (now() - lastForegroundAt));
  };

  const isForegroundBusy = (): boolean => activeForeground > 0 || remainingGraceMs() > 0;

  const wakeWaiters = (): void => {
    if (yieldWaiters.size > 0) {
      for (const waiter of [...yieldWaiters]) {
        waiter.cleanup();
        waiter.resolve();
      }
    }
    pumpQueue();
  };

  const scheduleGraceWake = (): void => {
    if (disposed || activeForeground > 0) return;
    const wait = remainingGraceMs();
    if (wait <= 0) {
      clearGraceTimer();
      wakeWaiters();
      return;
    }
    clearGraceTimer();
    graceTimer = setTimeout(() => {
      graceTimer = null;
      if (!disposed && !isForegroundBusy()) wakeWaiters();
    }, Math.ceil(wait));
    graceTimer.unref?.();
  };

  const canStartLane = (lane: string): boolean =>
    !disposed && !isForegroundBusy() && activeBackground < maxConcurrent && (activeByLane.get(lane) ?? 0) < maxPerLane;

  const pumpQueue = (): void => {
    if (disposed || queue.length === 0) return;
    if (isForegroundBusy()) {
      if (activeForeground === 0) scheduleGraceWake();
      return;
    }
    for (let i = 0; i < queue.length; ) {
      const item = queue[i];
      if (item === undefined) break;
      if (!canStartLane(item.lane)) {
        i += 1;
        continue;
      }
      queue.splice(i, 1);
      if (item.onAbort !== undefined) item.signal?.removeEventListener("abort", item.onAbort);
      activeBackground += 1;
      activeByLane.set(item.lane, (activeByLane.get(item.lane) ?? 0) + 1);
      item.acquire();
    }
  };

  const yieldForForeground = async (signal?: AbortSignal): Promise<void> => {
    if (disposed) throw toAbortError(lifecycle.signal.reason);
    signal?.throwIfAborted();
    if (!isForegroundBusy()) {
      await yieldToHost();
      if (disposed) throw toAbortError(lifecycle.signal.reason);
      signal?.throwIfAborted();
      return;
    }

    const startedAt = now();
    yieldCount += 1;
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fairnessTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve();
      }, maxYieldMs);
      fairnessTimer.unref?.();

      const onCallerAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toAbortError(signal?.reason));
      };
      const onDisposeAbort = (): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(toAbortError(lifecycle.signal.reason));
      };
      const cleanup = (): void => {
        clearTimeout(fairnessTimer);
        yieldWaiters.delete(waiter);
        signal?.removeEventListener("abort", onCallerAbort);
        lifecycle.signal.removeEventListener("abort", onDisposeAbort);
      };
      const waiter: YieldWaiter = {
        resolve: () => {
          if (settled) return;
          settled = true;
          resolve();
        },
        reject: (reason) => {
          if (settled) return;
          settled = true;
          reject(reason);
        },
        cleanup,
      };
      yieldWaiters.add(waiter);
      signal?.addEventListener("abort", onCallerAbort, { once: true });
      lifecycle.signal.addEventListener("abort", onDisposeAbort, { once: true });
      if (activeForeground === 0) scheduleGraceWake();
    });
    totalYieldMs += Math.max(0, now() - startedAt);
    if (disposed) throw toAbortError(lifecycle.signal.reason);
    signal?.throwIfAborted();
  };

  return {
    beginForeground() {
      if (disposed) return () => {};
      activeForeground += 1;
      lastForegroundAt = now();
      clearGraceTimer();
      let released = false;
      return () => {
        if (released) return;
        released = true;
        activeForeground = Math.max(0, activeForeground - 1);
        lastForegroundAt = now();
        if (activeForeground === 0 && !disposed) {
          scheduleGraceWake();
        }
      };
    },

    yieldForForeground,

    async runBackground<T>(
      lane: string,
      task: (signal: AbortSignal) => Promise<T>,
      runOptions?: { readonly signal?: AbortSignal },
    ): Promise<T> {
      if (disposed) throw toAbortError(lifecycle.signal.reason);
      const callerSignal = runOptions?.signal;
      callerSignal?.throwIfAborted();

      if (isForegroundBusy()) {
        await yieldForForeground(callerSignal);
      }

      if (canStartLane(lane)) {
        activeBackground += 1;
        activeByLane.set(lane, (activeByLane.get(lane) ?? 0) + 1);
      } else {
        await new Promise<void>((resolve, reject) => {
          const item: QueueWaiter = {
            lane,
            signal: callerSignal,
            acquire: resolve,
            reject,
            ...(callerSignal !== undefined
              ? {
                  onAbort: () => {
                    const idx = queue.indexOf(item);
                    if (idx !== -1) queue.splice(idx, 1);
                    reject(toAbortError(callerSignal.reason));
                  },
                }
              : {}),
          };
          queue.push(item);
          if (item.onAbort !== undefined) callerSignal?.addEventListener("abort", item.onAbort, { once: true });
        });
      }

      const combined =
        callerSignal !== undefined ? AbortSignal.any([lifecycle.signal, callerSignal]) : lifecycle.signal;
      try {
        combined.throwIfAborted();
        return await task(combined);
      } finally {
        activeBackground = Math.max(0, activeBackground - 1);
        const remaining = (activeByLane.get(lane) ?? 1) - 1;
        if (remaining <= 0) activeByLane.delete(lane);
        else activeByLane.set(lane, remaining);
        pumpQueue();
      }
    },

    stats(): HostSchedulerStats {
      return {
        activeForeground,
        activeBackground,
        queuedBackground: queue.length,
        activeByLane: Object.fromEntries(activeByLane),
        yieldCount,
        totalYieldMs: Math.round(totalYieldMs * 100) / 100,
      };
    },

    dispose(): void {
      if (disposed) return;
      disposed = true;
      clearGraceTimer();
      const abortErr = toAbortError("Host scheduler disposed");
      lifecycle.abort(abortErr);
      for (const waiter of [...yieldWaiters]) {
        waiter.cleanup();
        waiter.reject(abortErr);
      }
      for (const item of queue.splice(0)) {
        if (item.onAbort !== undefined) item.signal?.removeEventListener("abort", item.onAbort);
        item.reject(abortErr);
      }
    },
  };
}
