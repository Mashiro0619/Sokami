// Pure whole-log telemetry fold for a session: counts, wall times, TTFT, decode speed, and separated usage totals.

import type { ItemId, JsonObject, TurnId } from "@sokami/contracts";
import type { ModelUsage } from "@sokami/host-models/protocol";
import type { SessionEvent } from "./events.ts";
import type { SessionStats, SessionUsageTotals } from "./protocol.ts";

function nonNegFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

function addUsage(target: SessionUsageTotals, source: ModelUsage | undefined): void {
  if (source === undefined) return;
  target.inputTokens += nonNegFinite(source.inputTokens);
  target.outputTokens += nonNegFinite(source.outputTokens);
  target.cacheReadTokens += nonNegFinite(source.cacheReadTokens);
  target.cacheWriteTokens += nonNegFinite(source.cacheWriteTokens);
  target.reasoningTokens += nonNegFinite(source.reasoningTokens);
}

/** Extracts persisted Guardian auto-review token usage from `tool.result.body.details.guardian.usage`. */
function extractGuardianUsage(details: JsonObject | undefined): ModelUsage | undefined {
  const guardian = details?.guardian;
  if (typeof guardian !== "object" || guardian === null || Array.isArray(guardian)) return undefined;
  const usage = (guardian as Record<string, unknown>).usage;
  if (typeof usage !== "object" || usage === null || Array.isArray(usage)) return undefined;
  const raw = usage as Record<string, unknown>;
  const inputTokens = nonNegFinite(raw.inputTokens);
  const outputTokens = nonNegFinite(raw.outputTokens);
  const cacheReadTokens = nonNegFinite(raw.cacheReadTokens);
  const cacheWriteTokens = nonNegFinite(raw.cacheWriteTokens);
  const reasoningTokens = nonNegFinite(raw.reasoningTokens);
  if (
    inputTokens === 0 &&
    outputTokens === 0 &&
    cacheReadTokens === 0 &&
    cacheWriteTokens === 0 &&
    reasoningTokens === 0
  ) {
    return undefined;
  }
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
  };
}

function usageSum(totals: SessionUsageTotals): number {
  return totals.inputTokens + totals.outputTokens + totals.cacheReadTokens + totals.cacheWriteTokens;
}

/** Zero-initialized token usage buckets. */
export function createEmptyUsageTotals(): SessionUsageTotals {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
  };
}

/** Zero-initialized whole-session telemetry structure. */
export function createEmptySessionStats(): SessionStats {
  return {
    turns: 0,
    steps: 0,
    llmMs: 0,
    toolMs: 0,
    ttftMs: 0,
    ttftSteps: 0,
    decodeMs: 0,
    decodeTokens: 0,
    legacyOutputMs: 0,
    legacyOutputTokens: 0,
    usage: createEmptyUsageTotals(),
    auxiliaryUsage: createEmptyUsageTotals(),
  };
}

/** True once any step, tool timing, or token usage has been recorded for the session. */
export function hasSessionStatsActivity(stats: SessionStats): boolean {
  return stats.steps > 0 || stats.toolMs > 0 || usageSum(stats.usage) > 0 || usageSum(stats.auxiliaryUsage) > 0;
}

/** True when committing this event can change the folded `SessionStats` of its session. */
export function isStatsRelevantEvent(event: SessionEvent): boolean {
  switch (event.type) {
    case "assistant.message":
    case "tool.result":
      return true;
    case "compaction.completed":
    case "session.renamed":
      return event.body.usage !== undefined;
    case "turn.started":
      return event.body.retryOf !== undefined;
    case "session.rewound":
      return true;
    default:
      return false;
  }
}

/**
 * Folds an entire durable session event log into authoritative `SessionStats`:
 * - `turns` counts distinct non-superseded turns that settled at least one assistant step.
 * - `steps`, `llmMs`, `toolMs`, `ttftMs`/`ttftSteps`, `decodeMs`/`decodeTokens`, and `usage` reflect all
 *   settled conversation model steps and tool executions across the full log (independent of compaction).
 * - Compaction, auto-title, and Guardian auto-review usage accrue into `auxiliaryUsage` so main KV cache hit rate stays honest.
 */
export function foldSessionStats(events: readonly SessionEvent[]): SessionStats {
  const stats = createEmptySessionStats();
  if (events.length === 0) return stats;

  const supersededTurns = new Set<TurnId>();
  const turnStartSeq = new Map<TurnId, number>();
  for (const event of events) {
    if (event.type === "turn.started") {
      turnStartSeq.set(event.turnId, event.seq);
      if (event.body.retryOf !== undefined) {
        supersededTurns.add(event.body.retryOf);
      }
    } else if (event.type === "session.rewound") {
      const keep = event.body.keepThroughSeq;
      for (const [turnId, seq] of turnStartSeq) {
        if (seq > keep) supersededTurns.add(turnId);
      }
    }
  }

  const activeTurnsWithSteps = new Set<TurnId>();
  const stepStartedAt = new Map<ItemId, number>();
  const toolStartedAt = new Map<ItemId, number>();

  for (const event of events) {
    switch (event.type) {
      case "step.started":
        stepStartedAt.set(event.body.itemId, event.createdAt);
        break;
      case "assistant.message": {
        stats.steps += 1;
        if (!supersededTurns.has(event.turnId)) {
          activeTurnsWithSteps.add(event.turnId);
        }
        const startTime = stepStartedAt.get(event.body.itemId);
        const fallbackMs = startTime === undefined ? 0 : Math.max(0, event.createdAt - startTime);
        const timing = event.body.output.timing;
        const stepDurationMs =
          timing !== undefined && Number.isFinite(timing.durationMs) && timing.durationMs >= 0
            ? timing.durationMs
            : fallbackMs;
        stats.llmMs += stepDurationMs;

        if (timing?.ttftMs !== undefined && Number.isFinite(timing.ttftMs) && timing.ttftMs >= 0) {
          stats.ttftMs += timing.ttftMs;
          stats.ttftSteps += 1;
        }

        const usage = event.body.output.usage;
        if (usage !== undefined) {
          addUsage(stats.usage, usage);
          const outTokens = nonNegFinite(usage.outputTokens);
          if (outTokens > 0) {
            if (timing?.decodeMs !== undefined && Number.isFinite(timing.decodeMs) && timing.decodeMs > 0) {
              stats.decodeMs += timing.decodeMs;
              stats.decodeTokens += outTokens;
            } else if (timing === undefined && fallbackMs > 0) {
              stats.legacyOutputMs += fallbackMs;
              stats.legacyOutputTokens += outTokens;
            }
          }
        }
        break;
      }
      case "tool.call":
        toolStartedAt.set(event.body.itemId, event.createdAt);
        break;
      case "tool.result": {
        const recorded = event.body.durationMs;
        if (typeof recorded === "number" && Number.isFinite(recorded) && recorded >= 0) {
          stats.toolMs += recorded;
        } else {
          const callStart = toolStartedAt.get(event.body.itemId);
          if (callStart !== undefined) {
            stats.toolMs += Math.max(0, event.createdAt - callStart);
          }
        }
        addUsage(stats.auxiliaryUsage, extractGuardianUsage(event.body.details));
        break;
      }
      case "compaction.completed":
      case "session.renamed":
        addUsage(stats.auxiliaryUsage, event.body.usage);
        break;
      default:
        break;
    }
  }

  stats.turns = activeTurnsWithSteps.size;
  return stats;
}
