// Pure telemetry formatting and per-turn usage aggregation for the composer dock and turn footer.

import type { Translate } from "@sokami/desktop-i18n";
import type { CacheBreakDiagnostic, Item, SessionStats, SessionUsageTotals } from "@sokami/host-sessions/protocol";

function nonNegFinite(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Sums the three disjoint prompt-side token buckets (`input + cacheRead + cacheWrite`). */
export function billedInputTokens(
  usage: Pick<SessionUsageTotals, "inputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
): number {
  return nonNegFinite(usage.inputTokens) + nonNegFinite(usage.cacheReadTokens) + nonNegFinite(usage.cacheWriteTokens);
}

/** Sums all billed tokens (`input + cacheRead + cacheWrite + output`). */
export function totalUsageTokens(
  usage: Pick<SessionUsageTotals, "inputTokens" | "outputTokens" | "cacheReadTokens" | "cacheWriteTokens">,
): number {
  return billedInputTokens(usage) + nonNegFinite(usage.outputTokens);
}

/** Compact token count: `517` / `12.2K` / `517K` / `2.8M` / `1.2B`. */
export function formatCompactTokens(value: number): string {
  const safe = Math.max(0, Math.round(nonNegFinite(value)));
  if (safe < 1_000) return String(safe);
  const scale = (candidate: number): string =>
    candidate >= 100 ? String(Math.round(candidate)) : String(Math.round(candidate * 10) / 10);
  if (safe < 999_500) {
    const k = safe / 1_000;
    const text = scale(k);
    return text === "1000" ? "1M" : `${text}K`;
  }
  if (safe < 999_500_000) {
    const m = safe / 1_000_000;
    const text = scale(m);
    return text === "1000" ? "1B" : `${text}M`;
  }
  return `${scale(safe / 1_000_000_000)}B`;
}

/** Exact integer token count with thousands separator (e.g. `2,842,190`). */
export function formatExactTokens(value: number): string {
  const digits = String(Math.max(0, Math.round(nonNegFinite(value))));
  const groups: string[] = [];
  for (let end = digits.length; end > 0; end -= 3) {
    groups.unshift(digits.slice(Math.max(0, end - 3), end));
  }
  return groups.join(",");
}

/** Decode throughput number without unit: whole integer from 10 up, one decimal below. */
export function formatTokensPerSecond(tps: number): string {
  const clamped = Math.max(0, Number.isFinite(tps) ? tps : 0);
  return clamped >= 10 ? String(Math.round(clamped)) : String(Math.round(clamped * 10) / 10);
}

/** Rounds a cache-read share to exact percentage units with half-up ties, avoiding floating-point drift. */
function roundedPercentUnits(cacheReadTokens: number, denominator: number, decimalPlaces: 0 | 1): number {
  const unitsPerPercent = decimalPlaces === 0 ? 1 : 10;
  const scale = unitsPerPercent * 100;
  const doubledScale = scale * 2;
  const denominatorQuotient = Math.floor(denominator / doubledScale);
  const denominatorRemainder = denominator % doubledScale;
  let lower = 0;
  let upper = scale;
  while (lower < upper) {
    const candidate = Math.floor((lower + upper + 1) / 2);
    const factor = candidate * 2 - 1;
    const threshold = factor * denominatorQuotient + Math.ceil((factor * denominatorRemainder) / doubledScale);
    if (cacheReadTokens >= threshold) lower = candidate;
    else upper = candidate - 1;
  }
  return lower;
}

function displayPercentUnits(units: number, decimalPlaces: 0 | 1): string {
  if (decimalPlaces === 0) return String(units);
  const whole = Math.floor(units / 10);
  const tenths = units % 10;
  return tenths === 0 ? String(whole) : `${whole}.${tenths}`;
}

/**
 * Honest cache-hit percentage without rounding a partial hit to `100`:
 * - Ordinary ratios use `decimalPlaces` (0 for session bar, 1 for per-turn detail).
 * - Partial hits that would otherwise round to `100` automatically expand precision (e.g. `99.95`) so `100`
 *   strictly means zero cache misses.
 * - Returns `null` when `promptTokens <= 0`.
 */
export function formatCacheHitPercent(
  cacheReadTokens: number,
  promptTokens: number,
  decimalPlaces: 0 | 1 = 0,
): string | null {
  const total = Math.round(nonNegFinite(promptTokens));
  if (total <= 0) return null;
  const hit = Math.min(total, Math.round(nonNegFinite(cacheReadTokens)));
  const missed = total - hit;
  if (missed === 0) return "100";

  const roundedUnits = roundedPercentUnits(hit, total, decimalPlaces);
  const fullHitUnits = decimalPlaces === 0 ? 100 : 1_000;
  if (roundedUnits < fullHitUnits) return displayPercentUnits(roundedUnits, decimalPlaces);

  let distinguishingPlaces = 1;
  let scaledDoubleGap = missed * 200;
  const denominatorTens = Math.floor(total / 10);
  while (scaledDoubleGap <= denominatorTens && distinguishingPlaces < 12) {
    scaledDoubleGap *= 10;
    distinguishingPlaces += 1;
  }
  const denominatorOnes = total % 10;
  let roundedLoss = 5;
  for (let loss = 1; loss < 5; loss += 1) {
    const factor = loss * 2 + 1;
    const threshold = factor * denominatorTens + Math.floor((factor * denominatorOnes) / 10);
    if (scaledDoubleGap <= threshold) {
      roundedLoss = loss;
      break;
    }
  }
  return `99.${"9".repeat(distinguishingPlaces - 1)}${10 - roundedLoss}`;
}

/** Compact telemetry duration: `< 1s` in ms, `< 60s` with 1 decimal sec, `< 1h` in min+sec, else hr+min. */
export function formatTelemetryDuration(ms: number, t: Translate): string {
  const safe = Math.max(0, Math.round(nonNegFinite(ms)));
  if (safe < 1_000) return t("conversation.stats.durationMs", { ms: safe });
  const seconds = safe / 1_000;
  if (seconds < 60) {
    return t("conversation.stats.durationSec", { seconds: Math.round(seconds * 10) / 10 });
  }
  const whole = Math.round(seconds);
  if (whole < 3_600) {
    return t("conversation.stats.durationMinSec", {
      minutes: Math.floor(whole / 60),
      seconds: whole % 60,
    });
  }
  const hours = Math.floor(whole / 3_600);
  const minutes = Math.floor((whole % 3_600) / 60);
  return t("conversation.stats.durationHourMin", { hours, minutes });
}

/** Resolves effective decode throughput (`tok/s`), preferring exact decode timing and falling back on legacy sessions. */
export function resolveEffectiveTps(
  stats: Pick<SessionStats, "decodeMs" | "decodeTokens" | "legacyOutputMs" | "legacyOutputTokens">,
): { readonly tps: number; readonly exact: boolean } | null {
  if (stats.decodeMs > 0 && stats.decodeTokens > 0) {
    return { tps: stats.decodeTokens / (stats.decodeMs / 1_000), exact: true };
  }
  if (stats.legacyOutputMs > 0 && stats.legacyOutputTokens > 0) {
    return { tps: stats.legacyOutputTokens / (stats.legacyOutputMs / 1_000), exact: false };
  }
  return null;
}

/** Whole-turn aggregated usage and timing across all settled assistant steps inside one turn. */
export interface TurnUsageSummary {
  readonly steps: number;
  readonly models: readonly string[];
  readonly totalTokens: number;
  readonly promptTokens: number;
  readonly inputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
  readonly outputTokens: number;
  readonly reasoningTokens: number;
  readonly llmMs: number;
  readonly toolMs: number;
  readonly ttftMs: number;
  readonly ttftSteps: number;
  readonly decodeMs: number;
  readonly decodeTokens: number;
  readonly legacyOutputMs: number;
  readonly legacyOutputTokens: number;
  /** Most recent unexpected prompt cache break recorded among settled steps in this turn, if any. */
  readonly cacheBreak?: CacheBreakDiagnostic;
}

/** Aggregates every settled assistant step and tool call belonging to a single turn. Returns `null` when unbilled. */
export function summarizeTurnUsage(items: readonly (Item | undefined)[]): TurnUsageSummary | null {
  let steps = 0;
  const models: string[] = [];
  const seenModels = new Set<string>();
  let inputTokens = 0;
  let outputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let reasoningTokens = 0;
  let llmMs = 0;
  let toolMs = 0;
  let ttftMs = 0;
  let ttftSteps = 0;
  let decodeMs = 0;
  let decodeTokens = 0;
  let legacyOutputMs = 0;
  let legacyOutputTokens = 0;
  let lastCacheBreak: CacheBreakDiagnostic | undefined;

  for (const item of items) {
    if (item === undefined) continue;
    if (item.type === "toolCall") {
      if (typeof item.durationMs === "number" && Number.isFinite(item.durationMs) && item.durationMs >= 0) {
        toolMs += item.durationMs;
      } else if (item.completedAt !== undefined) {
        toolMs += Math.max(0, item.completedAt - item.startedAt);
      }
      continue;
    }
    if (item.type !== "assistantMessage") continue;
    if (item.completedAt === undefined && item.outcome === undefined) continue;
    steps += 1;
    const modelLabel = item.request.model.name || item.request.model.modelId;
    if (modelLabel !== "" && !seenModels.has(modelLabel)) {
      seenModels.add(modelLabel);
      models.push(modelLabel);
    }

    const fallbackMs = item.completedAt === undefined ? 0 : Math.max(0, item.completedAt - item.startedAt);
    const stepMs =
      item.timing !== undefined && Number.isFinite(item.timing.durationMs) && item.timing.durationMs >= 0
        ? item.timing.durationMs
        : fallbackMs;
    llmMs += stepMs;

    if (item.timing?.ttftMs !== undefined && Number.isFinite(item.timing.ttftMs) && item.timing.ttftMs >= 0) {
      ttftMs += item.timing.ttftMs;
      ttftSteps += 1;
    }

    if (item.cacheBreak !== undefined) {
      lastCacheBreak = item.cacheBreak;
    }

    const usage = item.usage;
    if (usage !== undefined) {
      inputTokens += nonNegFinite(usage.inputTokens);
      const out = nonNegFinite(usage.outputTokens);
      outputTokens += out;
      cacheReadTokens += nonNegFinite(usage.cacheReadTokens);
      cacheWriteTokens += nonNegFinite(usage.cacheWriteTokens);
      reasoningTokens += nonNegFinite(usage.reasoningTokens);
      if (out > 0) {
        if (item.timing?.decodeMs !== undefined && Number.isFinite(item.timing.decodeMs) && item.timing.decodeMs > 0) {
          decodeMs += item.timing.decodeMs;
          decodeTokens += out;
        } else if (item.timing === undefined && fallbackMs > 0) {
          legacyOutputMs += fallbackMs;
          legacyOutputTokens += out;
        }
      }
    }
  }

  const promptTokens = inputTokens + cacheReadTokens + cacheWriteTokens;
  const totalTokens = promptTokens + outputTokens;
  if (totalTokens <= 0) return null;

  return {
    steps,
    models,
    totalTokens,
    promptTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    reasoningTokens,
    llmMs,
    toolMs,
    ttftMs,
    ttftSteps,
    decodeMs,
    decodeTokens,
    legacyOutputMs,
    legacyOutputTokens,
    ...(lastCacheBreak === undefined ? {} : { cacheBreak: lastCacheBreak }),
  };
}
