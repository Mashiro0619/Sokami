// Unit tests for telemetry formatting, honest cache-hit rounding, TPS resolution, and multi-step turn aggregation.

import assert from "node:assert/strict";
import { test } from "node:test";
import { newId } from "@sokami/contracts";
import type { AssistantMessageItem, ToolCallItem } from "@sokami/host-sessions/protocol";
import { zhCN } from "./locales/zh-CN.ts";
import {
  formatCacheHitPercent,
  formatCompactTokens,
  formatExactTokens,
  formatTelemetryDuration,
  formatTokensPerSecond,
  resolveEffectiveTps,
  summarizeTurnUsage,
} from "./telemetry.ts";

function fakeT(key: string, params?: Record<string, string | number>): string {
  const template = (zhCN as Record<string, string>)[key] ?? key;
  if (params === undefined) return template;
  return template.replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ""));
}

test("formatCompactTokens formats small, K, M, and boundary counts cleanly", () => {
  assert.equal(formatCompactTokens(0), "0");
  assert.equal(formatCompactTokens(517), "517");
  assert.equal(formatCompactTokens(1_250), "1.3K");
  assert.equal(formatCompactTokens(12_200), "12.2K");
  assert.equal(formatCompactTokens(517_000), "517K");
  assert.equal(formatCompactTokens(999_600), "1M");
  assert.equal(formatCompactTokens(2_810_000), "2.8M");
  assert.equal(formatCompactTokens(120_400_000), "120M");
});

test("formatExactTokens formats integers with thousands grouping", () => {
  assert.equal(formatExactTokens(0), "0");
  assert.equal(formatExactTokens(999), "999");
  assert.equal(formatExactTokens(1_000), "1,000");
  assert.equal(formatExactTokens(2_842_190), "2,842,190");
});

test("formatTokensPerSecond formats sub-10 decimals, integers, grouped thousands, and compact 10K+ rates", () => {
  assert.equal(formatTokensPerSecond(118.4), "118");
  assert.equal(formatTokensPerSecond(10), "10");
  assert.equal(formatTokensPerSecond(9.94), "9.9");
  assert.equal(formatTokensPerSecond(0.46), "0.5");
  assert.equal(formatTokensPerSecond(-3), "0");
  assert.equal(formatTokensPerSecond(1_240.2), "1,240");
  assert.equal(formatTokensPerSecond(9_847.4), "9,847");
  assert.equal(formatTokensPerSecond(12_340), "12.3K");
});

test("formatCacheHitPercent never rounds a partial hit up to 100%", () => {
  assert.equal(formatCacheHitPercent(0, 0), null);
  assert.equal(formatCacheHitPercent(0, 1_000), "0");
  assert.equal(formatCacheHitPercent(950, 1_000), "95");
  assert.equal(formatCacheHitPercent(9_949, 10_000), "99");
  assert.equal(formatCacheHitPercent(995, 1_000), "99.5");
  assert.equal(formatCacheHitPercent(9_994, 10_000), "99.9");
  assert.equal(formatCacheHitPercent(9_995, 10_000), "99.95");
  assert.equal(formatCacheHitPercent(19_991, 20_000), "99.96");
  assert.equal(formatCacheHitPercent(19_999, 20_000), "99.995");
  assert.equal(formatCacheHitPercent(10_000, 10_000), "100");
  // 1-decimal precision mode for per-turn detail panels.
  assert.equal(formatCacheHitPercent(494, 1_000, 1), "49.4");
  assert.equal(formatCacheHitPercent(500, 1_000, 1), "50");
  assert.equal(formatCacheHitPercent(9_995, 10_000, 1), "99.95");
});

test("formatTelemetryDuration scales cleanly across ms, sec, min+sec, and hour+min", () => {
  assert.equal(formatTelemetryDuration(420, fakeT), "420 毫秒");
  assert.equal(formatTelemetryDuration(1_240, fakeT), "1.2 秒");
  assert.equal(formatTelemetryDuration(45_200, fakeT), "45.2 秒");
  assert.equal(formatTelemetryDuration(162_000, fakeT), "2 分 42 秒");
  assert.equal(formatTelemetryDuration(3_720_000, fakeT), "1 小时 2 分");
});

test("resolveEffectiveTps prefers exact decode timing, falls back to legacy wall timing, and ignores sub-50ms bursts", () => {
  assert.deepEqual(
    resolveEffectiveTps({ decodeMs: 2_000, decodeTokens: 236, legacyOutputMs: 5_000, legacyOutputTokens: 100 }),
    { tps: 118, exact: true },
  );
  assert.deepEqual(
    resolveEffectiveTps({ decodeMs: 0, decodeTokens: 0, legacyOutputMs: 2_500, legacyOutputTokens: 200 }),
    { tps: 80, exact: false },
  );
  assert.equal(
    resolveEffectiveTps({ decodeMs: 1, decodeTokens: 640, legacyOutputMs: 2_000, legacyOutputTokens: 100 }),
    null,
  );
  assert.equal(
    resolveEffectiveTps({ decodeMs: 0, decodeTokens: 0, legacyOutputMs: 49, legacyOutputTokens: 200 }),
    null,
  );
  assert.equal(resolveEffectiveTps({ decodeMs: 0, decodeTokens: 0, legacyOutputMs: 0, legacyOutputTokens: 0 }), null);
});

test("summarizeTurnUsage aggregates all settled steps, models, tools, and timing inside a multi-step turn", () => {
  const makeStep = (
    modelName: string,
    usage: NonNullable<AssistantMessageItem["usage"]>,
    timing?: AssistantMessageItem["timing"],
  ): AssistantMessageItem => ({
    type: "assistantMessage",
    id: newId("itm"),
    stepId: newId("stp"),
    startedAt: 1000,
    completedAt: 3000,
    request: {
      provider: { id: newId("mpr"), name: "P", baseUrl: "https://example.test/v1" },
      model: { id: newId("mdl"), modelId: modelName, name: modelName },
      reasoning: "medium",
    },
    blocks: [{ type: "text", text: "ok" }],
    outcome: "completed",
    usage,
    ...(timing === undefined ? {} : { timing }),
  });

  const tool: ToolCallItem = {
    type: "toolCall",
    id: newId("itm"),
    stepId: newId("stp"),
    callId: "c1",
    toolName: "read",
    arguments: {},
    cwd: "D:\\work",
    status: "completed",
    startedAt: 3100,
    completedAt: 3500,
    durationMs: 400,
  };

  const summary = summarizeTurnUsage([
    makeStep(
      "Model A",
      { inputTokens: 1_000, outputTokens: 200, cacheReadTokens: 8_000, cacheWriteTokens: 1_000, reasoningTokens: 60 },
      { durationMs: 2_500, ttftMs: 500, decodeMs: 2_000 },
    ),
    tool,
    makeStep(
      "Model A",
      { inputTokens: 200, outputTokens: 300, cacheReadTokens: 9_800, cacheWriteTokens: 0, reasoningTokens: 90 },
      { durationMs: 3_300, ttftMs: 300, decodeMs: 3_000 },
    ),
  ]);

  assert.deepEqual(summary, {
    steps: 2,
    models: ["Model A"],
    totalTokens: 20_500,
    promptTokens: 20_000,
    inputTokens: 1_200,
    cacheReadTokens: 17_800,
    cacheWriteTokens: 1_000,
    outputTokens: 500,
    reasoningTokens: 150,
    llmMs: 5_800,
    toolMs: 400,
    ttftMs: 800,
    ttftSteps: 2,
    decodeMs: 5_000,
    decodeTokens: 500,
    legacyOutputMs: 0,
    legacyOutputTokens: 0,
  });
});
