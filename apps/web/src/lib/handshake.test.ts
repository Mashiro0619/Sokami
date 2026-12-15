import assert from "node:assert/strict";
import { test } from "node:test";
import { RPC_CODE, RpcError } from "@sokami/rpc";
import { classifyTerminalHandshakeError } from "./handshake.ts";

test("F-P1-08: classifyTerminalHandshakeError stops reconnect storms on permanent protocol handshake errors", () => {
  const mismatch = new RpcError(RPC_CODE.application, "Protocol version mismatch", {
    code: "protocol.version_mismatch",
  });
  const forbidden = new RpcError(RPC_CODE.application, "Method forbidden", {
    code: "protocol.forbidden",
  });
  const shuttingDown = new RpcError(RPC_CODE.application, "Host is shutting down", {
    code: "protocol.shutting_down",
  });
  const transient = new Error("WebSocket closed unexpectedly");

  assert.equal(classifyTerminalHandshakeError(mismatch), "version_mismatch");
  assert.equal(classifyTerminalHandshakeError(forbidden), "forbidden");
  assert.equal(classifyTerminalHandshakeError(shuttingDown), null);
  assert.equal(classifyTerminalHandshakeError(transient), null);
});
