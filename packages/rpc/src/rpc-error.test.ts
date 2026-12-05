// Tests for the error codec.

import assert from "node:assert/strict";
import { test } from "node:test";
import { SokamiError } from "@sokami/contracts";
import {
  businessCode,
  CONNECTION_CLOSED,
  isDisconnectedError,
  RPC_CODE,
  RpcError,
  rpcErrorText,
  toRpcError,
} from "./rpc-error.ts";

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

test("isDisconnectedError matches only CONNECTION_CLOSED RpcError", () => {
  assert.equal(isDisconnectedError(new RpcError(RPC_CODE.application, "closed", { code: CONNECTION_CLOSED })), true);
  assert.equal(isDisconnectedError(new RpcError(RPC_CODE.application, "other", { code: "session.not_found" })), false);
  assert.equal(isDisconnectedError(new SokamiError(CONNECTION_CLOSED, "closed")), false);
  assert.equal(isDisconnectedError(new Error("boom")), false);
});

test("rpcErrorText formats business code, raw message, and optional validation issues", () => {
  assert.equal(rpcErrorText("raw"), "raw");
  assert.equal(rpcErrorText(new Error("boom")), "boom");
  assert.equal(
    rpcErrorText(new RpcError(RPC_CODE.application, "missing", { code: "model.not_found" })),
    "model.not_found: missing",
  );
  const invalid = new RpcError(RPC_CODE.invalidParams, "Invalid params", {
    issues: [
      { path: "url", message: "bad url" },
      { path: "name", message: "required" },
    ],
  });
  assert.equal(rpcErrorText(invalid), "Invalid params");
  assert.equal(rpcErrorText(invalid, { includeIssues: true }), "Invalid params\nurl: bad url\nname: required");
});
