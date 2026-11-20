// Tests for cn(): the merge behaviour the base components depend on.

import assert from "node:assert/strict";
import { test } from "node:test";
import { cn } from "./utils.ts";

test("classes whose condition is false are dropped", () => {
  const active = false;
  assert.equal(cn("a", active && "b", undefined, null, "c"), "a c");
});

test("for conflicting Tailwind classes the later one wins", () => {
  assert.equal(cn("px-2", "px-4"), "px-4");
  assert.equal(cn("bg-muted text-sm", "bg-accent"), "text-sm bg-accent");
});
