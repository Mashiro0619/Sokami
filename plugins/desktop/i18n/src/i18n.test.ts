// Tests for the desktop plugin `i18n`: registration, interpolation, plurals, missing words and the format functions.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Context } from "@deepseek-ai/cordis";
import { SokamiError } from "@sokami/contracts";
import { createCore, I18nErrorCode } from "./core.ts";
import type { Dictionary, I18n, MessageKey } from "./index.ts";
import * as i18n from "./index.ts";
import { zhCN } from "./locales/zh-CN.ts";

// Through the package entry, like every plugin's dictionary: one way into `Messages` for the whole program.
declare module "./index.ts" {
  interface Messages {
    demo: {
      "demo.title": string;
      "demo.remove": string;
      "demo.twice": string;
      "demo.braces": string;
      "demo.port": string;
      "demo.models": { one: string; other: string };
      "demo.late": string;
    };
  }
}

const demo = {
  "demo.title": "工程",
  "demo.remove": "移除“{name}”？",
  "demo.twice": "{a} 和 {a}，共 {count} 项",
  "demo.braces": "{} {1a} { name } {na-me} {ok}",
  "demo.port": "端口 {port}",
  "demo.models": { one: "{count} model", other: "{count} models" },
} satisfies Dictionary<"demo">;

interface Harness {
  core: ReturnType<typeof createCore>;
  warnings: { message: string; fields: Record<string, string> }[];
}

function setup(): Harness {
  const warnings: Harness["warnings"] = [];
  const core = createCore({ warn: (message, fields) => void warnings.push({ message, fields }) });
  core.register("i18n", "zh-CN", zhCN);
  core.register("demo", "zh-CN", demo);
  return { core, warnings };
}

function sokamiError(fn: () => unknown, code: string): SokamiError {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof SokamiError, `expected a SokamiError, got ${String(error)}`);
    assert.equal(error.code, code);
    return error;
  }
  assert.fail("expected the call to throw");
}

test("a key must belong to the registering plugin, and one bad key registers nothing", () => {
  const { core, warnings } = setup();
  const foreign = sokamiError(
    () => core.register("other", "zh-CN", { "other.fine": "好", "demo.stolen": "不行" }),
    I18nErrorCode.foreignKey,
  );
  assert.deepEqual(foreign.details, { key: "demo.stolen", plugin: "other" });
  const bare = sokamiError(() => core.register("other", "zh-CN", { "other.": "空" }), I18nErrorCode.foreignKey);
  assert.deepEqual(bare.details, { key: "other.", plugin: "other" });
  // `others.x` starts with the letters of `other` but is another plugin's key.
  sokamiError(() => core.register("other", "zh-CN", { "others.x": "不行" }), I18nErrorCode.foreignKey);
  assert.equal(core.t("other.fine" as MessageKey), "other.fine");
  assert.equal(warnings.length, 1);
});

test("a key registered twice is refused as a whole, and removal allows registering again", () => {
  const { core } = setup();
  const duplicate = sokamiError(
    () => core.register("demo", "zh-CN", { "demo.late": "新", "demo.title": "重复" }),
    I18nErrorCode.duplicateKey,
  );
  assert.deepEqual(duplicate.details, { key: "demo.title", locale: "zh-CN", plugin: "demo" });
  assert.equal(core.t("demo.title"), "工程");
  assert.equal(core.t("demo.late"), "demo.late");

  const undo = core.register("demo", "zh-CN", { "demo.late": "后来的" });
  assert.equal(core.t("demo.late"), "后来的");
  undo();
  undo();
  assert.equal(core.t("demo.title"), "工程", "removing one dictionary leaves the plugin's other one");
  core.register("demo", "zh-CN", { "demo.late": "再来" });
  assert.equal(core.t("demo.late"), "再来");
});

test("interpolation inserts strings as they are and numbers with separators", () => {
  const { core, warnings } = setup();
  assert.equal(core.t("demo.title"), "工程");
  assert.equal(core.t("demo.remove", { name: "sokami {x}" }), "移除“sokami {x}”？");
  assert.equal(core.t("demo.twice", { a: "甲", count: 12345, extra: "ignored" }), "甲 和 甲，共 12,345 项");
  assert.equal(core.t("demo.port", { port: String(18080) }), "端口 18080");
  assert.equal(core.t("demo.braces", { ok: "行" }), "{} {1a} { name } {na-me} 行");
  assert.deepEqual(warnings, []);
});

test("a plural entry picks its form by count and falls back to other", () => {
  const { core, warnings } = setup();
  // zh-CN only has `other`.
  assert.equal(new Intl.PluralRules("zh-CN").select(1), "other");
  assert.equal(core.t("demo.models", { count: 1 }), "1 models");
  assert.equal(core.t("demo.models", { count: 2500 }), "2,500 models");
  assert.deepEqual(warnings, []);
  assert.equal(core.t("demo.models", { count: "many" }), "many models");
  assert.equal(core.t("demo.models"), "{count} models");
  assert.deepEqual(warnings, [{ message: "missing message parameter", fields: { key: "demo.models", name: "count" } }]);
});

test("a missing word returns the key and a missing parameter stays in the text, each logged once", () => {
  const { core, warnings } = setup();
  assert.equal(core.t("demo.late"), "demo.late");
  assert.equal(core.t("demo.late"), "demo.late");
  assert.equal(core.t("demo.remove"), "移除“{name}”？");
  assert.equal(core.t("demo.remove", {}), "移除“{name}”？");
  assert.equal(core.t("demo.twice", { count: 1 }), "{a} 和 {a}，共 1 项");
  assert.deepEqual(warnings, [
    { message: "missing message", fields: { key: "demo.late", locale: "zh-CN" } },
    { message: "missing message parameter", fields: { key: "demo.remove", name: "name" } },
    { message: "missing message parameter", fields: { key: "demo.twice", name: "a" } },
  ]);
});

const at = (...parts: [number, number, number, number?, number?, number?]): number => new Date(...parts).getTime();

test("formatRelativeTime goes from just now to the date with its year", () => {
  const { core } = setup();
  const now = at(2026, 10, 15, 14, 20, 30);
  const cases: [number, string][] = [
    [at(2026, 10, 15, 14, 19, 45), "刚刚"],
    [at(2026, 10, 15, 14, 19, 30), "14:19"],
    [at(2026, 10, 15, 0, 5), "00:05"],
    [at(2026, 10, 14, 23, 59), "昨天"],
    [at(2026, 10, 14, 0, 0), "昨天"],
    [at(2026, 10, 13, 23, 59), "11月13日"],
    [at(2026, 0, 1, 8, 0), "1月1日"],
    [at(2025, 10, 15, 9, 0), "2025年11月15日"],
    [at(2026, 10, 16, 9, 0), "刚刚"],
  ];
  for (const [timestamp, expected] of cases) assert.equal(core.formatRelativeTime(timestamp, now), expected);
  // Forty seconds ago across midnight is still just now, and the day before 1 January is yesterday.
  assert.equal(core.formatRelativeTime(at(2026, 10, 14, 23, 59, 40), at(2026, 10, 15, 0, 0, 20)), "刚刚");
  assert.equal(core.formatRelativeTime(at(2025, 11, 31, 22, 0), at(2026, 0, 1, 9, 0)), "昨天");
  assert.equal(core.formatRelativeTime(at(2025, 11, 30, 22, 0), at(2026, 0, 1, 9, 0)), "2025年12月30日");
  assert.equal(core.formatRelativeTime(Date.now() - 1000), "刚刚");
});

test("formatDateTime gives the full date and time", () => {
  const { core } = setup();
  assert.equal(core.formatDateTime(at(2026, 10, 15, 14, 20)), "2026年11月15日 14:20");
  assert.equal(core.formatDateTime(at(2026, 0, 5, 0, 5)), "2026年1月5日 00:05");
});

test("formatDuration covers the six shapes and treats negative as zero", () => {
  const { core } = setup();
  const cases: [number, string][] = [
    [-5000, "不到 1 秒"],
    [0, "不到 1 秒"],
    [999, "不到 1 秒"],
    [1000, "1 秒"],
    [12_900, "12 秒"],
    [180_000, "3 分"],
    [125_000, "2 分 5 秒"],
    [7_200_000, "2 小时"],
    [4_805_000, "1 小时 20 分"],
    [7_259_000, "2 小时"],
    [90_000_000, "25 小时"],
  ];
  for (const [ms, expected] of cases) assert.equal(core.formatDuration(ms), expected, String(ms));
});

test("formatCount shortens to K and M, formatNumber keeps every digit", () => {
  const { core } = setup();
  const cases: [number, string][] = [
    [0, "0"],
    [950, "950"],
    [1000, "1 K"],
    [1500, "1.5 K"],
    [128_000, "128 K"],
    [999_949, "999.9 K"],
    [999_950, "1 M"],
    [1_250_000, "1.3 M"],
    [200_000_000, "200 M"],
  ];
  for (const [n, expected] of cases) assert.equal(core.formatCount(n), expected, String(n));
  assert.equal(core.formatNumber(12345), "12,345");
  assert.equal(core.formatNumber(999), "999");
  assert.equal(core.formatNumber(1234567.5), "1,234,567.5");
});

test("through the plugin, the owner of a dictionary is the calling plugin", async () => {
  const ctx = new Context();
  await ctx.plugin(i18n, {});
  const result: { service?: I18n; failure?: unknown } = {};
  const owner = ctx.plugin({
    name: "demo",
    inject: ["i18n"],
    apply(inner: Context) {
      result.service = inner.i18n;
      inner.i18n.register("zh-CN", demo);
      try {
        inner.i18n.register("zh-CN", { "i18n.time.justNow": "改掉" });
      } catch (error) {
        result.failure = error;
      }
    },
  });
  await owner;
  const service = result.service;
  assert.ok(service !== undefined);
  assert.ok(result.failure instanceof SokamiError);
  assert.equal(result.failure.code, I18nErrorCode.foreignKey);
  assert.deepEqual(result.failure.details, { key: "i18n.time.justNow", plugin: "demo" });
  assert.equal(service.locale.getSnapshot(), "zh-CN");
  // The functions do not depend on `this`.
  const { t, formatDuration } = service;
  assert.equal(t("demo.title"), "工程");
  assert.equal(formatDuration(125_000), "2 分 5 秒");
  // The dictionary goes with its plugin.
  await owner.dispose();
  assert.equal(t("demo.title"), "demo.title");
  assert.equal(t("i18n.time.justNow"), "刚刚");
  await ctx.fiber.dispose();
});
