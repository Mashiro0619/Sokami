import assert from "node:assert/strict";
import { test } from "node:test";
import { CONNECTION_CLOSED, RPC_CODE, RpcError } from "@sokami/rpc";
import { enUS } from "./locales/en-US.ts";
import { zhCN } from "./locales/zh-CN.ts";
import { saveErrorKey } from "./save-error.ts";

test("save actions distinguish invalid input, limits, a changed root, offline and write failures by code", () => {
  const invalid = new RpcError(RPC_CODE.invalidParams, "Invalid params", {
    issues: [{ path: "version", message: "invalid" }],
  });
  const key = saveErrorKey(invalid);
  assert.equal(key, "files.editor.saveRejected");
  assert.match(zhCN[key], /另存/);
  assert.match(String(enUS[key]), /copy/);
  const large = new RpcError(RPC_CODE.invalidParams, "Invalid params", {
    issues: [{ path: "content", message: "too large" }],
  });
  assert.equal(saveErrorKey(large), "files.editor.saveLimit");
  const failure = (code: string, reason: string) =>
    new RpcError(RPC_CODE.application, "details", { code, details: { reason } });
  assert.equal(saveErrorKey(failure(CONNECTION_CLOSED, "")), "files.editor.saveOffline");
  assert.equal(saveErrorKey(failure("workspace.target_changed", "")), "files.editor.disk.moved");
  assert.equal(saveErrorKey(failure("workspace.io_failed", "blocked")), "files.editor.saveBlocked");
  assert.equal(saveErrorKey(failure("workspace.io_failed", "diskFull")), "files.editor.diskFull");
  assert.equal(saveErrorKey(failure("workspace.io_failed", "contentTooLarge")), "files.editor.saveLimit");
  assert.equal(saveErrorKey(failure("workspace.io_failed", "unknown")), "files.editor.saveFailed");
});
