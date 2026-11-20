// Tests for the error codec.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SokamiError } from "@sokami/contracts";
import { businessCode, RPC_CODE, RpcError, toRpcError } from "./rpc-error.ts";

test("toRpcError returns an RpcError unchanged", () => {
  const error = new RpcError(RPC_CODE.methodNotFound, "Method not found: x");
  assert.equal(toRpcError(error), error);
});

test("toRpcError converts a SokamiError to -32000 with code and details", () => {
  const withDetails = toRpcError(new SokamiError("project.not_found", "Project not found", { details: { id: "p" } }));
  assert.equal(withDetails.code, -32000);
  assert.equal(withDetails.message, "Project not found");
  assert.deepEqual(withDetails.data, { code: "project.not_found", details: { id: "p" } });

  const withoutDetails = toRpcError(new SokamiError("project.not_found", "Project not found"));
  assert.deepEqual(withoutDetails.data, { code: "project.not_found" });
});

test("toRpcError converts anything else to a fixed -32603", () => {
  for (const thrown of [new Error("secret"), "text", undefined, { code: "x" }]) {
    const error = toRpcError(thrown);
    assert.equal(error.code, -32603);
    assert.equal(error.message, "Internal error");
    assert.equal(error.data, undefined);
  }
});

test("businessCode reads data.code from an RpcError only", () => {
  assert.equal(businessCode(new RpcError(-32000, "x", { code: "session.not_found" })), "session.not_found");
  assert.equal(businessCode(new RpcError(-32603, "Internal error")), undefined);
  assert.equal(businessCode(new SokamiError("session.not_found", "x")), undefined);
  assert.equal(businessCode(undefined), undefined);
});
