import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  COMMAND_ALIASES,
  FALLBACK_SEARCH_PREFIX,
  filterPaletteItem,
  PERMISSION_ALIASES,
  rankPalette,
  SETTINGS_PAGE_ALIASES,
} from "./filter.ts";

describe("filterPaletteItem", () => {
  it("matches everything with score 1 when search is empty or whitespace", () => {
    assert.equal(filterPaletteItem("切换侧边栏 shell.toggleSidebar", ""), 1);
    assert.equal(filterPaletteItem("切换侧边栏 shell.toggleSidebar", "   "), 1);
  });

  it("rejects scattered subsequence noise such as `git` against toggleSidebar or settings", () => {
    assert.equal(
      filterPaletteItem(`切换侧边栏 shell.toggleSidebar ${COMMAND_ALIASES["shell.toggleSidebar"]}`, "git"),
      0,
    );
    assert.equal(filterPaletteItem(`打开设置 settings.open ${COMMAND_ALIASES["settings.open"]}`, "git"), 0);
    assert.ok(
      filterPaletteItem(`切换右侧工作台 shell.toggleAside ${COMMAND_ALIASES["shell.toggleAside"]}`, "git") > 0.5,
    );
    assert.ok(
      filterPaletteItem(`切换右侧工作台 shell.toggleAside ${COMMAND_ALIASES["shell.toggleAside"]}`, "diagnostics") >
        0.5,
    );
  });

  it("matches English aliases for terminal and theme queries", () => {
    const bottomValue = `切换底部终端 shell.toggleBottom ${COMMAND_ALIASES["shell.toggleBottom"]}`;
    const appearanceValue = `settings 设置 appearance 外观 ${SETTINGS_PAGE_ALIASES.appearance}`;
    assert.ok(filterPaletteItem(bottomValue, "terminal") > 0.7);
    assert.ok(filterPaletteItem(appearanceValue, "theme") > 0.7);
    assert.ok(filterPaletteItem(appearanceValue, "dark mode") > 0.7);
  });

  it("matches bilingual permission modes including plan", () => {
    const planValue = `permission mode 权限 模式 plan Plan（只读规划） ${PERMISSION_ALIASES.plan}`;
    assert.ok(filterPaletteItem(planValue, "plan") > 0.7);
    assert.ok(filterPaletteItem(planValue, "只读") > 0.7);
  });

  it("always keeps the fallback full-text search row mounted with low priority score", () => {
    assert.equal(filterPaletteItem(`${FALLBACK_SEARCH_PREFIX} zzznomatch999`, "zzznomatch999"), 0.01);
    assert.equal(filterPaletteItem("打开设置 settings.open", "zzznomatch999"), 0);
    assert.ok(
      filterPaletteItem(`切换右侧工作台 shell.toggleAside ${COMMAND_ALIASES["shell.toggleAside"]}`, "git") >
        filterPaletteItem(`${FALLBACK_SEARCH_PREFIX} git`, "git"),
    );
  });

  it("splits Chinese punctuation when scoring tokens", () => {
    const paren = filterPaletteItem("Plan（只读规划）", "只读规划");
    assert.ok(paren >= 0.9);
  });

  it("ranks exact token hits above prefix and inner substring hits", () => {
    const prefix = filterPaletteItem("设置 · 模型 models provider", "model");
    const exact = filterPaletteItem("设置 · 模型 model provider", "model");
    const inner = filterPaletteItem("submodule viewer", "model");
    assert.ok(exact > prefix);
    assert.equal(inner, 0);
    assert.ok(exact > filterPaletteItem("remodel tool", "model"));
  });
});

describe("virtual palette ranking", () => {
  it("indexes all matching options with stable keys and skips headings during navigation", () => {
    const choices = Array.from({ length: 10000 }, (_, i) => ({ id: `s${i}`, search: `repo session ${i}` }));
    const groups = [
      { heading: "Commands", choices: [{ id: "command", search: "open files" }] },
      { heading: "Sessions", choices },
    ];
    const result = rankPalette(groups, "repo");
    assert.equal(result.positions.length, 10000);
    assert.equal(result.rows[result.positions[9999] ?? 0]?.key, "s9999");
    const filtered = rankPalette(groups, "repo 9999");
    assert.equal(filtered.positions.length, 1);
    assert.equal(filtered.rows[1]?.key, "s9999");
    assert.equal(rankPalette(groups, "nothing").rows.length, 0);
  });
});
