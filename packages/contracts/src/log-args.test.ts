// Tests for readLogArgs: the four argument shapes of the logging convention.

import assert from "node:assert/strict";
import { test } from "node:test";
import { readLogArgs } from "./log-args.ts";

test("a lone string is the message, without fields", () => {
  assert.deepEqual(readLogArgs(["only"]), { msg: "only", fields: undefined });
});

test("a string and a plain object are the message and its fields", () => {
  assert.deepEqual(readLogArgs(["with", { a: 1 }]), { msg: "with", fields: { a: 1 } });
  const bare: Record<string, unknown> = Object.create(null);
  bare.a = 1;
  assert.equal(readLogArgs(["with", bare]).fields, bare);
});

test("a lone error gives its message and itself as a field, without the cause", () => {
  const lone = readLogArgs([new Error("lone", { cause: new Error("inner") })]);
  assert.equal(lone.msg, "lone");
  const error = lone.fields?.error as Record<string, unknown>;
  assert.equal(error.name, "Error");
  assert.equal(error.message, "lone");
  assert.equal(typeof error.stack, "string");
  assert.equal("cause" in error, false);
});

test("any other shape keeps the remaining arguments under args", () => {
  assert.deepEqual(readLogArgs(["format %s", "value", 2]), { msg: "format %s", fields: { args: ["value", 2] } });
  assert.deepEqual(readLogArgs(["with", [1]]), { msg: "with", fields: { args: [[1]] } });
  assert.deepEqual(readLogArgs(["with", new Date(0)]), { msg: "with", fields: { args: [new Date(0)] } });
  assert.deepEqual(readLogArgs([42]), { msg: "", fields: { args: [42] } });
  assert.deepEqual(readLogArgs([]), { msg: "", fields: { args: [] } });
});
