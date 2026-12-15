import assert from "node:assert/strict";
import { test } from "node:test";
import { SokamiError } from "@sokami/contracts";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import {
  browserErrorCode,
  isBrowserBlockedError,
  isBrowserDisconnectedError,
  isBrowserUnavailableError,
} from "./errors.ts";

test("F-P1-88: browser error helpers decode RpcError data.code and detect disconnects cleanly", () => {
  const rpcUnavailable = new RpcError(RPC_CODE.application, "Browser unavailable", { code: "browser.unavailable" });
  const rpcBlocked = new RpcError(RPC_CODE.application, "Blocked URL", { code: "browser.blocked" });
  const rpcClosed = new RpcError(RPC_CODE.application, "Closed", { code: CONNECTION_CLOSED });
  const localUnavailable = new SokamiError("browser.unavailable", "Local unavailable");

  assert.equal(browserErrorCode(rpcUnavailable), "browser.unavailable");
  assert.equal(isBrowserUnavailableError(rpcUnavailable), true);
  assert.equal(isBrowserBlockedError(rpcUnavailable), false);
  assert.equal(isBrowserDisconnectedError(rpcUnavailable), false);

  assert.equal(isBrowserBlockedError(rpcBlocked), true);
  assert.equal(isBrowserUnavailableError(rpcBlocked), false);

  assert.equal(isBrowserDisconnectedError(rpcClosed), true);
  assert.equal(isBrowserUnavailableError(rpcClosed), false);
  assert.equal(isBrowserBlockedError(rpcClosed), false);

  assert.equal(isBrowserUnavailableError(localUnavailable), true);
  assert.equal(isBrowserUnavailableError(new Error("generic")), false);
});
