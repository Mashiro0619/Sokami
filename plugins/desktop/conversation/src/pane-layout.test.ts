import assert from "node:assert/strict";
import { test } from "node:test";
import { paneLayout, paneMinimumHeight } from "./pane-layout.ts";

test("two chat panes reserve both headers, both input areas and a divider before splitting", () => {
  const first = paneMinimumHeight(44, 206);
  const second = paneMinimumHeight(44, 156);
  const layout = (width: number, height: number) => paneLayout({ width, height }, true, 480, first, second);
  assert.equal(layout(960, 690).mode, "tabs");
  assert.equal(layout(960, 691).mode, "vertical");
  assert.equal(layout(961, 370).mode, "horizontal");
  assert.equal(layout(961, 369).mode, "tabs");
  assert.equal(paneLayout({ width: 961, height: 300 }, true, 480, first, second, 449).mode, "horizontal");
  assert.equal(layout(720, 450).mode, "tabs");
  assert.equal(layout(720, 450).minHeight, layout(720, 880).minHeight);
  assert.equal(paneLayout({ width: 720, height: 450 }, false, 480, first, second).mode, "single");
});
