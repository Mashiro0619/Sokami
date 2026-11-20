// Tests for the host manifest of the desktop profile.

import assert from "node:assert/strict";
import { test } from "node:test";
import entries from "./host.ts";
import { resolveProfile } from "./src/profile.ts";

test("ids are unique and equal each plugin's exported name", () => {
  const ids = entries.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  for (const item of entries) assert.equal(item.plugin.name, item.id);
});

test("without a patch every entry that is not disabled is resolved, in order", () => {
  assert.deepEqual(
    resolveProfile(entries, undefined, "host").map((item) => item.id),
    entries.filter((item) => !item.disabled).map((item) => item.id),
  );
});
