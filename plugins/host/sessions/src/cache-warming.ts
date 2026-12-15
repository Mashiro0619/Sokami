// Opt-in adaptive idle Prompt Cache warmer with 3 hard stop-loss guards:
// 1. Only arms when enabled, `cacheRetention === "short"`, and `promptTokens >= 20_000`.
// 2. Fires at most 2 pings per idle gap at 90% of the 5-minute TTL (270s, >= 10s safety margin).
// 3. Aborts immediately for the idle gap on any error or when `cacheReadTokens < cacheWriteTokens`.

import type { SessionId } from "@sokami/contracts";
import type { CacheRetention, ModelRequest, ModelStreamEvent, ModelUsage } from "@sokami/host-models/protocol";

/** Minimum prompt tokens required before idle cache warming can arm. */
export const CACHE_WARMING_MIN_PROMPT_TOKENS = 20_000;

/** Ping interval at 90% of 5m TTL (270s), preserving at least 10s margin before expiry. */
export const CACHE_WARMING_DEFAULT_DELAY_MS = 270_000;

/** Hard upper bound on consecutive idle warming pings per idle gap. */
export const CACHE_WARMING_MAX_PINGS = 2;

/** Maximum allowed wall-clock skew past the scheduled ping window (e.g. OS sleep/hibernate) before skipping cold-write. */
export const CACHE_WARMING_MAX_SKEW_MS = 30_000;

export interface CacheWarmerDeps {
  isEnabled(): boolean;
  /** Optional live retention lookup evaluated right before firing so edits to `"long"`/`"none"` cancel pending pings. */
  getCurrentCacheRetention?(sessionId: SessionId, request: ModelRequest): CacheRetention;
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelStreamEvent>;
  delayMs?: number;
  maxPings?: number;
  maxSkewMs?: number;
  now?: () => number;
  recordUsage?(sessionId: SessionId, usage: ModelUsage): void;
  minPromptTokens?: number;
  onPing?(info: {
    sessionId: SessionId;
    ping: number;
    outcome: "hit" | "stopped_cold" | "stopped_error" | "aborted" | "skipped";
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  }): void;
}

export interface CacheWarmer {
  /** Arms idle warming after a cleanly completed turn. Replaces any earlier arming for `sessionId`. */
  arm(input: {
    sessionId: SessionId;
    request: ModelRequest;
    promptTokens: number;
    cacheRetention: CacheRetention;
  }): boolean;
  /** Cancels any pending timer and aborts any in-flight warming request for `sessionId`. */
  cancel(sessionId: SessionId): void;
  /** Cancels all active timers and aborts all in-flight warming requests. */
  dispose(): void;
  /** Whether a timer or in-flight ping is currently tracked for `sessionId`. */
  has(sessionId: SessionId): boolean;
}

interface ArmedEntry {
  readonly request: ModelRequest;
  pingsSent: number;
  refreshDeadlineAt: number;
  timer: ReturnType<typeof setTimeout> | undefined;
  controller: AbortController | undefined;
  disposed: boolean;
}

/** Creates a per-session opt-in cache warmer whose timers are `.unref()`'d so they never block process exit. */
export function createCacheWarmer(deps: CacheWarmerDeps): CacheWarmer {
  const delayMs = deps.delayMs ?? CACHE_WARMING_DEFAULT_DELAY_MS;
  const maxPings = deps.maxPings ?? CACHE_WARMING_MAX_PINGS;
  const maxSkewMs = deps.maxSkewMs ?? CACHE_WARMING_MAX_SKEW_MS;
  const wallNow = deps.now ?? Date.now;
  const minPromptTokens = deps.minPromptTokens ?? CACHE_WARMING_MIN_PROMPT_TOKENS;
  const entries = new Map<SessionId, ArmedEntry>();

  const cancel = (sessionId: SessionId): void => {
    const existing = entries.get(sessionId);
    if (existing === undefined) return;
    existing.disposed = true;
    if (existing.timer !== undefined) {
      clearTimeout(existing.timer);
      existing.timer = undefined;
    }
    if (existing.controller !== undefined && !existing.controller.signal.aborted) {
      existing.controller.abort();
    }
    entries.delete(sessionId);
  };

  const scheduleNext = (sessionId: SessionId, entry: ArmedEntry): void => {
    if (entry.disposed || entry.pingsSent >= maxPings) {
      entries.delete(sessionId);
      return;
    }
    entry.refreshDeadlineAt = wallNow() + delayMs + maxSkewMs;
    const timer = setTimeout(() => {
      entry.timer = undefined;
      void runPing(sessionId, entry);
    }, delayMs);
    if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
      timer.unref();
    }
    entry.timer = timer;
  };

  const runPing = async (sessionId: SessionId, entry: ArmedEntry): Promise<void> => {
    if (entry.disposed || entries.get(sessionId) !== entry) return;
    if (!deps.isEnabled()) {
      cancel(sessionId);
      return;
    }
    if (
      deps.getCurrentCacheRetention !== undefined &&
      deps.getCurrentCacheRetention(sessionId, entry.request) !== "short"
    ) {
      cancel(sessionId);
      return;
    }
    // Sleep/suspend guardrail: if wall-clock jumped past `refreshDeadlineAt`, the upstream 5m cache already expired;
    // skip instead of paying Anthropic 1.25x cold-write fees on wake.
    if (wallNow() > entry.refreshDeadlineAt) {
      deps.onPing?.({ sessionId, ping: entry.pingsSent + 1, outcome: "skipped" });
      cancel(sessionId);
      return;
    }
    const ping = entry.pingsSent + 1;
    entry.pingsSent = ping;
    const controller = new AbortController();
    entry.controller = controller;

    try {
      let endEvent: Extract<ModelStreamEvent, { type: "end" }> | undefined;
      for await (const evt of deps.stream({ ...entry.request, cacheWarming: true }, controller.signal)) {
        if (evt.type === "end") {
          endEvent = evt;
          if (evt.output.usage) deps.recordUsage?.(sessionId, evt.output.usage);
          break;
        }
      }
      if (entry.disposed || controller.signal.aborted) {
        deps.onPing?.({ sessionId, ping, outcome: "aborted" });
        return;
      }
      const output = endEvent?.output;
      if (output === undefined || output.outcome === "failed" || output.outcome === "interrupted") {
        deps.onPing?.({ sessionId, ping, outcome: "stopped_error" });
        cancel(sessionId);
        return;
      }
      if (output.usage === undefined) {
        // Adapter skipped warming (e.g. non-adaptive Anthropic budget thinking).
        deps.onPing?.({ sessionId, ping, outcome: "skipped" });
        cancel(sessionId);
        return;
      }
      const read = Math.max(0, output.usage.cacheReadTokens);
      const write = Math.max(0, output.usage.cacheWriteTokens);
      if (read < write || read === 0) {
        deps.onPing?.({
          sessionId,
          ping,
          outcome: "stopped_cold",
          cacheReadTokens: read,
          cacheWriteTokens: write,
        });
        cancel(sessionId);
        return;
      }
      deps.onPing?.({
        sessionId,
        ping,
        outcome: "hit",
        cacheReadTokens: read,
        cacheWriteTokens: write,
      });
      if (ping < maxPings && !entry.disposed && entries.get(sessionId) === entry) {
        entry.controller = undefined;
        scheduleNext(sessionId, entry);
      } else {
        cancel(sessionId);
      }
    } catch {
      if (!entry.disposed) {
        deps.onPing?.({ sessionId, ping, outcome: "stopped_error" });
        cancel(sessionId);
      }
    }
  };

  return {
    arm({ sessionId, request, promptTokens, cacheRetention }) {
      cancel(sessionId);
      if (!deps.isEnabled()) return false;
      if (cacheRetention !== "short") return false;
      if (!Number.isFinite(promptTokens) || promptTokens < minPromptTokens) return false;
      if (maxPings <= 0 || delayMs <= 0) return false;
      const entry: ArmedEntry = {
        request,
        pingsSent: 0,
        refreshDeadlineAt: wallNow() + delayMs + maxSkewMs,
        timer: undefined,
        controller: undefined,
        disposed: false,
      };
      entries.set(sessionId, entry);
      scheduleNext(sessionId, entry);
      return true;
    },
    cancel,
    dispose() {
      for (const sessionId of [...entries.keys()]) {
        cancel(sessionId);
      }
    },
    has(sessionId) {
      return entries.has(sessionId);
    },
  };
}
